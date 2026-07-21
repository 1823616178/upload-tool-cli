#!/usr/bin/env node
// tui.js —— TUI 主入口
// 基于 blessed 的终端 UI，用于检测和更新 AI 编码 CLI 工具
// (Kimi / Claude / Codex / OpenCode / CodeBuddy / Qwen / Gemini)。
//
// 运行方式（需要 root 权限，全局 npm 安装依赖）：
//   sudo node tui.js
//   或：sudo npm start
//
// 按键说明：
//   r       检测所有工具版本
//   ↑ / ↓   在工具列表中上下选择
//   u       更新/安装当前选中的工具（未安装则安装，可更新则更新）
//   a       一键更新所有可更新的工具
//   i       一键安装所有未安装的工具
//   n       添加自定义工具（npm 包）
//   x       移除当前选中的自定义工具
//   m       切换 npm 镜像源
//   y       一键配置 agyyolo（写入 ~/.bashrc、~/.zshrc）
//   e       导出日志到文件
//   c       清空日志
//   q       退出程序

const blessed = require('blessed');
const fs = require('fs');
const path = require('path');
const core = require('./lib/core');

// =========================================================================
// 提权检查
// Unix：全局 npm install -g 需要 root 权限，检查 getuid。
// Windows：function 不存在，需要以管理员身份运行 PowerShell/终端。
// =========================================================================
if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
  console.error('\n  \x1b[31m错误：请使用 sudo 启动本程序\x1b[0m\n');
  console.error('    sudo node tui.js');
  console.error('  或：');
  console.error('    sudo npm start\n');
  console.error('  原因：全局安装 npm 包需要 root 权限。\n');
  process.exit(1);
}
if (process.platform === 'win32') {
  // Windows 下简单提示（真正的 Administrator 检测需要 child_process 调用 net session）
  console.log('  提示：Windows 下请以管理员身份运行本程序（PowerShell/终端 右键 → 以管理员身份运行）。\n');
}

// =========================================================================
// 运行时状态
// =========================================================================
let toolsData = [];          // 检测结果数组，与 core.getAllTools() 同序
let isChecking = false;       // 是否正在批量检测（防止重入）
let isUpdating = false;       // 是否正在更新（防止重入）
let selectedIndex = 0;        // 当前在表格中选中的工具索引（基于 toolsData）
let modalOpen = false;        // 是否有弹窗（镜像源选择/添加工具）打开，打开时屏蔽全局快捷键
let envInfo = { node: null, npm: null, os: null, errors: [] }; // 环境检测结果
const logLines = [];          // 纯文本日志行（用于导出，不含 blessed 颜色标签）

// =========================================================================
// 创建屏幕
// =========================================================================
const screen = blessed.screen({
  smartCSR: true,
  title: 'AI Code Tool Updater (TUI)',
  fullUnicode: true,          // 支持中文宽字符
  autoPadding: true
});

// 按键绑定：q / Ctrl-C 退出
screen.key(['q', 'C-c'], () => process.exit(0));

// =========================================================================
// 头部信息栏
// =========================================================================
const header = blessed.box({
  parent: screen,
  top: 0,
  left: 0,
  right: 0,
  height: 4,
  border: { type: 'line' },
  style: { border: { fg: 'cyan' }, fg: 'white' },
  tags: true,
  content: ' {bold}AI Code Tool Updater{/}  |  检测并更新 Kimi / Claude / Codex / CodeBuddy 等 AI CLI 工具  |  {green-fg}[ROOT]{/}'
});

// =========================================================================
// 工具列表表格（上半区）
// 列：序号 / 名称 / 状态 / 当前版本 / 最新版本
// =========================================================================
const table = blessed.listtable({
  parent: screen,
  top: 4,
  left: 0,
  right: 0,
  bottom: '50%',              // 表格占上半区（日志在下半区）
  border: { type: 'line' },
  style: {
    border: { fg: 'cyan' },
    header: { fg: 'black', bg: 'white', bold: true },
    cell: { fg: 'white', selected: { bg: 'blue', fg: 'white' } }
  },
  label: ' 工具列表 ',
  keys: true,
  mouse: true,
  align: 'left',
  tags: true,
  width: '100%',
  pad: 1,
  // 初始占位
  data: [
    ['#', '名称', '状态', '当前版本', '最新版本'],
    ['-', '加载中...', '', '', '']
  ]
});

