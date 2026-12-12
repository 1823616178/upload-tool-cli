#!/usr/bin/env node
// tui.js —— TUI 主入口
// 基于 blessed 的终端 UI，用于检测和更新 AI 编码 CLI 工具
// (Kimi / Claude / Codex / OpenCode / CodeBuddy / CNB CLI / Qwen / Gemini / Grok /
//  Antigravity / AtomCode / Qoder CLI / MiMo / Cursor / Command Code /
//  Cline / DeepSeek dsh / MiniMax Code / Muse / n / Yarn / Bohrium (bohr) / Playground CLI / Doubao CLI)。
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
//   y       一键配置 agyyolo（创建 /usr/bin/agyyolo 命令并写入 ~/.bashrc、~/.zshrc）
//   e       导出日志到文件
//   c       清空日志
//   v       开关右侧网络速率面板
//   PgUp/PgDn  翻看日志面板
//   q       退出程序（有任务进行中时需再按一次确认）

const blessed = require('blessed');
const fs = require('fs');
const path = require('path');
const core = require('./lib/core');
const netstat = require('./lib/netstat');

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
// 当前进行中的任务名（'检测' / '更新' / '安装'），null 表示空闲。
// 检测与更新共用同一个状态：两者都会整体改写 toolsData，并发执行会互相覆盖结果。
let busyTask = null;
let selectedIndex = 0;        // 当前在表格中选中的工具索引（基于 toolsData）
let modalOpen = false;        // 是否有弹窗（镜像源选择/添加工具）打开，打开时屏蔽全局快捷键
// 重建表格期间置位：blessed 的 setData() 内部会调用 select(0)，
// 从而触发 'select item' 事件把 selectedIndex 打回 0，需要在同步期间忽略该事件。
let syncingSelection = false;
let quitTimer = null;         // 有任务进行中时按 q 的二次确认计时器
let netPanelEnabled = true;   // 右侧实时网络速率面板开关
let netTimer = null;
const NET_SAMPLE_MS = 1000;   // 网络速率采样周期（毫秒）
const netMonitor = netstat.createNetMonitor();
let netState = netMonitor.sample(); // 启动即采初始基线，首屏即可展示网卡名
let lastLogLabel = ' 实时日志 ';
let envInfo = { node: null, npm: null, os: null, errors: [] }; // 环境检测结果
const logLines = [];          // 纯文本日志行（用于导出，不含 blessed 颜色标签）
const MAX_LOG_LINES = 5000;   // 导出用日志行数上限，超出后丢弃最旧的行

// =========================================================================
// 创建屏幕
// =========================================================================
const screen = blessed.screen({
  smartCSR: true,
  title: 'AI Code Tool Updater (TUI)',
  fullUnicode: true,          // 支持中文宽字符
  autoPadding: true
});

// 布局常量：头部信息栏 4 行、底部按键提示按终端宽度自适应，中间由表格与日志瓜分
const TABLE_TOP = 4;
const FOOTER_ITEMS = [
  '[r] 检测',
  '[↑↓] 选择',
  '[u/Enter] 更新/安装',
  '[a] 全部更新',
  '[i] 全部安装',
  '[n] 添加工具',
  '[x] 移除自定义',
  '[m] 切换镜像源',
  '[y] 配置agyyolo',
  '[e] 导出日志',
  '[c] 清空日志',
  '[v] 网速面板',
  '[PgUp/PgDn] 翻日志',
  '[q] 退出'
];

function displayWidth(str) {
  return netstat.stringDisplayWidth(str);
}

function buildFooterText(screenWidth) {
  const maxWidth = Math.max(30, (screenWidth || 80) - 2);
  const lines = [];
  let current = '';
  let currentWidth = 0;
  for (const item of FOOTER_ITEMS) {
    const itemWidth = displayWidth(item);
    const gap = current ? 2 : 1;
    if (current && currentWidth + gap + itemWidth > maxWidth) {
      lines.push(current);
      current = ' ' + item;
      currentWidth = 1 + itemWidth;
    } else {
      current += (current ? '  ' : ' ') + item;
      currentWidth += gap + itemWidth;
    }
  }
  if (current) lines.push(current);
  return lines.join('\n');
}

function getFooterHeight() {
  return buildFooterText(screen.width).split('\n').length;
}

