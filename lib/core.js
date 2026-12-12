// lib/core.js
// 核心业务逻辑：工具配置、版本检测、更新执行
// 从原 Electron 版 main.js 抽取，去除所有 Electron 依赖，纯 Node.js 实现。
// 这一层不关心 UI，只对外暴露异步函数；调用方传入 sendLog 回调接收日志。

const { spawn, execFileSync } = require("child_process");
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");

const MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_CAPTURE_BYTES = 64 * 1024;
const DEFAULT_CHECK_CONCURRENCY = 5;

let realUserCache = { user: undefined, info: null };

// =========================================================================
// PATH 补充：sudo 下 PATH 通常不包含真实用户的 ~/.local/bin 等目录，
// 导致通过脚本安装到用户目录的工具（如 Qoder CLI 海外版、MiMo、Muse）在版本检测时
// 被误报为「未安装」。这里在进程启动时把这些目录追加到 PATH 末尾：
// 系统级安装（npm 全局包装到 /usr/local/bin、agy 等）优先命中，
// 用户目录里的旧版本不会遮蔽系统版本；仅当系统 PATH 中找不到命令时才回退到用户目录。
// =========================================================================
function ensurePath() {
    // 获取真实用户的 home（sudo 下通过 SUDO_USER 反查，见 getRealHome）
    const realHome = getRealHome();

    // 需要补入 PATH 的目录（脚本安装工具的常见目标路径）
    const extraDirs = [
        path.join(realHome, ".local", "bin"),   // Qoder CLI、agy、Muse，以及用户自行装到家目录的 Cursor CLI
        path.join(realHome, "bin"),              // 部分发行版的用户 bin
        path.join(realHome, ".mimocode", "bin"), // MiMo Code 官方脚本安装目录
    ];

    const currentPath = process.env.PATH || "";
    const pathSet = new Set(currentPath.split(path.delimiter));
    const toAdd = extraDirs.filter((d) => !pathSet.has(d) && fs.existsSync(d));
    if (toAdd.length > 0) {
        process.env.PATH = currentPath
            ? `${currentPath}${path.delimiter}${toAdd.join(path.delimiter)}`
            : toAdd.join(path.delimiter);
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
// 远端版本查询失败重试：网络抖动、镜像源瞬时故障常见，重试可显著降低「检测失败」。
// 总尝试次数 = 1 + REMOTE_RETRY_TIMES；延迟按次数线性退避。
const REMOTE_RETRY_TIMES = 2;
const REMOTE_RETRY_DELAY_MS = 800;

// =========================================================================
// 配置持久化：镜像源选择、自定义工具列表
// 存放于运行用户（sudo 下为 root）的 ~/.config/ai-code-tool-updater/ 下
// 读操作命中内存缓存，避免 TUI 高频刷新时重复同步读盘
// =========================================================================
let settingsCache = { dir: null, data: null };
let customToolsCache = { dir: null, data: null };

function getConfigPaths() {
    const dir =
        process.env.AI_TOOL_UPDATER_CONFIG_DIR ||
        path.join(os.homedir(), ".config", "ai-code-tool-updater");
    return {
        dir,
        settingsPath: path.join(dir, "settings.json"),
        customToolsPath: path.join(dir, "custom-tools.json"),
    };
}

function resetCaches() {
    settingsCache = { dir: null, data: null };
    customToolsCache = { dir: null, data: null };
    realUserCache = { user: undefined, info: null };
}

function ensureConfigDir() {
    const { dir } = getConfigPaths();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function loadSettings() {
    const { dir, settingsPath } = getConfigPaths();
    if (settingsCache.dir === dir && settingsCache.data) {
        return { ...settingsCache.data };
    }
    let parsed = {};
    try {
        const raw = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
        if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw;
    } catch {
        parsed = {};
    }
    settingsCache = { dir, data: parsed };
    return { ...parsed };
}

function saveSettings(settings) {
    ensureConfigDir();
    const { dir, settingsPath } = getConfigPaths();
    const merged = { ...loadSettings(), ...settings };
    fs.writeFileSync(settingsPath, JSON.stringify(merged, null, 2), "utf-8");
    settingsCache = { dir, data: { ...merged } };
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
    const { dir, customToolsPath } = getConfigPaths();
    if (customToolsCache.dir === dir && customToolsCache.data) {
        return customToolsCache.data.map((t) => ({ ...t }));
    }
    let parsed = [];
    try {
        const raw = JSON.parse(fs.readFileSync(customToolsPath, "utf-8"));
        if (Array.isArray(raw)) parsed = raw;
    } catch {
        parsed = [];
    }
    customToolsCache = { dir, data: parsed };
    return parsed.map((t) => ({ ...t }));
}

function saveCustomTools(tools) {
    ensureConfigDir();
    const { dir, customToolsPath } = getConfigPaths();
    const copy = tools.map((t) => ({ ...t }));
    fs.writeFileSync(customToolsPath, JSON.stringify(copy, null, 2), "utf-8");
    customToolsCache = { dir, data: copy };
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
    const trimmedName = String(name || "").trim();
    const trimmedPkg = String(pkg || "").trim();
    const trimmedCmd = String(cmd || "").trim();
    const finalVersionArg = String(versionArg || "").trim() || "--version";
    if (!trimmedName) throw new Error("工具名称不能为空");
    if (!NPM_PKG_RE.test(trimmedPkg)) {
        throw new Error(`npm 包名不合法: ${trimmedPkg}（只允许小写字母、数字、- . _ ~ 与 @scope/ 前缀）`);
    }
    if (!CLI_CMD_RE.test(trimmedCmd)) {
        throw new Error(`CLI 命令名不合法: ${trimmedCmd}（只允许字母、数字与 . _ -）`);
    }
    if (!VERSION_ARG_RE.test(finalVersionArg)) {
        throw new Error(`版本参数不合法: ${finalVersionArg}（形如 --version 或 -v）`);
    }

    // 与内置及已有自定义工具查重，避免列表里出现两行同名/同包的条目
    const existing = getAllTools();
    if (existing.some((t) => t.cmd === trimmedCmd)) throw new Error(`命令 ${trimmedCmd} 已存在于工具列表中`);
    if (existing.some((t) => t.pkg === trimmedPkg)) throw new Error(`npm 包 ${trimmedPkg} 已存在于工具列表中`);

    const custom = loadCustomTools();
    const tool = {
        id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: trimmedName,
        cmd: trimmedCmd,
        pkg: trimmedPkg,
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
// agy 官方安装脚本（同时用于首次安装和强制更新）：
// 先将脚本下载到临时文件确认网络无误后再删除旧二进制并执行，避免下载失败导致原有命令丢失。
const AGY_INSTALL_SCRIPT = "https://antigravity.google/cli/install.sh";
const AGY_UPDATE_CMD = `bash -c '
set -euo pipefail
script=$(mktemp)
cleanup() { rm -f "$script"; }
trap cleanup EXIT
curl -fsSL ${AGY_INSTALL_SCRIPT} -o "$script"
rm -f "/usr/local/bin/agy"
bash -s -- -d /usr/local/bin < "$script"
'`;

// AtomCode（AtomGit 出品的 AI 编程 CLI）同样是非 npm 包，通过官方脚本分发原生二进制。
// 安装脚本自身会覆盖已存在的二进制，因此更新命令无需像 agy 那样先手动删除旧文件。
const ATOMCODE_INSTALL_SCRIPT =
    "https://raw.atomgit.com/atomgit_atomcode/atomcode/raw/main/scripts/install.sh";
// AtomGit Releases API：返回 JSON 中的 tag_name 字段即最新版本号（如 "v4.25.9"）
const ATOMCODE_RELEASE_API =
    "https://api.atomgit.com/api/v5/repos/atomgit_atomcode/atomcode/releases/latest";

// Qoder CLI（海外版，qodercli）与 Qoder CLI CN（国内版，qoderclicn）是两条独立产品线：
// 海外版通过官方脚本分发原生二进制，版本号在 manifest JSON 的 "latest" 字段；
// 国内版提供 npm 包 @qodercn-ai/qoderclicn，走 npm 全局安装
// （sudo 下由 root 装进 /usr/local/bin，因此 `sudo qoderclicn` 可以直接找到）。
// 两套命令/配置目录互不覆盖（~/.qoder 与 ~/.qoder-cn），需分开检测与更新。
const QODERCLI_MANIFEST_URL =
    "https://download.qoder.com/qodercli/channels/manifest.json";
const QODERCLI_INSTALL_SCRIPT = "https://qoder.com/install";

// MiMo Code（小米出品的 AI 编程 CLI），非 npm 包，通过官方脚本分发原生二进制。
// 安装脚本固定装进 $HOME/.mimocode/bin，并改写 shell profile 把该目录加入 PATH。
// 最新版本是 FDS 上的纯文本文件（如 "0.1.13"），不是 JSON manifest。
const MIMO_INSTALL_SCRIPT = "https://mimo.xiaomi.com/install";
const MIMO_LATEST_URL =
    "https://mimocode.cnbj1.mi-fds.com/mimocode/mimocode/releases/latest";

// Cursor CLI（cursor-agent / agent）不是 npm 包。官方安装脚本把当前版本写死在
// 下载 URL 里（downloads.cursor.com/lab/<version>/...），没有独立的 manifest，
// 也没有安装目录参数，默认写到 $HOME/.local。
// 本工具以 root 运行，不沿用这个家目录：同一份安装包装到公共目录
// /usr/local/share/cursor-agent，命令只链到 /usr/local/bin/cursor-agent。
// 不把通用名 agent 放进公共 PATH，避免盖掉无关命令。
const CURSOR_INSTALL_SCRIPT = "https://cursor.com/install";
const CURSOR_INSTALL_ROOT = "/usr/local/share/cursor-agent";
const CURSOR_PUBLIC_BIN = "/usr/local/bin/cursor-agent";
// 升级后保留的历史版本数（含当前版本）。每份安装解压后约 558MB，
// 只增不删会让 /usr/local/share 无上限膨胀，这里只留最近若干个便于回滚。
const CURSOR_KEEP_VERSIONS = 2;
// 版本号形如 2026.10.22-27dcf5f，旧构建也可能是 2026.06.15-03-48-54-da23e37
const CURSOR_INSTALL_VERSION_RE =
    /downloads\.cursor\.com\/lab\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\//;
const CURSOR_SYMLINK_VERSION_RE =
    /\/versions\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\/|$)/;
// 外层已经是 sh -c。这里再进 bash，是为了 pipefail：下载失败时不要继续解压。
const CURSOR_UPDATE_CMD = `bash -c '
set -euo pipefail
for dep in curl tar; do
  if ! command -v "$dep" >/dev/null 2>&1; then
    echo "缺少依赖命令: $dep" >&2
    exit 1
  fi
done
os=$(uname -s)
case "$os" in
  Linux*) os=linux ;;
  Darwin*) os=darwin ;;
  *) echo "不支持的系统: $os" >&2; exit 1 ;;
esac
arch=$(uname -m)
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "不支持的架构: $arch" >&2; exit 1 ;;
esac
script=$(mktemp)
stage=""
cleanup() {
  rm -f "$script"
  if [ -n "$stage" ]; then rm -rf "$stage"; fi
}
trap cleanup EXIT
# -sS：不输出进度条（\\r 进度行会被 TUI 当成一行超长日志），失败仍打印错误
curl -fsSL ${CURSOR_INSTALL_SCRIPT} -o "$script"
match=$(grep -o -E "downloads[.]cursor[.]com/lab/[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.-]+)?/" "$script" | head -1 || true)
ver=\${match#*lab/}
ver=\${ver%/}
# 严格校验：形如 x.y.z 或 x.y.z-suffix，且只允许 [0-9A-Za-z.-]
if ! printf "%s" "$ver" | grep -q -E "^[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.-]+)?$"; then
  echo "未能从安装脚本解析版本（解析结果: \${ver:-空}）" >&2
  exit 1
fi
case "$ver" in
  *..*) echo "版本号非法: $ver" >&2; exit 1 ;;
esac
mkdir -p ${CURSOR_INSTALL_ROOT}/versions
stage="${CURSOR_INSTALL_ROOT}/versions/.tmp.\$\$"
rm -rf "$stage"
mkdir -p "$stage"
url="https://downloads.cursor.com/lab/\${ver}/\${os}/\${arch}/agent-cli-package.tar.gz"
echo "下载 \$url"
curl -fsSL "$url" | tar --strip-components=1 -xzf - -C "$stage"
dest="${CURSOR_INSTALL_ROOT}/versions/\$ver"
# 先备份同版本号的旧目录，切换完成后再删：
# 直接在 mv 之前 rm -rf 会留下一段"当前版本不存在"的窗口，
# 这期间软链悬空，检测会把已装好的工具报成「未安装」。
old=""
if [ -e "$dest" ]; then
  old="${CURSOR_INSTALL_ROOT}/versions/.old.\$\$"
  rm -rf "$old"
  mv "$dest" "$old"
fi
mv "$stage" "$dest"
stage=""
chmod -R a+rX "$dest"
chmod a+rx "$dest/cursor-agent"
ln -sfn "$dest/cursor-agent" ${CURSOR_PUBLIC_BIN}
if [ -n "$old" ]; then rm -rf "$old"; fi
# 清理历史版本：按修改时间倒序保留最近 ${CURSOR_KEEP_VERSIONS} 个（始终跳过当前刚安装的 $ver），
# 避免同日多构建按 hash 排序时误删新安装版本。
kept=1
for dir in $(ls -1t "${CURSOR_INSTALL_ROOT}/versions" | grep -v "^[.]" || true); do
  if [ "$dir" = "$ver" ]; then continue; fi
  kept=$((kept + 1))
  if [ "$kept" -gt ${CURSOR_KEEP_VERSIONS} ]; then
    rm -rf "${CURSOR_INSTALL_ROOT}/versions/\$dir"
    echo "已清理旧版本 \$dir"
  fi
done
'`;

// Muse Code（Meta 出品的 AI 编程 CLI），非 npm 包，通过官方脚本分发原生二进制。
// 安装脚本默认装进 $HOME/.local/bin（muse launcher + muse-bin-<version> + .muse-version），
// 最新版本查询 muse-stable 渠道 manifest JSON 的 version 字段（如 "1.4.14-R7309.1"）。
// 注意 npm 上的 @muse-code/sdk 只是 TypeScript SDK（版本号与 CLI 的 X.Y.Z 前缀同步），
// 不是 CLI 本身，不能用于检测 CLI 精确版本。
// 本地版本优先读安装目录里的 .muse-version（内容即完整版本号，如 "1.4.14-R7309.1"），
// 读不到再执行 muse --version。该输出是 "Muse Code 1.4.14 (1.4.14-R7309.1)"，
// 需用 MUSE_LOCAL_VERSION_RE 提取括号内完整版本。更新时重新执行官方安装脚本
// （脚本会同步更新 launcher 与二进制，旧版二进制自动清理，只保留当前版）。
// muse 自带后台自更新（默认每小时检查一次），这里提供手动触发入口。
const MUSE_INSTALL_SCRIPT = "https://dev.meta.ai/install.sh";
const MUSE_CHANNEL_MANIFEST_URL =
    "https://api.meta.ai/muse-code/channels/muse-stable";
// 相对真实用户 home 的版本文件。直接读它，避免为了检测去启动 414MB 的二进制
// （launcher 在 --version 时还会顺带做后台更新检查），也避免 PATH 上更靠前的
// 同名命令（例如发行版里另一个叫 muse 的程序）把已安装的 Muse Code 报成别的版本。
const MUSE_VERSION_FILE = path.join(".local", "bin", ".muse-version");
// 本地版本输出中的完整版本号在括号内，直接用通用提取会命中第一个短号 "1.4.14"，
// 与远端的 "1.4.14-R7309.1" 比较会被误判为「本地较新」而永远跳过更新。
const MUSE_LOCAL_VERSION_RE = /\((\d+\.\d+\.\d+-R[0-9]+(?:\.[0-9]+)?)\)/;

// Playground CLI（玻尔科学 The Playground 平台 CLI，命令名 playground）：
// 私有包 @paper2arm/playground-cli 未发布到公共 npm，通过官网安装脚本分发：
// https://play.bohrium.com/install.sh 中包含当前 tarball URL 与版本号
// （如 paper2arm-playground-cli-0.1.61.tgz），脚本校验 SHA256 后通过 npm install -g
// 全局安装 playground 与最新 @dptech-corp/bohr-cli（需要 Node.js 20+）。
const PLAYGROUND_INSTALL_SCRIPT = "https://play.bohrium.com/install.sh";
const PLAYGROUND_INSTALL_VERSION_RE =
    /paper2arm-playground-cli-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz/;
const PLAYGROUND_UPDATE_CMD = `bash -c 'set -euo pipefail; curl -fsSL ${PLAYGROUND_INSTALL_SCRIPT} | bash'`;

// Doubao CLI（字节跳动出品的豆包命令行工具，npm 包 @bytedance/doubao-cli，命令名 doubao）：
// npm 包体本身仅为 JS 启动器，postinstall 脚本（scripts/install.cjs）会下载约 244MB 的原生运行时
// 并解压到用户数据目录（Linux 下为 ${XDG_DATA_HOME:-$HOME/.local/share}/doubao_cli/app/current），
// 且严格校验该目录属主等于当前 uid（mode 0700）。
// 因此 sudo 下不能让 root 直接执行 postinstall，需拆分为两步：root 全局安装 npm 包（--ignore-scripts）+
// 真实用户执行 scripts/install.cjs；本地版本优先读取真实用户目录下的 current/manifest.json。
const DOUBAO_MANIFEST_REL = path.join(".local", "share", "doubao_cli", "app", "current", "manifest.json");
const DOUBAO_XDG_MANIFEST_REL = path.join("doubao_cli", "app", "current", "manifest.json");

// 工具配置：显示名称、可执行命令、npm 包名、版本参数、更新命令
// 字段说明：
//   - type: 'npm'（默认，走 npm view / npm install -g）| 'script'（非 npm 包，自定义 manifest 查询 + 安装脚本）
//   - pkg: npm 包名（仅 type='npm' 时使用）
//   - npmTag: npm dist-tag（仅 type='npm' 时使用，默认 latest）
//   - updateCmd: 实际执行的更新命令（sh -c <updateCmd>）。npm 类型工具不在此写死，
//     由 getAllTools() 根据当前镜像源动态生成，便于切换镜像源后立即生效。
//   - manifestBase: manifest JSON 基础 URL（仅 type='script' 时使用）
//   - latestTextUrl: 纯文本版本号 URL（仅 type='script' 时使用，如 mimo）
//   - versionSourceUrl / versionSourceRe: 从安装脚本等文本里用正则捕获版本
//     （仅 type='script'；versionSourceRe 的第 1 个捕获组即版本号）
//   - localVersionFrom: 'symlink' 时优先从命令软链的真实路径提取版本，
//     提取失败再回退执行 versionArg。symlinkVersionRe 的第 1 个捕获组即版本号。
//   - localVersionRe: 本地版本输出的提取正则（第 1 个捕获组即版本号）。
//     用于输出中包含多个版本号、通用提取会命中错误一个的场景
//     （如 Muse 的 "Muse Code 1.4.14 (1.4.14-R7309.1)"）；匹配失败回退通用提取。
//   - versionFile: 相对真实用户 home 的版本文件。存在且同目录有对应命令时，
//     优先用它作为本地版本，不再执行命令。
//   - homeManifest: 相对真实用户 home（及 XDG_DATA_HOME）的运行时 manifest JSON 配置
//     （{ relPath, xdgRelPath?, binaryName? }）。需同时满足 PATH 上存在 cmd 与运行时二进制可执行。
//   - homePostinstall: npm 全局包但 postinstall 需在真实用户 $HOME 下执行的配置
//     （{ script, chmodTarget? }），sudo 下拆分为 root --ignore-scripts 安装 + 真实用户运行脚本。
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
        // CodeBuddy：国内版与海外版共用同一个 npm 包与 codebuddy 命令，
        // 差异仅在登录站点（Chinese Site / International Site），无法分成两个可执行入口，
        // 因此只保留一个条目统一检测与更新。
        id: "codebuddy",
        name: "CodeBuddy",
        cmd: "codebuddy",
        pkg: "@tencent-ai/codebuddy-code",
        versionArg: "--version",
    },
    {
        id: "cnb",
        name: "CNB CLI",
        cmd: "cnb",
        pkg: "@cnbcool/cnb-cli",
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
        updateCmd: AGY_UPDATE_CMD,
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
        // Qoder CLI（海外），非 npm 包：
        // - 本地版本：执行 qodercli --version
        // - 最新版本：查询海外 manifest JSON 的 latest 字段
        // - 更新：重新执行官方安装脚本（脚本装进 $HOME/.qoder，见 homeInstall 说明）
        id: "qodercli",
        name: "Qoder CLI (海外)",
        cmd: "qodercli",
        versionArg: "--version",
        type: "script",
        manifestUrl: QODERCLI_MANIFEST_URL,
        manifestVersionKey: "latest",
        homeInstall: true,
        // --force：已安装时强制覆盖升级（与官方「使用安装脚本升级」一致）
        updateCmd: `curl -fsSL ${QODERCLI_INSTALL_SCRIPT} | bash -s -- --force`,
    },
    {
        // Qoder CLI CN（国内），npm 包 @qodercn-ai/qoderclicn（同时提供 qoderclicn / qodercn 命令）。
        // 走 npm 全局安装而非官方脚本：sudo 下由 root 装进 /usr/local/bin，
        // 该目录在 sudo 的 secure_path 内，因此安装后 `sudo qoderclicn` 可直接运行。
        id: "qoderclicn",
        name: "Qoder CLI CN",
        cmd: "qoderclicn",
        pkg: "@qodercn-ai/qoderclicn",
        versionArg: "--version",
    },
    {
        // MiMo Code，非 npm 包：
        // - 本地版本：执行 mimo --version
        // - 最新版本：查询 FDS latest 纯文本文件（见 latestTextUrl）
        // - 更新：重新执行官方安装脚本（脚本固定装进 $HOME/.mimocode/bin，见 homeInstall 说明）
        id: "mimo",
        name: "MiMo Code",
        cmd: "mimo",
        versionArg: "--version",
        type: "script",
        latestTextUrl: MIMO_LATEST_URL,
        // 官方安装脚本无条件安装到 $HOME/.mimocode/bin 并改写用户 shell profile，
        // sudo 下必须以真实用户身份执行，否则会装进 /root 而检测查的是真实用户的 home
        homeInstall: true,
        updateCmd: `curl -fsSL ${MIMO_INSTALL_SCRIPT} | bash`,
    },
    {
        // Cursor CLI，非 npm 包：
        // - 本地版本：优先读 /usr/local/bin/cursor-agent 软链指向的版本目录，
        //   避免启动完整 CLI（--version 会拉起 Node 进程，可能被已有实例拖住）
        // - 最新版本：拉取官方安装脚本，从下载 URL 提取版本号
        // - 更新：以 root 下载同一安装包，装到 /usr/local/share/cursor-agent，
        //   并在 /usr/local/bin 建立 cursor-agent 软链（见 CURSOR_UPDATE_CMD）
        id: "cursor",
        name: "Cursor CLI",
        cmd: "cursor-agent",
        versionArg: "--version",
        type: "script",
        versionSourceUrl: CURSOR_INSTALL_SCRIPT,
        versionSourceRe: CURSOR_INSTALL_VERSION_RE,
        localVersionFrom: "symlink",
        symlinkVersionRe: CURSOR_SYMLINK_VERSION_RE,
        // 本地版本优先从这个固定路径解析（不走 PATH），避免用户级旧副本遮蔽
        publicBinPath: CURSOR_PUBLIC_BIN,
        // 版本号是「日期-构建号」形态（2026.10.22-27dcf5f），连字符后面是构建 hash
        // 而不是语义化预发布标识：同一日期会重打不同 hash 的构建，
        // 按 semver 规则比较会把新 hash 判成「预发布」→ 本地被判定更新 → 永远跳过更新。
        versionScheme: "calendar-build",
        updateCmd: CURSOR_UPDATE_CMD,
        // 185MB 安装包 + 解压：固定 10 分钟总时长在慢速链路上会误杀，
        // 放宽到 45 分钟；同时启用空闲超时，彻底没输出 3 分钟才算卡死。
        updateTimeout: 45 * 60 * 1000,
        updateIdleTimeout: 3 * 60 * 1000,
    },
    {
        // Command Code，npm 包（学习用户编码偏好的 coding agent），
        // 提供 cmd / cmdc / command-code / commandcode 多个可执行命令，
        // 这里用与包名一致的 command-code 做版本检测
        id: "commandcode",
        name: "Command Code",
        cmd: "command-code",
        pkg: "command-code",
        versionArg: "--version",
    },
    {
        // Cline CLI，npm 包 cline（平台二进制通过 optionalDependencies 下发）
        // 本地版本：cline --version（也接受子命令 cline version，输出均为纯版本号）
        id: "cline",
        name: "Cline CLI",
        cmd: "cline",
        pkg: "cline",
        versionArg: "--version",
    },
    {
        // DeepSeek 官方 Harness CLI，npm 包 @deepseek-ai/dsh，命令名为 dsh。
        // latest 目前是预发布号（如 0.2.1-rc.2），版本比较按 semver 预发布规则处理。
        id: "dsh",
        name: "DeepSeek dsh",
        cmd: "dsh",
        pkg: "@deepseek-ai/dsh",
        versionArg: "--version",
    },
    {
        // MiniMax Code CLI，npm 包 @minimax-ai/code，命令名为 mcode。
        // 安装命令即 npm install -g @minimax-ai/code（镜像源与 @latest 由 getAllTools 补上）。
        id: "minimax",
        name: "MiniMax Code",
        cmd: "mcode",
        pkg: "@minimax-ai/code",
        versionArg: "--version",
    },
    {
        // Muse Code，非 npm 包：
        // - 本地版本：优先读 ~/.local/bin/.muse-version；没有该文件时执行 muse --version，
        //   用 localVersionRe 提取括号内完整版本
        //   （如 "Muse Code 1.4.14 (1.4.14-R7309.1)" 中的 1.4.14-R7309.1）
        // - 最新版本：查询 muse-stable 渠道 manifest JSON 的 version 字段
        // - 比较：versionScheme=muse-release，R 构建号按数值比较
        // - 更新：重新执行官方安装脚本（脚本固定装进 $HOME/.local/bin，见 homeInstall 说明）
        id: "muse",
        name: "Muse Code",
        cmd: "muse",
        versionArg: "--version",
        type: "script",
        manifestUrl: MUSE_CHANNEL_MANIFEST_URL,
        manifestVersionKey: "version",
        versionFile: MUSE_VERSION_FILE,
        localVersionRe: MUSE_LOCAL_VERSION_RE,
        versionScheme: "muse-release",
        // 官方安装脚本默认装进 $HOME/.local/bin 并改写用户 shell profile，
        // sudo 下必须以真实用户身份执行，否则会装进 /root 而检测查的是真实用户的 home
        homeInstall: true,
        updateCmd: `curl -fsSL ${MUSE_INSTALL_SCRIPT} | bash`,
        // 安装脚本在 stderr 不是终端时用 curl --silent 下载约 414MB 二进制，
        // 整段下载没有任何输出。空闲超时会把正常下载当成卡死杀掉，
        // 所以这里只放宽总时长，不启用空闲超时。
        updateTimeout: 60 * 60 * 1000,
    },
    {
        // n（Node.js 版本管理工具），通过 npm install -g n 全局安装，
        // 走 npm 类型检测与更新（非独立安装脚本方式）。
        id: "n",
        name: "n",
        cmd: "n",
        pkg: "n",
        versionArg: "--version",
    },
    {
        // Yarn（Node.js 包管理器），npm 包 yarn，命令名为 yarn。
        // 若系统启用了 corepack，在含 packageManager 字段的项目目录里执行 yarn --version
        // 会按项目配置返回版本，因此本地检测在临时目录执行，避开项目级配置干扰。
        id: "yarn",
        name: "Yarn",
        cmd: "yarn",
        pkg: "yarn",
        versionArg: "--version",
        checkCwd: os.tmpdir(),
    },
    {
        // 玻尔科学（Bohrium）科学计算平台 CLI，npm 包 @dptech-corp/bohr-cli，
        // 可执行命令名为 bohr（平台二进制通过 optionalDependencies 下发）。
        // 本地版本：bohr --version（输出 "bohr version x.y.z"）。
        id: "bohr",
        name: "Bohrium (玻尔)",
        cmd: "bohr",
        pkg: "@dptech-corp/bohr-cli",
        versionArg: "--version",
    },
    {
        // Playground CLI（玻尔科学 The Playground 平台 CLI），非公共 npm 包：
        // - 本地版本：执行 playground --version（输出纯版本号如 "0.1.61"）
        // - 最新版本：拉取官方安装脚本，从 tarball URL 提取版本号
        // - 更新：执行官方安装脚本（sudo 下由 npm install -g 全局安装，需 Node.js 20+）
        id: "playground",
        name: "Playground CLI",
        cmd: "playground",
        versionArg: "--version",
        type: "script",
        versionSourceUrl: PLAYGROUND_INSTALL_SCRIPT,
        versionSourceRe: PLAYGROUND_INSTALL_VERSION_RE,
        updateCmd: PLAYGROUND_UPDATE_CMD,
    },
    {
        // Doubao CLI（豆包 CLI），npm 包 @bytedance/doubao-cli，命令名为 doubao。
        // 要求 Node.js 18+，Linux 仅支持 x64；postinstall 会下载约 244MB 原生运行时到用户目录。
        id: "doubao",
        name: "Doubao CLI",
        cmd: "doubao",
        pkg: "@bytedance/doubao-cli",
        versionArg: "--version",
        homeManifest: {
            relPath: DOUBAO_MANIFEST_REL,
            xdgRelPath: DOUBAO_XDG_MANIFEST_REL,
            binaryName: "doubao",
        },
        homePostinstall: {
            script: "scripts/install.cjs",
            chmodTarget: "scripts/run.cjs",
        },
        // 原生运行时约 244MB，install.cjs 内置 curl --max-time 600 --retry 2（最多 3 轮），
        // 放宽总超时到 35 分钟避免慢速链路误杀。
        updateTimeout: 35 * 60 * 1000,
    },
];

function shellQuote(arg) {
    return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

function isSudoRealUser(ctx = {}) {
    const user = ctx.user !== undefined ? ctx.user : getRealUser();
    const uid =
        ctx.uid !== undefined
            ? ctx.uid
            : typeof process.getuid === "function"
              ? process.getuid()
              : null;
    return !!(user && user !== "root" && uid === 0);
}

// sudo 下以真实用户身份执行安装到 $HOME 的脚本命令。
// 背景：Qoder CLI（海外）/ MiMo / Muse 官方安装脚本固定装进 $HOME
// （~/.qoder、~/.mimocode、~/.local/bin 等），
// 若以 root 直接执行会装进 /root，而版本检测（ensurePath）查的是真实用户的 home，
// 导致更新"成功"后检测仍停留在旧版、永远提示可更新。包一层 sudo -u <真实用户> -H
// 后，安装位置与文件属主都与检测路径一致。非 sudo 场景（普通用户、无 SUDO_USER
// 的 root 直登）原样返回。
function wrapHomeInstallForRealUser(cmd) {
    if (isSudoRealUser()) {
        return `sudo -u ${shellQuote(getRealUser())} -H bash -c ${shellQuote(cmd)}`;
    }
    return cmd;
}

// 为「npm 全局包 + postinstall 安装原生运行时到 $HOME」的工具（如 Doubao CLI）生成更新命令。
// - 非 sudo 场景（普通用户或无 SUDO_USER 的 root 直登）：直接执行 npm install -g --foreground-scripts。
// - sudo 场景：先以 root 执行 npm install -g --ignore-scripts 安装全局启动器与 /usr/local/bin 命令，
//   再以真实用户身份（sudo -u <user> -H）运行 postinstall 脚本，避免运行时被装进 /root 或命中
//   目录属主校验失败；执行前临时移交 chmodTarget（如 scripts/run.cjs）属主，退出时通过 trap 恢复。
function buildNpmHomePostinstallCmd(tool, registry, tag = "latest", ctx = {}) {
    const pkgSpec = `${tool.pkg}@${tag}`;
    if (!isSudoRealUser(ctx)) {
        return `npm install -g ${pkgSpec} --registry=${registry} --foreground-scripts`;
    }
    const user = ctx.user !== undefined ? ctx.user : getRealUser();
    const userInfo = ctx.userInfo !== undefined ? ctx.userInfo : getRealUserInfo();
    const realHome =
        (userInfo && userInfo.home) || (ctx.realHome !== undefined ? ctx.realHome : getRealHome());
    const chownTarget =
        userInfo && userInfo.uid !== null && userInfo.gid !== null
            ? `${userInfo.uid}:${userInfo.gid}`
            : user;
    const postinstallScript = tool.homePostinstall.script;
    const chmodTarget = tool.homePostinstall.chmodTarget || "";

    const lines = [
        "set -euo pipefail",
        `npm install -g ${shellQuote(pkgSpec)} --registry=${shellQuote(registry)} --ignore-scripts`,
        "pkg_root=$(npm root -g)",
        `pkg_dir="$pkg_root/${tool.pkg}"`,
        `install_script="$pkg_dir/${postinstallScript}"`,
        "node_bin=$(command -v node)",
        'if [ -f "$install_script" ]; then',
    ];
    if (chmodTarget) {
        lines.push(
            `  run_script="$pkg_dir/${chmodTarget}"`,
            '  orig_owner=""',
            "  cleanup() {",
            '    if [ -n "$orig_owner" ] && [ -e "$run_script" ] && [ ! -L "$run_script" ]; then',
            '      chown "$orig_owner" "$run_script" 2>/dev/null || true',
            '      chmod 755 "$run_script" 2>/dev/null || true',
            "    fi",
            "  }",
            "  trap cleanup EXIT",
            '  if [ -f "$run_script" ] && [ ! -L "$run_script" ]; then',
            '    orig_owner=$(stat -c "%u:%g" "$run_script" 2>/dev/null || echo "0:0")',
            `    chown ${shellQuote(chownTarget)} "$run_script"`,
            "  fi",
        );
    }
    lines.push(
        '  env_args=("PATH=$PATH")',
        "  for v in http_proxy https_proxy no_proxy all_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY; do",
        '    if [ -n "${!v:-}" ]; then env_args+=("$v=${!v}"); fi',
        "  done",
    );
    if (realHome) {
        const homePrefix = realHome.endsWith("/") ? realHome : `${realHome}/`;
        lines.push(
            '  if [ -n "${XDG_DATA_HOME:-}" ]; then',
            '    case "$XDG_DATA_HOME" in',
            `      ${shellQuote(realHome)}|${shellQuote(homePrefix)}*) env_args+=("XDG_DATA_HOME=$XDG_DATA_HOME") ;;`,
            "    esac",
            "  fi",
        );
    }
    lines.push(
        `  sudo -u ${shellQuote(user)} -H env "\${env_args[@]}" "$node_bin" "$install_script"`,
        'elif [ -f "$pkg_dir/package.json" ] && "$node_bin" -e \'const p = require(process.argv[1]); process.exit(p.scripts && p.scripts.postinstall ? 0 : 1)\' "$pkg_dir/package.json" 2>/dev/null; then',
        `  npm rebuild -g ${shellQuote(tool.pkg)} --foreground-scripts`,
        "fi",
    );
    return `bash -c ${shellQuote(lines.join("\n"))}`;
}

// 获取所有工具（内置 + 用户自定义），并根据当前镜像源动态生成 npm 类型工具的 updateCmd。
// 同一条 updateCmd 既用于首次安装也用于更新（npm install -g 对两种场景都适用）。
function getAllTools() {
    const registry = getCurrentRegistry();
    const custom = loadCustomTools().map((t) => ({ ...t, isCustom: true }));
    const builtin = TOOLS.map((t) => ({ ...t, isCustom: false }));
    return [...builtin, ...custom].map((t) => {
        if (t.type === "script" || t.type === "release") {
            // agy/atomcode 装到 /usr/local/bin（系统级），无需切换用户；
            // 仅装到 $HOME 的脚本工具（qodercli / mimo / muse）在 sudo 下需以真实用户执行
            if (t.homeInstall) return { ...t, updateCmd: wrapHomeInstallForRealUser(t.updateCmd) };
            return t;
        }
        const tag = t.npmTag || "latest";
        if (t.homePostinstall) {
            return { ...t, updateCmd: buildNpmHomePostinstallCmd(t, registry, tag) };
        }
        return { ...t, updateCmd: `npm install -g ${t.pkg}@${tag} --registry=${registry}` };
    });
}

const activeChildren = new Set();

function appendTail(acc, chunk, limit) {
    const next = acc + chunk;
    if (!limit || next.length <= limit) return next;
    return next.slice(next.length - limit);
}

// 按行缓冲流式输出，避免 chunk 在行中间截断造成日志碎片化；同一行内 \r 只保留最后片段。
function createLineEmitter(onLine) {
    let buffer = "";
    const emitLine = (raw) => {
        const parts = raw.split("\r");
        const final = parts[parts.length - 1];
        if (final) onLine(final);
    };
    return {
        push(chunk) {
            buffer += chunk.replace(/\r\n/g, "\n");
            let idx;
            while ((idx = buffer.indexOf("\n")) !== -1) {
                emitLine(buffer.slice(0, idx));
                buffer = buffer.slice(idx + 1);
            }
        },
        flush() {
            if (buffer) {
                emitLine(buffer);
                buffer = "";
            }
        },
    };
}

// 终止所有仍在运行中的子进程组（供强制退出时清理孤儿进程）
function killActiveChildren() {
    for (const child of activeChildren) {
        killProcessGroup(child, "SIGTERM");
    }
}

// 执行命令并返回输出字符串
// options:
//   - shell: 是否通过 shell 执行（默认 false）
//   - timeout: 超时毫秒（默认 CHECK_TIMEOUT）
//   - idleTimeout: 无输出空闲超时毫秒（0 表示不启用）
//   - ignoreError: 非零退出码是否视为成功（用于容错读取版本）
//   - onData: 实时输出回调（用于更新时流式输出）
//   - lineBuffered: 是否按行缓冲后再回调 onData（默认 false）
//   - env: 子进程环境变量（默认 process.env）
//   - cwd: 子进程工作目录（默认继承当前进程）
function execCommand(command, args = [], options = {}) {
    return new Promise((resolve, reject) => {
        // Linux 下直接 spawn，不再需要原 Windows 版的 cmd.exe 分支。
        // detached：让子进程成为独立进程组的组长，超时时可以整组击杀。
        // shell:true 时真正干活的是 /bin/sh 派生的 curl / tar / npm 等子进程，
        // 只杀 sh 会留下一堆孤儿继续运行（例如 Cursor 的 185MB 下载），
        // 用户再次触发更新时两个进程会抢同一个版本目录。
        // stdio[0]="ignore"：关闭标准输入，防止 corepack 等命令遇到交互提示时无限等待。
        const spawnOpts = {
            env: options.env || process.env,
            shell: options.shell || false,
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
        };
        if (options.cwd) spawnOpts.cwd = options.cwd;
        const child = spawn(command, args, spawnOpts);
        activeChildren.add(child);

        let stdout = "";
        let stderr = "";
        let settled = false;
        let exited = false;

        const captureLimit = options.onData ? MAX_ERROR_CAPTURE_BYTES : 0;
        const stdoutEmitter =
            options.onData && options.lineBuffered ? createLineEmitter(options.onData) : null;
        const stderrEmitter =
            options.onData && options.lineBuffered ? createLineEmitter(options.onData) : null;

        const timeoutMs = options.timeout || CHECK_TIMEOUT;
        // idleTimeout：多久没有收到任何输出就判定卡死（0 表示不启用）。
        // 大文件下载的合理耗时上不封顶（185MB 在慢速链路上可能要半小时），
        // 用固定总时长会误杀正常下载；真正卡死时输出会完全停止，用空闲计时更准。
        const idleTimeoutMs = options.idleTimeout || 0;
        let hardTimer = null;
        let idleTimer = null;

        const clearTimers = () => {
            if (hardTimer) clearTimeout(hardTimer);
            if (idleTimer) clearTimeout(idleTimer);
            hardTimer = null;
            idleTimer = null;
        };

        // 先 SIGTERM 让子进程自己清理（Cursor 的脚本带 EXIT trap），再 SIGKILL 兜底
        const fail = (err) => {
            if (settled) return;
            settled = true;
            clearTimers();
            killProcessGroup(child, "SIGTERM");
            const killer = setTimeout(() => {
                if (!exited) killProcessGroup(child, "SIGKILL");
            }, 3000);
            if (typeof killer.unref === "function") killer.unref();
            reject(err);
        };

        // 绝对上限：防止子进程持续输出但不结束（无限重试、死循环刷日志）
        hardTimer = setTimeout(() => {
            fail(new Error(`命令执行超时（${timeoutMs / 1000}s）`));
        }, timeoutMs);

        // 空闲计时：每收到一次输出就重置
        const armIdleTimer = () => {
            if (!idleTimeoutMs) return;
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                fail(new Error(`命令无输出超时（${idleTimeoutMs / 1000}s 内没有任何输出）`));
            }, idleTimeoutMs);
        };
        armIdleTimer();

        child.stdout.on("data", (data) => {
            const text = data.toString();
            stdout = appendTail(stdout, text, captureLimit);
            armIdleTimer();
            if (stdoutEmitter) stdoutEmitter.push(text);
            else if (options.onData) options.onData(text);
        });

        child.stderr.on("data", (data) => {
            const text = data.toString();
            stderr = appendTail(stderr, text, captureLimit);
            armIdleTimer();
            if (stderrEmitter) stderrEmitter.push(text);
            else if (options.onData) options.onData(text);
        });

        child.on("error", (err) => {
            exited = true;
            activeChildren.delete(child);
            if (settled) return;
            settled = true;
            clearTimers();
            // 映射为 shell 的标准退出码，便于上层统一判断：
            //   ENOENT（命令不存在）-> 127
            //   EACCES（文件存在但不可执行 / 被安全策略拦截）-> 126
            if (err.code === "ENOENT") err.exitCode = 127;
            else if (err.code === "EACCES") err.exitCode = 126;
            reject(err);
        });

        child.on("close", (code) => {
            exited = true;
            activeChildren.delete(child);
            if (stdoutEmitter) stdoutEmitter.flush();
            if (stderrEmitter) stderrEmitter.flush();
            if (settled) return;
            settled = true;
            clearTimers();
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

// 向子进程所在的整个进程组发信号。
// 配合 spawn 的 detached 选项：子进程是组长，-pid 即整组（含 curl / tar / npm 等孙进程）。
// 进程组已不存在时（子进程已退出、组被回收）退回单进程 kill，失败则说明目标已退出。
function killProcessGroup(child, signal) {
    if (!child.pid) return;
    try {
        process.kill(-child.pid, signal);
        return;
    } catch {
        // ESRCH：组已不存在；EPERM：无权限，退回单进程尝试
    }
    try {
        child.kill(signal);
    } catch {
        // 进程已退出，忽略
    }
}

// 从版本输出中提取纯语义化版本号
// 部分 CLI 会在版本号前后附带工具名等文字，如 "2.1.201 (Claude Code)" 或
// "codex-cli 0.142.5"，需要先提纯再比较，否则永远判定为不相等
function extractVersionNumber(text) {
    if (!text) return null;
    const match = String(text).match(
        /\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z.-]+)?/,
    );
    return match ? match[0] : String(text).trim();
}

// 比较两个语义化版本号：a < b 返回 -1，相等返回 0，a > b 返回 1
// 无法解析成 x.y.z 形式时返回 null，由调用方回退到"字符串不等即视为可更新"的旧逻辑。
// 需要真正的大小比较而非简单的不等判断：镜像源同步滞后时（例如淘宝源上的
// @xai-official/grok 仍停留在旧版），本地版本可能比"最新版本"更新，
// 此时若判定为可更新，一键更新实际执行的是降级安装。
function compareVersions(a, b) {
    const parse = (v) => {
        const cleaned = String(v || "").trim().replace(/^v/i, "").split("+")[0];
        const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/);
        if (!m) return null;
        return {
            nums: [+m[1], +m[2], +m[3], m[4] === undefined ? 0 : +m[4]],
            pre: m[5] || "",
        };
    };
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) return null;
    for (let i = 0; i < 4; i++) {
        if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
    }
    // 主版本号相同时按 semver 规则：带预发布标识的版本小于同号正式版。
    // 预发布标识按点分段比较：纯数字段按数值（rc.2 < rc.10），数字段低于非数字段。
    if (pa.pre === pb.pre) return 0;
    if (!pa.pre) return 1;
    if (!pb.pre) return -1;
    return comparePrerelease(pa.pre, pb.pre);
}

function comparePrerelease(a, b) {
    const as = a.split(".");
    const bs = b.split(".");
    const len = Math.max(as.length, bs.length);
    for (let i = 0; i < len; i++) {
        if (i >= as.length) return -1;
        if (i >= bs.length) return 1;
        const ai = as[i];
        const bi = bs[i];
        const an = /^\d+$/.test(ai);
        const bn = /^\d+$/.test(bi);
        if (an && bn) {
            if (ai !== bi) return Number(ai) < Number(bi) ? -1 : 1;
            continue;
        }
        if (an !== bn) return an ? -1 : 1;
        if (ai !== bi) return ai < bi ? -1 : 1;
    }
    return 0;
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

function isExecutableFile(filePath) {
    try {
        if (!fs.statSync(filePath).isFile()) return false;
        fs.accessSync(filePath, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

// 在 PATH 中查找命令的第一个可执行文件（不启动它）
function findOnPath(cmd) {
    const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
        const candidate = path.join(dir, cmd);
        if (isExecutableFile(candidate)) return candidate;
    }
    return null;
}

// 从命令软链的真实路径提取版本。Cursor CLI 的公共安装软链指向
// /usr/local/share/cursor-agent/versions/<version>/cursor-agent。
// 找不到命令、软链损坏或路径里没有版本号时返回 null，由调用方回退到 --version。
function readSymlinkVersion(tool) {
    if (tool.localVersionFrom !== "symlink" || !tool.symlinkVersionRe) return null;
    // 优先读公共安装位置，而不是在 PATH 里找第一个 cursor-agent：
    // 用户自己用官方脚本装过（~/.local/bin/cursor-agent）时，user 目录可能排在
    // /usr/local/bin 前面，读到的是那份旧副本，而更新只写公共目录 →
    // 表现为「每次都提示可更新、更新成功但版本号不变」的死循环。
    const preferred = tool.publicBinPath;
    let bin = null;
    if (preferred && isExecutableFile(preferred)) {
        bin = preferred;
    } else {
        bin = findOnPath(tool.cmd);
    }
    if (!bin) return null;
    let resolved;
    try {
        resolved = fs.realpathSync(bin);
    } catch {
        return null;
    }
    const match = resolved.match(tool.symlinkVersionRe);
    if (!match) return null;
    const version = match[1];
    // 记录实际命中的路径与是否被遮蔽，供上层提示用户清理用户级旧副本
    const shadowed = findOnPath(tool.cmd);
    return {
        installed: true,
        version,
        normalizedVersion: extractVersionNumber(version),
        shadowedBy: findShadow(preferred, shadowed),
    };
}

// 判断 PATH 命中的 cursor-agent 是否与公共安装位置不是同一份文件。
// 不一致时返回 PATH 命中的路径（用户级旧副本），用于提示清理。
function findShadow(preferred, onPath) {
    if (!preferred || !onPath) return null;
    try {
        return fs.realpathSync(preferred) === fs.realpathSync(onPath) ? null : onPath;
    } catch {
        return onPath;
    }
}

// 从真实用户 home 下的版本文件读取本地版本。
// 文件不存在、为空，或同目录没有对应命令时返回 null，由调用方回退到执行命令。
function readHomeVersionFile(tool) {
    if (!tool.versionFile) return null;
    const filePath = path.join(getRealHome(), tool.versionFile);
    let text;
    try {
        text = fs.readFileSync(filePath, "utf-8");
    } catch {
        return null;
    }
    const version = text.split(/\r?\n/)[0].trim();
    if (!version) return null;
    const bin = path.join(path.dirname(filePath), tool.cmd);
    if (!isExecutableFile(bin)) return null;
    // PATH 上更靠前的同名命令不是这份安装时记下来，检测日志会提示用户。
    return {
        installed: true,
        version,
        normalizedVersion: version,
        shadowedBy: findShadow(bin, findOnPath(tool.cmd)),
    };
}

function resolveHomeManifestCandidates(tool, ctx = {}) {
    if (!tool.homeManifest || !tool.homeManifest.relPath) return [];
    const realHome = ctx.realHome !== undefined ? ctx.realHome : getRealHome();
    const candidates = [];
    const xdgDataHome = ctx.xdgDataHome !== undefined ? ctx.xdgDataHome : process.env.XDG_DATA_HOME;
    const isSudo = isSudoRealUser(ctx);
    const homePrefix = realHome.endsWith(path.sep) ? realHome : `${realHome}${path.sep}`;
    if (
        tool.homeManifest.xdgRelPath &&
        xdgDataHome &&
        path.isAbsolute(xdgDataHome) &&
        (!isSudo || xdgDataHome === realHome || xdgDataHome.startsWith(homePrefix))
    ) {
        candidates.push(path.join(xdgDataHome, tool.homeManifest.xdgRelPath));
    }
    const homeCandidate = path.join(realHome, tool.homeManifest.relPath);
    if (!candidates.includes(homeCandidate)) candidates.push(homeCandidate);
    return candidates;
}

// 从真实用户 home 下的运行时 manifest.json 读取本地版本（如 Doubao CLI）。
// 需同时确认 PATH 上存在启动命令且运行时二进制可执行，避免残留目录被误报为已安装。
function readHomeManifestVersion(tool, ctx = {}) {
    if (!tool.homeManifest) return null;
    if (!findOnPath(tool.cmd)) return null;
    const candidates = resolveHomeManifestCandidates(tool, ctx);
    for (const manifestPath of candidates) {
        let data;
        try {
            data = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
        } catch {
            continue;
        }
        const rawVersion = data && typeof data.version === "string" ? data.version.trim() : "";
        if (!rawVersion) continue;
        if (tool.homeManifest.binaryName) {
            const binPath = path.join(path.dirname(manifestPath), tool.homeManifest.binaryName);
            if (!isExecutableFile(binPath)) continue;
        }
        return {
            installed: true,
            version: rawVersion,
            normalizedVersion: extractVersionNumber(rawVersion),
        };
    }
    return null;
}

// 检测单个工具的本地版本
// 返回 { installed, version, normalizedVersion, notFound?, error? }
async function checkLocalVersion(tool) {
    const fromLink = readSymlinkVersion(tool);
    if (fromLink) return fromLink;
    const fromFile = readHomeVersionFile(tool);
    if (fromFile) return fromFile;
    const fromManifest = readHomeManifestVersion(tool);
    if (fromManifest) return fromManifest;
    try {
        // 不走 shell：spawn 自身会按 PATH 查找可执行文件，省去一层 sh，
        // 同时避免 Node 的 DEP0190 警告与参数被 shell 二次解析的风险。
        const execOpts = tool.checkCwd && fs.existsSync(tool.checkCwd) ? { cwd: tool.checkCwd } : {};
        // 运行时依赖真实用户 $HOME 的工具（如 Doubao CLI）在 sudo 下若回退到执行命令，
        // 需在 PATH 上存在命令时切换为真实用户执行，避免 root 误读 /root 或污染真实用户目录。
        const resolvedCmd = tool.homeManifest && isSudoRealUser() ? findOnPath(tool.cmd) : null;
        const output = resolvedCmd
            ? await execCommand(
                  "sudo",
                  ["-u", getRealUser(), "-H", "env", `PATH=${process.env.PATH || ""}`, resolvedCmd, tool.versionArg],
                  execOpts,
              )
            : await execCommand(tool.cmd, [tool.versionArg], execOpts);
        const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        let version = lines[0] || "";
        // 部分工具的版本输出包含多个版本号（如 Muse 的 "Muse Code 1.4.14 (1.4.14-R7309.1)"），
        // 通用提取会命中第一个短号，需用工具专属正则提取完整版本；匹配失败回退通用提取
        let normalizedVersion = null;
        if (tool.localVersionRe) {
            const matchedLine = lines.find((l) => tool.localVersionRe.test(l));
            if (matchedLine) {
                version = matchedLine;
                normalizedVersion = matchedLine.match(tool.localVersionRe)[1];
            }
        } else {
            const versionLine = lines.find((l) => /\d+\.\d+\.\d+/.test(l));
            if (versionLine) version = versionLine;
        }
        if (!normalizedVersion) normalizedVersion = extractVersionNumber(version);
        return { installed: true, version, normalizedVersion };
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

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// 通用异步重试：fn 失败后按线性退避重试，全部失败则抛出最后一次错误。
// onRetry(err, attempt, times) 在每次重试前回调（attempt 从 1 开始），用于写日志。
async function withRetry(fn, { times = REMOTE_RETRY_TIMES, delayMs = REMOTE_RETRY_DELAY_MS, onRetry } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= times; attempt++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            if (attempt >= times) break;
            if (onRetry) onRetry(err, attempt + 1, times);
            await sleep(delayMs * (attempt + 1));
        }
    }
    throw lastErr;
}

// 检测单个工具的最新版本（远端失败自动重试）
// - type='script' 且 versionSourceUrl：从安装脚本等文本里提取版本号（如 Cursor CLI）
// - type='script' 且 latestTextUrl：拉取纯文本版本号（如 mimo 的 FDS latest）
// - type='script' 且 manifestBase/manifestUrl：查询官方 manifest JSON
// - 其他工具（npm 包）：执行 npm view <pkg>@<tag> version（tag 默认 latest）
// sendLog: 可选日志回调，用于输出重试提示
// 返回 { latest, error? }
async function checkLatestVersion(tool, sendLog) {
    try {
        return await withRetry(() => fetchLatestVersionOnce(tool), {
            onRetry: (err, attempt, times) => {
                if (sendLog) {
                    sendLog(
                        "info",
                        tool.id,
                        `${tool.name} 远端查询失败，重试 ${attempt}/${times}：${err.message}`,
                    );
                }
            },
        });
    } catch (err) {
        return { latest: null, error: err.message };
    }
}

// 单次远端版本查询；失败抛错，由 checkLatestVersion 负责重试
async function fetchLatestVersionOnce(tool) {
    // 非 npm 包：版本号嵌在安装脚本等文本里（如 Cursor CLI 的下载 URL）
    if (tool.type === "script" && tool.versionSourceUrl) {
        const text = await httpGet(tool.versionSourceUrl, CHECK_TIMEOUT);
        const match = text.match(tool.versionSourceRe);
        if (!match) throw new Error("安装脚本未包含版本号");
        return { latest: match[1] };
    }
    // 非 npm 包：纯文本版本号（如 mimo 的 FDS latest 文件，内容为 "0.1.13"）
    if (tool.type === "script" && tool.latestTextUrl) {
        const text = await httpGet(tool.latestTextUrl, CHECK_TIMEOUT);
        const version = extractVersionNumber(text);
        if (!version) throw new Error("latest 接口未返回版本号");
        return { latest: version };
    }
    // 非 npm 包：通过 HTTP 拉取 manifest JSON 解析版本字段
    // - manifestBase: 需要拼接平台字符串的基础 URL（如 agy）
    // - manifestUrl: 直接的 manifest URL，无需拼接平台（如 qodercli）
    // - manifestVersionKey: manifest 中版本号的 JSON 键名，默认 "version"（Qoder 系列使用 "latest"）
    if (tool.type === "script" && (tool.manifestBase || tool.manifestUrl)) {
        const url = tool.manifestUrl
            ? tool.manifestUrl
            : `${tool.manifestBase}/${getAgyPlatformString()}.json`;
        const text = await httpGet(url, CHECK_TIMEOUT);
        const versionKey = tool.manifestVersionKey || "version";
        const parsed = parseManifestJSON(text, versionKey);
        if (!parsed.version) throw new Error(`manifest 缺少 ${versionKey} 字段`);
        return { latest: parsed.version.trim() };
    }
    // 非 npm 包（如 atomcode）：查询 Releases API，取 tag_name 字段（如 "v4.25.9"）
    if (tool.type === "release" && tool.releaseApi) {
        const text = await httpGet(tool.releaseApi, CHECK_TIMEOUT);
        const data = JSON.parse(text);
        const tag = data && typeof data.tag_name === "string" ? data.tag_name : "";
        const version = extractVersionNumber(tag);
        if (!version) throw new Error("releases 接口缺少有效 tag_name 字段");
        return { latest: version };
    }
    // npm 包：执行 npm view <pkg>@<tag> version（使用当前选择的镜像源）。
    // 带 tag 查询，才能与安装命令（如 pkg@latest）对齐。
    const tag = tool.npmTag || "latest";
    const output = await execCommand("npm", [
        "view",
        `${tool.pkg}@${tag}`,
        "version",
        `--registry=${getCurrentRegistry()}`,
    ]);
    const latest = output.trim();
    if (!latest) throw new Error("npm view 未返回版本号");
    return { latest };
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

// HTTP GET 封装（基于 Node 内置 http/https 模块，避免引入额外依赖）
// 支持 3xx 重定向、全链路总超时及响应大小上限保护。
function httpGet(url, timeoutMs = CHECK_TIMEOUT, redirectsLeft = 5, deadline = Date.now() + timeoutMs) {
    return new Promise((resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(url);
        } catch (err) {
            reject(new Error(`无效 URL: ${err.message}`));
            return;
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            reject(new Error(`不支持的协议: ${parsed.protocol}`));
            return;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            reject(new Error(`HTTP 请求超时（${timeoutMs / 1000}s）`));
            return;
        }

        const client = parsed.protocol === "http:" ? http : https;
        let settled = false;
        let timer = null;
        const finish = (err, value) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            timer = null;
            if (err) reject(err);
            else resolve(value);
        };

        const req = client.get(
            parsed,
            { headers: { "User-Agent": "ai-code-tool-updater-tui" } },
            (res) => {
                // 跟随 3xx 重定向
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    if (redirectsLeft <= 0) {
                        finish(new Error("重定向次数过多"));
                        return;
                    }
                    let nextUrl;
                    try {
                        // Location 可能是相对路径，需基于当前 URL 解析
                        nextUrl = new URL(res.headers.location, url).toString();
                    } catch (err) {
                        finish(new Error(`无效重定向地址: ${err.message}`));
                        return;
                    }
                    if (timer) clearTimeout(timer);
                    timer = null;
                    settled = true;
                    httpGet(nextUrl, timeoutMs, redirectsLeft - 1, deadline).then(resolve, reject);
                    return;
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    finish(new Error(`HTTP ${res.statusCode}`));
                    return;
                }
                let body = "";
                let totalBytes = 0;
                res.setEncoding("utf8");
                res.on("data", (chunk) => {
                    totalBytes += Buffer.byteLength(chunk, "utf8");
                    if (totalBytes > MAX_HTTP_BODY_BYTES) {
                        const err = new Error(`HTTP 响应超过限制（${MAX_HTTP_BODY_BYTES} bytes）`);
                        res.destroy(err);
                        finish(err);
                        return;
                    }
                    body += chunk;
                });
                res.on("end", () => finish(null, body));
                res.on("error", (err) => finish(err));
            },
        );
        req.on("error", (err) => finish(err));
        timer = setTimeout(() => {
            const err = new Error(`HTTP 请求超时（${timeoutMs / 1000}s）`);
            req.destroy(err);
            finish(err);
        }, remainingMs);
    });
}

function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// manifest JSON 解析，提取 version（键名可配）/ url / sha512 字段
// 优先 JSON.parse；仅在响应体不是合法 JSON 时回退到正则提取字符串字段。
// versionKey: 版本号对应的 JSON 键名，默认 "version"；Qoder 系列的 manifest 使用 "latest"
function parseManifestJSON(text, versionKey) {
    const finalKey = versionKey || "version";
    try {
        const obj = JSON.parse(text);
        const str = (v) => (typeof v === "string" ? v : "");
        return { version: str(obj[finalKey]), url: str(obj.url), sha512: str(obj.sha512) };
    } catch {
        const get = (key) => {
            const m = text.match(new RegExp(`"${escapeRegExp(key)}"\\s*:\\s*"([^"]*)"`));
            return m ? m[1] : "";
        };
        return { version: get(finalKey), url: get("url"), sha512: get("sha512") };
    }
}

// 检测单个工具（本地版本与远端版本并行查询）
// sendLog: 可选日志回调 (type, toolId, message) => void
async function checkTool(tool, sendLog) {
    if (sendLog) sendLog("info", tool.id, `正在检测 ${tool.name} ...`);
    const [local, remote] = await Promise.all([
        checkLocalVersion(tool),
        checkLatestVersion(tool, sendLog),
    ]);
    // 两端版本都拿到了才有比较的意义
    const comparable = !!(local.installed && local.normalizedVersion && remote.latest);
    const cmp = comparable
        ? compareForTool(tool, local.normalizedVersion, remote.latest)
        : null;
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
        // 用户级旧副本（如 ~/.local/bin/cursor-agent）遮蔽了公共安装，
        // 这种情况下即使更新成功，用户实际运行的仍是旧版本
        shadowedBy: local.shadowedBy || null,
    };
    if (sendLog) {
        sendLog(
            "success",
            tool.id,
            `${tool.name}: ${local.installed ? local.version : "未安装"} -> ${remote.latest || "检测失败"}`,
        );
        if (result.shadowedBy) {
            sendLog(
                "info",
                tool.id,
                `注意：PATH 中 ${result.shadowedBy} 排在公共安装前面，该副本不会被本工具更新，建议手动删除`,
            );
        }
    }
    return result;
}

// 按工具的版本号方案选择比较策略。
// - 默认（npm 等）：标准 semver 比较
// - calendar-build（Cursor CLI）：版本形如 2026.10.22-27dcf5f，连字符后是构建 hash。
//   semver 会把 27dcf5f 当作预发布标识，于是 2026.10.22-1a2b3c4 < 2026.10.22-27dcf5f，
//   同日期重打的构建永远被判成「本地较新」而跳过更新。这类版本只有日期部分有可比性：
//   日期相同即视为无法比较（返回 null，走"不相等即可更新"），日期不同则按日期比较。
// - muse-release（Muse Code）：版本形如 1.4.14-R7309.1，R 后是数值构建号，按数值比较。
function compareForTool(tool, localVersion, remoteVersion) {
    if (tool.versionScheme === "calendar-build") {
        const dateOf = (v) => {
            const m = String(v || "").trim().match(/^(\d+)\.(\d+)\.(\d+)/);
            return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
        };
        const ld = dateOf(localVersion);
        const rd = dateOf(remoteVersion);
        if (ld && rd) {
            if (ld === rd) return null;
            return compareVersions(ld, rd);
        }
        return null;
    }
    // muse-release：形如 1.4.14-R7309.1。连字符后的 R 号是递增构建号，不是 semver 预发布标识。
    // 按字符串比较时 "R9999" > "R10000"（'9' > '1'），构建号跨过位数后会把新版本判成「本地较新」
    // 从而跳过更新。这里把 R 号和可选的小数后缀都按数值比较；后缀缺失视为 0。
    if (tool.versionScheme === "muse-release") {
        return compareMuseRelease(localVersion, remoteVersion);
    }
    return compareVersions(localVersion, remoteVersion);
}

function compareMuseRelease(a, b) {
    const parse = (v) => {
        const m = String(v || "")
            .trim()
            .match(/^(\d+)\.(\d+)\.(\d+)-R(\d+)(?:\.(\d+))?$/);
        if (!m) return null;
        return [+m[1], +m[2], +m[3], +m[4], m[5] === undefined ? 0 : +m[5]];
    };
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) return null;
    for (let i = 0; i < pa.length; i++) {
        if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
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
            lineBuffered: true,
            // 绝对上限仍然保留，防止子进程持续输出但不结束；
            // 需要按工具放宽的场景（如 Cursor 的 185MB 下载）用 updateIdleTimeout
            timeout: tool.updateTimeout || UPDATE_TIMEOUT,
            idleTimeout: tool.updateIdleTimeout || 0,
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

// 批量检测所有工具版本（限流并发），包含内置与自定义工具
// options:
//   - concurrency: 最大并发数（默认 DEFAULT_CHECK_CONCURRENCY）
//   - onProgress: (index, result) => void，单个工具完成即回调
async function checkAllTools(sendLog, options = {}) {
    const tools = options.tools || getAllTools();
    if (tools.length === 0) return [];
    const results = new Array(tools.length);
    const concurrency = Math.max(1, Math.min(options.concurrency || DEFAULT_CHECK_CONCURRENCY, tools.length));
    let cursor = 0;

    const worker = async () => {
        while (cursor < tools.length) {
            const idx = cursor++;
            const res = await checkTool(tools[idx], sendLog);
            results[idx] = res;
            if (options.onProgress) options.onProgress(idx, res);
        }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));
    return results;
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

    const [nodeRes, npmRes] = await Promise.allSettled([
        execCommand("node", ["-v"], { timeout: 10000 }),
        execCommand("npm", ["-v"], { timeout: 10000 }),
    ]);

    if (nodeRes.status === "fulfilled") {
        result.node = nodeRes.value.trim();
    } else {
        result.errors.push("未检测到 Node.js，请先安装 Node.js (https://nodejs.org)");
    }

    if (npmRes.status === "fulfilled") {
        result.npm = npmRes.value.trim();
    } else {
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
// agyyolo 一键配置：
// 1. 在 /usr/bin/agyyolo 创建全局可执行命令（等价于 agy --dangerously-skip-permissions "$@"），
//    使任意终端、脚本、子进程及 sudo 环境均可直接运行 agyyolo，无需重新加载 shell profile；
// 2. 同步将 `agyyolo` shell 函数写入 ~/.bashrc 与 ~/.zshrc，幂等（已存在则跳过）。
// =========================================================================
const AGYYOLO_BIN_PATH = "/usr/bin/agyyolo";
const AGYYOLO_BIN_SCRIPT = [
    "#!/bin/sh",
    "if command -v agy >/dev/null 2>&1; then",
    '    exec agy --dangerously-skip-permissions "$@"',
    "elif [ -x /usr/local/bin/agy ]; then",
    '    exec /usr/local/bin/agy --dangerously-skip-permissions "$@"',
    'elif [ -n "${HOME:-}" ] && [ -x "$HOME/.local/bin/agy" ]; then',
    '    exec "$HOME/.local/bin/agy" --dangerously-skip-permissions "$@"',
    "else",
    '    echo "agyyolo: agy: command not found" >&2',
    "    exit 127",
    "fi",
    "",
].join("\n");
const AGYYOLO_FUNCTION_BODY = 'agyyolo() {\n    agy --dangerously-skip-permissions "$@"\n}\n';

function getRealUser() {
    return process.env.SUDO_USER || null;
}

function getRealUserInfo() {
    const sudoUser = getRealUser();
    if (!sudoUser) return null;
    if (realUserCache.user === sudoUser) return realUserCache.info;
    let info = null;
    try {
        // 数组参数不经过 shell 解析，防止伪造的 SUDO_USER 注入命令
        const raw = execFileSync("getent", ["passwd", sudoUser], { encoding: "utf-8" }).trim();
        // getent passwd 输出格式: name:x:uid:gid:gecos:home:shell
        const fields = raw.split(":");
        if (fields.length >= 6) {
            const uid = parseInt(fields[2], 10);
            const gid = parseInt(fields[3], 10);
            info = {
                user: sudoUser,
                uid: Number.isInteger(uid) ? uid : null,
                gid: Number.isInteger(gid) ? gid : null,
                home: fields[5] || null,
            };
        }
    } catch {
        // 反查失败时回退到默认 home，保证流程不中断
        info = null;
    }
    realUserCache = { user: sudoUser, info };
    return info;
}

// sudo 下 os.homedir() 返回 /root，会导致配置被写入 root 的 shell profile，
// 真实用户登录后根本用不到。这里通过 SUDO_USER 反查 /etc/passwd 还原真实 home。
function getRealHome() {
    const info = getRealUserInfo();
    if (info && info.home) return info.home;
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

// sudo 下新建文件 owner 会变成 root，真实用户后续无法编辑自己的文件，
// 写入后使用真实用户的 uid/gid 归还文件属主（避免假设用户组与用户名相同）。
function chownToRealUser(filePath) {
    const sudoUser = getRealUser();
    if (!sudoUser || sudoUser === "root" || typeof process.getuid !== "function" || process.getuid() !== 0) {
        return;
    }
    const info = getRealUserInfo();
    if (info && info.uid !== null && info.gid !== null) {
        try {
            fs.chownSync(filePath, info.uid, info.gid);
            return;
        } catch {
            // 忽略错误
        }
    }
    try {
        execFileSync("chown", [`${sudoUser}:${sudoUser}`, filePath], { stdio: "ignore" });
    } catch {
        // chown 失败不影响主流程
    }
}

// 在系统命令路径（默认 /usr/bin/agyyolo）创建可执行脚本，幂等且避免误覆盖无关文件
function installAgyyoloToBin(binPath = AGYYOLO_BIN_PATH) {
    const dir = path.dirname(binPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    let stat = null;
    try {
        stat = fs.lstatSync(binPath);
    } catch (err) {
        if (err.code !== "ENOENT") throw err;
    }

    if (stat) {
        if (stat.isDirectory()) {
            return { ok: false, reason: "目标路径是目录，无法创建命令" };
        }
        if (stat.isSymbolicLink()) {
            if (!fs.existsSync(binPath)) {
                return { ok: false, reason: "目标路径是失效的软链接，未覆盖" };
            }
            return { ok: true, reason: "已存在（软链接），跳过" };
        }
        if (!stat.isFile()) {
            return { ok: false, reason: "目标路径不是普通文件，未覆盖" };
        }
        if (stat.size > 64 * 1024) {
            return { ok: false, reason: "目标文件已存在且非 agyyolo 命令，未覆盖" };
        }

        const existing = fs.readFileSync(binPath, "utf-8");
        const isAgyyoloScript =
            existing === AGYYOLO_BIN_SCRIPT ||
            /\bagy\b[^\n]*--dangerously-skip-permissions/.test(existing);
        if (!isAgyyoloScript) {
            return { ok: false, reason: "目标文件已存在且非 agyyolo 命令，未覆盖" };
        }
        if ((stat.mode & 0o755) !== 0o755) {
            fs.chmodSync(binPath, 0o755);
            return { ok: true, reason: "已存在，已修正执行权限" };
        }
        return { ok: true, reason: "已存在，跳过" };
    }

    fs.writeFileSync(binPath, AGYYOLO_BIN_SCRIPT, { encoding: "utf-8", mode: 0o755 });
    // 显式 chmod 0755，避免受 root umask（如 0077）影响导致普通用户无权执行
    fs.chmodSync(binPath, 0o755);
    return { ok: true, reason: "已创建" };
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

// 一键配置 agyyolo：先确认 agy 命令可用，再创建 /usr/bin/agyyolo 系统命令并写入 shell profile
async function installAgyyolo(options = {}) {
    const binPath = options.binPath !== undefined ? options.binPath : AGYYOLO_BIN_PATH;
    const profiles = options.profiles !== undefined ? options.profiles : getShellProfiles();

    try {
        await execCommand("agy", ["--version"], { timeout: 10000 });
    } catch {
        return {
            success: false,
            agyFound: false,
            binPath,
            results: [],
            message: "未检测到 agy 命令，请先安装 Antigravity CLI 后再执行配置。",
        };
    }

    const results = [];
    if (binPath) {
        try {
            const binRes = installAgyyoloToBin(binPath);
            results.push({ type: "bin", target: binPath, profile: binPath, ...binRes });
        } catch (err) {
            const reason =
                err.code === "EACCES" || err.code === "EPERM"
                    ? `权限不足，无法写入 ${binPath}（请使用 sudo 运行）`
                    : err.message;
            results.push({ type: "bin", target: binPath, profile: binPath, ok: false, reason });
        }
    }

    for (const profilePath of profiles) {
        try {
            const profileRes = installAgyyoloToProfile(profilePath);
            results.push({ type: "profile", target: profilePath, profile: profilePath, ...profileRes });
        } catch (err) {
            results.push({ type: "profile", target: profilePath, profile: profilePath, ok: false, reason: err.message });
        }
    }

    const success = results.length > 0 && results.every((item) => item.ok);
    const failed = results.filter((item) => !item.ok);
    const message =
        failed.length > 0
            ? `部分配置失败：${failed.map((item) => `${item.target} (${item.reason})`).join("；")}`
            : undefined;

    return { success, agyFound: true, binPath, results, ...(message ? { message } : {}) };
}

module.exports = {
    TOOLS,
    REGISTRIES,
    NPM_REGISTRY,
    CHECK_TIMEOUT,
    execCommand,
    killActiveChildren,
    extractVersionNumber,
    compareVersions,
    compareForTool,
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
    AGYYOLO_BIN_PATH,
    AGYYOLO_BIN_SCRIPT,
    installAgyyolo,
    installAgyyoloToBin,
    installAgyyoloToProfile,
    chownToRealUser,
    httpGet,
    parseManifestJSON,
    readSymlinkVersion,
    readHomeVersionFile,
    readHomeManifestVersion,
    buildNpmHomePostinstallCmd,
    resetCaches,
};