// =========================================================================
// 实时日志面板（下半区）
// =========================================================================
const log = blessed.log({
  parent: screen,
  top: '50%',
  left: 0,
  right: 0,
  bottom: 2,
  border: { type: 'line' },
  style: { border: { fg: 'cyan' }, fg: 'white' },
  label: ' 实时日志 ',
  keys: true,
  mouse: true,
  scrollable: true,
  scrollbar: { ch: ' ', track: { bg: 'gray' }, style: { bg: 'white' } },
  tags: true
});

// =========================================================================
// 底部按键提示栏
// =========================================================================
const footer = blessed.box({
  parent: screen,
  bottom: 0,
  left: 0,
  right: 0,
  height: 2,
  tags: true,
  content:
    ' [r] 检测  [↑↓] 选择  [u] 更新/安装选中  [a] 全部更新  [i] 全部安装  [q] 退出\n' +
    ' [n] 添加工具  [x] 移除自定义  [m] 切换镜像源  [y] 配置agyyolo  [e] 导出日志  [c] 清空日志',
  style: { fg: 'gray', bg: 'black' }
});

// =========================================================================
// 弹窗组件：镜像源选择列表 / 单行文本输入框
// 复用同一批组件，用完即隐藏，避免频繁创建销毁
// =========================================================================
const registryList = blessed.list({
  parent: screen,
  hidden: true,
  top: 'center',
  left: 'center',
  width: '50%',
  height: core.REGISTRIES.length + 2,
  border: { type: 'line' },
  label: ' 选择镜像源（Esc 取消）',
  tags: true,
  keys: true,
  vi: true,
  mouse: true,
  style: { border: { fg: 'yellow' }, selected: { bg: 'blue', fg: 'white' } }
});
registryList.key(['escape'], () => { closeRegistryList(); });

const promptBox = blessed.prompt({
  parent: screen,
  border: { type: 'line' },
  height: 'shrink',
  width: '60%',
  top: 'center',
  left: 'center',
  label: ' 输入 ',
  tags: true,
  keys: true,
  vi: true,
  style: { border: { fg: 'yellow' } }
});

// =========================================================================
// 日志输出
// 将 core 模块的 (type, toolId, message) 日志事件转换为带颜色的终端行。
// =========================================================================
// 日志类型 -> 颜色 映射
const LOG_COLOR = {
  info: 'cyan',
  success: 'green',
  error: 'red',
  start: 'yellow',
  data: 'gray'
};

// blessed 用 {} 包裹标签，用户输出中的 { } 需先转义避免误判
function escapeTags(s) {
  return String(s).replace(/[{}]/g, '');
}

// 根据 toolId 查找显示名（system 显示为 SYSTEM），优先在当前已检测的 toolsData 中查找
// 以便自定义工具也能正确显示名称，找不到再退回 core.getAllTools()
function getToolName(toolId) {
  if (toolId === 'system') return 'SYSTEM';
  const cached = toolsData.find(x => x.id === toolId);
  if (cached) return cached.name;
  const t = core.getAllTools().find(x => x.id === toolId);
  return t ? t.name : toolId.toUpperCase();
}

// 日志回调：供 core 模块调用
function sendLog(type, toolId, message) {
  if (!message || String(message).trim() === '') return;
  const time = new Date().toLocaleTimeString();
  const color = LOG_COLOR[type] || 'white';
  const toolName = getToolName(toolId);

  // 多行消息拆分，每行单独输出
  const lines = String(message).split(/\r?\n/).filter(l => l.trim() !== '');
  for (const line of lines) {
    logLines.push(`[${time}] ${toolName} ${line}`);
    log.log(`{gray-fg}[${escapeTags(time)}]{/} {${color}-fg}${escapeTags(toolName)}{/} ${escapeTags(line)}`);
  }
  screen.render();
}