// 底部快捷键提示配色：按键用柔和青蓝（[q] 用柔琥珀区分），说明文字用浅灰并继承终端背景，
// 避免在暗色/非纯黑终端下出现刺眼彩虹闪烁或黑底低对比条。
function formatFooterMarkup(screenWidth) {
  return buildFooterText(screenWidth).replace(/\[[^\]]+\]/g, (token) => {
    const color = token === '[q]' ? '#d49b6a' : '#66b2cc';
    return `{${color}-fg}{bold}${token}{/}`;
  });
}

// 表格高度按工具数量自适应：内置工具已有 25 个，固定 50% 分屏会让列表频繁滚动。
// 窄终端下同时保证 footer 完整显示、日志区至少保留 3 行可见。
function netPanelVisible() {
  return netPanelEnabled && screen.width >= netstat.PANEL_MIN_SCREEN;
}

function applyLayout() {
  const showPanel = netPanelVisible();
  const right = showPanel ? netstat.PANEL_WIDTH : 0;
  const footerHeight = getFooterHeight();

  header.right = right;
  table.right = right;
  log.right = right;
  log.bottom = footerHeight;
  netPanel.bottom = footerHeight;
  footer.height = footerHeight;
  footer.setContent(formatFooterMarkup(screen.width));

  if (showPanel) netPanel.show();
  else netPanel.hide();

  const available = Math.max(6, screen.height - TABLE_TOP - footerHeight);
  const maxTable = Math.max(3, available - 3);
  const wanted = Math.max(toolsData.length, 1) + 3; // 数据行 + 表头 + 上下边框
  const height = Math.min(wanted, Math.max(3, Math.floor(available * 0.7)), maxTable);
  table.height = height;
  log.top = TABLE_TOP + height;
}

// =========================================================================
// 头部信息栏
// =========================================================================
const header = blessed.box({
  parent: screen,
  top: 0,
  left: 0,
  right: 0,
  height: TABLE_TOP,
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
  top: TABLE_TOP,
  left: 0,
  right: 0,
  height: 10,                 // 初始高度，随后由 applyLayout() 按工具数量自适应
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
  pad: 1,
  // 不设 width:'100%'，否则会忽略 right，右侧速率面板打开时表格会压到面板上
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
  top: TABLE_TOP + 10,        // 随 applyLayout() 跟随表格底部
  left: 0,
  right: 0,
  bottom: 2,
  border: { type: 'line' },
  style: { border: { fg: 'cyan' }, fg: 'white' },
  label: ' 实时日志 ',
  // blessed 的 log 默认 scrollback 为 Infinity，npm 安装输出量大时会一直堆积
  scrollback: 2000,
  keys: true,
  mouse: true,
  scrollable: true,
  scrollbar: { ch: ' ', track: { bg: 'gray' }, style: { bg: 'white' } },
  tags: true
});
log.on('click', () => table.focus());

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
  content: formatFooterMarkup(screen.width),
  style: { fg: '#c6d0db' }
});

// 右侧实时网络速率面板。终端宽度不足时自动隐藏并在顶部栏精简展示速率，避免挤掉工具列表。
const netPanel = blessed.box({
  parent: screen,
  top: 0,
  right: 0,
  bottom: 2,
  width: netstat.PANEL_WIDTH,
  hidden: true,
  border: { type: 'line' },
  label: ' 网络速率 ',
  tags: true,
  style: { border: { fg: 'cyan' }, fg: 'white' }
});
// 点在右侧面板上时把焦点还给工具列表，避免方向键失效
netPanel.on('click', () => table.focus());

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

// ANSI 控制序列（SGR 颜色、OSC 超链接/标题、光标控制），避免污染终端日志与导出文件
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function stripAnsi(s) {
  return String(s).replace(ANSI_RE, '');
}

// blessed 用 {} 包裹标签，用户输出中的 { } 需转义为 {open}/{close} 以保留原始字符
function escapeTags(s) {
  return blessed.escape(String(s));
}

function formatTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// 内置/已有工具名缓存：toolsData 尚未就绪（如初次检测期间）时回退查
// core.getAllTools()，只查一次并缓存；增删自定义工具后由调用方清空。
let toolNameCache = null;
function invalidateToolNameCache() {
  toolNameCache = null;
}

