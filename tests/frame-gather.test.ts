import assert from "node:assert/strict";
import { test } from "node:test";
import { Camera, Frame, type Sprite } from "../src/index.js";
import { QUAD_STRIDE } from "../src/quad-layout.js";
import { createQuadRenderer } from "../src/quad-renderer.js";
import { FakeDevice, captureBufferWrites, fakePlatform } from "./gpu-fixture.js";

const ABOVE_SCATTER = 270336;
const typedArraySet = Object.getPrototypeOf(Float32Array.prototype) as {
    set: (this: ArrayLike<number>, source: ArrayLike<number>, offset?: number) => void;
};

async function setup(maxQuads = 65536) {
    fakePlatform();
    const device = new FakeDevice();
    device.limits.maxBufferSize = 56 * maxQuads;
    const writes = captureBufferWrites(device);
    const renderer = await createQuadRenderer(device as unknown as GPUDevice, "rgba8unorm");
    await renderer.texture("a", {} as GPUTextureView);
    await renderer.texture("b", {} as GPUTextureView);
    /** Prepares and encodes `frame`; returns the element counts of block copies into upload. */
    const draw = (frame: Frame) => {
        const blocks: number[] = [];
        const original = typedArraySet.set;
        typedArraySet.set = function (this: ArrayLike<number>, source, offset) {
            if (this instanceof Float32Array) blocks.push(source.length);
            original.call(this, source, offset);
        };
        try {
            renderer.prepare(frame);
        } finally {
            typedArraySet.set = original;
        }
        device.commands.length = 0;
        renderer.encode(
            device.createCommandEncoder() as unknown as GPUCommandEncoder,
            device.createTexture() as unknown as GPUTexture,
            frame,
            64,
            64,
            0,
        );
        return blocks;
    };
    return { device, renderer, writes, draw };
}

/** The pre-change gather: every quad copied through the sorted order, 14 floats at a time. */
function indirectGather(frame: Frame): Uint8Array {
    const upload = new Float32Array(frame.count * QUAD_STRIDE);
    for (let target = 0; target < frame.count; target++)
        for (let field = 0; field < QUAD_STRIDE; field++)
            upload[target * QUAD_STRIDE + field] =
                frame.data[frame.order[target] * QUAD_STRIDE + field];
    return new Uint8Array(upload.buffer);
}

/** Draws expected from adjacent texture runs along the sorted order, without clips. */
function expectedDraws(frame: Frame): string[] {
    const draws: string[] = [];
    let size = 0;
    for (let target = 0; target < frame.count; target++) {
        const id = frame.textures[frame.order[target]] ?? "";
        if (target && id !== (frame.textures[frame.order[target - 1]] ?? "")) {
            draws.push(`draw ${size}`);
            size = 0;
        }
        size++;
    }
    if (size) draws.push(`draw ${size}`);
    return draws;
}

function fill(
    frame: Frame,
    count: number,
    layer: (i: number) => number,
    extra: (i: number) => Partial<Sprite> = () => ({}),
) {
    frame.reset();
    frame.scene(new Camera(), 1);
    // Texture runs of 1,000 quads; every quad packs distinct floats.
    for (let i = 0; i < count; i++)
        frame.sprite({
            x: i % 61,
            y: (i * 7) % 53,
            width: 4,
            height: 4,
            layer: layer(i),
            texture: Math.floor(i / 1000) % 2 ? "b" : "a",
            color: i * 127,
            alpha: (i % 255) / 255,
            u: i / count,
            ...extra(i),
        });
}

type Setup = Awaited<ReturnType<typeof setup>>;
/** Draws `frame` and checks the upload and draws against the pre-change gather. */
function check(context: Setup, frame: Frame, path: "block" | "loop", label: string) {
    const blocks = context.draw(frame);
    assert.deepEqual(blocks, path === "block" ? [frame.count * QUAD_STRIDE] : [], label);
    assert.deepEqual(context.writes.at(-1), indirectGather(frame), label);
    assert.deepEqual(context.device.commands, expectedDraws(frame), label);
}

