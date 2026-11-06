// lib/scene3d.js
// 终端里的实时 3D 场景：带光照的环面、中心线框立方体、合成波网格和扫描线。
// 不依赖 blessed，返回带颜色标签的多行文本，由 TUI 贴到侧栏。

const STAGE_WIDTH = 36;
const STAGE_MIN_SCREEN = 96;

const TORUS_R = 1.02;
const TORUS_r = 0.4;
const TORUS_U = 42;
const TORUS_V = 18;
const GLYPHS = ['.', '·', '+', '*', '●', '◉', '█'];

const LIGHT = normalize([-0.25, 0.85, 0.55]);

function normalize(v) {
    const len = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / len, v[1] / len, v[2] / len];
}

function rotX(p, a) {
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
}

function rotY(p, a) {
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [p[0] * c + p[2] * s, p[1], -p[0] * s + p[2] * c];
}

function rotZ(p, a) {
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [p[0] * c - p[1] * s, p[0] * s + p[1] * c, p[2]];
}

function scale(p, k) {
    return [p[0] * k, p[1] * k, p[2] * k];
}

function hslToRgb(h, s, l) {
    const hue = ((h % 360) + 360) % 360;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hp = hue / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let r = 0;
    let g = 0;
    let b = 0;
    if (hp < 1) [r, g, b] = [c, x, 0];
    else if (hp < 2) [r, g, b] = [x, c, 0];
    else if (hp < 3) [r, g, b] = [0, c, x];
    else if (hp < 4) [r, g, b] = [0, x, c];
    else if (hp < 5) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    const m = l - c / 2;
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function rgbToHex(r, g, b) {
    const h = (n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
    return '#' + h(r) + h(g) + h(b);
}

function hslHex(h, s, l) {
    const [r, g, b] = hslToRgb(h, s, l);
    return rgbToHex(r, g, b);
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return function rand() {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const STARS = (() => {
    const rand = mulberry32(0xc0ffee);
    const stars = [];
    for (let i = 0; i < 28; i++) {
        stars.push({
            x: rand() * 4.2 - 2.1,
            y: rand() * 3.2 - 1.5,
            z: rand() * 1.4 - 1.8,
            phase: rand() * Math.PI * 2,
        });
    }
    return stars;
})();

function makeBuffer(cols, rows) {
    const n = cols * rows;
    return {
        cols,
        rows,
        z: new Float32Array(n).fill(-Infinity),
        ch: new Array(n).fill(' '),
        color: new Array(n).fill(''),
    };
}

function plot(buf, x, y, depth, ch, color) {
    const px = Math.round(x);
    const py = Math.round(y);
    if (px < 0 || py < 0 || px >= buf.cols || py >= buf.rows) return;
    const i = py * buf.cols + px;
    if (depth < buf.z[i]) return;
    buf.z[i] = depth;
    buf.ch[i] = ch;
    buf.color[i] = color;
}

// 相机在 +Z 外侧朝原点看。depth 越大越靠近镜头，供 z-buffer 取最大值。
function project(buf, p) {
    const dist = 4.15 - p[2];
    if (dist < 0.35) return null;
    const f = Math.min(buf.cols, buf.rows * 2) * 0.48;
    return {
        x: buf.cols / 2 + (p[0] / dist) * f * 1.9,
        y: buf.rows * 0.46 - (p[1] / dist) * f,
        depth: p[2],
    };
}

function drawLine(buf, p, q, glyph, color) {
    const a = project(buf, p);
    const b = project(buf, q);
    if (!a || !b) return;
    const steps = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    const n = Math.max(1, Math.ceil(steps));
    for (let i = 0; i <= n; i++) {
        const t = i / n;
        plot(
            buf,
            a.x + (b.x - a.x) * t,
            a.y + (b.y - a.y) * t,
            a.depth + (b.depth - a.depth) * t,
            glyph,
            color,
        );
    }
}

function spinPoint(p, spin, intro, lift) {
    let q = scale(p, intro);
    q = rotX(q, spin.ax);
    q = rotY(q, spin.ay);
    q = rotZ(q, spin.az);
    q[1] += lift;
    q = rotX(q, 0.48);
    return q;
}

function spinNormal(n, spin) {
    let q = rotX(n, spin.ax);
    q = rotY(q, spin.ay);
    q = rotZ(q, spin.az);
    q = rotX(q, 0.48);
    return q;
}

function shadeColor(shade, time, ghost) {
    const hue = (168 + shade * 78 + time * 28) % 360;
    const light = ghost ? 0.28 + shade * 0.12 : 0.28 + shade * 0.5;
    return hslHex(hue, ghost ? 0.55 : 0.95, light);
}

function drawTorus(buf, spin, intro, time, ghost) {
    const samplesU = ghost ? 22 : TORUS_U;
    const samplesV = ghost ? 10 : TORUS_V;
    for (let i = 0; i < samplesU; i++) {
        const u = (i / samplesU) * Math.PI * 2;
        const cu = Math.cos(u);
        const su = Math.sin(u);
        for (let j = 0; j < samplesV; j++) {
            const v = (j / samplesV) * Math.PI * 2;
            const cv = Math.cos(v);
            const sv = Math.sin(v);
            const local = [(TORUS_R + TORUS_r * cv) * cu, TORUS_r * sv, (TORUS_R + TORUS_r * cv) * su];
            const normal = spinNormal([cv * cu, sv, cv * su], spin);
            const shade = Math.max(0, normal[0] * LIGHT[0] + normal[1] * LIGHT[1] + normal[2] * LIGHT[2]);
            const world = spinPoint(local, spin, intro, 0.42);
            const pt = project(buf, world);
            if (!pt) continue;
            const glyph = ghost
                ? '·'
                : GLYPHS[Math.min(GLYPHS.length - 1, Math.floor(shade * GLYPHS.length))];
            plot(buf, pt.x, pt.y, pt.depth, glyph, shadeColor(shade, time, ghost));
        }
    }
}

const CUBE = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1],
];
const CUBE_EDGES = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 0],
    [4, 5],
    [5, 6],
    [6, 7],
    [7, 4],
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
];