// 根据 toolId 查找显示名（system 显示为 SYSTEM），优先在当前已检测的 toolsData 中查找
// 以便自定义工具也能正确显示名称，找不到再退回缓存的 core.getAllTools() 结果
function getToolName(toolId) {
  if (toolId === 'system') return 'SYSTEM';
  const cached = toolsData.find(x => x.id === toolId);
  if (cached) return cached.name;
  if (!toolNameCache) toolNameCache = new Map(core.getAllTools().map(t => [t.id, t.name]));
  return toolNameCache.get(toolId) || toolId.toUpperCase();
}

// 渲染节流：npm 安装是流式输出，一个 chunk 常包含多行，
// 逐行整屏重绘既闪烁又费 CPU，这里把短时间内的多次请求合并成一次渲染。
let renderTimer = null;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    screen.render();
  }, 40);
  if (typeof renderTimer.unref === 'function') renderTimer.unref();
}

// 日志回调：供 core 模块调用
function sendLog(type, toolId, message) {
  if (!message) return;
  const cleaned = stripAnsi(message);
  if (cleaned.trim() === '') return;
  const time = formatTime();
  const color = LOG_COLOR[type] || 'white';
  const toolName = getToolName(toolId);

  // 多行消息拆分，每行单独输出
  const lines = cleaned.split(/\r?\n/).filter(l => l.trim() !== '');
  for (const line of lines) {
    logLines.push(`[${time}] ${toolName} ${line}`);
    log.log(`{gray-fg}[${escapeTags(time)}]{/} {${color}-fg}${escapeTags(toolName)}{/} ${escapeTags(line)}`);
  }
  // 只保留最近的若干行，避免长时间运行后导出数组无限膨胀
  if (logLines.length > MAX_LOG_LINES) logLines.splice(0, logLines.length - MAX_LOG_LINES);
  scheduleRender();
}

// =========================================================================
// 工具列表渲染
// 根据 toolsData 重建表格内容，并保持当前选中项。
// =========================================================================
// 根据工具状态返回 { text, color }，用于在表格中显示彩色状态徽章
function getStatusBadge(tool) {
  if (tool.checking) return { text: '检测中...', color: 'cyan' };
  if (tool.notFound) return { text: '未安装', color: 'gray' };
  if (tool.error && !tool.installed) return { text: '检测失败', color: 'red' };
  // 用户级旧副本（如 ~/.local/bin/cursor-agent）遮蔽了公共安装时，在徽章后加 ⚠：
  // 更新器只写公共目录，改不到那份副本，用户会遇到「更新成功但 --version 还是旧的」。
  // 只做标记而不改状态文案，避免把「可更新」这类可操作信息盖掉。
  const shadowMark = tool.shadowedBy ? ' ⚠' : '';
  if (tool.needsUpdate) return { text: `可更新${shadowMark}`, color: 'yellow' };
  // 本地版本比远端新，通常是镜像源同步滞后，此时更新等于降级，明确区分出来
  if (tool.localNewer) return { text: `本地较新${shadowMark}`, color: 'cyan' };
  if (tool.installed && tool.latestVersion) return { text: `最新${shadowMark}`, color: 'green' };
  if (tool.installed) return { text: '远端失败', color: 'red' };
  return { text: '未知', color: 'white' };
}

function createPendingToolsData() {
  return core.getAllTools().map(t => ({ ...t, checking: true }));
}

let tableRenderTimer = null;
function scheduleRenderTools() {
  if (tableRenderTimer) return;
  tableRenderTimer = setTimeout(() => {
    tableRenderTimer = null;
    renderTools();
  }, 100);
  if (typeof tableRenderTimer.unref === 'function') tableRenderTimer.unref();
}

function flushScheduledRenderTools() {
  if (tableRenderTimer) {
    clearTimeout(tableRenderTimer);
    tableRenderTimer = null;
  }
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
  // setData() 内部会调用 select(0) 并触发 'select item'，
  // 若不先把选中项存下来并屏蔽事件，每次重绘后光标都会跳回第一行。
  const keepIndex = selectedIndex;
  syncingSelection = true;
  table.setData(rows);

  // 保持选中索引在合法范围
  selectedIndex = Math.min(Math.max(keepIndex, 0), Math.max(toolsData.length - 1, 0));
  // listtable 的行号包含表头，所以选中行 = selectedIndex + 1
  if (toolsData.length > 0) table.select(selectedIndex + 1);
  syncingSelection = false;

  table.setLabel(` 工具列表 (${toolsData.length}) `);
  applyLayout();
  screen.render();
}

