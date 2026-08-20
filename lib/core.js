// lib/core.js
// 核心业务逻辑：工具配置、版本检测、更新执行
// 从原 Electron 版 main.js 抽取，去除所有 Electron 依赖，纯 Node.js 实现。
// 这一层不关心 UI，只对外暴露异步函数；调用方传入 sendLog 回调接收日志。

const { spawn, execFileSync } = require("child_process");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");

// =========================================================================
// PATH 补充：sudo 下 PATH 通常不包含真实用户的 ~/.local/bin 等目录，
// 导致通过脚本安装到用户目录的工具（如 Qoder CLI、agy）在版本检测时
// 被误报为「未安装」。这里在进程启动时将这些目录补入 PATH。
// =========================================================================
function ensurePath() {
    // 获取真实用户的 home（sudo 下通过 SUDO_USER 反查，见 getRealHome）
    const realHome = getRealHome();

    // 需要补入 PATH 的目录（脚本安装工具的常见目标路径）
    const extraDirs = [
        path.join(realHome, ".local", "bin"),   // Qoder CLI、agy 等的默认安装目录
        path.join(realHome, "bin"),              // 部分发行版的用户 bin
    ];

    const currentPath = process.env.PATH || "";
    const pathSet = new Set(currentPath.split(path.delimiter));
    const toAdd = extraDirs.filter((d) => !pathSet.has(d) && fs.existsSync(d));
    if (toAdd.length > 0) {
        process.env.PATH = [...toAdd, currentPath].join(path.delimiter);
    }
}

// 尽早执行 PATH 补充，确保后续所有 spawn / execSync 都能找到用户级工具
ensurePath();

// npm 官方源，作为默认镜像源；用户可通过 setRegistry() 切换为淘宝镜像源等
const NPM_REGISTRY = "https://registry.npmjs.org/";

// 可选镜像源列表（用于淘宝镜像源等网络受限场景）
const REGISTRIES = [
    { id: "npm", name: "npm 官方源", url: NPM_REGISTRY },
    { id: "npmmirror", name: "淘宝镜像源 (npmmirror)", url: "https://registry.npmmirror.com/" },
];

// 版本检测子进程超时时间（毫秒），避免子进程卡住导致 Promise 永远不结束
const CHECK_TIMEOUT = 30000;
// 更新/安装子进程超时时间（毫秒）：全局安装耗时远大于版本检测，但仍需上限，
// 避免 npm 挂起时任务永久卡住
const UPDATE_TIMEOUT = 10 * 60 * 1000;

// =========================================================================
// 配置持久化：镜像源选择、自定义工具列表
// 存放于运行用户（sudo 下为 root）的 ~/.config/ai-code-tool-updater/ 下
// =========================================================================
const CONFIG_DIR = path.join(os.homedir(), ".config", "ai-code-tool-updater");
const SETTINGS_PATH = path.join(CONFIG_DIR, "settings.json");
const CUSTOM_TOOLS_PATH = path.join(CONFIG_DIR, "custom-tools.json");

function ensureConfigDir() {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

function loadSettings() {
    try {
        return JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf-8"));
    } catch {
        return {};
    }
}

function saveSettings(settings) {
    ensureConfigDir();
    const merged = { ...loadSettings(), ...settings };
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(merged, null, 2), "utf-8");
}

// 当前镜像源 URL（默认 npm 官方源，从设置中恢复用户上次的选择）
function getCurrentRegistry() {
    return loadSettings().registry || NPM_REGISTRY;
}

// 切换并持久化镜像源
function setRegistry(url) {
    saveSettings({ registry: url });
    return getCurrentRegistry();
}

function loadCustomTools() {
    try {
        return JSON.parse(fs.readFileSync(CUSTOM_TOOLS_PATH, "utf-8"));
    } catch {
        return [];
    }
}

function saveCustomTools(tools) {
    ensureConfigDir();
    fs.writeFileSync(CUSTOM_TOOLS_PATH, JSON.stringify(tools, null, 2), "utf-8");
}

