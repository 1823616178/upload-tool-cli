// lib/netstat.js
// Linux 网络速率监控与右侧速率面板渲染模块。
// 纯 Node.js 实现，不依赖 blessed，通过读取 /proc/net/dev、/sys/class/net、/proc/net/route
// 计算实时下载/上传速率，并输出带 blessed 颜色标签的面板内容。

const fs = require('fs');
const path = require('path');

const PANEL_WIDTH = 36;
const PANEL_MIN_SCREEN = 96;
const DEFAULT_HISTORY_SIZE = 60;
const MIN_CHART_SCALE = 1024; // 最小量程 1 KB/s，避免几十字节的背景噪声撑满整张图
const BLOCKS = '▁▂▃▄▅▆▇█';

// 当宿主无物理网卡信息且无默认路由时，按接口名过滤常见虚拟/容器/隧道网卡，防止重复计费或内网干扰
const VIRTUAL_IFACE_RE =
    /^(lo|docker\d*|br-[0-9a-f]+|veth|virbr|cni|flannel|cali|kube|tun|tap|wg|utun|tailscale|podman|sit\d*|ip6tnl|gre|dummy|sing-tun)/i;

// 计算单个字符在终端中的显示宽度（与 blessed/lib/unicode 对齐：CJK 宽字符为 2，箭头/方块/制表符为 1）
function charDisplayWidth(ch) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) return 1;
    if (
        (cp >= 0x1100 && cp <= 0x115f) ||
        (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe19) ||
        (cp >= 0xfe30 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        cp >= 0x20000
    ) {
        return 2;
    }
    return 1;
}

function stringDisplayWidth(str) {
    let w = 0;
    for (const ch of String(str)) {
        w += charDisplayWidth(ch);
    }
    return w;
}

function truncateDisplay(str, maxWidth) {
    const text = String(str);
    if (maxWidth <= 0) return '';
    if (stringDisplayWidth(text) <= maxWidth) return text;
    const ellipsis = '...';
    const ellipsisW = 3;
    if (maxWidth <= ellipsisW) {
        let out = '';
        let w = 0;
        for (const ch of text) {
            const cw = charDisplayWidth(ch);
            if (w + cw > maxWidth) break;
            out += ch;
            w += cw;
        }
        return out;
    }
    let out = '';
    let w = 0;
    for (const ch of text) {
        const cw = charDisplayWidth(ch);
        if (w + cw > maxWidth - ellipsisW) break;
        out += ch;
        w += cw;
    }
    return out + ellipsis;
}

function escapeBlessedTags(str) {
    return String(str).replace(/[{}]/g, (ch) => (ch === '{' ? '{open}' : '{close}'));
}

// 格式化速率（bytes/sec）为易读文本：B/s、KB/s、MB/s、GB/s
function formatSpeed(bytesPerSec) {
    const v = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;
    if (v < 1024) return `${Math.round(v)} B/s`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB/s`;
    if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB/s`;
    return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
}