// =========================================================================
// 业务操作
// =========================================================================

// 设置/清除当前进行中的任务，并同步刷新头部的状态指示
function setBusy(task) {
  busyTask = task;
  updateHeaderInfo();
}

// 有任务进行中时拒绝新操作，并明确告知用户（此前是静默 return，用户会以为按键没生效）
function rejectIfBusy(action) {
  if (!busyTask) return false;
  sendLog('info', 'system', `${busyTask}进行中，请等待完成后再${action}`);
  return true;
}

// 检测所有工具版本
// clear=true 时先清空日志（仅手动按 r 触发）；
// 更新/安装结束后的自动复检不能清日志，否则刚打完的安装输出会被立刻抹掉。
async function checkVersions({ clear = false } = {}) {
  if (rejectIfBusy('检测版本')) return;
  setBusy('检测');
  if (clear) clearLog();
  toolsData = createPendingToolsData();
  renderTools();
  sendLog('info', 'system', '开始检测所有工具版本...');

  try {
    toolsData = await core.checkAllTools(sendLog, {
      onProgress: (idx, res) => {
        if (idx >= 0 && idx < toolsData.length) {
          toolsData[idx] = res;
          scheduleRenderTools();
        }
      }
    });
    flushScheduledRenderTools();
    renderTools();
    sendLog('success', 'system', '版本检测完成');
  } catch (err) {
    flushScheduledRenderTools();
    toolsData = toolsData.map(t => (t.checking ? { ...t, checking: false, error: err.message } : t));
    renderTools();
    sendLog('error', 'system', `检测失败: ${err.message}`);
  } finally {
    setBusy(null);
  }
}

// 更新/安装当前选中的工具
// 同一条 updateCmd 对"未安装"和"需要更新"两种情况都适用（npm install -g 兼具两种语义），
// 所以这里不区分安装与更新，只在已是最新版本时跳过。
async function updateSelected() {
  if (rejectIfBusy('更新')) return;
  if (selectedIndex < 0 || selectedIndex >= toolsData.length) {
    sendLog('error', 'system', '请先选择一个工具');
    return;
  }
  const tool = toolsData[selectedIndex];
  if (tool.installed && !tool.needsUpdate) {
    sendLog('info', 'system', tool.localNewer
      ? `${tool.name} 本地版本 (${tool.currentVersion}) 比当前镜像源的 ${tool.latestVersion} 更新，无需更新`
      : `${tool.name} 已是最新版本`);
    return;
  }

  setBusy('更新');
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
    setBusy(null);
  }
}

// 一键更新所有可更新的工具
async function updateAll() {
  if (rejectIfBusy('批量更新')) return;
  const ids = toolsData.filter(t => t.needsUpdate).map(t => t.id);
  if (ids.length === 0) {
    sendLog('info', 'system', '没有需要更新的工具');
    return;
  }

  setBusy('更新');
  sendLog('start', 'system', `开始一键更新 ${ids.length} 个工具...`);
  try {
    await core.updateAllTools(ids, sendLog);
    sendLog('success', 'system', '全部更新任务执行完毕');
  } catch (err) {
    sendLog('error', 'system', `一键更新异常: ${err.message}`);
  } finally {
    setBusy(null);
    // 更新完毕后重新检测全部（保留上面的安装日志，不清屏）
    await checkVersions();
  }
}

// 一键安装所有未安装（或检测失败）的工具
async function installAllTools() {
  if (rejectIfBusy('批量安装')) return;
  const ids = toolsData.filter(t => !t.installed).map(t => t.id);
  if (ids.length === 0) {
    sendLog('info', 'system', '没有需要安装的工具');
    return;
  }

  setBusy('安装');
  sendLog('start', 'system', `开始一键安装 ${ids.length} 个工具...`);
  try {
    await core.updateAllTools(ids, sendLog);
    sendLog('success', 'system', '全部安装任务执行完毕');
  } catch (err) {
    sendLog('error', 'system', `一键安装异常: ${err.message}`);
  } finally {
    setBusy(null);
    await checkVersions();
  }
}

