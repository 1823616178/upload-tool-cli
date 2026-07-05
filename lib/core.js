// lib/core.js
// 核心业务逻辑：工具配置、版本检测、更新执行
// 从原 Electron 版 main.js 抽取，去除所有 Electron 依赖，纯 Node.js 实现。
// 这一层不关心 UI，只对外暴露异步函数；调用方传入 sendLog 回调接收日志。

const { spawn } = require('child_process');

// 强制使用 npm 官方源，避免用户本地镜像源导致包查询失败
const NPM_REGISTRY = 'https://registry.npmjs.org/';

// 版本检测子进程超时时间（毫秒），避免子进程卡住导致 Promise 永远不结束
const CHECK_TIMEOUT = 30000;

// 工具配置：显示名称、可执行命令、npm 包名、版本参数、更新命令
const TOOLS = [
  {
    id: 'kimi',
    name: 'Kimi Code',
    cmd: 'kimi',
    pkg: '@moonshot-ai/kimi-code',
    versionArg: '--version',
    updateCmd: `npm install -g @moonshot-ai/kimi-code@latest --registry=${NPM_REGISTRY}`
  },
  {
    id: 'claude',
    name: 'Claude Code',
    cmd: 'claude',
    pkg: '@anthropic-ai/claude-code',
    versionArg: '--version',
    updateCmd: `npm install -g @anthropic-ai/claude-code@latest --registry=${NPM_REGISTRY}`
  },
  {
    id: 'codex',
    name: 'OpenAI Codex',
    cmd: 'codex',
    pkg: '@openai/codex',
    versionArg: '--version',
    updateCmd: `npm install -g @openai/codex@latest --registry=${NPM_REGISTRY}`
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    cmd: 'opencode',
    pkg: 'opencode-ai',
    versionArg: '--version',
    updateCmd: `npm install -g opencode-ai@latest --registry=${NPM_REGISTRY}`
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    cmd: 'codebuddy',
    pkg: '@tencent-ai/codebuddy-code',
    versionArg: '--version',
    updateCmd: `npm install -g @tencent-ai/codebuddy-code@latest --registry=${NPM_REGISTRY}`
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    cmd: 'qwen',
    pkg: '@qwen-code/qwen-code',
    versionArg: '--version',
    updateCmd: `npm install -g @qwen-code/qwen-code@latest --registry=${NPM_REGISTRY}`
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    cmd: 'gemini',
    pkg: '@google/gemini-cli',
    versionArg: '--version',
    updateCmd: `npm install -g @google/gemini-cli@latest --registry=${NPM_REGISTRY}`
  }
];

// 执行命令并返回输出字符串
// options:
//   - shell: 是否通过 shell 执行（默认 false）
//   - timeout: 超时毫秒（默认 CHECK_TIMEOUT）
//   - ignoreError: 非零退出码是否视为成功（用于容错读取版本）
//   - onData: 实时输出回调（用于更新时流式输出）
function execCommand(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    // Linux 下直接 spawn，不再需要原 Windows 版的 cmd.exe 分支
    const child = spawn(command, args, {
      env: process.env,
      shell: options.shell || false
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    // 超时保护：避免子进程卡住导致 Promise 永远不结束
    const timeoutMs = options.timeout || CHECK_TIMEOUT;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`命令执行超时（${timeoutMs / 1000}s）`));
    }, timeoutMs);

    child.stdout.on('data', (data) => {
      const text = data.toString();
      stdout += text;
      if (options.onData) options.onData(text);
    });

    child.stderr.on('data', (data) => {
      const text = data.toString();
      stderr += text;
      if (options.onData) options.onData(text);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // ENOENT（命令不存在）映射为标准退出码 127，便于上层判断
      if (err.code === 'ENOENT') err.exitCode = 127;
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 && !options.ignoreError) {
        const err = new Error(stderr || stdout || `exit code ${code}`);
        err.exitCode = code;
        reject(err);
      } else {
        resolve(stdout || stderr);
      }
    });
  });
}

// 从版本输出中提取纯语义化版本号
// 部分 CLI 会在版本号前后附带工具名等文字，如 "2.1.201 (Claude Code)" 或
// "codex-cli 0.142.5"，需要先提纯再比较，否则永远判定为不相等
function extractVersionNumber(text) {
  if (!text) return null;
  const match = text.match(/\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?/);
  return match ? match[0] : text.trim();
}

// 判断命令执行失败是否是"命令不存在"（未安装），而非真正的异常（超时、权限等）
// Linux 下匹配标准退出码 127 与 shell 的 "command not found" 文案
function isCommandNotFound(err) {
  if (!err) return false;
  if (err.exitCode === 127) return true;
  const msg = err.message || '';
  return /command not found|不存在该命令/i.test(msg);
}

