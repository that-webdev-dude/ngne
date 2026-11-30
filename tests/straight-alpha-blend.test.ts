import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuadRenderer } from "../src/quad-renderer.js";
import { getQuadShaderSource } from "../src/quad-shader.js";
import { FakeDevice, fakePlatform } from "./gpu-fixture.js";

// Some GPUs quantize a `one`-factor source colour to the target format before blending and
// round again after it; source-alpha factors on straight colour leave a single rounding.
test("quad colour blends with source-alpha factors and keeps the gain of alpha above 1", async () => {
    fakePlatform();
    const device = new FakeDevice();
    const renderer = await createQuadRenderer(device as unknown as GPUDevice, "bgra8unorm");
    try {
        assert.equal(device.pipelineDescriptors.length, 1);
        const targets = [...(device.pipelineDescriptors[0].fragment?.targets ?? [])];
        assert.deepEqual(targets, [
            {
                format: "bgra8unorm",
                blend: {
                    color: {
                        srcFactor: "src-alpha",
                        dstFactor: "one-minus-src-alpha",
                        operation: "add",
                    },
                    alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                },
            },
        ]);
        const shader = getQuadShaderSource();
        const fragment = shader.slice(shader.indexOf("fn fs_main"));
        // Alpha above 1 still brightens: the factor clamps to 1, so the shader keeps the gain.
        assert.match(
            fragment,
            /let straight = texColor \* input\.tint;\s*return vec4<f32>\(straight\.rgb \* max\(straight\.a, 1\.0\), straight\.a\);/,
        );
        assert.doesNotMatch(fragment, /straight\.rgb \* straight\.a/);
    } finally {
        renderer.dispose();
    }
});
