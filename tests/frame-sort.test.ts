import assert from "node:assert/strict";
import { test } from "node:test";
import { Camera, Frame } from "../src/index.js";
import { createQuadRenderer } from "../src/quad-renderer.js";
import { QUAD_STRIDE } from "../src/quad-layout.js";
import { FakeDevice, fakePlatform } from "./gpu-fixture.js";

function keys(frame: Frame, name: string): number[] {
    const value: unknown = Reflect.get(frame, name);
    assert.ok(Array.isArray(value) && value.every((item) => typeof item === "number"));
    return value;
}
function canonical(frame: Frame): number[] {
    const scenes = keys(frame, "scenes"),
        layers = keys(frame, "layers"),
        depths = keys(frame, "depths");
    return frame.order
        .slice(0, frame.count)
        .sort(
            (a, b) =>
                scenes[a] - scenes[b] || layers[a] - layers[b] || depths[a] - depths[b] || a - b,
        );
}
function fill(
    frame: Frame,
    count: number,
    layer: (i: number) => number = (i) => ((i * 17) % 7) - 3,
) {
    frame.reset();
    frame.scene(new Camera(), 1);
    for (let i = 0; i < count; i++)
        frame.sprite({
            x: i % 32,
            y: i % 23,
            width: 4,
            height: 4,
            layer: layer(i),
            depth: -0.25,
            texture: i % 3 ? "a" : "b",
            color: i * 127,
            alpha: 0.5,
        });
}
function verify(frame: Frame) {
    const expected = canonical(frame),
        order = frame.order,
        data = frame.data.slice(),
        textures = frame.textures.slice(0, frame.count);
    frame.sort();
    assert.strictEqual(frame.order, order);
    assert.deepEqual(frame.order, expected);
    assert.deepEqual(frame.data, data);
    assert.deepEqual(frame.textures, textures);
}
function scratch(frame: Frame): Uint32Array | undefined {
    const value: unknown = Reflect.get(frame, "sortIndices");
    assert.ok(value === undefined || value instanceof Uint32Array);
    return value;
}
function observeComparator(frame: Frame): () => number {
    let calls = 0;
    const sort = frame.order.sort.bind(frame.order);
    Object.defineProperty(frame.order, "sort", {
        value: (compare?: (a: number, b: number) => number) => {
            calls++;
            return sort(compare);
        },
    });
    return () => calls;
}

test("ordered finite input skips both sorting paths, including early/middle/late depth changes", () => {
    for (const change of [1, 16384, 32767, 32768]) {
        const frame = new Frame();
        fill(frame, 32768, (i) => Math.floor(i / 8192) - 2);
        const depths = keys(frame, "depths");
        for (let i = change; i < frame.count; i++) depths[i] = 0.25;
        const calls = observeComparator(frame);
        verify(frame);
        verify(frame);
        assert.equal(calls(), 0);
        assert.equal(scratch(frame), undefined);
    }
    const frame = new Frame();
    fill(frame, 32768, (i) => Math.floor(i / 8192));
    const depths = keys(frame, "depths");
    for (let i = 0; i < frame.count; i++) depths[i] = (i % 8192) * 0.25;
    const calls = observeComparator(frame);
    verify(frame);
    assert.equal(calls(), 0, "depth may decrease when the layer increases");
});

/** Above the counting scatter's 1 MiB index scratch bound, in whole 8,192-quad layers. */
const ABOVE_SCATTER = 270336;

test("ordered-prefix shortcut rejects inversions, nonfinite keys, wide spans and changed order", () => {
    for (const count of [32768, ABOVE_SCATTER]) rejectOrderedPrefix(count);
});
function rejectOrderedPrefix(count: number) {
    const last = count - 1,
        middle = Math.floor(count / 2);
    const changes: ((frame: Frame) => void)[] = [
        (f) => {
            keys(f, "depths")[last] = -1;
        },
        (f) => {
            keys(f, "depths")[1] = -1;
        },
        (f) => {
            keys(f, "depths")[middle] = 1;
        },
        (f) => {
            keys(f, "depths").fill(0.25, 1);
            keys(f, "layers")[last] = -10;
        },
        ...[NaN, Infinity, -Infinity].map((depth) => (f: Frame) => {
            keys(f, "depths")[last] = depth;
        }),
        (f) => {
            keys(f, "depths").fill(0.25, 1);
            keys(f, "scenes")[last] = 1;
        },
        (f) => {
            keys(f, "depths")[last] = 0.25;
            keys(f, "layers")[last] = 65;
        },
        (f) => {
            keys(f, "depths")[last] = 0.25;
            f.order[last] = 0;
        },
        (f) => {
            keys(f, "depths")[last] = 0.25;
            delete f.order[last];
        },
        (f) => {
            keys(f, "depths").fill(0.25, 1);
            f.order.reverse();
        },
    ];
    for (const change of changes) {
        const frame = new Frame();
        fill(frame, count, (i) => Math.floor(i / 8192));
        change(frame);
        const calls = observeComparator(frame);
        verify(frame);
        assert.equal(calls(), 1);
        assert.equal(scratch(frame), undefined);
    }
}

