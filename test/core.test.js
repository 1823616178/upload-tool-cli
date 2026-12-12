const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { execFileSync } = require("node:child_process");

const core = require("../lib/core");

function makeTempDir(prefix = "updater-test-") {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("version parsing and comparison", () => {
    it("extractVersionNumber handles prefixes, suffixes, trailing punctuation, and build metadata", () => {
        assert.equal(core.extractVersionNumber("2.1.201 (Claude Code)"), "2.1.201");
        assert.equal(core.extractVersionNumber("codex-cli 0.142.5"), "0.142.5");
        assert.equal(core.extractVersionNumber("bohr version 2.10.0"), "2.10.0");
        assert.equal(core.extractVersionNumber("v1.2.3."), "1.2.3");
        assert.equal(core.extractVersionNumber("0.2.1-rc.2"), "0.2.1-rc.2");
        assert.equal(core.extractVersionNumber("1.2.3.4"), "1.2.3.4");
        assert.equal(core.extractVersionNumber("1.2.3+20260101"), "1.2.3+20260101");
        assert.equal(core.extractVersionNumber("2026.10.22-27dcf5f"), "2026.10.22-27dcf5f");
        assert.equal(core.extractVersionNumber(""), null);
    });

    it("compareVersions follows semver, prerelease, build metadata, and 4-part rules", () => {
        assert.equal(core.compareVersions("v1.2.3", "1.2.3"), 0);
        assert.equal(core.compareVersions("1.2.3+build.1", "1.2.3+build.2"), 0);
        assert.equal(core.compareVersions("1.2.3", "1.2.4"), -1);
        assert.equal(core.compareVersions("1.10.0", "1.2.0"), 1);
        assert.equal(core.compareVersions("0.2.1-rc.2", "0.2.1-rc.10"), -1);
        assert.equal(core.compareVersions("0.2.1-rc.10", "0.2.1"), -1);
        assert.equal(core.compareVersions("1.2.3", "1.2.3.1"), -1);
        assert.equal(core.compareVersions("1.2.3.0", "1.2.3"), 0);
        assert.equal(core.compareVersions("not-a-version", "1.0.0"), null);
    });

    it("compareForTool handles calendar-build and muse-release schemes", () => {
        const cursorTool = { versionScheme: "calendar-build" };
        assert.equal(core.compareForTool(cursorTool, "2026.10.22-27dcf5f", "2026.10.22-1a2b3c4"), null);
        assert.equal(core.compareForTool(cursorTool, "2026.10.21-fffffff", "2026.10.22-0000000"), -1);
        assert.equal(core.compareForTool(cursorTool, "2026.10.23-0000000", "2026.10.22-fffffff"), 1);

        const museTool = { versionScheme: "muse-release" };
        assert.equal(core.compareForTool(museTool, "1.4.14-R9999", "1.4.14-R10000"), -1);
        assert.equal(core.compareForTool(museTool, "1.4.14-R7309", "1.4.14-R7309.1"), -1);
        assert.equal(core.compareForTool(museTool, "1.4.14-R7309.2", "1.4.14-R7309.1"), 1);
        assert.equal(core.compareForTool(museTool, "1.4.14-R7309.1", "1.4.14-R7309.1"), 0);
    });
});

describe("isCommandNotFound", () => {
    it("identifies missing/non-executable errors and ignores runtime errors", () => {
        assert.equal(core.isCommandNotFound({ exitCode: 127 }), true);
        assert.equal(core.isCommandNotFound({ exitCode: 126 }), true);
        assert.equal(core.isCommandNotFound({ code: "ENOENT" }), true);
        assert.equal(core.isCommandNotFound({ code: "EACCES" }), true);
        assert.equal(core.isCommandNotFound({ message: "sh: foo: command not found" }), true);
        assert.equal(core.isCommandNotFound({ exitCode: 1, message: "network error" }), false);
        assert.equal(core.isCommandNotFound(null), false);
    });
});

describe("parseManifestJSON", () => {
    it("parses valid JSON with default and custom version keys", () => {
        const res1 = core.parseManifestJSON('{"version":"1.2.3","url":"https://x","sha512":"abc"}');
        assert.deepEqual(res1, { version: "1.2.3", url: "https://x", sha512: "abc" });

        const res2 = core.parseManifestJSON('{"latest":"2.0.0"}', "latest");
        assert.equal(res2.version, "2.0.0");
    });

    it("falls back safely on malformed JSON and escapes regex metacharacters", () => {
        const res = core.parseManifestJSON('{"v.1[test]": "3.4.5", invalid}', "v.1[test]");
        assert.equal(res.version, "3.4.5");
    });
});

describe("config persistence and custom tools", () => {
    let tmpDir;
    let prevEnvDir;

    beforeEach(() => {
        tmpDir = makeTempDir();
        prevEnvDir = process.env.AI_TOOL_UPDATER_CONFIG_DIR;
        process.env.AI_TOOL_UPDATER_CONFIG_DIR = tmpDir;
        core.resetCaches();
    });

    afterEach(() => {
        core.resetCaches();
        if (prevEnvDir === undefined) delete process.env.AI_TOOL_UPDATER_CONFIG_DIR;
        else process.env.AI_TOOL_UPDATER_CONFIG_DIR = prevEnvDir;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("persists registry selection and uses cache consistently", () => {
        assert.equal(core.getCurrentRegistry(), core.NPM_REGISTRY);
        const mirror = core.REGISTRIES[1].url;
        core.setRegistry(mirror);
        assert.equal(core.getCurrentRegistry(), mirror);

        core.resetCaches();
        assert.equal(core.getCurrentRegistry(), mirror);
    });

    it("validates, adds, deduplicates, and removes custom tools", () => {
        assert.throws(() => core.addCustomTool({ name: "", pkg: "a", cmd: "a" }), /名称不能为空/);
        assert.throws(() => core.addCustomTool({ name: "X", pkg: "foo; rm -rf /", cmd: "x" }), /包名不合法/);
        assert.throws(() => core.addCustomTool({ name: "X", pkg: "good-pkg", cmd: "bad cmd" }), /命令名不合法/);
        assert.throws(
            () => core.addCustomTool({ name: "X", pkg: "good-pkg", cmd: "goodcmd", versionArg: "--ver;id" }),
            /版本参数不合法/,
        );

        // Builtin duplicate detection
        assert.throws(() => core.addCustomTool({ name: "Dup", pkg: "evil-pkg", cmd: "claude" }), /已存在/);
        assert.throws(
            () => core.addCustomTool({ name: "Dup", pkg: "@anthropic-ai/claude-code", cmd: "mycmd" }),
            /已存在/,
        );
        assert.throws(() => core.addCustomTool({ name: "Dup", pkg: "n", cmd: "other-n" }), /已存在/);
        assert.throws(() => core.addCustomTool({ name: "Dup", pkg: "other-yarn", cmd: "yarn" }), /已存在/);
        assert.throws(
            () => core.addCustomTool({ name: "Dup", pkg: "@dptech-corp/bohr-cli", cmd: "other-bohr" }),
            /已存在/,
        );
        assert.throws(() => core.addCustomTool({ name: "Dup", pkg: "other-bohr", cmd: "bohr" }), /已存在/);
        assert.throws(
            () => core.addCustomTool({ name: "Dup", pkg: "other-playground", cmd: "playground" }),
            /已存在/,
        );
        assert.throws(
            () => core.addCustomTool({ name: "Dup", pkg: "@bytedance/doubao-cli", cmd: "other-doubao" }),
            /已存在/,
        );
        assert.throws(
            () => core.addCustomTool({ name: "Dup", pkg: "other-doubao", cmd: "doubao" }),
            /已存在/,
        );

        const allTools = core.getAllTools();
        const nTool = allTools.find((t) => t.id === "n");
        const yarnTool = allTools.find((t) => t.id === "yarn");
        const bohrTool = allTools.find((t) => t.id === "bohr");
        const playgroundTool = allTools.find((t) => t.id === "playground");
        const doubaoTool = allTools.find((t) => t.id === "doubao");
        assert.ok(nTool);
        assert.equal(nTool.pkg, "n");
        assert.equal(nTool.cmd, "n");
        assert.equal(nTool.versionArg, "--version");
        assert.match(nTool.updateCmd, /^npm install -g n@latest --registry=/);

        assert.ok(yarnTool);
        assert.equal(yarnTool.pkg, "yarn");
        assert.equal(yarnTool.cmd, "yarn");
        assert.equal(yarnTool.versionArg, "--version");
        assert.equal(yarnTool.checkCwd, os.tmpdir());
        assert.match(yarnTool.updateCmd, /^npm install -g yarn@latest --registry=/);

        assert.ok(bohrTool);
        assert.equal(bohrTool.pkg, "@dptech-corp/bohr-cli");
        assert.equal(bohrTool.cmd, "bohr");
        assert.equal(bohrTool.versionArg, "--version");
        assert.match(bohrTool.updateCmd, /^npm install -g @dptech-corp\/bohr-cli@latest --registry=/);

        assert.ok(playgroundTool);
        assert.equal(playgroundTool.type, "script");
        assert.equal(playgroundTool.cmd, "playground");
        assert.equal(playgroundTool.versionArg, "--version");
        assert.equal(playgroundTool.versionSourceUrl, "https://play.bohrium.com/install.sh");
        assert.equal(
            'PACKAGE_URL="https://play.bohrium.com/packages/paper2arm-playground-cli-0.1.61.tgz"'.match(
                playgroundTool.versionSourceRe,
            )?.[1],
            "0.1.61",
        );
        assert.match(playgroundTool.updateCmd, /https:\/\/play\.bohrium\.com\/install\.sh/);

        assert.ok(doubaoTool);
        assert.equal(doubaoTool.pkg, "@bytedance/doubao-cli");
        assert.equal(doubaoTool.cmd, "doubao");
        assert.equal(doubaoTool.versionArg, "--version");
        assert.equal(doubaoTool.updateTimeout, 35 * 60 * 1000);
        assert.match(
            doubaoTool.updateCmd,
            /^npm install -g @bytedance\/doubao-cli@latest --registry=.* --foreground-scripts$/,
        );

        const directRootCmd = core.buildNpmHomePostinstallCmd(
            doubaoTool,
            core.NPM_REGISTRY,
            "latest",
            { uid: 0, user: null },
        );
        assert.equal(
            directRootCmd,
            `npm install -g @bytedance/doubao-cli@latest --registry=${core.NPM_REGISTRY} --foreground-scripts`,
        );

        const sudoCmd = core.buildNpmHomePostinstallCmd(
            doubaoTool,
            "https://registry.npmmirror.com/",
            "latest",
            {
                uid: 0,
                user: "alice",
                userInfo: { user: "alice", uid: 1000, gid: 1000, home: "/home/alice" },
            },
        );
        assert.match(sudoCmd, /^bash -c '/);
        assert.match(sudoCmd, /--ignore-scripts/);
        assert.match(sudoCmd, /registry\.npmmirror\.com/);
        assert.match(sudoCmd, /scripts\/install\.cjs/);
        assert.match(sudoCmd, /scripts\/run\.cjs/);
        assert.match(sudoCmd, /1000:1000/);
        assert.match(sudoCmd, /sudo -u .*alice.* -H env/);
        // Verify generated command has valid shell syntax (outer sh + inner bash)
        execFileSync("sh", ["-n", "-c", sudoCmd]);
        const innerScript = execFileSync("sh", ["-c", `printf '%s' ${sudoCmd.slice("bash -c ".length)}`], {
            encoding: "utf-8",
        });
        execFileSync("bash", ["-n", "-c", innerScript]);

        const added = core.addCustomTool({
            name: "My Tool",
            pkg: "@scope/my-tool",
            cmd: "my-tool",
            versionArg: "-v",
        });
        assert.equal(added.name, "My Tool");
        assert.equal(core.loadCustomTools().length, 1);

        const inAll = core.getAllTools().find((t) => t.id === added.id);
        assert.ok(inAll);
        assert.equal(inAll.isCustom, true);
        assert.match(inAll.updateCmd, /npm install -g @scope\/my-tool@latest/);

        const removed = core.removeCustomTool(added.id);
        assert.equal(removed.id, added.id);
        assert.equal(core.loadCustomTools().length, 0);
    });
});

describe("local version detection helpers", () => {
    let tmpDir;
    let prevPath;

    beforeEach(() => {
        tmpDir = makeTempDir();
        prevPath = process.env.PATH;
    });

    afterEach(() => {
        process.env.PATH = prevPath;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("readSymlinkVersion detects version from public symlink and reports PATH shadow", () => {
        const versionDir = path.join(tmpDir, "share", "versions", "2026.10.22-27dcf5f");
        const publicDir = path.join(tmpDir, "public-bin");
        const userDir = path.join(tmpDir, "user-bin");
        fs.mkdirSync(versionDir, { recursive: true });
        fs.mkdirSync(publicDir, { recursive: true });
        fs.mkdirSync(userDir, { recursive: true });

        const targetBin = path.join(versionDir, "cursor-agent");
        fs.writeFileSync(targetBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
        const publicBin = path.join(publicDir, "cursor-agent");
        fs.symlinkSync(targetBin, publicBin);

        // Put a directory named cursor-agent in an earlier dir (must NOT trigger false positive)
        const dirShadowParent = path.join(tmpDir, "dir-first");
        fs.mkdirSync(path.join(dirShadowParent, "cursor-agent"), { recursive: true });
        // Put a real executable shadow in userDir
        const shadowBin = path.join(userDir, "cursor-agent");
        fs.writeFileSync(shadowBin, "#!/bin/sh\necho old\n", { mode: 0o755 });

        process.env.PATH = `${dirShadowParent}${path.delimiter}${userDir}${path.delimiter}${publicDir}`;
        const tool = {
            cmd: "cursor-agent",
            localVersionFrom: "symlink",
            symlinkVersionRe: /\/versions\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\/|$)/,
            publicBinPath: publicBin,
        };

        const info = core.readSymlinkVersion(tool);
        assert.ok(info);
        assert.equal(info.installed, true);
        assert.equal(info.version, "2026.10.22-27dcf5f");
        assert.equal(info.shadowedBy, shadowBin);
    });

    it("checkLocalVersion picks version line after warning banner", async () => {
        const binDir = path.join(tmpDir, "bin");
        fs.mkdirSync(binDir, { recursive: true });
        const script = path.join(binDir, "fake-cli");
        fs.writeFileSync(
            script,
            "#!/bin/sh\necho ''\necho 'Warning: experimental feature'\necho 'fake-cli 3.2.1'\n",
            { mode: 0o755 },
        );
        process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;

        const res = await core.checkLocalVersion({ cmd: "fake-cli", versionArg: "--version" });
        assert.equal(res.installed, true);
        assert.equal(res.normalizedVersion, "3.2.1");
    });

    it("checkLocalVersion reports notFound when command is absent", async () => {
        const res = await core.checkLocalVersion({
            cmd: "definitely-nonexistent-cli-xyz-99999",
            versionArg: "--version",
        });
        assert.equal(res.installed, false);
        assert.equal(res.notFound, true);
    });

    it("checkLocalVersion runs in checkCwd when existing and falls back if missing", async () => {
        const binDir = path.join(tmpDir, "bin");
        const checkDir = path.join(tmpDir, "check-cwd");
        fs.mkdirSync(binDir, { recursive: true });
        fs.mkdirSync(checkDir, { recursive: true });

        const script = path.join(binDir, "cwd-cli");
        fs.writeFileSync(
            script,
            `#!/bin/sh\nif [ "$(pwd)" = "${fs.realpathSync(checkDir)}" ]; then echo 1.22.22; else echo 4.5.0; fi\n`,
            { mode: 0o755 },
        );
        process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;

        const resInCwd = await core.checkLocalVersion({
            cmd: "cwd-cli",
            versionArg: "--version",
            checkCwd: checkDir,
        });
        assert.equal(resInCwd.installed, true);
        assert.equal(resInCwd.normalizedVersion, "1.22.22");

        const resMissingCwd = await core.checkLocalVersion({
            cmd: "cwd-cli",
            versionArg: "--version",
            checkCwd: path.join(tmpDir, "does-not-exist"),
        });
        assert.equal(resMissingCwd.installed, true);
        assert.equal(resMissingCwd.normalizedVersion, "4.5.0");
    });
});

describe("execCommand", () => {
    it("reassembles split chunks and collapses carriage returns when lineBuffered is enabled", async () => {
        const lines = [];
        const script = [
            "process.stdout.write('hel');",
            "setTimeout(() => { process.stdout.write('lo\\nprogress 10%\\rprogress 100%\\ntail'); }, 20);",
        ].join("");
        const out = await core.execCommand(process.execPath, ["-e", script], {
            lineBuffered: true,
            onData: (line) => lines.push(line),
        });
        assert.match(out, /hello/);
        assert.deepEqual(lines, ["hello", "progress 100%", "tail"]);
    });

    it("rejects with exitCode on non-zero exit and enforces timeout", async () => {
        await assert.rejects(
            () => core.execCommand(process.execPath, ["-e", "process.exit(42)"]),
            (err) => err.exitCode === 42,
        );

        await assert.rejects(
            () => core.execCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeout: 80 }),
            /超时/,
        );
    });

    it("closes stdin and honors cwd option", async () => {
        const cwdDir = makeTempDir("exec-cwd-");
        try {
            const out = await core.execCommand(
                process.execPath,
                [
                    "-e",
                    "process.stdin.on('end', () => { console.log(process.cwd()); }); process.stdin.resume();",
                ],
                { cwd: cwdDir, timeout: 2000 },
            );
            assert.equal(out.trim(), fs.realpathSync(cwdDir));
        } finally {
            fs.rmSync(cwdDir, { recursive: true, force: true });
        }
    });
});

describe("httpGet", () => {
    let server;
    let baseUrl;

    beforeEach(async () => {
        server = http.createServer((req, res) => {
            if (req.url === "/ok") {
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("hello-world");
            } else if (req.url === "/redirect") {
                res.writeHead(302, { Location: "/ok" });
                res.end();
            } else if (req.url === "/loop") {
                res.writeHead(302, { Location: "/loop" });
                res.end();
            } else if (req.url === "/slow") {
                setTimeout(() => {
                    res.writeHead(200);
                    res.end("late");
                }, 400);
            } else {
                res.writeHead(404);
                res.end("not found");
            }
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it("handles 200 OK, relative redirects, redirect limit, HTTP errors, and timeouts", async () => {
        assert.equal(await core.httpGet(`${baseUrl}/ok`, 2000), "hello-world");
        assert.equal(await core.httpGet(`${baseUrl}/redirect`, 2000), "hello-world");
        await assert.rejects(() => core.httpGet(`${baseUrl}/loop`, 2000, 2), /重定向次数过多/);
        await assert.rejects(() => core.httpGet(`${baseUrl}/missing`, 2000), /HTTP 404/);
        await assert.rejects(() => core.httpGet(`${baseUrl}/slow`, 80), /超时/);
        await assert.rejects(() => core.httpGet("ftp://example.com/a", 2000), /不支持的协议/);
    });
});

describe("installAgyyoloToProfile", () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = makeTempDir();
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("writes function idempotently and forwards arguments", () => {
        const rcPath = path.join(tmpDir, ".bashrc");
        const first = core.installAgyyoloToProfile(rcPath);
        assert.equal(first.ok, true);
        assert.equal(first.reason, "已创建并写入");

        const content = fs.readFileSync(rcPath, "utf-8");
        assert.match(content, /agyyolo\(\)/);
        assert.match(content, /agy --dangerously-skip-permissions "\$@"/);

        const second = core.installAgyyoloToProfile(rcPath);
        assert.equal(second.ok, true);
        assert.equal(second.reason, "已存在，跳过");
        assert.equal(fs.readFileSync(rcPath, "utf-8"), content);
    });
});

describe("installAgyyoloToBin and installAgyyolo", () => {
    let tmpDir;
    let prevPath;

    beforeEach(() => {
        tmpDir = makeTempDir();
        prevPath = process.env.PATH;
    });

    afterEach(() => {
        process.env.PATH = prevPath;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("defaults global command path to /usr/bin/agyyolo", () => {
        assert.equal(core.AGYYOLO_BIN_PATH, "/usr/bin/agyyolo");
    });

    it("creates executable wrapper idempotently, fixes permissions, and forwards arguments", () => {
        const mockBinDir = path.join(tmpDir, "mock-bin");
        const usrBinDir = path.join(tmpDir, "usr-bin");
        fs.mkdirSync(mockBinDir, { recursive: true });

        // 创建一个记录所有入参的模拟 agy 命令
        const mockAgy = path.join(mockBinDir, "agy");
        fs.writeFileSync(
            mockAgy,
            '#!/bin/sh\nfor arg in "$@"; do printf "[%s]\\n" "$arg"; done\n',
            { mode: 0o755 }
        );

        const agyyoloPath = path.join(usrBinDir, "agyyolo");
        const first = core.installAgyyoloToBin(agyyoloPath);
        assert.equal(first.ok, true);
        assert.equal(first.reason, "已创建");
        assert.equal(fs.statSync(agyyoloPath).mode & 0o777, 0o755);

        // 真正执行生成的 agyyolo 脚本，验证 --dangerously-skip-permissions 及带空格参数被完整透传
        const out = execFileSync(agyyoloPath, ["chat", "hello world", "--model=fast"], {
            encoding: "utf-8",
            env: { ...process.env, PATH: `${mockBinDir}${path.delimiter}${prevPath}` },
        });
        assert.equal(out, "[--dangerously-skip-permissions]\n[chat]\n[hello world]\n[--model=fast]\n");

        // 幂等性验证
        const second = core.installAgyyoloToBin(agyyoloPath);
        assert.equal(second.ok, true);
        assert.equal(second.reason, "已存在，跳过");

        // 权限被改为不可执行时自动修正回 0755
        fs.chmodSync(agyyoloPath, 0o644);
        const third = core.installAgyyoloToBin(agyyoloPath);
        assert.equal(third.ok, true);
        assert.equal(third.reason, "已存在，已修正执行权限");
        assert.equal(fs.statSync(agyyoloPath).mode & 0o777, 0o755);
    });

    it("refuses to overwrite unrelated files, directories, or broken symlinks", () => {
        const unrelated = path.join(tmpDir, "agyyolo-other");
        fs.writeFileSync(unrelated, "#!/bin/sh\necho something else\n", { mode: 0o755 });
        const otherRes = core.installAgyyoloToBin(unrelated);
        assert.equal(otherRes.ok, false);
        assert.match(otherRes.reason, /未覆盖/);

        const dirPath = path.join(tmpDir, "agyyolo-dir");
        fs.mkdirSync(dirPath);
        const dirRes = core.installAgyyoloToBin(dirPath);
        assert.equal(dirRes.ok, false);
        assert.match(dirRes.reason, /目录/);

        const brokenLink = path.join(tmpDir, "agyyolo-broken");
        fs.symlinkSync(path.join(tmpDir, "does-not-exist"), brokenLink);
        const brokenRes = core.installAgyyoloToBin(brokenLink);
        assert.equal(brokenRes.ok, false);
        assert.match(brokenRes.reason, /失效的软链接/);

        const validTarget = path.join(tmpDir, "real-agyyolo");
        fs.writeFileSync(validTarget, core.AGYYOLO_BIN_SCRIPT, { mode: 0o755 });
        const validLink = path.join(tmpDir, "agyyolo-link");
        fs.symlinkSync(validTarget, validLink);
        const linkRes = core.installAgyyoloToBin(validLink);
        assert.equal(linkRes.ok, true);
        assert.match(linkRes.reason, /软链接/);
    });

    it("installs both global bin command and shell profiles in installAgyyolo", async () => {
        const mockBinDir = path.join(tmpDir, "mock-bin");
        fs.mkdirSync(mockBinDir, { recursive: true });
        fs.writeFileSync(path.join(mockBinDir, "agy"), "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
        process.env.PATH = `${mockBinDir}${path.delimiter}${prevPath}`;

        const binPath = path.join(tmpDir, "usr-bin", "agyyolo");
        const bashrc = path.join(tmpDir, ".bashrc");
        const zshrc = path.join(tmpDir, ".zshrc");

        const res = await core.installAgyyolo({ binPath, profiles: [bashrc, zshrc] });
        assert.equal(res.success, true);
        assert.equal(res.agyFound, true);
        assert.equal(res.binPath, binPath);
        assert.equal(res.results.length, 3);
        assert.equal(res.results[0].type, "bin");
        assert.equal(res.results[0].target, binPath);
        assert.equal(res.results[0].ok, true);
        assert.equal(res.results[1].type, "profile");
        assert.equal(res.results[2].type, "profile");
        assert.equal(fs.existsSync(binPath), true);
        assert.match(fs.readFileSync(bashrc, "utf-8"), /agyyolo\(\)/);
        assert.match(fs.readFileSync(zshrc, "utf-8"), /agyyolo\(\)/);

        // 当全局命令路径冲突时，返回 success=false 并保留失败项详情
        const conflictBin = path.join(tmpDir, "conflict-bin");
        fs.writeFileSync(conflictBin, "#!/bin/sh\necho custom\n");
        const partial = await core.installAgyyolo({ binPath: conflictBin, profiles: [bashrc] });
        assert.equal(partial.agyFound, true);
        assert.equal(partial.success, false);
        assert.equal(partial.results[0].ok, false);
        assert.equal(partial.results[1].ok, true);
    });

    it("reports agyFound=false when agy is unavailable", async () => {
        const emptyDir = path.join(tmpDir, "empty-bin");
        fs.mkdirSync(emptyDir, { recursive: true });
        process.env.PATH = emptyDir;

        const res = await core.installAgyyolo({
            binPath: path.join(tmpDir, "usr-bin", "agyyolo"),
            profiles: [path.join(tmpDir, ".bashrc")],
        });
        assert.equal(res.success, false);
        assert.equal(res.agyFound, false);
        assert.deepEqual(res.results, []);
    });
});

describe("checkAllTools and checkEnvironment", () => {
    let server;
    let baseUrl;
    let tmpDir;
    let prevPath;

    beforeEach(async () => {
        tmpDir = makeTempDir();
        prevPath = process.env.PATH;
        server = http.createServer((req, res) => {
            if (req.url === "/v2") {
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("2.0.0");
            } else if (req.url === "/manifest") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ latest: "4.5.6" }));
            } else if (req.url === "/install.sh") {
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end('curl -fsSL https://downloads.cursor.com/lab/2026.11.01-abcdef1/linux/x64/pkg.tar.gz\n');
            } else if (req.url === "/release") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ body: '"tag_name": "v0.0.1"', tag_name: "v4.25.9" }));
            } else {
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("1.0.0");
            }
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        process.env.PATH = prevPath;
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("checks tools with concurrency limit and emits progress in order-preserving array", async () => {
        const binDir = path.join(tmpDir, "bin");
        fs.mkdirSync(binDir, { recursive: true });
        for (const [name, ver] of [
            ["t-old", "1.0.0"],
            ["t-cur", "2.0.0"],
            ["t-new", "3.0.0"],
        ]) {
            const p = path.join(binDir, name);
            fs.writeFileSync(p, `#!/bin/sh\necho ${ver}\n`, { mode: 0o755 });
        }
        process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;

        const tools = [
            { id: "old", name: "Old", cmd: "t-old", versionArg: "--version", type: "script", latestTextUrl: `${baseUrl}/v2` },
            { id: "cur", name: "Cur", cmd: "t-cur", versionArg: "--version", type: "script", latestTextUrl: `${baseUrl}/v2` },
            { id: "new", name: "New", cmd: "t-new", versionArg: "--version", type: "script", latestTextUrl: `${baseUrl}/v2` },
            { id: "miss", name: "Miss", cmd: "nonexistent-t-xyz", versionArg: "--version", type: "script", latestTextUrl: `${baseUrl}/v2` },
        ];

        const progressIndices = [];
        const results = await core.checkAllTools(null, {
            tools,
            concurrency: 2,
            onProgress: (idx, res) => {
                progressIndices.push({ idx, id: res.id });
            },
        });

        assert.equal(results.length, 4);
        assert.equal(progressIndices.length, 4);
        assert.deepEqual(
            results.map((r) => [r.id, r.installed, r.needsUpdate, r.localNewer, !!r.notFound]),
            [
                ["old", true, true, false, false],
                ["cur", true, false, false, false],
                ["new", true, false, true, false],
                ["miss", false, false, false, true],
            ],
        );
    });

    it("checkEnvironment returns node, npm, and os info", async () => {
        const env = await core.checkEnvironment();
        assert.match(env.node, /^v\d+/);
        assert.ok(env.os);
    });

    it("checkLatestVersion parses manifestUrl, versionSourceUrl, and releaseApi JSON safely", async () => {
        const manifestRes = await core.checkLatestVersion({
            id: "m",
            name: "M",
            type: "script",
            manifestUrl: `${baseUrl}/manifest`,
            manifestVersionKey: "latest",
        });
        assert.equal(manifestRes.latest, "4.5.6");

        const scriptRes = await core.checkLatestVersion({
            id: "c",
            name: "C",
            type: "script",
            versionSourceUrl: `${baseUrl}/install.sh`,
            versionSourceRe: /downloads\.cursor\.com\/lab\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\//,
        });
        assert.equal(scriptRes.latest, "2026.11.01-abcdef1");

        const relRes = await core.checkLatestVersion({
            id: "r",
            name: "R",
            type: "release",
            releaseApi: `${baseUrl}/release`,
        });
        assert.equal(relRes.latest, "4.25.9");
    });

    it("readHomeVersionFile reads version file and verifies executable", () => {
        const prevHome = process.env.HOME;
        const prevSudo = process.env.SUDO_USER;
        try {
            process.env.HOME = tmpDir;
            delete process.env.SUDO_USER;
            core.resetCaches();

            const localBin = path.join(tmpDir, ".local", "bin");
            fs.mkdirSync(localBin, { recursive: true });
            fs.writeFileSync(path.join(localBin, ".muse-version"), "1.4.14-R7309.1\n", "utf-8");
            fs.writeFileSync(path.join(localBin, "muse"), "#!/bin/sh\n", { mode: 0o755 });
            process.env.PATH = `${localBin}${path.delimiter}${prevPath}`;

            const info = core.readHomeVersionFile({
                cmd: "muse",
                versionFile: path.join(".local", "bin", ".muse-version"),
            });
            assert.ok(info);
            assert.equal(info.installed, true);
            assert.equal(info.version, "1.4.14-R7309.1");
            assert.equal(info.shadowedBy, null);
        } finally {
            process.env.HOME = prevHome;
            if (prevSudo !== undefined) process.env.SUDO_USER = prevSudo;
            core.resetCaches();
        }
    });

    it("readHomeManifestVersion and checkLocalVersion detect Doubao runtime manifest safely", async () => {
        const prevHome = process.env.HOME;
        const prevSudo = process.env.SUDO_USER;
        const prevXdg = process.env.XDG_DATA_HOME;
        try {
            process.env.HOME = tmpDir;
            delete process.env.SUDO_USER;
            delete process.env.XDG_DATA_HOME;
            core.resetCaches();

            const doubaoTool = core.TOOLS.find((t) => t.id === "doubao");
            const currentDir = path.join(tmpDir, ".local", "share", "doubao_cli", "app", "current");
            fs.mkdirSync(currentDir, { recursive: true });
            fs.writeFileSync(
                path.join(currentDir, "manifest.json"),
                JSON.stringify({ schema_version: 1, target: "linux-x64", version: "2.40.2", entrypoint: "doubao" }),
                "utf-8",
            );
            const runtimeBin = path.join(currentDir, "doubao");
            fs.writeFileSync(runtimeBin, "#!/bin/sh\necho 2.40.2\n", { mode: 0o755 });

            // Without `doubao` on PATH, manifest alone must NOT report installed
            const emptyBin = path.join(tmpDir, "empty-bin");
            fs.mkdirSync(emptyBin, { recursive: true });
            process.env.PATH = emptyBin;
            assert.equal(core.readHomeManifestVersion(doubaoTool), null);

            // With `doubao` launcher on PATH (intentionally failing if executed to prove manifest fast-path)
            const binDir = path.join(tmpDir, "bin");
            fs.mkdirSync(binDir, { recursive: true });
            fs.writeFileSync(path.join(binDir, "doubao"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
            process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;

            const fromManifest = core.readHomeManifestVersion(doubaoTool);
            assert.deepEqual(fromManifest, {
                installed: true,
                version: "2.40.2",
                normalizedVersion: "2.40.2",
            });

            const checked = await core.checkLocalVersion(doubaoTool);
            assert.deepEqual(checked, {
                installed: true,
                version: "2.40.2",
                normalizedVersion: "2.40.2",
            });

            // XDG_DATA_HOME inside realHome is honored; outside realHome under sudo is ignored
            const xdgDir = path.join(tmpDir, "xdg-data");
            const xdgCurrent = path.join(xdgDir, "doubao_cli", "app", "current");
            fs.mkdirSync(xdgCurrent, { recursive: true });
            fs.writeFileSync(
                path.join(xdgCurrent, "manifest.json"),
                JSON.stringify({ version: "2.41.0" }),
                "utf-8",
            );
            fs.writeFileSync(path.join(xdgCurrent, "doubao"), "#!/bin/sh\n", { mode: 0o755 });
            assert.equal(
                core.readHomeManifestVersion(doubaoTool, { xdgDataHome: xdgDir, realHome: tmpDir })?.version,
                "2.41.0",
            );
            assert.equal(
                core.readHomeManifestVersion(doubaoTool, {
                    uid: 0,
                    user: "alice",
                    realHome: tmpDir,
                    xdgDataHome: "/root/.local/share",
                })?.version,
                "2.40.2",
            );

            // Non-executable runtime binary invalidates manifest read and falls back to command
            fs.chmodSync(runtimeBin, 0o644);
            assert.equal(core.readHomeManifestVersion(doubaoTool), null);

            fs.writeFileSync(path.join(binDir, "doubao"), "#!/bin/sh\necho 'doubao 2.42.0'\n", { mode: 0o755 });
            const fallback = await core.checkLocalVersion(doubaoTool);
            assert.equal(fallback.installed, true);
            assert.equal(fallback.normalizedVersion, "2.42.0");
        } finally {
            process.env.HOME = prevHome;
            if (prevSudo !== undefined) process.env.SUDO_USER = prevSudo;
            else delete process.env.SUDO_USER;
            if (prevXdg !== undefined) process.env.XDG_DATA_HOME = prevXdg;
            else delete process.env.XDG_DATA_HOME;
            core.resetCaches();
        }
    });

    it("killActiveChildren terminates running child process groups", async () => {
        const running = core.execCommand(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
            timeout: 15000,
        });
        await new Promise((r) => setTimeout(r, 30));
        core.killActiveChildren();
        await assert.rejects(() => running);
    });
});