// 重新检测单个工具版本（更新完成后调用，只刷新这一项）
async function refreshSingleTool(toolId) {
  try {
    const tool = core.getAllTools().find(t => t.id === toolId);
    if (!tool) return;
    const idx = toolsData.findIndex(t => t.id === toolId);
    if (idx !== -1) {
      toolsData[idx] = { ...toolsData[idx], checking: true };
      renderTools();
    }
    const updated = await core.checkTool(tool, sendLog);
    const curIdx = toolsData.findIndex(t => t.id === toolId);
    if (curIdx !== -1) toolsData[curIdx] = updated;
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
    core.chownToRealUser(filePath);
    sendLog('success', 'system', `日志已导出到: ${filePath}`);
  } catch (err) {
    sendLog('error', 'system', `导出失败: ${err.message}`);
  }
}

// =========================================================================
// 环境信息 / 镜像源 / 网络速率 —— 头部与右侧面板展示
// =========================================================================
function headerMeta() {
  const currentUrl = core.getCurrentRegistry();
  const registry = core.REGISTRIES.find(r => r.url === currentUrl);
  const registryName = registry ? registry.name : currentUrl;
  // 进行中的任务在头部常驻显示，避免用户对着没反应的界面反复按键
  const statusPlain = busyTask ? `● ${busyTask}中...` : '● 就绪';
  const status = busyTask
    ? `{yellow-fg}{bold}${escapeTags(statusPlain)}{/}`
    : '{green-fg}{bold}● 就绪{/}';
  const nodeStr = envInfo.node || '未安装';
  const npmStr = envInfo.npm || '未安装';
  const osStr = envInfo.os || '';
  const fullMetaPlain = `镜像源: ${registryName}  |  Node: ${nodeStr}  npm: ${npmStr}` + (osStr ? `  |  ${osStr}` : '');
  const fullMeta =
    `镜像源: {yellow-fg}${escapeTags(registryName)}{/}  |  Node: ${escapeTags(nodeStr)}  npm: ${escapeTags(npmStr)}` +
    (osStr ? `  |  ${escapeTags(osStr)}` : '');
  const compactMetaPlain = `源: ${registryName}  Node: ${envInfo.node || '-'}  npm: ${envInfo.npm || '-'}`;
  const compactMeta =
    `源: {yellow-fg}${escapeTags(registryName)}{/}  Node: ${escapeTags(envInfo.node || '-')}  npm: ${escapeTags(envInfo.npm || '-')}`;
  return { status, statusPlain, fullMeta, fullMetaPlain, compactMeta, compactMetaPlain };
}

function updateHeaderInfo(render = true) {
  const { status, statusPlain, fullMeta, fullMetaPlain, compactMeta, compactMetaPlain } = headerMeta();
  const showPanel = netPanelVisible();
  const headerWidth = showPanel ? screen.width - netstat.PANEL_WIDTH : screen.width;
  const innerWidth = Math.max(12, headerWidth - 2);

  let line1 = ` {bold}{cyan-fg}AI Code Tool Updater{/}  ${status}  {green-fg}[ROOT]{/}`;
  let line1Plain = ` AI Code Tool Updater  ${statusPlain}  [ROOT]`;

  // 右侧面板隐藏（窄终端或手动关闭）时，若顶部有空间则在第一行精简展示下载/上传速度
  if (!showPanel && netState && netState.available) {
    const rxStr = netstat.formatSpeed(netState.rxSpeed);
    const txStr = netstat.formatSpeed(netState.txSpeed);
    const speedPlain = `  ↓ ${rxStr}  ↑ ${txStr}`;
    const speedMarkup = `  {green-fg}↓ ${escapeTags(rxStr)}{/}  {yellow-fg}↑ ${escapeTags(txStr)}{/}`;
    if (displayWidth(line1Plain + speedPlain) <= innerWidth) {
      line1 += speedMarkup;
    } else {
      const noRootPlain = ` AI Code Tool Updater  ${statusPlain}`;
      if (displayWidth(noRootPlain + speedPlain) <= innerWidth) {
        line1 = ` {bold}{cyan-fg}AI Code Tool Updater{/}  ${status}${speedMarkup}`;
      }
    }
  }

  let line2;
  if (displayWidth(' ' + fullMetaPlain) <= innerWidth) {
    line2 = ' ' + fullMeta;
  } else if (displayWidth(' ' + compactMetaPlain) <= innerWidth) {
    line2 = ' ' + compactMeta;
  } else {
    line2 = ' ' + escapeTags(netstat.truncateDisplay(compactMetaPlain, Math.max(1, innerWidth - 1)));
  }

  header.setContent(`${line1}\n${line2}`);

  const logLabel = busyTask ? ` 实时日志 (${busyTask}中) ` : ' 实时日志 ';
  if (logLabel !== lastLogLabel) {
    lastLogLabel = logLabel;
    log.setLabel(logLabel);
  }
  if (render) screen.render();
}