// 格式化累计流量（bytes）为易读文本：B、KB、MB、GB
function formatBytes(bytes) {
    const v = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (v < 1024) return `${Math.round(v)} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
    return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// 解析 Linux /proc/net/dev 文本，返回 Map<iface, { rx: bigint, tx: bigint }>
// 注意：字节数很大或网卡名较长时，冒号与第一个数字之间可能没有空格（如 enp8s0:12345），必须按 ':' 分割。
function parseProcNetDev(content) {
    const result = new Map();
    const lines = String(content || '').split(/\r?\n/);
    for (let i = 2; i < lines.length; i++) {
        const line = lines[i];
        const colonIdx = line.indexOf(':');
        if (colonIdx === -1) continue;
        const iface = line.slice(0, colonIdx).trim();
        if (!iface) continue;
        const fields = line.slice(colonIdx + 1).trim().split(/\s+/);
        if (fields.length < 9) continue;
        try {
            const rx = BigInt(fields[0]);
            const tx = BigInt(fields[8]);
            result.set(iface, { rx, tx });
        } catch {
            // 忽略异常行
        }
    }
    return result;
}

// 解析 /proc/net/route 中的 IPv4 默认路由网卡（Destination=00000000, Mask=00000000, RTF_UP=0x1）
function parseIPv4DefaultRouteIfaces(content) {
    const ifaces = [];
    const seen = new Set();
    const lines = String(content || '').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].trim().split(/\s+/);
        if (cols.length < 8) continue;
        const [iface, dest, , flagsHex, , , , mask] = cols;
        const flags = parseInt(flagsHex, 16);
        if (dest === '00000000' && mask === '00000000' && (flags & 0x1) !== 0 && iface !== 'lo') {
            if (!seen.has(iface)) {
                seen.add(iface);
                ifaces.push(iface);
            }
        }
    }
    return ifaces;
}

// 解析 /proc/net/ipv6_route 中的 IPv6 默认路由网卡（dest=全0, prefixLen=00, RTF_UP=0x1）
function parseIPv6DefaultRouteIfaces(content) {
    const ifaces = [];
    const seen = new Set();
    const lines = String(content || '').split(/\r?\n/);
    for (const line of lines) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 10) continue;
        const dest = cols[0];
        const prefixLen = cols[1];
        const flags = parseInt(cols[8], 16);
        const iface = cols[9];
        if (
            dest === '00000000000000000000000000000000' &&
            prefixLen === '00' &&
            (flags & 0x1) !== 0 &&
            iface !== 'lo'
        ) {
            if (!seen.has(iface)) {
                seen.add(iface);
                ifaces.push(iface);
            }
        }
    }
    return ifaces;
}

// 选择需要统计流量的网卡，避免 Docker 网桥 / veth / TUN 隧道与物理网卡叠加造成重复计数：
//   1. 优先选择真实物理/虚拟化硬件网卡（/sys/class/net/<iface>/device 存在），
//      如 enp8s0、eth0（KVM/VMware/云主机）、wlan0、USB 网卡。
//      宿主机跑 Docker 或 sing-tun / WireGuard 时，外网流量只会在物理网卡计一次，不会翻倍。
//   2. 若找不到硬件网卡（如容器内 eth0 属于 devices/virtual/net），回退到默认路由所在网卡。
//   3. 仍为空时按名称过滤掉 loopback 与常见虚拟桥接/隧道网卡；若全部被过滤则退回所有非 lo 网卡。
function selectInterfaces(devStats, opts = {}) {
    const existsSync = opts.existsSync || fs.existsSync;
    const readFileSync = opts.readFileSync || fs.readFileSync;
    const sysClassNetDir = opts.sysClassNetDir || '/sys/class/net';
    const procRoutePath = opts.procRoutePath || '/proc/net/route';
    const procIpv6RoutePath = opts.procIpv6RoutePath || '/proc/net/ipv6_route';

    const allNonLo = [];
    for (const iface of devStats.keys()) {
        if (iface !== 'lo') allNonLo.push(iface);
    }
    if (allNonLo.length === 0) {
        return { monitored: [], display: [] };
    }

    const readOperstate = (iface) => {
        try {
            return String(readFileSync(path.join(sysClassNetDir, iface, 'operstate'), 'utf8')).trim();
        } catch {
            return '';
        }
    };

    // 1. 硬件网卡（拥有 /sys/class/net/<iface>/device）
    const physical = allNonLo.filter((iface) => {
        try {
            return existsSync(path.join(sysClassNetDir, iface, 'device'));
        } catch {
            return false;
        }
    });
    if (physical.length > 0) {
        const upPhysical = physical.filter((iface) => readOperstate(iface) === 'up');
        return {
            monitored: physical,
            display: upPhysical.length > 0 ? upPhysical : physical,
        };
    }

    // 2. 默认路由网卡（适用于 Docker / LXC 容器等虚拟网卡环境）
    const routeIfaces = [];
    const tryReadRoutes = (filePath, parser) => {
        try {
            const raw = readFileSync(filePath, 'utf8');
            for (const iface of parser(raw)) {
                if (devStats.has(iface) && !routeIfaces.includes(iface)) {
                    routeIfaces.push(iface);
                }
            }
        } catch {
            // 不可读时跳过
        }
    };
    tryReadRoutes(procRoutePath, parseIPv4DefaultRouteIfaces);
    if (routeIfaces.length === 0) {
        tryReadRoutes(procIpv6RoutePath, parseIPv6DefaultRouteIfaces);
    }
    if (routeIfaces.length > 0) {
        return { monitored: routeIfaces, display: routeIfaces };
    }

    // 3. 名称过滤兜底
    const filtered = allNonLo.filter((iface) => !VIRTUAL_IFACE_RE.test(iface));
    const chosen = filtered.length > 0 ? filtered : allNonLo;
    return { monitored: chosen, display: chosen };
}

// 创建实时网速采样器。每次调用 sample() 计算距离上次采样的瞬时下载/上传速率，
// 按网卡维度保存上次计数器，网卡热插拔或计数器重置时不会产生尖峰毛刺。
function createNetMonitor(opts = {}) {
    const readFileSync = opts.readFileSync || fs.readFileSync;
    const existsSync = opts.existsSync || fs.existsSync;
    const nowNs = opts.nowNs || (() => process.hrtime.bigint());
    const procNetDevPath = opts.procNetDevPath || '/proc/net/dev';
    const sysClassNetDir = opts.sysClassNetDir || '/sys/class/net';
    const procRoutePath = opts.procRoutePath || '/proc/net/route';
    const procIpv6RoutePath = opts.procIpv6RoutePath || '/proc/net/ipv6_route';
    const historySize = Math.max(10, opts.historySize || DEFAULT_HISTORY_SIZE);

    let prevNs = null;
    let prevCounters = new Map();
    let rxSpeed = 0;
    let txSpeed = 0;
    let rxPeak = 0;
    let txPeak = 0;
    let rxTotal = 0;
    let txTotal = 0;
    let monitoredIfaces = [];
    let displayIfaces = [];
    const rxHistory = [];
    const txHistory = [];

    function snapshot(available, error) {
        return {
            available,
            error: error || null,
            interfaces: [...displayIfaces],
            monitoredInterfaces: [...monitoredIfaces],
            rxSpeed,
            txSpeed,
            rxPeak,
            txPeak,
            rxTotal,
            txTotal,
            rxHistory: [...rxHistory],
            txHistory: [...txHistory],
        };
    }

    function sample() {
        let raw;
        try {
            raw = readFileSync(procNetDevPath, 'utf8');
        } catch (err) {
            return snapshot(false, err && err.code === 'ENOENT' ? '仅支持 Linux (/proc/net/dev)' : err.message);
        }

        const devStats = parseProcNetDev(raw);
        const selected = selectInterfaces(devStats, {
            existsSync,
            readFileSync,
            sysClassNetDir,
            procRoutePath,
            procIpv6RoutePath,
        });
        monitoredIfaces = selected.monitored;
        displayIfaces = selected.display;

        const currNs = nowNs();
        if (prevNs !== null) {
            const elapsedSec = Number(currNs - prevNs) / 1e9;
            if (elapsedSec > 0) {
                let rxDelta = 0;
                let txDelta = 0;
                for (const iface of monitoredIfaces) {
                    const curr = devStats.get(iface);
                    const prev = prevCounters.get(iface);
                    if (!curr || !prev) continue;
                    // 网卡重置或 32 位计数器回绕时丢弃负差值，避免出现异常负数或巨额跳变
                    if (curr.rx >= prev.rx) rxDelta += Number(curr.rx - prev.rx);
                    if (curr.tx >= prev.tx) txDelta += Number(curr.tx - prev.tx);
                }
                rxSpeed = rxDelta / elapsedSec;
                txSpeed = txDelta / elapsedSec;
                rxTotal += rxDelta;
                txTotal += txDelta;
                if (rxSpeed > rxPeak) rxPeak = rxSpeed;
                if (txSpeed > txPeak) txPeak = txSpeed;
                rxHistory.push(rxSpeed);
                txHistory.push(txSpeed);
                if (rxHistory.length > historySize) rxHistory.shift();
                if (txHistory.length > historySize) txHistory.shift();
            }
        }

        prevNs = currNs;
        prevCounters = new Map();
        for (const iface of monitoredIfaces) {
            const stat = devStats.get(iface);
            if (stat) prevCounters.set(iface, stat);
        }

        return snapshot(true, null);
    }

    function getState() {
        return snapshot(prevNs !== null, null);
    }

    return { sample, getState };
}

// 渲染多行柱状折线图（每行 8 级精细高度，最新数据在右侧）
function renderChartRows(history, width, rows, barColor) {
    const cols = Math.max(4, width | 0);
    const height = Math.max(1, rows | 0);
    const visible = history.slice(-cols);
    let maxVal = 0;
    for (let i = 0; i < visible.length; i++) {
        if (visible[i] > maxVal) maxVal = visible[i];
    }
    const scaleMax = Math.max(maxVal, MIN_CHART_SCALE);
    const totalLevels = height * 8;
    const offset = cols - visible.length;

    const outRows = [];
    for (let r = 0; r < height; r++) {
        const fromBottom = height - 1 - r;
        let line = '';
        let curColor = '';
        let run = '';
        const flush = () => {
            if (!run) return;
            line += curColor ? `{${curColor}-fg}${run}{/}` : run;
            run = '';
        };
        const pushCell = (ch, color) => {
            if (color !== curColor) {
                flush();
                curColor = color;
            }
            run += ch;
        };

        for (let c = 0; c < cols; c++) {
            const sampleIdx = c - offset;
            if (sampleIdx < 0) {
                // 尚未采样到的历史槽位：仅在底行画浅点标示时间轴范围
                if (fromBottom === 0) pushCell('·', 'gray');
                else pushCell(' ', '');
                continue;
            }
            const val = visible[sampleIdx];
            if (!Number.isFinite(val) || val <= 0) {
                if (fromBottom === 0) pushCell('▁', 'gray');
                else pushCell(' ', '');
                continue;
            }
            const units = Math.max(1, Math.min(totalLevels, Math.round((val / scaleMax) * totalLevels)));
            const level = units - fromBottom * 8;
            if (level <= 0) {
                pushCell(' ', '');
            } else if (level >= 8) {
                pushCell('█', barColor);
            } else {
                pushCell(BLOCKS[level - 1], barColor);
            }
        }
        flush();
        outRows.push(line);
    }

    return {
        lines: outRows,
        maxVal,
        scaleMax,
    };
}

// 左右对齐排版一行（plainLeft 与 plainRight 为纯文本，支持各自颜色包装）
function alignRow(leftPlain, leftMarkup, rightPlain, rightMarkup, width) {
    const leftW = stringDisplayWidth(leftPlain);
    const rightW = stringDisplayWidth(rightPlain);
    if (leftW + rightW + 1 <= width) {
        return leftMarkup + ' '.repeat(width - leftW - rightW) + rightMarkup;
    }
    if (rightW >= width) {
        return escapeBlessedTags(truncateDisplay(rightPlain, width));
    }
    // 宽度不足时优先保留右侧数值，裁切左侧文本
    const availLeft = Math.max(0, width - rightW - 1);
    if (availLeft === 0) {
        return ' '.repeat(Math.max(0, width - rightW)) + rightMarkup;
    }
    const cutLeft = truncateDisplay(leftPlain, availLeft);
    const gap = Math.max(1, width - stringDisplayWidth(cutLeft) - rightW);
    return `{gray-fg}${escapeBlessedTags(cutLeft)}{/}` + ' '.repeat(gap) + rightMarkup;
}

// 渲染右侧网络速率面板。cols / rows 为边框内侧字符尺寸。
function renderNetPanel(cols, rows, state, opts = {}) {
    const width = Math.max(1, cols | 0);
    const height = Math.max(1, rows | 0);
    const intervalSec = opts.intervalSec || 1;

    if (!state || !state.available) {
        const msg = (state && state.error) || '正在采样网络速率...';
        return ' ' + `{gray-fg}${escapeBlessedTags(truncateDisplay(msg, Math.max(1, width - 2)))}{/}`;
    }

    const innerW = Math.max(1, width - 2); // 左右各留 1 格内边距
    const pad = (s) => (width >= 3 ? ' ' + s : s);
    const rxStr = formatSpeed(state.rxSpeed);
    const txStr = formatSpeed(state.txSpeed);
    const rxPeakStr = formatSpeed(state.rxPeak);
    const txPeakStr = formatSpeed(state.txPeak);
    const rxTotalStr = formatBytes(state.rxTotal);
    const txTotalStr = formatBytes(state.txTotal);
    const ifaceRaw = state.interfaces.length > 0 ? state.interfaces.join(', ') : '无活跃网卡';
    const ifaceText = truncateDisplay(ifaceRaw, Math.max(4, innerW - 6));

    // 极窄或极矮终端：精简无图模式，确保下载/上传速率始终可见且不溢出
    if (height < 10 || innerW < 14) {
        const compact = [
            pad(`{green-fg}{bold}↓{/} ${escapeBlessedTags(truncateDisplay(rxStr, Math.max(1, innerW - 2)))}`),
            pad(`{yellow-fg}{bold}↑{/} ${escapeBlessedTags(truncateDisplay(txStr, Math.max(1, innerW - 2)))}`),
            pad(`{gray-fg}${escapeBlessedTags(truncateDisplay(`累计 ↓${rxTotalStr} ↑${txTotalStr}`, innerW))}{/}`),
            pad(`{gray-fg}${escapeBlessedTags(truncateDisplay(`网卡: ${ifaceRaw}`, innerW))}{/}`),
        ];
        return compact.slice(0, height).join('\n');
    }

    // 10..13 行：紧凑列表模式（无历史曲线图）
    const sep = pad(`{gray-fg}${'─'.repeat(innerW)}{/}`);
    const headerLine = pad(`{gray-fg}网卡:{/} {cyan-fg}${escapeBlessedTags(ifaceText)}{/}`);

    const buildSectionHeader = (arrow, title, color, speedStr, peakStr, totalStr, isActive) => {
        const speedMarkup = isActive
            ? `{${color}-fg}{bold}${escapeBlessedTags(speedStr)}{/}`
            : `{white-fg}{bold}${escapeBlessedTags(speedStr)}{/}`;
        return [
            pad(`{${color}-fg}{bold}${arrow} ${title}{/}`),
            pad(`  ${speedMarkup}`),
            pad(alignRow('峰值', '{gray-fg}峰值{/}', peakStr, `{white-fg}${escapeBlessedTags(peakStr)}{/}`, innerW)),
            pad(alignRow('累计', '{gray-fg}累计{/}', totalStr, `{white-fg}${escapeBlessedTags(totalStr)}{/}`, innerW)),
        ];
    };

    if (height < 14) {
        const lines = [
            headerLine,
            ...buildSectionHeader('↓', '下载速度', 'green', rxStr, rxPeakStr, rxTotalStr, state.rxSpeed > 0),
            sep,
            ...buildSectionHeader('↑', '上传速度', 'yellow', txStr, txPeakStr, txTotalStr, state.txSpeed > 0),
        ];
        return lines.slice(0, height).join('\n');
    }

    // 常规/高终端：上下两个完整区块，每区块含当前速率、峰值、会话累计与实时历史柱状图
    // 固定行 = 网卡(1) + 下载头部(4) + 下载刻度(1) + 分隔线(1) + 上传头部(4) + 上传刻度(1) = 12 行
    const extraSpacer = height >= 26 ? 1 : 0;
    const fixedRows = 12 + extraSpacer;
    const chartRows = Math.max(1, Math.min(6, Math.floor((height - fixedRows) / 2)));
    const windowSecs = Math.round(innerW * intervalSec);
    const leftAxis = `-${windowSecs}s`;

    const buildChartBlock = (history, barColor) => {
        const chart = renderChartRows(history, innerW, chartRows, barColor);
        const rightAxis = chart.maxVal > 0 ? `上限 ${formatSpeed(chart.scaleMax)}` : '空闲';
        const axisLine = pad(
            alignRow(
                leftAxis,
                `{gray-fg}${leftAxis}{/}`,
                rightAxis,
                `{gray-fg}${escapeBlessedTags(rightAxis)}{/}`,
                innerW,
            ),
        );
        return [...chart.lines.map(pad), axisLine];
    };

    const lines = [headerLine];
    if (extraSpacer) lines.push('');
    lines.push(
        ...buildSectionHeader('↓', '下载速度', 'green', rxStr, rxPeakStr, rxTotalStr, state.rxSpeed > 0),
        ...buildChartBlock(state.rxHistory, 'green'),
        sep,
        ...buildSectionHeader('↑', '上传速度', 'yellow', txStr, txPeakStr, txTotalStr, state.txSpeed > 0),
        ...buildChartBlock(state.txHistory, 'yellow'),
    );

    return lines.slice(0, height).join('\n');
}

module.exports = {
    PANEL_WIDTH,
    PANEL_MIN_SCREEN,
    charDisplayWidth,
    stringDisplayWidth,
    truncateDisplay,
    formatSpeed,
    formatBytes,
    parseProcNetDev,
    parseIPv4DefaultRouteIfaces,
    parseIPv6DefaultRouteIfaces,
    selectInterfaces,
    createNetMonitor,
    renderChartRows,
    renderNetPanel,
};