// =========================================================================
// 工具列表渲染
// 根据 toolsData 重建表格内容，并保持当前选中项。
// =========================================================================
// 根据工具状态返回 { text, color }，用于在表格中显示彩色状态徽章
function getStatusBadge(tool) {
  if (tool.notFound) return { text: '未安装', color: 'gray' };
  if (tool.error && !tool.installed) return { text: '检测失败', color: 'red' };
  if (tool.needsUpdate) return { text: '可更新', color: 'yellow' };
  if (tool.installed && tool.latestVersion) return { text: '最新', color: 'green' };
  if (tool.installed) return { text: '远端失败', color: 'red' };
  return { text: '未知', color: 'white' };
}

function renderTools() {
  const rows = [['#', '名称', '状态', '当前版本', '最新版本']];
  for (let i = 0; i < toolsData.length; i++) {
    const t = toolsData[i];
    const badge = getStatusBadge(t);
    const name = t.isCustom ? `${escapeTags(t.name)} {yellow-fg}[自定义]{/}` : escapeTags(t.name);
    rows.push([
      String(i + 1),
      name,
      `{${badge.color}-fg}${badge.text}{/}`,
      escapeTags(t.currentVersion || '-'),
      escapeTags(t.latestVersion || '-')
    ]);
  }
  table.setData(rows);

  // 保持选中索引在合法范围
  if (selectedIndex >= toolsData.length) selectedIndex = toolsData.length - 1;
  if (selectedIndex < 0) selectedIndex = 0;
  // listtable 的行号包含表头，所以选中行 = selectedIndex + 1
  if (toolsData.length > 0) table.select(selectedIndex + 1);
  screen.render();
}

// =========================================================================
// 业务操作
// =========================================================================

// 检测所有工具版本
async function checkVersions() {
  if (isChecking) return;
  isChecking = true;
  clearLog();
  sendLog('info', 'system', '开始检测所有工具版本...');

  try {
    toolsData = await core.checkAllTools(sendLog);
    renderTools();
    sendLog('success', 'system', '版本检测完成');
  } catch (err) {
    sendLog('error', 'system', `检测失败: ${err.message}`);
  } finally {
    isChecking = false;
  }
}

// 更新/安装当前选中的工具
// 同一条 updateCmd 对"未安装"和"需要更新"两种情况都适用（npm install -g 兼具两种语义），
// 所以这里不区分安装与更新，只在已是最新版本时跳过。
async function updateSelected() {
  if (isUpdating) return;
  if (selectedIndex < 0 || selectedIndex >= toolsData.length) {
    sendLog('error', 'system', '请先选择一个工具');
    return;
  }
  const tool = toolsData[selectedIndex];
  if (tool.installed && !tool.needsUpdate) {
    sendLog('info', 'system', `${tool.name} 已是最新版本`);
    return;
  }

  isUpdating = true;
  try {
    const result = await core.doUpdateTool(tool.id, sendLog);
    if (!result.success) {
      sendLog('error', tool.id, result.message || '操作失败');
    }
    // 操作完成后重新检测该工具版本
    await refreshSingleTool(tool.id);
  } catch (err) {
    sendLog('error', tool.id, `操作异常: ${err.message}`);
  } finally {
    isUpdating = false;
  }
}

// 一键更新所有可更新的工具
async function updateAll() {
  if (isUpdating) return;
  const ids = toolsData.filter(t => t.needsUpdate).map(t => t.id);
  if (ids.length === 0) {
    sendLog('info', 'system', '没有需要更新的工具');
    return;
  }

  isUpdating = true;
  sendLog('start', 'system', `开始一键更新 ${ids.length} 个工具...`);
  try {
    await core.updateAllTools(ids, sendLog);
    sendLog('success', 'system', '全部更新任务执行完毕');
  } catch (err) {
    sendLog('error', 'system', `一键更新异常: ${err.message}`);
  } finally {
    isUpdating = false;
    // 更新完毕后重新检测全部
    await checkVersions();
  }
}

