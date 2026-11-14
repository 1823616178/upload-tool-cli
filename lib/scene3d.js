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
const TILT_ANGLE = 0.48;
const COS_TILT = Math.cos(TILT_ANGLE);
const SIN_TILT = Math.sin(TILT_ANGLE);

function normalize(v) {
    const len = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / len, v[1] / len, v[2] / len];
}

function rotXTilt(p) {
    return [p[0], p[1] * COS_TILT - p[2] * SIN_TILT, p[1] * SIN_TILT + p[2] * COS_TILT];
}

// 预计算 R_x(0.48) * R_z(az) * R_y(ay) * R_x(ax) 旋转矩阵，避免每个顶点重复算三角函数
function makeSpinMatrix(spin) {
    const cx = Math.cos(spin.ax);
    const sx = Math.sin(spin.ax);
    const cy = Math.cos(spin.ay);
    const sy = Math.sin(spin.ay);
    const cz = Math.cos(spin.az);
    const sz = Math.sin(spin.az);

    const s00 = cz * cy;
    const s01 = cz * sy * sx - sz * cx;
    const s02 = cz * sy * cx + sz * sx;
    const s10 = sz * cy;
    const s11 = sz * sy * sx + cz * cx;
    const s12 = sz * sy * cx - cz * sx;
    const s20 = -sy;
    const s21 = cy * sx;
    const s22 = cy * cx;

    return [
        s00,
        s01,
        s02,
        s10 * COS_TILT - s20 * SIN_TILT,
        s11 * COS_TILT - s21 * SIN_TILT,
        s12 * COS_TILT - s22 * SIN_TILT,
        s10 * SIN_TILT + s20 * COS_TILT,
        s11 * SIN_TILT + s21 * COS_TILT,
        s12 * SIN_TILT + s22 * COS_TILT,
    ];
}

function transformWithSpin(m, x, y, z, scaleFactor, liftY, liftZ) {
    const sx = x * scaleFactor;
    const sy = y * scaleFactor;
    const sz = z * scaleFactor;
    return [
        m[0] * sx + m[1] * sy + m[2] * sz,
        m[3] * sx + m[4] * sy + m[5] * sz + liftY,
        m[6] * sx + m[7] * sy + m[8] * sz + liftZ,
    ];
}

function buildTorusMesh(samplesU, samplesV) {
    const verts = [];
    for (let i = 0; i < samplesU; i++) {
        const u = (i / samplesU) * Math.PI * 2;
        const cu = Math.cos(u);
        const su = Math.sin(u);
        for (let j = 0; j < samplesV; j++) {
            const v = (j / samplesV) * Math.PI * 2;
            const cv = Math.cos(v);
            const sv = Math.sin(v);
            const ring = TORUS_R + TORUS_r * cv;
            verts.push({
                lx: ring * cu,
                ly: TORUS_r * sv,
                lz: ring * su,
                nx: cv * cu,
                ny: sv,
                nz: cv * su,
            });
        }
    }
    return verts;
}

const TORUS_MESH_MAIN = buildTorusMesh(TORUS_U, TORUS_V);
const TORUS_MESH_GHOST = buildTorusMesh(22, 10);

function hslHex(h, s, l) {
    const hue = ((h % 360) + 360) % 360;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hp = hue / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let r = 0;
    let g = 0;
    let b = 0;
    if (hp < 1) { r = c; g = x; }
    else if (hp < 2) { r = x; g = c; }
    else if (hp < 3) { g = c; b = x; }
    else if (hp < 4) { g = x; b = c; }
    else if (hp < 5) { r = x; b = c; }
    else { r = c; b = x; }
    const m = l - c / 2;
    const toHex = (v) => Math.max(0, Math.min(255, Math.round((v + m) * 255)))
        .toString(16)
        .padStart(2, '0');
    return '#' + toHex(r) + toHex(g) + toHex(b);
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
        const p = rotXTilt([rand() * 4.2 - 2.1, rand() * 3.2 - 1.5, rand() * 1.4 - 1.8]);
        stars.push({
            p,
            phase: rand() * Math.PI * 2,
        });
    }
    return stars;
})();

// 预计算地板网格线段，避免每帧重复计算静态旋转
const FLOOR_LINES = (() => {
    const y = -1.22;
    const segs = [];
    for (let i = -4; i <= 4; i++) {
        const x = i * 0.42;
        segs.push({
            a: rotXTilt([x, y, -1.5]),
            b: rotXTilt([x, y, 1.35]),
            glyph: i === 0 ? '│' : '·',
            near: i === 0,
        });
    }
    for (let i = -3; i <= 3; i++) {
        const z = i * 0.42;
        segs.push({
            a: rotXTilt([-1.7, y, z]),
            b: rotXTilt([1.7, y, z]),
            glyph: '·',
            near: false,
        });
    }
    return segs;
})();

let cachedBuf = null;

