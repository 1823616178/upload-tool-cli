const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const netstat = require("../lib/netstat");

function stripBlessedTags(str) {
    return str
        .replace(/\{open\}/g, "{")
        .replace(/\{close\}/g, "}")
        .replace(/\{\/?[a-z0-9#-]+\}/gi, "")
        .replace(/\{\/\}/g, "");
}

describe("formatting and display width", () => {
    it("formats speeds and byte totals across units and edge values", () => {
        assert.equal(netstat.formatSpeed(0), "0 B/s");
        assert.equal(netstat.formatSpeed(-100), "0 B/s");
        assert.equal(netstat.formatSpeed(NaN), "0 B/s");
        assert.equal(netstat.formatSpeed(512), "512 B/s");
        assert.equal(netstat.formatSpeed(1536), "1.5 KB/s");
        assert.equal(netstat.formatSpeed(12.5 * 1024 * 1024), "12.50 MB/s");
        assert.equal(netstat.formatSpeed(1.25 * 1024 * 1024 * 1024), "1.25 GB/s");

        assert.equal(netstat.formatBytes(0), "0 B");
        assert.equal(netstat.formatBytes(999), "999 B");
        assert.equal(netstat.formatBytes(2048), "2.0 KB");
        assert.equal(netstat.formatBytes(185.4 * 1024 * 1024), "185.4 MB");
        assert.equal(netstat.formatBytes(2.5 * 1024 * 1024 * 1024), "2.50 GB");
    });

    it("computes terminal display widths accurately for ASCII, CJK, arrows, and blocks", () => {
        assert.equal(netstat.stringDisplayWidth("enp8s0"), 6);
        assert.equal(netstat.stringDisplayWidth("下载速度"), 8);
        assert.equal(netstat.stringDisplayWidth("↓ 下载 ▁█─"), 10);
        assert.equal(netstat.truncateDisplay("enp8s0", 10), "enp8s0");
        assert.equal(netstat.truncateDisplay("very-long-interface-name", 10), "very-lo...");
        assert.equal(netstat.truncateDisplay("测试超长网卡名称", 9), "测试超...");
    });
});

describe("Linux /proc parsers and interface selection", () => {
    it("parses /proc/net/dev including tight colon formatting and huge BigInt counters", () => {
        const sample = [
            "Inter-|   Receive                                                |  Transmit",
            " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
            "    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0",
            "enp8s0:99007199254740993 409175325 0 0 0 0 0 0 52400467093 166888431 0 0 0 0 0 0",
            "badline without enough fields: 1 2 3",
        ].join("\n");

        const map = netstat.parseProcNetDev(sample);
        assert.equal(map.size, 2);
        assert.deepEqual(map.get("enp8s0"), {
            rx: 99007199254740993n,
            tx: 52400467093n,
        });
    });

    it("parses IPv4 and IPv6 default routes while ignoring non-default, down, and loopback entries", () => {
        const ipv4 = [
            "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
            "eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
            "eth1\t00000000\t0101A8C0\t0000\t0\t0\t100\t00000000\t0\t0\t0",
            "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
            "lo\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0",
        ].join("\n");
        assert.deepEqual(netstat.parseIPv4DefaultRouteIfaces(ipv4), ["eth0"]);

        const ipv6 = [
            "fe800000000000000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001 eth0",
            "00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000100 00000001 00000000 00000003 eth0",
        ].join("\n");
        assert.deepEqual(netstat.parseIPv6DefaultRouteIfaces(ipv6), ["eth0"]);
    });

    it("prefers physical NICs to avoid double-counting Docker bridges, veth, and TUN interfaces", () => {
        const devStats = new Map([
            ["lo", { rx: 1000n, tx: 1000n }],
            ["enp8s0", { rx: 5000n, tx: 2000n }],
            ["wlan0", { rx: 0n, tx: 0n }],
            ["docker0", { rx: 3000n, tx: 1000n }],
            ["br-0b402ec7d684", { rx: 3000n, tx: 1000n }],
            ["veth113b465", { rx: 3000n, tx: 1000n }],
            ["sing-tun", { rx: 4000n, tx: 1500n }],
        ]);

        const physicalSet = new Set([
            path.join("/sys/class/net", "enp8s0", "device"),
            path.join("/sys/class/net", "wlan0", "device"),
        ]);
        const files = new Map([
            [path.join("/sys/class/net", "enp8s0", "operstate"), "up\n"],
            [path.join("/sys/class/net", "wlan0", "operstate"), "down\n"],
        ]);

        const sel = netstat.selectInterfaces(devStats, {
            existsSync: (p) => physicalSet.has(p),
            readFileSync: (p) => {
                if (files.has(p)) return files.get(p);
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            },
        });

        assert.deepEqual(sel.monitored, ["enp8s0", "wlan0"]);
        assert.deepEqual(sel.display, ["enp8s0"]);
    });

    it("falls back to default route in container environments without /sys/class/net/*/device", () => {
        const devStats = new Map([
            ["lo", { rx: 100n, tx: 100n }],
            ["eth0", { rx: 5000n, tx: 2000n }],
            ["tun0", { rx: 4000n, tx: 1500n }],
        ]);
        const routeTable = [
            "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
            "eth0\t00000000\t010011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0",
        ].join("\n");

        const sel = netstat.selectInterfaces(devStats, {
            existsSync: () => false,
            readFileSync: (p) => {
                if (p === "/proc/net/route") return routeTable;
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            },
        });

        assert.deepEqual(sel.monitored, ["eth0"]);
        assert.deepEqual(sel.display, ["eth0"]);
    });

    it("falls back to virtual-name filtering when neither sysfs device nor routes exist", () => {
        const devStats = new Map([
            ["lo", { rx: 100n, tx: 100n }],
            ["docker0", { rx: 200n, tx: 200n }],
            ["vethabc", { rx: 200n, tx: 200n }],
            ["venet0", { rx: 900n, tx: 400n }],
        ]);

        const sel = netstat.selectInterfaces(devStats, {
            existsSync: () => false,
            readFileSync: () => {
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            },
        });

        assert.deepEqual(sel.monitored, ["venet0"]);
        assert.deepEqual(sel.display, ["venet0"]);
    });
});

describe("createNetMonitor", () => {
    function makeProcNetDev(entries) {
        const header = [
            "Inter-|   Receive |  Transmit",
            " face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed",
        ];
        const rows = entries.map(
            ([name, rx, tx]) => `${name}: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0`,
        );
        return [...header, ...rows].join("\n");
    }

    it("calculates accurate speeds, totals, peaks, and avoids spikes on wrap or hot-plug", () => {
        let now = 1_000_000_000n;
        let currentDev = makeProcNetDev([
            ["lo", 10000n, 10000n],
            ["enp8s0", 1_000_000n, 500_000n],
        ]);
        const physicalSet = new Set([
            path.join("/sys/class/net", "enp8s0", "device"),
            path.join("/sys/class/net", "usb0", "device"),
        ]);

        const mon = netstat.createNetMonitor({
            nowNs: () => now,
            existsSync: (p) => physicalSet.has(p),
            readFileSync: (p) => {
                if (p === "/proc/net/dev") return currentDev;
                if (p.endsWith("operstate")) return "up\n";
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            },
            historySize: 10,
        });

        // Tick 0: baseline only
        const s0 = mon.sample();
        assert.equal(s0.available, true);
        assert.deepEqual(s0.interfaces, ["enp8s0"]);
        assert.equal(s0.rxSpeed, 0);
        assert.equal(s0.txSpeed, 0);
        assert.equal(s0.rxHistory.length, 0);

        // Tick 1: +0.5s elapsed, +512 KiB RX, +128 KiB TX => 1 MiB/s RX, 256 KiB/s TX
        now += 500_000_000n;
        currentDev = makeProcNetDev([
            ["lo", 99_999_999n, 99_999_999n],
            ["enp8s0", 1_000_000n + 524_288n, 500_000n + 131_072n],
        ]);
        const s1 = mon.sample();
        assert.equal(s1.rxSpeed, 1_048_576);
        assert.equal(s1.txSpeed, 262_144);
        assert.equal(s1.rxTotal, 524_288);
        assert.equal(s1.txTotal, 131_072);
        assert.equal(s1.rxPeak, 1_048_576);
        assert.equal(s1.txPeak, 262_144);
        assert.equal(s1.rxHistory.length, 1);

        // Tick 2: +1.0s elapsed, usb0 hot-plugged with 50 MB lifetime counter, enp8s0 counter resets lower
        // Must NOT spike from usb0's pre-existing bytes or wrap negatively from enp8s0 reset!
        now += 1_000_000_000n;
        currentDev = makeProcNetDev([
            ["enp8s0", 100n, 100n],
            ["usb0", 50_000_000n, 10_000_000n],
        ]);
        const s2 = mon.sample();
        assert.equal(s2.rxSpeed, 0);
        assert.equal(s2.txSpeed, 0);
        assert.equal(s2.rxTotal, 524_288);
        assert.equal(s2.rxPeak, 1_048_576);
        assert.deepEqual(s2.interfaces, ["enp8s0", "usb0"]);

        // Tick 3: +1.0s elapsed, usb0 transfers +2048 B RX, +1024 B TX
        now += 1_000_000_000n;
        currentDev = makeProcNetDev([
            ["enp8s0", 100n, 100n],
            ["usb0", 50_002_048n, 10_001_024n],
        ]);
        const s3 = mon.sample();
        assert.equal(s3.rxSpeed, 2048);
        assert.equal(s3.txSpeed, 1024);
        assert.equal(s3.rxTotal, 524_288 + 2048);
        assert.equal(s3.txTotal, 131_072 + 1024);
    });

    it("degrades gracefully when /proc/net/dev is unavailable", () => {
        const mon = netstat.createNetMonitor({
            readFileSync: () => {
                throw Object.assign(new Error("no proc"), { code: "ENOENT" });
            },
        });
        const s = mon.sample();
        assert.equal(s.available, false);
        assert.match(s.error, /Linux/);
    });
});

describe("renderNetPanel and renderChartRows", () => {
    const sampleState = {
        available: true,
        error: null,
        interfaces: ["enp8s0"],
        rxSpeed: 12.5 * 1024 * 1024,
        txSpeed: 320 * 1024,
        rxPeak: 24 * 1024 * 1024,
        txPeak: 1.5 * 1024 * 1024,
        rxTotal: 185.4 * 1024 * 1024,
        txTotal: 12.8 * 1024 * 1024,
        rxHistory: [0, 1024 * 500, 4 * 1024 * 1024, 12.5 * 1024 * 1024, 24 * 1024 * 1024],
        txHistory: [0, 0, 64 * 1024, 320 * 1024, 128 * 1024],
    };

    it("renders download and upload sections with charts within width and height bounds", () => {
        for (const [cols, rows] of [
            [34, 28],
            [34, 18],
            [34, 12],
            [34, 6],
            [12, 8],
        ]) {
            const output = netstat.renderNetPanel(cols, rows, sampleState, { intervalSec: 1 });
            const lines = output.split("\n");
            assert.ok(lines.length <= rows, `expected <= ${rows} lines, got ${lines.length}`);
            for (const line of lines) {
                const plain = stripBlessedTags(line);
                const w = netstat.stringDisplayWidth(plain);
                assert.ok(w <= cols, `line "${plain}" width ${w} exceeds ${cols}`);
            }
        }

        const full = stripBlessedTags(netstat.renderNetPanel(34, 26, sampleState, { intervalSec: 1 }));
        assert.match(full, /网卡: enp8s0/);
        assert.match(full, /↓ 下载速度/);
        assert.match(full, /12\.50 MB\/s/);
        assert.match(full, /↑ 上传速度/);
        assert.match(full, /320\.0 KB\/s/);
        assert.match(full, /峰值/);
        assert.match(full, /累计/);
        assert.match(full, /[▁▂▃▄▅▆▇█]/);
    });

    it("shows idle indicator when traffic history is zero and handles unavailable state", () => {
        const idleState = {
            ...sampleState,
            rxSpeed: 0,
            txSpeed: 0,
            rxHistory: [0, 0, 0],
            txHistory: [0, 0, 0],
        };
        const out = stripBlessedTags(netstat.renderNetPanel(34, 22, idleState));
        assert.match(out, /0 B\/s/);
        assert.match(out, /空闲/);

        const unavail = stripBlessedTags(
            netstat.renderNetPanel(34, 22, { available: false, error: "仅支持 Linux" }),
        );
        assert.match(unavail, /仅支持 Linux/);
    });

    it("escapes blessed tag braces in interface names", () => {
        const weirdState = { ...sampleState, interfaces: ["eth{0}"] };
        const raw = netstat.renderNetPanel(34, 22, weirdState);
        assert.match(raw, /eth\{open\}0\{close\}/);
    });
});