// 一键安装所有未安装（或检测失败）的工具
async function installAllTools() {
  if (isUpdating) return;
  const ids = toolsData.filter(t => !t.installed).map(t => t.id);
  if (ids.length === 0) {
    sendLog('info', 'system', '没有需要安装的工具');
    return;
  }

  isUpdating = true;
  sendLog('start', 'system', `开始一键安装 ${ids.length} 个工具...`);
  try {
    await core.updateAllTools(ids, sendLog);
    sendLog('success', 'system', '全部安装任务执行完毕');
  } catch (err) {
    sendLog('error', 'system', `一键安装异常: ${err.message}`);
  } finally {
    isUpdating = false;
    await checkVersions();
  }
}

// 重新检测单个工具版本（更新完成后调用，只刷新这一项）
async function refreshSingleTool(toolId) {
  try {
    const tool = core.getAllTools().find(t => t.id === toolId);
    if (!tool) return;
    const updated = await core.checkTool(tool, sendLog);
    const idx = toolsData.findIndex(t => t.id === toolId);
    if (idx !== -1) toolsData[idx] = updated;
    renderTools();
  } catch (err) {
    sendLog('error', toolId, `刷新版本失败: ${err.message}`);
  }
}

// 清空日志
function clearLog() {
  log.setContent('');
  logLines.length = 0;
  screen.render();
}