// 自定义工具字段校验规则
// pkg / cmd 会被拼进 `sh -c` 的更新命令，必须限定字符集，避免输入 `foo; rm -rf /` 之类
// 的内容被 shell 当作命令分隔符执行。
const NPM_PKG_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const CLI_CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VERSION_ARG_RE = /^-{1,2}[A-Za-z0-9][A-Za-z0-9-]*$/;

// 添加自定义工具（npm 包），返回新增的工具对象
// 字段非法或与已有工具重复时抛出 Error，由调用方捕获后提示用户
function addCustomTool({ name, cmd, pkg, versionArg }) {
    const finalVersionArg = versionArg || "--version";
    if (!name || !String(name).trim()) throw new Error("工具名称不能为空");
    if (!NPM_PKG_RE.test(String(pkg || ""))) {
        throw new Error(`npm 包名不合法: ${pkg}（只允许小写字母、数字、- . _ ~ 与 @scope/ 前缀）`);
    }
    if (!CLI_CMD_RE.test(String(cmd || ""))) {
        throw new Error(`CLI 命令名不合法: ${cmd}（只允许字母、数字与 . _ -）`);
    }
    if (!VERSION_ARG_RE.test(finalVersionArg)) {
        throw new Error(`版本参数不合法: ${finalVersionArg}（形如 --version 或 -v）`);
    }

    // 与内置及已有自定义工具查重，避免列表里出现两行同名/同包的条目
    const existing = getAllTools();
    if (existing.some((t) => t.cmd === cmd)) throw new Error(`命令 ${cmd} 已存在于工具列表中`);
    if (existing.some((t) => t.pkg === pkg)) throw new Error(`npm 包 ${pkg} 已存在于工具列表中`);

    const custom = loadCustomTools();
    const tool = {
        id: "custom_" + Date.now(),
        name: String(name).trim(),
        cmd,
        pkg,
        versionArg: finalVersionArg,
    };
    custom.push(tool);
    saveCustomTools(custom);
    return tool;
}

// 移除指定 ID 的自定义工具
function removeCustomTool(toolId) {
    const custom = loadCustomTools();
    const removed = custom.find((t) => t.id === toolId);
    saveCustomTools(custom.filter((t) => t.id !== toolId));
    return removed || null;
}

// agy（Google Antigravity CLI）的 manifest 基础 URL
// 该工具不是 npm 包，而是通过官方脚本分发的原生二进制；
// 最新版本需要查询平台对应的 manifest JSON（含 version / url / sha512 三个字段）。
const AGY_MANIFEST_BASE =
    "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
// agy 官方安装脚本（同时用于首次安装和强制更新）
const AGY_INSTALL_SCRIPT = "https://antigravity.google/cli/install.sh";

// AtomCode（AtomGit 出品的 AI 编程 CLI）同样是非 npm 包，通过官方脚本分发原生二进制。
// 安装脚本自身会覆盖已存在的二进制，因此更新命令无需像 agy 那样先手动删除旧文件。
const ATOMCODE_INSTALL_SCRIPT =
    "https://raw.atomgit.com/atomgit_atomcode/atomcode/raw/main/scripts/install.sh";
// AtomGit Releases API：返回 JSON 中的 tag_name 字段即最新版本号（如 "v4.25.9"）
const ATOMCODE_RELEASE_API =
    "https://api.atomgit.com/api/v5/repos/atomgit_atomcode/atomcode/releases/latest";

// Qoder CLI CN（Qoder 出品的 AI 编程 CLI），非 npm 包，通过官方脚本分发原生二进制。
// manifest JSON 结构与 agy 不同：版本号在 "latest" 字段而非 "version" 字段。
// 安装脚本会自动检测平台并下载对应二进制，覆盖安装无需先删除旧文件。
const QODER_MANIFEST_URL =
    "https://static.qoder.com.cn/qoder-cli-cn/channels/manifest.json";