function drawCube(buf, spin, intro, time) {
    const s = 0.34;
    const verts = CUBE.map((p) => spinPoint([p[0] * s, p[1] * s, p[2] * s], spin, intro, 0.42));
    const color = hslHex((time * 40 + 300) % 360, 0.9, 0.68);
    for (const [a, b] of CUBE_EDGES) drawLine(buf, verts[a], verts[b], '+', color);
}

function drawFloor(buf, time) {
    const y = -1.22;
    const colorFar = hslHex((286 + time * 12) % 360, 0.7, 0.32);
    const colorNear = hslHex((312 + time * 12) % 360, 0.85, 0.58);
    for (let i = -4; i <= 4; i++) {
        const x = i * 0.42;
        const z0 = -1.5;
        const z1 = 1.35;
        const a = rotX([x, y, z0], 0.48);
        const b = rotX([x, y, z1], 0.48);
        drawLine(buf, a, b, i === 0 ? '│' : '·', i === 0 ? colorNear : colorFar);
    }
    for (let i = -3; i <= 3; i++) {
        const z = i * 0.42;
        const a = rotX([-1.7, y, z], 0.48);
        const b = rotX([1.7, y, z], 0.48);
        drawLine(buf, a, b, '·', colorFar);
    }
}

function drawRing(buf, time, turbo) {
    const steps = 56;
    const speed = turbo ? 2.4 : 0.9;
    const color = hslHex((320 + time * 50) % 360, 1, 0.62);
    let prev = null;
    for (let i = 0; i <= steps; i++) {
        const a = (i / steps) * Math.PI * 2 + time * speed;
        const p = rotX([Math.cos(a) * 1.5, -1.12, Math.sin(a) * 1.5], 0.48);
        if (prev) drawLine(buf, prev, p, '·', color);
        prev = p;
    }
}

function drawStars(buf, time) {
    for (let i = 0; i < STARS.length; i++) {
        const s = STARS[i];
        const tw = Math.sin(time * 3.2 + s.phase);
        if (tw < -0.15) continue;
        const p = rotX([s.x, s.y, s.z], 0.48);
        const pt = project(buf, p);
        if (!pt) continue;
        const light = 0.35 + Math.max(0, tw) * 0.4;
        plot(buf, pt.x, pt.y, pt.depth, tw > 0.65 ? '+' : '·', hslHex(200, 0.3, light));
    }
}

function drawScan(buf, time) {
    const y = Math.floor(((time * 7) % (buf.rows + 4)) - 2);
    const color = hslHex((185 + time * 20) % 360, 0.8, 0.28);
    for (let row = y - 1; row <= y + 1; row++) {
        if (row < 0 || row >= buf.rows) continue;
        const glyph = row === y ? '-' : '.';
        for (let x = 0; x < buf.cols; x++) {
            const i = row * buf.cols + x;
            if (buf.ch[i] !== ' ') continue;
            buf.ch[i] = glyph;
            buf.color[i] = color;
        }
    }
}

function toTagged(buf) {
    const lines = new Array(buf.rows);
    for (let y = 0; y < buf.rows; y++) {
        let line = '';
        let cur = null;
        let run = '';
        const flush = () => {
            if (!run) return;
            line += cur ? '{' + cur + '-fg}' + run + '{/}' : run;
            run = '';
        };
        for (let x = 0; x < buf.cols; x++) {
            const i = y * buf.cols + x;
            const color = buf.color[i];
            if (color !== cur) {
                flush();
                cur = color;
            }
            run += buf.ch[i];
        }
        flush();
        lines[y] = line;
    }
    return lines.join('\n');
}

// 渲染一帧。cols/rows 是边框内侧的字符格。
// opts.turbo 为真时加快自转（检测/更新进行中）。
function renderFrame(cols, rows, time, opts) {
    const width = Math.max(1, cols | 0);
    const height = Math.max(1, rows | 0);
    if (width < 8 || height < 6) return '{cyan-fg}3D{/}';
    const turbo = !!(opts && opts.turbo);
    const speed = turbo ? 2.35 : 1;
    const intro = Math.min(1, time / 1.05);
    const introScale = 0.22 + 0.78 * (1 - Math.pow(1 - intro, 3));
    const spin = {
        ax: time * 0.85 * speed,
        ay: time * 0.52 * speed,
        az: time * 0.18 * speed,
    };
    const ghostSpin = {
        ax: spin.ax - 0.18 * speed,
        ay: spin.ay - 0.1 * speed,
        az: spin.az,
    };

    const buf = makeBuffer(width, height);
    drawStars(buf, time);
    drawFloor(buf, time);
    drawRing(buf, time, turbo);
    drawTorus(buf, ghostSpin, introScale, time, true);
    drawTorus(buf, spin, introScale, time, false);
    drawCube(buf, spin, introScale, time);
    drawScan(buf, time);
    return toTagged(buf);
}

function gradientText(text, time, salt) {
    const offset = salt || 0;
    let out = '';
    for (let i = 0; i < text.length; i++) {
        const hex = hslHex((time * 55 + i * 16 + offset) % 360, 0.95, 0.66);
        out += '{' + hex + '-fg}' + text[i] + '{/}';
    }
    return out;
}

module.exports = {
    STAGE_WIDTH,
    STAGE_MIN_SCREEN,
    renderFrame,
    gradientText,
    hslHex,
};