function paintNetPanel() {
  if (!netPanelVisible()) return;
  const cols = Math.max(8, netstat.PANEL_WIDTH - 2);
  const rows = Math.max(4, screen.height - getFooterHeight() - 2);
  netPanel.setContent(netstat.renderNetPanel(cols, rows, netState, { intervalSec: NET_SAMPLE_MS / 1000 }));
}

function netTick() {
  netState = netMonitor.sample();
  if (modalOpen) return;
  if (netPanelVisible()) {
    paintNetPanel();
  } else {
    updateHeaderInfo(false);
  }
  scheduleRender();
}

function setNetPanel(on) {
  netPanelEnabled = on;
  applyLayout();
  updateHeaderInfo(false);
  paintNetPanel();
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
      updateHeaderInfo(false);
      paintNetPanel();
      screen.render();
      if (err || value == null) {
        resolve(null);
        return;
      }
      resolve(String(value).trim());
    });
  });
}

// 切换镜像源
function closeRegistryList() {
  registryList.hide();
  modalOpen = false;
  table.focus();
  updateHeaderInfo(false);
  paintNetPanel();
  screen.render();
}

function openRegistryPicker() {
  if (modalOpen || rejectIfBusy('切换镜像源')) return;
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
  if (modalOpen || rejectIfBusy('添加自定义工具')) return;
  const name = await promptInput('工具名称:', '');
  if (!name) return;
  const pkg = await promptInput('npm 包名:', '');
  if (!pkg) return;
  const cmd = await promptInput('CLI 命令名:', '');
  if (!cmd) return;
  const versionArgInput = await promptInput('版本参数 (默认 --version):', '--version');
  if (versionArgInput === null) return;
  const versionArg = versionArgInput || '--version';

  let tool;
  try {
    // core 会校验包名/命令名/版本参数并查重，非法输入在这里被拒绝
    tool = core.addCustomTool({ name, pkg, cmd, versionArg });
  } catch (err) {
    sendLog('error', 'system', `添加失败: ${err.message}`);
    return;
  }
  sendLog('success', 'system', `已添加自定义工具: ${tool.name}`);
  invalidateToolNameCache();
  const addedEntry = core.getAllTools().find(t => t.id === tool.id) || { ...tool, isCustom: true };
  toolsData.push({ ...addedEntry, checking: true });
  selectedIndex = toolsData.length - 1;
  renderTools();
  setBusy('检测');
  try {
    await refreshSingleTool(tool.id);
  } finally {
    setBusy(null);
  }
}

// 移除当前选中的自定义工具（内置工具不可移除）
async function removeSelectedCustomTool() {
  if (modalOpen || rejectIfBusy('移除自定义工具')) return;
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
  invalidateToolNameCache();
  toolsData = toolsData.filter(t => t.id !== tool.id);
  renderTools();
  sendLog('info', 'system', `已移除自定义工具: ${tool.name}`);
}

// 一键配置 agyyolo（agy --dangerously-skip-permissions）：
// 创建 /usr/bin/agyyolo 全局命令，并同步写入 ~/.bashrc、~/.zshrc
async function installAgyyoloFlow() {
  if (modalOpen || rejectIfBusy('配置 agyyolo')) return;
  setBusy('配置');
  sendLog('start', 'system', '正在检测 agy 是否安装...');
  try {
    const result = await core.installAgyyolo();
    if (!result.agyFound) {
      sendLog('error', 'system', result.message || 'agyyolo 配置失败');
      return;
    }
    for (const item of result.results) {
      const target = item.target || item.profile;
      sendLog(item.ok ? 'success' : 'error', 'system', `[${item.ok ? 'OK' : 'FAIL'}] ${target} - ${item.reason}`);
    }
    const binPath = result.binPath || core.AGYYOLO_BIN_PATH;
    const binItem = result.results.find((item) => item.type === 'bin');
    if (result.success) {
      sendLog('success', 'system', `agyyolo 配置完成，已创建全局命令 ${binPath} 并同步写入 shell 配置，可直接在终端运行 agyyolo。`);
    } else if (binItem && binItem.ok) {
      sendLog('error', 'system', `agyyolo 全局命令 ${binPath} 已就绪，但部分 shell 配置写入失败，请查看上方日志。`);
    } else {
      sendLog('error', 'system', `agyyolo 全局命令 ${binPath} 创建失败，请查看上方日志。`);
    }
  } catch (err) {
    sendLog('error', 'system', `配置 agyyolo 异常: ${err.message}`);
  } finally {
    setBusy(null);
  }
}