const QODER_INSTALL_SCRIPT = "https://qoder.com.cn/install";

// 工具配置：显示名称、可执行命令、npm 包名、版本参数、更新命令
// 字段说明：
//   - type: 'npm'（默认，走 npm view / npm install -g）| 'script'（非 npm 包，自定义 manifest 查询 + 安装脚本）
//   - pkg: npm 包名（仅 type='npm' 时使用）
//   - updateCmd: 实际执行的更新命令（sh -c <updateCmd>）。npm 类型工具不在此写死，
//     由 getAllTools() 根据当前镜像源动态生成，便于切换镜像源后立即生效。
//   - manifestBase: manifest JSON 基础 URL（仅 type='script' 时使用）
const TOOLS = [
    {
        id: "kimi",
        name: "Kimi Code",
        cmd: "kimi",
        pkg: "@moonshot-ai/kimi-code",
        versionArg: "--version",
    },
    {
        id: "claude",
        name: "Claude Code",
        cmd: "claude",
        pkg: "@anthropic-ai/claude-code",
        versionArg: "--version",
    },
    {
        id: "codex",
        name: "OpenAI Codex",
        cmd: "codex",
        pkg: "@openai/codex",
        versionArg: "--version",
    },
    {
        id: "opencode",
        name: "OpenCode",
        cmd: "opencode",
        pkg: "opencode-ai",
        versionArg: "--version",
    },
    {
        id: "codebuddy",
        name: "CodeBuddy",
        cmd: "codebuddy",
        pkg: "@tencent-ai/codebuddy-code",
        versionArg: "--version",
    },
    {
        id: "qwen",
        name: "Qwen Code",
        cmd: "qwen",
        pkg: "@qwen-code/qwen-code",
        versionArg: "--version",
    },
    {
        id: "gemini",
        name: "Gemini CLI",
        cmd: "gemini",
        pkg: "@google/gemini-cli",
        versionArg: "--version",
    },
    {
        // xAI 官方 Grok CLI，npm 包（wrapper + 平台二进制），命令名为 grok
        id: "grok",
        name: "Grok CLI",
        cmd: "grok",
        pkg: "@xai-official/grok",
        versionArg: "--version",
    },
    {
        // 华为 DevEco CLI（HarmonyOS 应用开发命令行工具），命令名为 devecocli
        id: "devecocli",
        name: "DevEco CLI",
        cmd: "devecocli",
        pkg: "@deveco/deveco-cli",
        versionArg: "--version",
    },
    {
        // Google Antigravity CLI，非 npm 包：
        // - 本地版本：执行 agy --version
        // - 最新版本：查询 manifest JSON 的 version 字段
        // - 更新：重新执行官方安装脚本（agy 自身也支持后台自更新，这里提供手动触发入口）
        id: "agy",
        name: "Antigravity CLI",
        cmd: "agy",
        versionArg: "--version",
        type: "script",
        manifestBase: AGY_MANIFEST_BASE,
        // 官方安装脚本发现目标目录下 agy 已存在时会直接打印提示后 exit 0，
        // 不会下载新版本覆盖安装（见脚本 "already installed" 分支），
        // 所以这里必须先删掉旧二进制，脚本才会真正走一遍全新安装流程完成更新。
        // 统一安装到 /usr/local/bin，与其余工具（claude/codex/qwen 等 npm 全局包）保持一致，
        // 通过 -d 参数覆盖脚本默认的 $HOME/.local/bin。
        updateCmd: `rm -f "/usr/local/bin/agy" && curl -fsSL ${AGY_INSTALL_SCRIPT} | bash -s -- -d /usr/local/bin`,
    },
    {
        // AtomCode，非 npm 包：
        // - 本地版本：执行 atomcode --version
        // - 最新版本：查询 AtomGit Releases API 的 tag_name 字段
        // - 更新：重新执行官方安装脚本（脚本本身会覆盖旧二进制，无需先删除）
        id: "atomcode",
        name: "AtomCode",
        cmd: "atomcode",
        versionArg: "--version",
        type: "release",
        releaseApi: ATOMCODE_RELEASE_API,
        updateCmd: `curl -fsSL ${ATOMCODE_INSTALL_SCRIPT} | sh`,
    },
    {
        // Qoder CLI CN，非 npm 包：
        // - 本地版本：执行 qoderclicn --version
        // - 最新版本：查询 manifest JSON 的 latest 字段（注意不是 version 字段）
        // - 更新：重新执行官方安装脚本（脚本会自动检测平台并覆盖安装）
        id: "qoder",
        name: "Qoder CLI",
        cmd: "qoderclicn",
        versionArg: "--version",
        type: "script",
        manifestUrl: QODER_MANIFEST_URL,
        manifestVersionKey: "latest",
        updateCmd: `curl -fsSL ${QODER_INSTALL_SCRIPT} | bash`,
    },
];

