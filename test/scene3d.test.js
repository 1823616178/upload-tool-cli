const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const scene = require("../lib/scene3d");

describe("scene3d", () => {
    it("returns compact fallback on very small canvases", () => {
        assert.equal(scene.renderFrame(6, 5, 1.0, { turbo: false }), "{cyan-fg}3D{/}");
    });

    it("renders expected line counts and color tags in normal and turbo modes", () => {
        const frame1 = scene.renderFrame(34, 24, 1.2, { turbo: false });
        const frame2 = scene.renderFrame(34, 24, 1.2, { turbo: true });

        const lines1 = frame1.split("\n");
        const lines2 = frame2.split("\n");
        assert.equal(lines1.length, 24);
        assert.equal(lines2.length, 24);
        assert.notEqual(frame1, frame2);
        assert.match(frame1, /\{#[0-9a-f]{6}-fg\}/);
        assert.match(frame1, /\{\/\}/);
    });

    it("reuses internal buffer cleanly across varying sizes", () => {
        const small = scene.renderFrame(20, 12, 0.5, { turbo: false });
        const large = scene.renderFrame(40, 20, 0.8, { turbo: false });
        const smallAgain = scene.renderFrame(20, 12, 0.5, { turbo: false });

        assert.equal(large.split("\n").length, 20);
        assert.equal(smallAgain, small);
    });

    it("formats gradientText and hslHex properly", () => {
        assert.equal(scene.hslHex(180, 0.9, 0.5), "#0df2f2");
        assert.equal(scene.hslHex(-30, 0.5, 0.6), "#cc6699");

        const grad = scene.gradientText("ABC", 0, 0);
        assert.equal((grad.match(/\{\/\}/g) || []).length, 3);
    });
});
