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
//   u       更新当前选中的工具
//   a       一键更新所有可更新的工具
//   c       清空日志
//   q       退出程序

const blessed = require('blessed');
const core = require('./lib/core');

// =========================================================================
// sudo 权限检查
// 全局 npm install -g 需要 root 权限，启动时强制校验，未提权则提示并退出。
// =========================================================================
if (process.getuid() !== 0) {
  console.error('\n  \x1b[31m错误：请使用 sudo 启动本程序\x1b[0m\n');
  console.error('    sudo node tui.js');
  console.error('  或：');
  console.error('    sudo npm start\n');
  console.error('  原因：全局安装 npm 包需要 root 权限。\n');
  process.exit(1);
}

// =========================================================================
// 运行时状态
// =========================================================================
let toolsData = [];          // 检测结果数组，与 core.TOOLS 同序
let isChecking = false;       // 是否正在批量检测（防止重入）
let isUpdating = false;       // 是否正在更新（防止重入）
let selectedIndex = 0;        // 当前在表格中选中的工具索引（基于 toolsData）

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
  height: 3,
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
  top: 3,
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
  bottom: 1,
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
  height: 1,
  content: ' [r] 检测版本  [↑↓] 选择  [u] 更新选中  [a] 一键更新全部  [c] 清空日志  [q] 退出',
  style: { fg: 'gray', bg: 'black' }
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

// 根据 toolId 查找显示名（system 显示为 SYSTEM）
function getToolName(toolId) {
  if (toolId === 'system') return 'SYSTEM';
  const t = core.TOOLS.find(x => x.id === toolId);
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
    rows.push([
      String(i + 1),
      escapeTags(t.name),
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

// 更新当前选中的工具
async function updateSelected() {
  if (isUpdating) return;
  if (selectedIndex < 0 || selectedIndex >= toolsData.length) {
    sendLog('error', 'system', '请先选择一个工具');
    return;
  }
  const tool = toolsData[selectedIndex];
  if (!tool.needsUpdate) {
    sendLog('info', 'system', `${tool.name} 无需更新`);
    return;
  }

  isUpdating = true;
  try {
    const result = await core.doUpdateTool(tool.id, sendLog);
    if (!result.success) {
      sendLog('error', tool.id, result.message || '更新失败');
    }
    // 更新完成后重新检测该工具版本
    await refreshSingleTool(tool.id);
  } catch (err) {
    sendLog('error', tool.id, `更新异常: ${err.message}`);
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

// 重新检测单个工具版本（更新完成后调用，只刷新这一项）
async function refreshSingleTool(toolId) {
  try {
    const tool = core.TOOLS.find(t => t.id === toolId);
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
  screen.render();
}

// =========================================================================
// 全局按键绑定
// =========================================================================
screen.key(['r', 'R'], () => { checkVersions(); });
screen.key(['u', 'U'], () => { updateSelected(); });
screen.key(['a', 'A'], () => { updateAll(); });
screen.key(['c', 'C'], () => { clearLog(); });

// 表格选中项变化时同步 selectedIndex
table.on('select item', () => {
  // selected 是含表头在内的行号，转回 toolsData 索引
  const sel = table.selected;
  if (sel && sel > 0) selectedIndex = sel - 1;
});

// 表格回车也触发更新
table.key(['enter'], () => { updateSelected(); });
table.key(['space'], () => { updateSelected(); });

// =========================================================================
// 启动
// =========================================================================
// 渲染初始界面
renderTools();
screen.render();
// 启动后自动检测一次
checkVersions();