// 获取所有工具（内置 + 用户自定义），并根据当前镜像源动态生成 npm 类型工具的 updateCmd。
// 同一条 updateCmd 既用于首次安装也用于更新（npm install -g 对两种场景都适用）。
function getAllTools() {
    const registry = getCurrentRegistry();
    const custom = loadCustomTools().map((t) => ({ ...t, isCustom: true }));
    const builtin = TOOLS.map((t) => ({ ...t, isCustom: false }));
    return [...builtin, ...custom].map((t) => {
        if (t.type === "script" || t.type === "release") return t; // agy/atomcode 等非 npm 工具，updateCmd 固定
        return { ...t, updateCmd: `npm install -g ${t.pkg}@latest --registry=${registry}` };
    });
}

// 执行命令并返回输出字符串
// options:
//   - shell: 是否通过 shell 执行（默认 false）
//   - timeout: 超时毫秒（默认 CHECK_TIMEOUT）
//   - ignoreError: 非零退出码是否视为成功（用于容错读取版本）
//   - onData: 实时输出回调（用于更新时流式输出）
//   - env: 子进程环境变量（默认 process.env）
function execCommand(command, args = [], options = {}) {
    return new Promise((resolve, reject) => {
        // Linux 下直接 spawn，不再需要原 Windows 版的 cmd.exe 分支
        const child = spawn(command, args, {
            env: options.env || process.env,
            shell: options.shell || false,
        });

        let stdout = "";
        let stderr = "";
        let settled = false;

        // 超时保护：避免子进程卡住导致 Promise 永远不结束
        const timeoutMs = options.timeout || CHECK_TIMEOUT;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            child.kill();
            reject(new Error(`命令执行超时（${timeoutMs / 1000}s）`));
        }, timeoutMs);

        child.stdout.on("data", (data) => {
            const text = data.toString();
            stdout += text;
            if (options.onData) options.onData(text);
        });

        child.stderr.on("data", (data) => {
            const text = data.toString();
            stderr += text;
            if (options.onData) options.onData(text);
        });

        child.on("error", (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            // 映射为 shell 的标准退出码，便于上层统一判断：
            //   ENOENT（命令不存在）-> 127
            //   EACCES（文件存在但不可执行 / 被安全策略拦截）-> 126
            if (err.code === "ENOENT") err.exitCode = 127;
            else if (err.code === "EACCES") err.exitCode = 126;
            reject(err);
        });

        child.on("close", (code) => {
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

// 比较两个语义化版本号：a < b 返回 -1，相等返回 0，a > b 返回 1
// 无法解析成 x.y.z 形式时返回 null，由调用方回退到"字符串不等即视为可更新"的旧逻辑。
// 需要真正的大小比较而非简单的不等判断：镜像源同步滞后时（例如淘宝源上的
// @xai-official/grok 仍停留在旧版），本地版本可能比"最新版本"更新，
// 此时若判定为可更新，一键更新实际执行的是降级安装。
function compareVersions(a, b) {
    const parse = (v) => {
        const m = String(v || "")
            .trim()
            .replace(/^v/i, "")
            .match(/^(\d+)\.(\d+)\.(\d+)(?:[-.]([0-9A-Za-z.-]+))?$/);
        return m ? { nums: [+m[1], +m[2], +m[3]], pre: m[4] || "" } : null;
    };
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) return null;
    for (let i = 0; i < 3; i++) {
        if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
    }
    // 主版本号相同时按 semver 规则：带预发布标识的版本小于同号正式版
    if (pa.pre === pb.pre) return 0;
    if (!pa.pre) return 1;
    if (!pb.pre) return -1;
    return pa.pre < pb.pre ? -1 : 1;
}

// 判断命令执行失败是否属于"本机没有这个可用命令"（按未安装处理），
// 而非真正的异常（超时、命令自身报错等）。
// 覆盖三种情况：
//   - 退出码 127 / ENOENT：命令不存在
//   - 退出码 126 / EACCES：PATH 下有同名文件但不可执行（残留的坏软链、权限被改）
//   - shell 的 "command not found" 文案（仍走 shell 执行的场景）
function isCommandNotFound(err) {
    if (!err) return false;
    if (err.exitCode === 127 || err.exitCode === 126) return true;
    if (err.code === "ENOENT" || err.code === "EACCES") return true;
    const msg = err.message || "";
    return /command not found|not found|permission denied|不存在该命令/i.test(msg);
}

// 检测单个工具的本地版本
// 返回 { installed, version, normalizedVersion, notFound?, error? }
async function checkLocalVersion(tool) {
    try {
        // 不走 shell：spawn 自身会按 PATH 查找可执行文件，省去一层 sh，
        // 同时避免 Node 的 DEP0190 警告与参数被 shell 二次解析的风险。
        const output = await execCommand(tool.cmd, [tool.versionArg]);
        // 取第一行作为版本输出，去掉首尾空白
        const version = output.split(/\r?\n/)[0].trim();
        return { installed: true, version, normalizedVersion: extractVersionNumber(version) };
    } catch (err) {
        return {
            installed: false,
            version: null,
            normalizedVersion: null,
            notFound: isCommandNotFound(err),
            error: err.message,
        };
    }
}

// 检测单个工具的最新版本
// - type='script' 的工具（如 agy）：查询官方 manifest JSON 的 version 字段
// - 其他工具（npm 包）：执行 npm view <pkg> version
// 返回 { latest, error? }
async function checkLatestVersion(tool) {
    // 非 npm 包：通过 HTTP 拉取 manifest JSON 解析版本字段
    // - manifestBase: 需要拼接平台字符串的基础 URL（如 agy）
    // - manifestUrl: 直接的 manifest URL，无需拼接平台（如 qoder）
    // - manifestVersionKey: manifest 中版本号的 JSON 键名，默认 "version"（qoder 使用 "latest"）
    if (tool.type === "script" && (tool.manifestBase || tool.manifestUrl)) {
        try {
            const url = tool.manifestUrl
                ? tool.manifestUrl
                : `${tool.manifestBase}/${getAgyPlatformString()}.json`;
            const text = await httpGet(url, CHECK_TIMEOUT);
            const versionKey = tool.manifestVersionKey || "version";
            const parsed = parseManifestJSON(text, versionKey);
            if (!parsed.version) throw new Error(`manifest 缺少 ${versionKey} 字段`);
            return { latest: parsed.version.trim() };
        } catch (err) {
            return { latest: null, error: err.message };
        }
    }
    // 非 npm 包（如 atomcode）：查询 Releases API，取 tag_name 字段（如 "v4.25.9"）
    if (tool.type === "release" && tool.releaseApi) {
        try {
            const text = await httpGet(tool.releaseApi, CHECK_TIMEOUT);
            const match = text.match(/"tag_name"\s*:\s*"([^"]*)"/);
            if (!match) throw new Error("releases 接口缺少 tag_name 字段");
            return { latest: extractVersionNumber(match[1]) };
        } catch (err) {
            return { latest: null, error: err.message };
        }
    }
    // npm 包：执行 npm view <pkg> version（使用当前选择的镜像源）
    try {
        const output = await execCommand("npm", [
            "view",
            tool.pkg,
            "version",
            `--registry=${getCurrentRegistry()}`,
        ]);
        return { latest: output.trim() };
    } catch (err) {
        return { latest: null, error: err.message };
    }
}

// 检测当前运行平台的 manifest 标识字符串（与 agy 官方安装脚本逻辑一致）
// 格式：{os}_{arch}[_musl]，如 linux_amd64 / darwin_arm64 / linux_amd64_musl
function getAgyPlatformString() {
    const platform = process.platform; // 'linux' | 'darwin' | 'win32'
    const arch = process.arch; // 'x64' | 'arm64'
    // 归一化 OS
    const os = platform === "darwin" ? "darwin" : "linux";
    // 归一化架构（x64 -> amd64，arm64 -> arm64）
    const cpu = arch === "x64" ? "amd64" : "arm64";
    // Linux 下检测 musl libc（通过 ld_flat 或文件特征），简化处理：
    // 这里不深入检测 musl，直接返回 glibc 变体，覆盖绝大多数 Linux 发行版。
    // 真正的 musl 用户（如 Alpine）可手动调整。
    return `${os}_${cpu}`;
}

// HTTP GET 封装（基于 Node 内置 https 模块，避免引入额外依赖）
// 返回响应体字符串；超时或非 2xx 状态码时 reject。
function httpGet(url, timeoutMs, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, (res) => {
            // 跟随 3xx 重定向
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) {
                    reject(new Error("重定向次数过多"));
                    return;
                }
                // Location 可能是相对路径，需基于当前 URL 解析
                const nextUrl = new URL(res.headers.location, url).toString();
                httpGet(nextUrl, timeoutMs, redirectsLeft - 1).then(resolve, reject);
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
                body += chunk;
            });
            res.on("end", () => resolve(body));
            res.on("error", reject);
        });
        req.on("error", reject);
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`HTTP 请求超时（${timeoutMs / 1000}s）`));
        });
    });
}