test("bounded layer sort matches canonical indices at count/span limits and signed layers", () => {
    const frame = new Frame();
    for (const count of [32767, 32768, 32769, 65537, 128000, 262144, 262145]) {
        fill(frame, count);
        verify(frame);
        verify(frame); // Already sorted non-identity input must keep its canonical order.
    }
    for (const [min, span] of [
        [-31, 64],
        [-31, 65],
        [0, 1],
        [Number.MAX_SAFE_INTEGER - 63, 64],
        [Number.MIN_SAFE_INTEGER, 64],
    ]) {
        fill(frame, 32768, (i) => min + (i % span));
        verify(frame);
    }
    assert.equal(scratch(frame)?.byteLength, 1048576);
    const buckets: unknown = Reflect.get(frame, "layerCursors");
    assert.ok(buckets instanceof Uint32Array);
    assert.equal(buckets.byteLength, 256);
});

test("unsupported keys and public order mutations use the exact caller-input comparator", () => {
    for (const count of [32768, ABOVE_SCATTER]) useComparatorForUnsupportedKeys(count);
});
function useComparatorForUnsupportedKeys(count: number) {
    const last = count - 1;
    const changes: ((frame: Frame) => void)[] = [
        (f) => {
            f.order.reverse();
        },
        (f) => {
            f.order[last] = 0;
        },
        (f) => {
            delete f.order[last];
        },
        (f) => {
            f.order[last] = 999999;
        },
        ...[0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 65].map(
            (layer) => (f: Frame) => {
                keys(f, "layers")[last] = layer;
            },
        ),
        ...[0.125, NaN, Infinity, -Infinity].map((depth) => (f: Frame) => {
            keys(f, "depths")[last] = depth;
        }),
        ...[1, NaN, Infinity].map((scene) => (f: Frame) => {
            keys(f, "scenes")[last] = scene;
        }),
        (f) => {
            keys(f, "layers")[0] = Number.MIN_SAFE_INTEGER;
            keys(f, "layers")[last] = Number.MAX_SAFE_INTEGER;
        },
        (f) => {
            keys(f, "depths").fill(NaN);
        },
        (f) => {
            keys(f, "scenes").fill(Infinity);
        },
    ];
    for (const change of changes) {
        const frame = new Frame();
        // Above the scatter bound, ordered layers make the mutated last entry decide the path.
        fill(frame, count, count > 262144 ? (i) => Math.floor(i / 8192) : undefined);
        change(frame);
        verify(frame);
        assert.equal(scratch(frame), undefined, "fallback must not allocate scratch");
    }
}

test("scratch grows geometrically, stays capped and survives reset with no stale tails", () => {
    const frame = new Frame();
    for (const count of [4, 32768, 32769, 40000, 128000, 262144]) {
        fill(frame, count);
        verify(frame);
        assert.equal(
            scratch(frame)?.length ?? 0,
            count < 32768 ? 0 : 2 ** Math.ceil(Math.log2(count)),
        );
    }
    const retained = scratch(frame);
    for (const [count, min, span] of [
        [32768, 20, 2],
        [64000, -60, 64],
        [1, 0, 1],
        [0, 0, 1],
        [32768, -12, 3],
    ]) {
        fill(frame, count, (i) => min + (i % span));
        verify(frame);
        assert.strictEqual(scratch(frame), retained);
    }
});

test("seeded eligible distributions preserve insertion ties", () => {
    let seed = 0x19ae52;
    const frame = new Frame();
    for (const span of [1, 2, 7, 63, 64]) {
        fill(frame, 33000, () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return (seed % span) - 31;
        });
        verify(frame);
    }
});

test("proven-canonical frames above 262,144 quads skip the comparator without scratch", () => {
    const shapes: [string, (i: number) => number, (i: number) => number][] = [
        ["nondecreasing layers, common depth", (i) => (i >> 16) - 4, () => -0.25],
        // Tilemap shape: one layer, one depth per tile layer, emitted in order.
        ["one depth per layer", () => 0, (i) => i >> 16],
        // Depth rises inside each layer and falls back when the layer increases.
        ["ordered depth tail", (i) => (i >> 16) - 4, (i) => ((i & 0xffff) < 0x8000 ? -0.25 : 0.5)],
    ];
    for (const count of [ABOVE_SCATTER, 524288])
        for (const [name, layer, depth] of shapes) {
            const frame = new Frame();
            fill(frame, count, layer);
            const depths = keys(frame, "depths");
            for (let i = 0; i < count; i++) depths[i] = depth(i);
            const calls = observeComparator(frame);
            verify(frame);
            verify(frame);
            assert.equal(calls(), 0, `${name} at ${count}`);
            assert.ok(
                frame.order.every((index, position) => index === position),
                `${name} at ${count}`,
            );
            assert.equal(scratch(frame), undefined, `${name} at ${count}`);
        }
});