// =========================================================================
// 全局按键绑定（modalOpen 时屏蔽，避免与弹窗内的输入按键冲突）
// =========================================================================
// 退出：有任务进行中时先给一次警告，5 秒内再按一次才真正退出。
// 直接 process.exit 会硬杀掉正在跑的 npm，可能留下半安装的全局包。
function requestQuit() {
  if (modalOpen) return;
  if (busyTask && !quitTimer) {
    sendLog('error', 'system',
      `${busyTask}进行中，强制退出可能导致全局包处于半安装状态；确认退出请在 5 秒内再按一次 q。`);
    quitTimer = setTimeout(() => { quitTimer = null; }, 5000);
    if (typeof quitTimer.unref === 'function') quitTimer.unref();
    return;
  }
  if (quitTimer) clearTimeout(quitTimer);
  if (netTimer) clearInterval(netTimer);
  if (renderTimer) clearTimeout(renderTimer);
  if (tableRenderTimer) clearTimeout(tableRenderTimer);
  core.killActiveChildren();
  screen.destroy();
  process.exit(0);
}

screen.key(['q', 'C-c'], () => requestQuit());
screen.key(['r', 'R'], () => { if (!modalOpen) checkVersions({ clear: true }); });
screen.key(['u', 'U'], () => { if (!modalOpen) updateSelected(); });
screen.key(['a', 'A'], () => { if (!modalOpen) updateAll(); });
screen.key(['i', 'I'], () => { if (!modalOpen) installAllTools(); });
screen.key(['n', 'N'], () => { if (!modalOpen) addCustomToolFlow(); });
screen.key(['x', 'X'], () => { if (!modalOpen) removeSelectedCustomTool(); });
screen.key(['m', 'M'], () => { if (!modalOpen) openRegistryPicker(); });
screen.key(['y', 'Y'], () => { if (!modalOpen) installAgyyoloFlow(); });
screen.key(['e', 'E'], () => { if (!modalOpen) exportLog(); });
screen.key(['c', 'C'], () => { if (!modalOpen) clearLog(); });
screen.key(['v', 'V'], () => {
  if (modalOpen) return;
  setNetPanel(!netPanelEnabled);
  if (!netPanelEnabled) {
    sendLog('info', 'system', '已隐藏右侧网络速率面板（速率显示在顶部栏）');
  } else if (screen.width < netstat.PANEL_MIN_SCREEN) {
    sendLog('info', 'system', `右侧网络速率面板已开启（终端宽度不足 ${netstat.PANEL_MIN_SCREEN} 列，当前在顶部栏显示速率）`);
  } else {
    sendLog('info', 'system', '已显示右侧网络速率面板');
  }
});

// 日志面板翻页：焦点始终在表格上，这里提供不切焦点也能回看日志的方式
screen.key(['pageup'], () => {
  if (modalOpen) return;
  log.scroll(-Math.max(1, (log.height || 10) - 2));
  screen.render();
});
screen.key(['pagedown'], () => {
  if (modalOpen) return;
  log.scroll(Math.max(1, (log.height || 10) - 2));
  screen.render();
});

// 终端尺寸变化时重新分配表格、日志与右侧面板的布局
screen.on('resize', () => {
  applyLayout();
  updateHeaderInfo(false);
  paintNetPanel();
  screen.render();
});

// 表格选中项变化时同步 selectedIndex
table.on('select item', () => {
  // renderTools() 重建表格期间的事件不是用户操作，忽略，否则会覆盖已保存的选中项
  if (syncingSelection) return;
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
table.focus();
applyLayout();
updateHeaderInfo(false);
paintNetPanel();
screen.render();
netTimer = setInterval(netTick, NET_SAMPLE_MS);
// 启动后加载环境信息并自动检测一次版本
loadEnvironmentInfo();
checkVersions();