test("identity-ordered frames of any size upload the active prefix in one block copy", async () => {
    const context = await setup(ABOVE_SCATTER);
    const flat = () => 0;
    const layered = (count: number) => (i: number) => Math.floor((i * 4) / count);
    // Comparator, counting-scatter bound, and the canonical proof above the scatter bound.
    for (const count of [1, 64, 65, 4096, 32768, 262144, ABOVE_SCATTER])
        for (const layer of [flat, layered(count)]) {
            const frame = new Frame();
            fill(frame, count, layer);
            check(context, frame, "block", `count ${count}`);
            assert.deepEqual(
                context.writes.at(-1),
                new Uint8Array(frame.data.buffer, 0, count * QUAD_STRIDE * 4),
            );
        }
    context.renderer.dispose();
});

test("reordered and caller-mutated frames keep the indirect gather bytes", async () => {
    const context = await setup();
    const interleaved = (i: number) => i & 3;
    // Comparator below the scatter threshold, counting scatter at and above it.
    for (const count of [4096, 32768]) {
        const frame = new Frame();
        fill(frame, count, interleaved);
        check(context, frame, "loop", `interleaved ${count}`);
    }
    // Several scenes take the comparator, which returns identity when scenes are in order.
    const scenes = new Frame();
    fill(scenes, 32768, () => 0);
    scenes.scene(new Camera(), 1);
    for (let i = 0; i < 100; i++)
        scenes.sprite({ x: i, y: 0, width: 1, height: 1, layer: -1, texture: "b" });
    check(context, scenes, "block", "scenes");
    // A reversed order over equal keys becomes identity only after sorting.
    const reversed = new Frame();
    fill(reversed, 32768, () => 0);
    reversed.order.reverse();
    check(context, reversed, "block", "reversed");
    // A duplicated source index survives sorting, so the gather repeats that quad.
    const duplicated = new Frame();
    fill(duplicated, 4096, () => 0);
    duplicated.order[100] = 7;
    check(context, duplicated, "loop", "duplicated");
    assert.deepEqual(duplicated.order.slice(7, 10), [7, 7, 8]);
    context.renderer.dispose();
});

test("a frame that is identity except at its last index takes the indirect gather", async () => {
    const context = await setup();
    for (const count of [2, 4096, 32768]) {
        const frame = new Frame();
        fill(frame, count, () => 0);
        frame.order[count - 1] = count - 2;
        check(context, frame, "loop", `count ${count}`);
        assert.equal(frame.order[count - 1], count - 2);
        assert.notDeepEqual(
            context.writes.at(-1),
            new Uint8Array(frame.data.buffer, 0, count * QUAD_STRIDE * 4),
        );
    }
    context.renderer.dispose();
});

test("clipped, empty, shrinking and growing frames gather as before", async () => {
    const context = await setup();
    const { renderer, writes } = context;
    assert.equal(renderer.stats.capacity, 64);
    const sizes = [64, 65, 1000, 10, 0, 4000, 3];
    for (const count of sizes) {
        const frame = new Frame();
        fill(frame, count, () => 0);
        const before = writes.length;
        const blocks = context.draw(frame);
        assert.deepEqual(blocks, [count * QUAD_STRIDE], `count ${count}`);
        // An empty frame writes only its uniforms.
        assert.equal(writes.length - before, count ? 2 : 1);
        if (count) assert.deepEqual(writes.at(-1), indirectGather(frame));
        assert.equal(renderer.stats.sprites, count);
    }
    // 64 fits, then 128, 1000 and 4000 grow; shrinking keeps the larger buffer.
    assert.equal(renderer.stats.bufferGrowths, 3);
    assert.equal(renderer.stats.capacity, 4000);
    // Clips, including an empty one that draws nothing, change no uploaded bytes.
    const clipped = new Frame();
    fill(
        clipped,
        3000,
        () => 0,
        (i) => ({
            clip:
                i % 3 === 0
                    ? { x: 0, y: 0, width: 32, height: 32 }
                    : i % 3 === 1
                      ? { x: 0, y: 0, width: 0, height: 0 }
                      : undefined,
        }),
    );
    assert.deepEqual(context.draw(clipped), [3000 * QUAD_STRIDE]);
    assert.deepEqual(writes.at(-1), indirectGather(clipped));
    const interleaved = new Frame();
    fill(
        interleaved,
        3000,
        (i) => i & 1,
        () => ({ clip: { x: 0, y: 0, width: 16, height: 16 } }),
    );
    assert.deepEqual(context.draw(interleaved), []);
    assert.deepEqual(writes.at(-1), indirectGather(interleaved));
    renderer.dispose();
});