test("unproven frames above 262,144 quads use the comparator and never grow the scratch", () => {
    const frame = new Frame();
    fill(frame, 262144);
    verify(frame);
    const retained = scratch(frame);
    assert.equal(retained?.byteLength, 1048576);
    const cases: [string, (frame: Frame) => void][] = [
        ["interleaved layers", (f) => fill(f, ABOVE_SCATTER)],
        [
            "late layer inversion",
            (f) => {
                fill(f, ABOVE_SCATTER, (i) => i >> 16);
                keys(f, "layers")[ABOVE_SCATTER - 1] = 0;
            },
        ],
        [
            "late depth inversion",
            (f) => {
                fill(f, ABOVE_SCATTER, () => 0);
                keys(f, "depths")[ABOVE_SCATTER - 1] = -1;
            },
        ],
        ["ordered wide span", (f) => fill(f, ABOVE_SCATTER, (i) => (i >> 12) - 32)],
    ];
    const calls = observeComparator(frame);
    for (const [name, author] of cases) {
        const before = calls();
        author(frame);
        verify(frame);
        assert.equal(calls() - before, 1, name);
        assert.strictEqual(scratch(frame), retained, name);
        const fresh = new Frame();
        author(fresh);
        const freshCalls = observeComparator(fresh);
        verify(fresh);
        assert.equal(freshCalls(), 1, name);
        assert.equal(scratch(fresh), undefined, name);
    }
});

/** Sorts once and counts the layer-key reads made before the comparator (or in total). */
function layerReadsBeforeComparator(frame: Frame): number {
    const layers = keys(frame, "layers");
    let reads = 0,
        beforeComparator: number | undefined;
    Reflect.set(
        frame,
        "layers",
        new Proxy(layers, {
            get(target, key, receiver) {
                if (typeof key === "string" && /^\d+$/.test(key)) reads++;
                return Reflect.get(target, key, receiver);
            },
        }),
    );
    Object.defineProperty(frame.order, "sort", {
        value(this: number[], compare: (a: number, b: number) => number) {
            beforeComparator ??= reads;
            return Array.prototype.sort.call(this, compare);
        },
    });
    frame.sort();
    return beforeComparator ?? reads;
}

test("interleaved frames above 262,144 quads stop scanning at the first layer inversion", () => {
    const interleaved = (i: number) => i & 3;
    const above = new Frame();
    fill(above, ABOVE_SCATTER, interleaved);
    const expected = canonical(above);
    assert.ok(layerReadsBeforeComparator(above) < 16, "scan ends at index 4");
    assert.deepEqual(above.order, expected);
    assert.equal(scratch(above), undefined);
    // At the bound the same input is scattered, which reads every key.
    const at = new Frame();
    fill(at, 262144, interleaved);
    assert.ok(layerReadsBeforeComparator(at) >= 262144);
});

test("candidate and comparator produce identical uploaded bytes and adjacent texture batches", async () => {
    for (const [count, layer] of [
        [32768, undefined],
        [ABOVE_SCATTER, undefined],
        [ABOVE_SCATTER, (i: number) => (i >> 16) - 4],
    ] as const)
        await matchComparatorUpload(count, layer);
});
async function matchComparatorUpload(count: number, layer?: (i: number) => number) {
    fakePlatform();
    const device = new FakeDevice();
    // The original 65,536-quad limit, raised only as far as larger frames need.
    device.limits.maxBufferSize = 56 * Math.max(65536, count);
    const writes: Uint8Array[] = [];
    device.queue.writeBuffer = (_buffer, _offset, data, dataOffset = 0, size = data.length) => {
        writes.push(
            new Uint8Array(
                data.buffer,
                data.byteOffset + dataOffset * data.BYTES_PER_ELEMENT,
                size * data.BYTES_PER_ELEMENT,
            ).slice(),
        );
    };
    const renderer = await createQuadRenderer(device as unknown as GPUDevice, "rgba8unorm");
    await renderer.texture("a", {} as GPUTextureView);
    await renderer.texture("b", {} as GPUTextureView);
    const frame = new Frame();
    fill(frame, count, layer);
    const expected = canonical(frame);
    const expectedUpload = new Float32Array(frame.count * QUAD_STRIDE);
    for (let i = 0; i < frame.count; i++)
        for (let j = 0; j < QUAD_STRIDE; j++)
            expectedUpload[i * QUAD_STRIDE + j] = frame.data[expected[i] * QUAD_STRIDE + j];
    const batches =
        1 +
        expected
            .slice(1)
            .filter((source, i) => frame.textures[source] !== frame.textures[expected[i]]).length;
    renderer.prepare(frame);
    const encoder = device.createCommandEncoder();
    renderer.encode(
        encoder as unknown as GPUCommandEncoder,
        device.createTexture() as unknown as GPUTexture,
        frame,
        64,
        64,
        0,
    );
    assert.deepEqual(writes.at(-1), new Uint8Array(expectedUpload.buffer));
    assert.equal(renderer.stats.drawCalls, batches);
    // Texture validation still happens before sorting and scratch allocation.
    const invalid = new Frame();
    fill(invalid, count, layer);
    invalid.textures[count - 1] = "missing";
    const before = invalid.order.slice();
    assert.throws(() => renderer.prepare(invalid), /Texture is not ready/);
    assert.deepEqual(invalid.order, before);
    assert.equal(scratch(invalid), undefined);
    renderer.dispose();
}