// 按画布尺寸复用渲染缓冲，避免每帧分配大数组造成 GC 抖动
function acquireBuffer(cols, rows) {
    const n = cols * rows;
    if (cachedBuf && cachedBuf.cols === cols && cachedBuf.rows === rows) {
        cachedBuf.z.fill(-Infinity);
        cachedBuf.ch.fill(' ');
        cachedBuf.color.fill('');
        return cachedBuf;
    }
    cachedBuf = {
        cols,
        rows,
        z: new Float32Array(n).fill(-Infinity),
        ch: new Array(n).fill(' '),
        color: new Array(n).fill(''),
    };
    return cachedBuf;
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

function shadeColor(shade, time, ghost) {
    const hue = (168 + shade * 78 + time * 28) % 360;
    const light = ghost ? 0.28 + shade * 0.12 : 0.28 + shade * 0.5;
    return hslHex(hue, ghost ? 0.55 : 0.95, light);
}

const TORUS_LIFT = 0.42;
const TORUS_LIFT_Y = TORUS_LIFT * COS_TILT;
const TORUS_LIFT_Z = TORUS_LIFT * SIN_TILT;

function drawTorus(buf, mat, intro, time, ghost) {
    const mesh = ghost ? TORUS_MESH_GHOST : TORUS_MESH_MAIN;
    const invProjBase = Math.min(buf.cols, buf.rows * 2) * 0.48;
    const halfCols = buf.cols / 2;
    const halfRows = buf.rows * 0.46;
    for (let i = 0; i < mesh.length; i++) {
        const v = mesh[i];
        const nx = mat[0] * v.nx + mat[1] * v.ny + mat[2] * v.nz;
        const ny = mat[3] * v.nx + mat[4] * v.ny + mat[5] * v.nz;
        const nz = mat[6] * v.nx + mat[7] * v.ny + mat[8] * v.nz;
        const shade = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);

        const sx = v.lx * intro;
        const sy = v.ly * intro;
        const sz = v.lz * intro;
        const wx = mat[0] * sx + mat[1] * sy + mat[2] * sz;
        const wy = mat[3] * sx + mat[4] * sy + mat[5] * sz + TORUS_LIFT_Y;
        const wz = mat[6] * sx + mat[7] * sy + mat[8] * sz + TORUS_LIFT_Z;

        const dist = 4.15 - wz;
        if (dist < 0.35) continue;
        const px = halfCols + (wx / dist) * invProjBase * 1.9;
        const py = halfRows - (wy / dist) * invProjBase;
        const glyph = ghost
            ? '·'
            : GLYPHS[Math.min(GLYPHS.length - 1, Math.floor(shade * GLYPHS.length))];
        plot(buf, px, py, wz, glyph, shadeColor(shade, time, ghost));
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

function drawCube(buf, mat, intro, time) {
    const s = 0.34;
    const verts = CUBE.map((p) =>
        transformWithSpin(mat, p[0] * s, p[1] * s, p[2] * s, intro, TORUS_LIFT_Y, TORUS_LIFT_Z),
    );
    const color = hslHex((time * 40 + 300) % 360, 0.9, 0.68);
    for (const [a, b] of CUBE_EDGES) drawLine(buf, verts[a], verts[b], '+', color);
}

function drawFloor(buf, time) {
    const colorFar = hslHex((286 + time * 12) % 360, 0.7, 0.32);
    const colorNear = hslHex((312 + time * 12) % 360, 0.85, 0.58);
    for (let i = 0; i < FLOOR_LINES.length; i++) {
        const seg = FLOOR_LINES[i];
        drawLine(buf, seg.a, seg.b, seg.glyph, seg.near ? colorNear : colorFar);
    }
}

function drawRing(buf, time, turbo) {
    const steps = 56;
    const speed = turbo ? 2.4 : 0.9;
    const color = hslHex((320 + time * 50) % 360, 1, 0.62);
    let prev = null;
    for (let i = 0; i <= steps; i++) {
        const a = (i / steps) * Math.PI * 2 + time * speed;
        const p = rotXTilt([Math.cos(a) * 1.5, -1.12, Math.sin(a) * 1.5]);
        if (prev) drawLine(buf, prev, p, '·', color);
        prev = p;
    }
}

function drawStars(buf, time) {
    for (let i = 0; i < STARS.length; i++) {
        const s = STARS[i];
        const tw = Math.sin(time * 3.2 + s.phase);
        if (tw < -0.15) continue;
        const pt = project(buf, s.p);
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
    const spinMat = makeSpinMatrix(spin);
    const ghostMat = makeSpinMatrix(ghostSpin);

    const buf = acquireBuffer(width, height);
    drawStars(buf, time);
    drawFloor(buf, time);
    drawRing(buf, time, turbo);
    drawTorus(buf, ghostMat, introScale, time, true);
    drawTorus(buf, spinMat, introScale, time, false);
    drawCube(buf, spinMat, introScale, time);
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
