import assert from "node:assert/strict";
import { test } from "node:test";
import { Camera, Frame, type ClipRect } from "../src/index.js";
import { createQuadRenderer } from "../src/quad-renderer.js";
import { FakeDevice, fakePlatform } from "./gpu-fixture.js";

async function setup(ids: string[] = ["a", "b"]) {
    fakePlatform();
    const device = new FakeDevice();
    const renderer = await createQuadRenderer(device as unknown as GPUDevice, "rgba8unorm");
    for (const id of ids) await renderer.texture(id, {} as GPUTextureView);
    return { device, renderer };
}

function frameOf(textures: (string | undefined)[], clip?: ClipRect): Frame {
    const frame = new Frame();
    frame.scene(new Camera(), 1);
    // Reversed layers make sorting reorder, so a throw before sorting is observable.
    textures.forEach((texture, i) =>
        frame.sprite({ x: i, y: 0, width: 1, height: 1, texture, layer: -i, clip }),
    );
    return frame;
}

/** Counts `Map.prototype.has` calls made while `run` executes. */
function countLookups(run: () => void): number {
    const original = Map.prototype.has;
    let lookups = 0;
    Map.prototype.has = function (this: Map<unknown, unknown>, key: unknown) {
        lookups++;
        return original.call(this, key);
    };
    try {
        run();
    } finally {
        Map.prototype.has = original;
    }
    return lookups;
}

test("readiness is looked up once per run of same-texture quads", async () => {
    const { renderer } = await setup();
    const runs = (...sizes: [string | undefined, number][]) =>
        sizes.flatMap(([id, size]) => Array<string | undefined>(size).fill(id));
    const frame = frameOf(runs(["a", 100], ["b", 100], ["a", 100]));
    assert.equal(
        countLookups(() => renderer.prepare(frame)),
        3,
    );
    // `undefined` and "" are one run of the default texture.
    const defaults = await setup(["a", ""]);
    const mixed = frameOf(runs([undefined, 5], ["", 5], [undefined, 5], ["a", 5]));
    assert.equal(
        countLookups(() => defaults.renderer.prepare(mixed)),
        2,
    );
    renderer.dispose();
    defaults.renderer.dispose();
});

test("a missing texture anywhere in a frame throws the first unready ID before sorting", async () => {
    const { renderer } = await setup();
    const a = Array<string>(100).fill("a");
    const cases: [string, (string | undefined)[], string][] = [
        ["first quad", ["missing", ...a], "missing"],
        ["inside a run", [...a.slice(50), "missing", ...a.slice(50)], "missing"],
        ["run boundary", [...a, "missing", "missing", "b"], "missing"],
        ["last quad", [...a, "b", "missing"], "missing"],
        ["first in insertion order", [...a, "y", "a", "x", "y"], "y"],
        ["after a ready run of the same ID", [...a, "b", "b", "z", "b"], "z"],
    ];
    for (const [label, textures, id] of cases) {
        const frame = frameOf(textures);
        const order = frame.order.slice();
        const growths = renderer.stats.bufferGrowths;
        assert.throws(
            () => renderer.prepare(frame),
            { message: "Texture is not ready: " + id },
            label,
        );
        assert.deepEqual(frame.order, order, label);
        assert.equal(renderer.stats.bufferGrowths, growths, label);
    }
    renderer.dispose();
});

test("undefined and empty IDs resolve to the default texture with unchanged errors", async () => {
    const missing = await setup();
    assert.throws(() => missing.renderer.prepare(frameOf([undefined, ""])), {
        message: "Texture is not ready: undefined",
    });
    assert.throws(() => missing.renderer.prepare(frameOf(["", undefined])), {
        message: "Texture is not ready: ",
    });
    assert.throws(() => missing.renderer.prepare(frameOf(["a", "a", undefined])), {
        message: "Texture is not ready: undefined",
    });
    const ready = await setup([""]);
    const frame = frameOf([undefined, "", undefined, ""]);
    ready.renderer.prepare(frame);
    ready.renderer.encode(
        ready.device.createCommandEncoder() as unknown as GPUCommandEncoder,
        ready.device.createTexture() as unknown as GPUTexture,
        frame,
        64,
        64,
        0,
    );
    assert.deepEqual(ready.device.commands, ["draw 4"]);
    missing.renderer.dispose();
    ready.renderer.dispose();
});

test("sprites with an empty clip still need a ready texture", async () => {
    const { renderer } = await setup();
    const empty = { x: 0, y: 0, width: 0, height: 0 };
    assert.throws(() => renderer.prepare(frameOf(["a", "missing"], empty)), {
        message: "Texture is not ready: missing",
    });
    renderer.prepare(frameOf(["a", "a"], empty));
    renderer.dispose();
});