// 导出日志到当前工作目录下的文本文件
function exportLog() {
  if (logLines.length === 0) {
    sendLog('info', 'system', '当前没有日志可导出');
    return;
  }
  const fileName = `ai-tool-updater-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
  const filePath = path.join(process.cwd(), fileName);
  try {
    fs.writeFileSync(filePath, logLines.join('\n') + '\n', 'utf-8');
    sendLog('success', 'system', `日志已导出到: ${filePath}`);
  } catch (err) {
    sendLog('error', 'system', `导出失败: ${err.message}`);
  }
}

// =========================================================================
// 环境信息 / 镜像源 —— 头部展示
// =========================================================================
function updateHeaderInfo() {
  const registry = core.REGISTRIES.find(r => r.url === core.getCurrentRegistry());
  const registryName = registry ? registry.name : core.getCurrentRegistry();
  header.setContent(
    ' {bold}AI Code Tool Updater{/}  |  检测并更新 AI 编程 CLI 工具  |  {green-fg}[ROOT]{/}\n' +
    ` 镜像源: {yellow-fg}${escapeTags(registryName)}{/}  |  Node: ${escapeTags(envInfo.node || '未安装')}  npm: ${escapeTags(envInfo.npm || '未安装')}  |  ${escapeTags(envInfo.os || '')}`
  );
  screen.render();
}

async function loadEnvironmentInfo() {
  try {
    envInfo = await core.checkEnvironment();
    if (envInfo.errors && envInfo.errors.length > 0) {
      sendLog('error', 'system', `环境异常: ${envInfo.errors.join('; ')}`);
    }
  } catch (err) {
    sendLog('error', 'system', `环境检测失败: ${err.message}`);
  } finally {
    updateHeaderInfo();
  }
}

// =========================================================================
// 弹窗辅助：单行文本输入（基于 blessed.prompt）
// =========================================================================
function promptInput(label, initial) {
  return new Promise((resolve) => {
    modalOpen = true;
    promptBox.input(label, initial || '', (err, value) => {
      modalOpen = false;
      table.focus();
      screen.render();
      resolve(err ? null : (value || '').trim());
    });
  });
}

// 切换镜像源
function closeRegistryList() {
  registryList.hide();
  modalOpen = false;
  table.focus();
  screen.render();
}

function openRegistryPicker() {
  if (modalOpen) return;
  modalOpen = true;
  const current = core.getCurrentRegistry();
  const items = core.REGISTRIES.map(r => `${r.name}${r.url === current ? '  {green-fg}(当前){/}' : ''}`);
  registryList.setItems(items);
  registryList.show();
  registryList.focus();
  screen.render();

  // 每次打开都重新绑定，避免上次未触发的 select 监听堆积重复执行
  registryList.removeAllListeners('select');
  registryList.once('select', (item, index) => {
    const reg = core.REGISTRIES[index];
    closeRegistryList();
    if (!reg) return;
    core.setRegistry(reg.url);
    sendLog('info', 'system', `镜像源已切换为: ${reg.name}`);
    updateHeaderInfo();
  });
}

// 添加自定义工具（依次询问名称 / 包名 / 命令 / 版本参数）
async function addCustomToolFlow() {
  if (modalOpen) return;
  const name = await promptInput('工具名称:', '');
  if (!name) return;
  const pkg = await promptInput('npm 包名:', '');
  if (!pkg) return;
  const cmd = await promptInput('CLI 命令名:', '');
  if (!cmd) return;
  const versionArgInput = await promptInput('版本参数 (默认 --version):', '--version');
  const versionArg = versionArgInput || '--version';

  const tool = core.addCustomTool({ name, pkg, cmd, versionArg });
  sendLog('success', 'system', `已添加自定义工具: ${tool.name}`);
  await checkVersions();
}

// 移除当前选中的自定义工具（内置工具不可移除）
async function removeSelectedCustomTool() {
  if (selectedIndex < 0 || selectedIndex >= toolsData.length) {
    sendLog('error', 'system', '请先选择一个工具');
    return;
  }
  const tool = toolsData[selectedIndex];
  if (!tool.isCustom) {
    sendLog('error', 'system', '内置工具不可移除，仅可移除自定义工具');
    return;
  }
  core.removeCustomTool(tool.id);
  sendLog('info', 'system', `已移除自定义工具: ${tool.name}`);
  await checkVersions();
}

// 一键将 agyyolo（agy --dangerously-skip-permissions）配置到 ~/.bashrc、~/.zshrc
async function installAgyyoloFlow() {
  sendLog('start', 'system', '正在检测 agy 是否安装...');
  try {
    const result = await core.installAgyyolo();
    if (!result.success) {
      sendLog('error', 'system', result.message || 'agyyolo 配置失败');
      return;
    }
    for (const item of result.results) {
      sendLog(item.ok ? 'success' : 'error', 'system', `[${item.ok ? 'OK' : 'FAIL'}] ${item.profile} - ${item.reason}`);
    }
    sendLog('success', 'system', 'agyyolo 配置完成，请重新打开终端或执行 source ~/.bashrc（或 ~/.zshrc）后使用。');
  } catch (err) {
    sendLog('error', 'system', `配置 agyyolo 异常: ${err.message}`);
  }
}

// =========================================================================
// 全局按键绑定（modalOpen 时屏蔽，避免与弹窗内的输入按键冲突）
// =========================================================================
screen.key(['r', 'R'], () => { if (!modalOpen) checkVersions(); });
screen.key(['u', 'U'], () => { if (!modalOpen) updateSelected(); });
screen.key(['a', 'A'], () => { if (!modalOpen) updateAll(); });
screen.key(['i', 'I'], () => { if (!modalOpen) installAllTools(); });
screen.key(['n', 'N'], () => { if (!modalOpen) addCustomToolFlow(); });
screen.key(['x', 'X'], () => { if (!modalOpen) removeSelectedCustomTool(); });
screen.key(['m', 'M'], () => { if (!modalOpen) openRegistryPicker(); });
screen.key(['y', 'Y'], () => { if (!modalOpen) installAgyyoloFlow(); });
screen.key(['e', 'E'], () => { if (!modalOpen) exportLog(); });
screen.key(['c', 'C'], () => { if (!modalOpen) clearLog(); });

// 表格选中项变化时同步 selectedIndex
table.on('select item', () => {
  // selected 是含表头在内的行号，转回 toolsData 索引
  const sel = table.selected;
  if (sel && sel > 0) selectedIndex = sel - 1;
});

// 表格回车也触发更新
table.key(['enter'], () => { if (!modalOpen) updateSelected(); });
table.key(['space'], () => { if (!modalOpen) updateSelected(); });

// =========================================================================
// 启动
// =========================================================================
// 渲染初始界面
renderTools();
screen.render();
// 启动后加载环境信息并自动检测一次版本
loadEnvironmentInfo();
checkVersions();