// 检测单个工具的本地版本
// 返回 { installed, version, normalizedVersion, notFound?, error? }
async function checkLocalVersion(tool) {
  try {
    const output = await execCommand(tool.cmd, [tool.versionArg], { shell: true });
    // 取第一行作为版本输出，去掉首尾空白
    const version = output.split(/\r?\n/)[0].trim();
    return { installed: true, version, normalizedVersion: extractVersionNumber(version) };
  } catch (err) {
    return {
      installed: false,
      version: null,
      normalizedVersion: null,
      notFound: isCommandNotFound(err),
      error: err.message
    };
  }
}

// 检测单个 npm 包的最新版本
// 返回 { latest, error? }
async function checkLatestVersion(tool) {
  try {
    const output = await execCommand(
      'npm',
      ['view', tool.pkg, 'version', `--registry=${NPM_REGISTRY}`],
      { shell: true }
    );
    return { latest: output.trim() };
  } catch (err) {
    return { latest: null, error: err.message };
  }
}

// 检测单个工具（本地版本与远端版本并行查询）
// sendLog: 可选日志回调 (type, toolId, message) => void
async function checkTool(tool, sendLog) {
  if (sendLog) sendLog('info', tool.id, `正在检测 ${tool.name} ...`);
  const [local, remote] = await Promise.all([
    checkLocalVersion(tool),
    checkLatestVersion(tool)
  ]);
  const result = {
    ...tool,
    installed: local.installed,
    currentVersion: local.version,
    latestVersion: remote.latest,
    notFound: local.notFound,
    error: local.error || remote.error,
    // 需要更新 = 已安装 且 本地版本号存在 且 远端版本存在 且 两者不一致
    needsUpdate: !!(local.installed && local.normalizedVersion && remote.latest && local.normalizedVersion !== remote.latest)
  };
  if (sendLog) {
    sendLog('success', tool.id, `${tool.name}: ${local.installed ? local.version : '未安装'} -> ${remote.latest || '检测失败'}`);
  }
  return result;
}

// 执行单个工具更新
// sendLog: 可选日志回调，用于流式输出 npm 安装过程
// 返回 { success, code?, message? }
async function doUpdateTool(toolId, sendLog) {
  const tool = TOOLS.find(t => t.id === toolId);
  if (!tool) throw new Error('未知工具');

  if (sendLog) sendLog('start', tool.id, `开始更新 ${tool.name} ...`);

  // Linux 下用 sh -c 执行完整的更新命令
  const shellCmd = 'sh';
  const shellArgs = ['-c', tool.updateCmd];

  return new Promise((resolve, reject) => {
    const child = spawn(shellCmd, shellArgs, {
      env: { ...process.env, NPM_CONFIG_REGISTRY: NPM_REGISTRY }
    });

    // 实时输出 stdout 到日志
    child.stdout.on('data', (data) => {
      if (sendLog) sendLog('data', tool.id, data.toString());
    });

    // 实时输出 stderr 到日志（npm 的进度信息也走 stderr）
    child.stderr.on('data', (data) => {
      if (sendLog) sendLog('data', tool.id, data.toString());
    });

    child.on('error', (err) => {
      if (sendLog) sendLog('error', tool.id, `更新失败: ${err.message}`);
      reject(err);
    });

    child.on('close', (code) => {
      if (code === 0) {
        if (sendLog) sendLog('success', tool.id, `${tool.name} 更新完成`);
        resolve({ success: true });
      } else {
        const msg = `更新退出码: ${code}`;
        if (sendLog) sendLog('error', tool.id, msg);
        resolve({ success: false, code, message: msg });
      }
    });
  });
}

// 批量检测所有工具版本（并行）
async function checkAllTools(sendLog) {
  return Promise.all(TOOLS.map(t => checkTool(t, sendLog)));
}

// 批量更新多个工具（顺序执行，避免 npm 全局写冲突）
// 返回 [{ toolId, success, code?, message? }]
async function updateAllTools(toolIds, sendLog) {
  const results = [];
  for (const toolId of toolIds) {
    try {
      const result = await doUpdateTool(toolId, sendLog);
      results.push({ toolId, ...result });
    } catch (err) {
      results.push({ toolId, success: false, message: err.message });
    }
  }
  return results;
}

module.exports = {
  TOOLS,
  NPM_REGISTRY,
  CHECK_TIMEOUT,
  execCommand,
  extractVersionNumber,
  isCommandNotFound,
  checkLocalVersion,
  checkLatestVersion,
  checkTool,
  doUpdateTool,
  checkAllTools,
  updateAllTools
};