// manifest JSON 解析，提取 version（键名可配）/ url / sha512 字段
// 优先 JSON.parse；仅在响应体不是合法 JSON 时回退到正则提取字符串字段。
// versionKey: 版本号对应的 JSON 键名，默认 "version"；Qoder 的 manifest 使用 "latest"
function parseManifestJSON(text, versionKey) {
    const finalKey = versionKey || "version";
    try {
        const obj = JSON.parse(text);
        const str = (v) => (typeof v === "string" ? v : "");
        return { version: str(obj[finalKey]), url: str(obj.url), sha512: str(obj.sha512) };
    } catch {
        const get = (key) => {
            const m = text.match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`));
            return m ? m[1] : "";
        };
        return { version: get(finalKey), url: get("url"), sha512: get("sha512") };
    }
}

// 检测单个工具（本地版本与远端版本并行查询）
// sendLog: 可选日志回调 (type, toolId, message) => void
async function checkTool(tool, sendLog) {
    if (sendLog) sendLog("info", tool.id, `正在检测 ${tool.name} ...`);
    const [local, remote] = await Promise.all([checkLocalVersion(tool), checkLatestVersion(tool)]);
    // 两端版本都拿到了才有比较的意义
    const comparable = !!(local.installed && local.normalizedVersion && remote.latest);
    const cmp = comparable ? compareVersions(local.normalizedVersion, remote.latest) : null;
    const result = {
        ...tool,
        installed: local.installed,
        currentVersion: local.version,
        latestVersion: remote.latest,
        notFound: local.notFound,
        error: local.error || remote.error,
        // 需要更新 = 本地版本严格小于远端版本；版本号无法解析时退回"不相等即可更新"
        needsUpdate:
            cmp === null
                ? comparable && local.normalizedVersion !== remote.latest
                : cmp < 0,
        // 本地比远端新（常见于镜像源同步滞后），此时不应提示更新，否则会降级
        localNewer: cmp !== null && cmp > 0,
    };
    if (sendLog) {
        sendLog(
            "success",
            tool.id,
            `${tool.name}: ${local.installed ? local.version : "未安装"} -> ${remote.latest || "检测失败"}`,
        );
    }
    return result;
}

// 执行单个工具更新
// sendLog: 可选日志回调，用于流式输出 npm 安装过程
// 返回 { success, code?, message? }
async function doUpdateTool(toolId, sendLog) {
    const tool = getAllTools().find((t) => t.id === toolId);
    if (!tool) throw new Error("未知工具");

    if (sendLog) sendLog("start", tool.id, `开始更新 ${tool.name} ...`);

    try {
        // shell 模式下 command 整体交给 sh -c 执行；复用 execCommand 以获得
        // 超时保护与 settled 守卫（spawn 失败时不会双触发 error/close）
        await execCommand(tool.updateCmd, [], {
            shell: true,
            timeout: UPDATE_TIMEOUT,
            env: { ...process.env, NPM_CONFIG_REGISTRY: getCurrentRegistry() },
            onData: (text) => {
                if (sendLog) sendLog("data", tool.id, text);
            },
        });
    } catch (err) {
        const msg =
            err.exitCode != null ? `更新退出码: ${err.exitCode}` : `更新失败: ${err.message}`;
        if (sendLog) sendLog("error", tool.id, msg);
        return { success: false, code: err.exitCode, message: msg };
    }

    if (sendLog) sendLog("success", tool.id, `${tool.name} 更新完成`);
    return { success: true };
}

// 批量检测所有工具版本（并行），包含内置与自定义工具
async function checkAllTools(sendLog) {
    return Promise.all(getAllTools().map((t) => checkTool(t, sendLog)));
}

// 批量更新多个工具（顺序执行，避免 npm 全局写冲突）
// 同一命令对"未安装"和"需要更新"两种情况都适用，因此本函数同时承担一键安装与一键更新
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

// =========================================================================
// 环境健康检测：Node.js / npm 版本、发行版信息
// =========================================================================
async function checkEnvironment() {
    const result = { node: null, npm: null, os: null, errors: [] };

    try {
        result.node = (await execCommand("node", ["-v"], { timeout: 10000 })).trim();
    } catch {
        result.errors.push("未检测到 Node.js，请先安装 Node.js (https://nodejs.org)");
    }

    try {
        result.npm = (await execCommand("npm", ["-v"], { timeout: 10000 })).trim();
    } catch {
        result.errors.push("未检测到 npm，请检查 Node.js 安装是否完整");
    }

    // 优先读取 /etc/os-release 获取发行版名称，失败则回退到内核版本
    try {
        const releaseText = fs.readFileSync("/etc/os-release", "utf-8");
        const match = releaseText.match(/^PRETTY_NAME="?([^"\n]*)"?/m);
        result.os = match ? match[1] : `${os.type()} ${os.release()}`;
    } catch {
        result.os = `${os.type()} ${os.release()}`;
    }

    // 检查 Node 版本是否过低（要求 >= 18）
    if (result.node) {
        const match = result.node.match(/v?(\d+)/);
        if (match && parseInt(match[1], 10) < 18) {
            result.errors.push(`Node.js 版本过低 (${result.node})，建议升级到 v18 或更高版本`);
        }
    }

    return result;
}

// =========================================================================
// agyyolo 一键配置：将 `agyyolo` shell 函数（等价于 agy --dangerously-skip-permissions）
// 写入 ~/.bashrc 与 ~/.zshrc，幂等（已存在则跳过）
// =========================================================================
const AGYYOLO_FUNCTION_BODY = "agyyolo() {\n    agy --dangerously-skip-permissions\n}\n";

function getRealUser() {
    return process.env.SUDO_USER || null;
}

// sudo 下 os.homedir() 返回 /root，会导致配置被写入 root 的 shell profile，
// 真实用户登录后根本用不到。这里通过 SUDO_USER 反查 /etc/passwd 还原真实 home。
function getRealHome() {
    const sudoUser = getRealUser();
    if (sudoUser) {
        try {
            // 数组参数不经过 shell 解析，防止伪造的 SUDO_USER 注入命令
            const info = execFileSync("getent", ["passwd", sudoUser], { encoding: "utf-8" }).trim();
            // getent passwd 输出格式: name:x:uid:gid:gecos:home:shell
            const fields = info.split(":");
            if (fields.length >= 6 && fields[5]) return fields[5];
        } catch {
            // 反查失败时回退到默认 home，保证流程不中断
        }
    }
    return os.homedir();
}

function getShellProfiles() {
    const home = getRealHome();
    return [path.join(home, ".bashrc"), path.join(home, ".zshrc")];
}

function ensureProfileFile(profilePath) {
    const dir = path.dirname(profilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const created = !fs.existsSync(profilePath);
    if (created) fs.writeFileSync(profilePath, "", "utf-8");
    return created;
}

// sudo 下新建文件 owner 会变成 root，真实用户后续无法编辑自己的 profile，
// 写入后用 chown 把 owner 归还真实用户。
function chownToRealUser(filePath) {
    const sudoUser = getRealUser();
    if (!sudoUser || typeof process.getuid !== "function" || process.getuid() !== 0) return;
    try {
        execFileSync("chown", [`${sudoUser}:${sudoUser}`, filePath], { stdio: "ignore" });
    } catch {
        // chown 失败不影响主流程，仅提示
    }
}

function installAgyyoloToProfile(profilePath) {
    const created = ensureProfileFile(profilePath);
    const content = fs.readFileSync(profilePath, "utf-8");
    if (/function\s+agyyolo\b|agyyolo\s*\(\)/.test(content)) {
        if (created) chownToRealUser(profilePath);
        return { ok: true, reason: "已存在，跳过" };
    }
    const ending = content && !content.endsWith("\n") ? "\n\n" : "\n";
    fs.writeFileSync(profilePath, content + ending + AGYYOLO_FUNCTION_BODY, "utf-8");
    chownToRealUser(profilePath);
    return { ok: true, reason: created ? "已创建并写入" : "已写入" };
}

// 一键将 agyyolo 配置到所有 shell profile；先确认 agy 命令可用，再逐个写入
async function installAgyyolo() {
    try {
        await execCommand("agy", ["--version"], { timeout: 10000 });
    } catch {
        return {
            success: false,
            agyFound: false,
            results: [],
            message: "未检测到 agy 命令，请先安装 Antigravity CLI 后再执行配置。",
        };
    }

    const results = [];
    for (const profilePath of getShellProfiles()) {
        try {
            results.push({ profile: profilePath, ...installAgyyoloToProfile(profilePath) });
        } catch (err) {
            results.push({ profile: profilePath, ok: false, reason: err.message });
        }
    }
    return { success: true, agyFound: true, results };
}

module.exports = {
    TOOLS,
    REGISTRIES,
    NPM_REGISTRY,
    CHECK_TIMEOUT,
    execCommand,
    extractVersionNumber,
    compareVersions,
    isCommandNotFound,
    checkLocalVersion,
    checkLatestVersion,
    checkTool,
    doUpdateTool,
    checkAllTools,
    updateAllTools,
    getAllTools,
    getCurrentRegistry,
    setRegistry,
    loadCustomTools,
    addCustomTool,
    removeCustomTool,
    checkEnvironment,
    installAgyyolo,
};
