// Adapted from cluster-renderer .versions/v03/gpu/QuadRenderer.ts at
// 34458a987f03b00894e98a40d39fc0ae666194f6: indexed geometry, explicit pipeline,
// retained bindings, geometric growth, and adjacent runs. Frame owns all ordering.
import { validateGpuOperation } from "./gpu-context.js";
import {
    BYTES_PER_QUAD,
    QUAD_STRIDE,
    QUAD_CORNER_BUFFER_LAYOUT,
    QUAD_INSTANCE_BUFFER_LAYOUT,
} from "./quad-layout.js";
import { FRAME_UNIFORM_BYTES, getQuadShaderSource } from "./quad-shader.js";
import { frameClips, type Frame } from "./renderer.js";
import { createResourceRegistry } from "./resource-registry.js";
import type { SpriteClips } from "./sprite-clip.js";
import { DEFAULT_SAMPLING, type Sampling } from "./texture-sampling.js";

export interface QuadRenderer {
    readonly stats: {
        drawCalls: number;
        sprites: number;
        uploadedBytes: number;
        bufferGrowths: number;
        capacity: number;
        bindings: number;
    };
    binding(view: GPUTextureView, sampling?: Sampling): Promise<GPUBindGroup>;
    setTexture(id: string, group: GPUBindGroup): void;
    texture(id: string, view: GPUTextureView): Promise<void>;
    release(id: string): void;
    prepare(frame: Frame): void;
    /** Clips apply in `target` pixels; `width` and `height` are the logical projection. */
    encode(
        encoder: GPUCommandEncoder,
        target: GPUTexture,
        frame: Frame,
        width: number,
        height: number,
        clear: number,
    ): void;
    dispose(): void;
}

export async function createQuadRenderer(
    device: GPUDevice,
    format: GPUTextureFormat,
    debug = false,
): Promise<QuadRenderer> {
    const buffers: GPUBuffer[] = [];
    const registry = createResourceRegistry<GPUBindGroup>();
    const textures = new Map<string, number>();
    let disposed = false;
    // Smallest instance capacity whose allocation reported out-of-memory.
    let unallocatable = Infinity;
    const stats = {
        drawCalls: 0,
        sprites: 0,
        uploadedBytes: 0,
        bufferGrowths: 0,
        capacity: 64,
        bindings: 0,
    };
    const maxQuads = Math.floor(device.limits.maxBufferSize / BYTES_PER_QUAD);
    stats.capacity = Math.min(stats.capacity, maxQuads);
    let upload = new Float32Array(stats.capacity * QUAD_STRIDE);
    const uniforms = new Float32Array(FRAME_UNIFORM_BYTES / 4);
    // Effective scissor [left, top, right, bottom] of the run being gathered and of the pass.
    const run = new Float64Array(4),
        scissor = new Float64Array(4);
    /** End of the run starting at `start`: one texture and, when clipped, one effective clip. */
    const runEnd = (
        frame: Frame,
        start: number,
        id: string,
        clips: SpriteClips | undefined,
        width: number,
        height: number,
    ) => {
        let end = start + 1;
        while (end < frame.count) {
            const source = frame.order[end];
            if ((frame.textures[source] ?? "") !== id) break;
            if (clips && !clips.matches(source, width, height, run)) break;
            end++;
        }
        return end;
    };
    /** Throws for the first quad, in insertion order, whose texture is not ready. */
    const assertTexturesReady = (frame: Frame, count: number) => {
        // A quad with the previous quad's ID was proven ready there: one lookup per run.
        let ready: unknown;
        for (let i = 0; i < count; i++) {
            const id = frame.textures[i] ?? "";
            if (id === ready) continue;
            if (!textures.has(id)) throw new Error("Texture is not ready: " + frame.textures[i]);
            ready = id;
        }
    };
    /** Sets the pass scissor to `run` unless it already is. */
    const applyScissor = (pass: GPURenderPassEncoder) => {
        if (
            run[0] === scissor[0] &&
            run[1] === scissor[1] &&
            run[2] === scissor[2] &&
            run[3] === scissor[3]
        )
            return;
        pass.setScissorRect(run[0], run[1], run[2] - run[0], run[3] - run[1]);
        scissor.set(run);
    };
    uniforms[2] = debug ? 1 : 0;
    uniforms[4] = uniforms[7] = 1;
    const allocate = (size: number, usage: GPUBufferUsageFlags) => {
        const buffer = device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
        buffers.push(buffer);
        return buffer;
    };
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        registry.clear();
        textures.clear();
        stats.bindings = 0;
        const errors: unknown[] = [];
        for (const buffer of buffers) {
            try {
                buffer.destroy();
            } catch (error) {
                errors.push(error);
            }
        }
        buffers.length = 0;
        if (errors.length) throw new AggregateError(errors, "Quad buffer disposal failed");
    };
    try {
        const resources = await validateGpuOperation(device, () => {
            const layout = device.createBindGroupLayout({
                entries: [
                    {
                        binding: 0,
                        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
                        buffer: { minBindingSize: FRAME_UNIFORM_BYTES },
                    },
                    {
                        binding: 1,
                        visibility: GPUShaderStage.FRAGMENT,
                        sampler: { type: "filtering" },
                    },
                    {
                        binding: 2,
                        visibility: GPUShaderStage.FRAGMENT,
                        texture: { sampleType: "float" },
                    },
                ],
            });
            const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
            const corners = allocate(32, GPUBufferUsage.VERTEX);
            device.queue.writeBuffer(corners, 0, new Float32Array([0, 0, 0, 1, 1, 1, 1, 0]));
            const indices = allocate(12, GPUBufferUsage.INDEX);
            device.queue.writeBuffer(indices, 0, new Uint16Array([0, 1, 2, 0, 2, 3]));
            const instances = allocate(stats.capacity * BYTES_PER_QUAD, GPUBufferUsage.VERTEX);
            const uniform = allocate(FRAME_UNIFORM_BYTES, GPUBufferUsage.UNIFORM);
            // One immutable sampler per combination; the default descriptor is unchanged.
            const samplers = new Map<string, GPUSampler>();
            for (const filter of ["nearest", "linear"] as const)
                for (const address of ["clamp", "repeat"] as const) {
                    const mode = address === "repeat" ? "repeat" : "clamp-to-edge";
                    samplers.set(
                        filter + ":" + address,
                        device.createSampler({
                            magFilter: filter,
                            minFilter: filter,
                            addressModeU: mode,
                            addressModeV: mode,
                        }),
                    );
                }
            const shader = device.createShaderModule({
                label: "NGNE affine quad",
                code: getQuadShaderSource(),
            });
            return {
                layout,
                pipelineLayout,
                corners,
                indices,
                instances,
                uniform,
                samplers,
                shader,
            };
        });
        // Shader colour is premultiplied by the blend itself. Some GPUs quantize a
        // `one`-factor source colour before blending and round the sum again; source-alpha
        // factors leave one rounding per channel. The framebuffer stays premultiplied.
        const alphaBlend: GPUBlendComponent = {
            srcFactor: "one",
            dstFactor: "one-minus-src-alpha",
            operation: "add",
        };
        const colorBlend: GPUBlendComponent = { ...alphaBlend, srcFactor: "src-alpha" };
        const pipeline = await device.createRenderPipelineAsync({
            layout: resources.pipelineLayout,
            vertex: {
                module: resources.shader,
                entryPoint: "vs_main",
                buffers: [QUAD_CORNER_BUFFER_LAYOUT, QUAD_INSTANCE_BUFFER_LAYOUT],
            },
            fragment: {
                module: resources.shader,
                entryPoint: "fs_main",
                targets: [{ format, blend: { color: colorBlend, alpha: alphaBlend } }],
            },
            primitive: { topology: "triangle-list" },
            multisample: { count: 1 },
        });
        let instances = resources.instances;
        const assertAlive = () => {
            if (disposed) throw new Error("Quad renderer is disposed");
        };
        /** Replaces the instance buffer and upload array with room for at least `count` quads. */
        const growInstances = (count: number) => {
            const capacity = Math.min(
                maxQuads,
                unallocatable - 1,
                Math.max(count, stats.capacity * 2),
            );
            if (count > capacity) throw new Error("WebGPU instance buffer allocation failed");
            device.pushErrorScope("out-of-memory");
            let scope: Promise<GPUError | null>;
            let replacement: GPUBuffer;
            try {
                replacement = allocate(capacity * BYTES_PER_QUAD, GPUBufferUsage.VERTEX);
            } finally {
                scope = device.popErrorScope();
            }
            const allocated = replacement;
            // Allocation failure is only known asynchronously. Frames already drawn with the
            // invalid buffer raise uncaptured errors (reported once per device); later frames
            // reallocate below the failed size or skip with one episode diagnostic.
            void scope.then(
                (error) => {
                    if (!error || disposed || instances !== allocated) return;
                    unallocatable = Math.min(unallocatable, capacity);
                    stats.capacity = 0;
                },
                () => {
                    /* A lost device is handled by the runtime's loss path. */
                },
            );
            const previous = instances;
            instances = replacement;
            upload = new Float32Array(capacity * QUAD_STRIDE);
            stats.capacity = capacity;
            stats.bufferGrowths++;
            // The facade submits synchronously; no unsubmitted command refers to previous.
            previous.destroy();
            buffers.splice(buffers.indexOf(previous), 1);
        };
        return {
            stats,
            async binding(
                view: GPUTextureView,
                sampling: Sampling = DEFAULT_SAMPLING,
            ): Promise<GPUBindGroup> {
                assertAlive();
                const sampler = resources.samplers.get(sampling.filter + ":" + sampling.address);
                if (!sampler) throw new Error("Invalid texture sampling");
                const group = await validateGpuOperation(device, () =>
                    device.createBindGroup({
                        layout: resources.layout,
                        entries: [
                            {
                                binding: 0,
                                resource: { buffer: resources.uniform, size: FRAME_UNIFORM_BYTES },
                            },
                            { binding: 1, resource: sampler },
                            { binding: 2, resource: view },
                        ],
                    }),
                );
                assertAlive();
                return group;
            },
            setTexture(id: string, group: GPUBindGroup): void {
                assertAlive();
                const handle = textures.get(id);
                if (handle === undefined) textures.set(id, registry.register(group));
                else registry.replace(handle, group);
                stats.bindings = registry.size;
            },
            async texture(this: QuadRenderer, id: string, view: GPUTextureView): Promise<void> {
                this.setTexture(id, await this.binding(view));
            },
            release(id: string): void {
                const handle = textures.get(id);
                if (handle === undefined) return;
                textures.delete(id);
                registry.release(handle);
                stats.bindings = registry.size;
            },
            prepare(frame: Frame): void {
                assertAlive();
                stats.drawCalls = stats.sprites = stats.uploadedBytes = 0;
                const count = frame.count;
                if (
                    !Number.isSafeInteger(count) ||
                    count < 0 ||
                    count > maxQuads ||
                    count * QUAD_STRIDE > frame.data.length ||
                    frame.order.length < count ||
                    frame.textures.length < count
                )
                    throw new Error("Invalid WebGPU frame count or buffer limit");
                assertTexturesReady(frame, count);
                frameClips(frame)?.validate(count);
                frame.sort();
                if (count > stats.capacity) growInstances(count);
                // Identity order, common for tilemaps, gathers the active prefix as one block copy.
                let identity = true;
                for (let target = 0; target < count; target++) {
                    if (frame.order[target] !== target) {
                        identity = false;
                        break;
                    }
                }
                if (identity) upload.set(frame.data.subarray(0, count * QUAD_STRIDE));
                // Keep this loop inline: moved into a helper, reordered frames gathered slower.
                else
                    for (let quad = 0; quad < count; quad++) {
                        const source = frame.order[quad] * QUAD_STRIDE;
                        const offset = quad * QUAD_STRIDE;
                        for (let field = 0; field < QUAD_STRIDE; field++)
                            upload[offset + field] = frame.data[source + field];
                    }
            },
            encode(
                encoder: GPUCommandEncoder,
                target: GPUTexture,
                frame: Frame,
                width: number,
                height: number,
                clear: number,
            ): void {
                assertAlive();
                const clips = frameClips(frame),
                    targetWidth = target.width,
                    targetHeight = target.height;
                uniforms[0] = width;
                uniforms[1] = height;
                device.queue.writeBuffer(resources.uniform, 0, uniforms);
                stats.uploadedBytes = FRAME_UNIFORM_BYTES;
                if (frame.count) {
                    device.queue.writeBuffer(instances, 0, upload, 0, frame.count * QUAD_STRIDE);
                    stats.uploadedBytes += frame.count * BYTES_PER_QUAD;
                }
                const pass = encoder.beginRenderPass({
                    colorAttachments: [
                        {
                            view: target.createView(),
                            clearValue: {
                                r: ((clear >>> 16) & 255) / 255,
                                g: ((clear >>> 8) & 255) / 255,
                                b: (clear & 255) / 255,
                                a: 1,
                            },
                            loadOp: "clear",
                            storeOp: "store",
                        },
                    ],
                });
                try {
                    pass.setPipeline(pipeline);
                    pass.setVertexBuffer(0, resources.corners);
                    pass.setIndexBuffer(resources.indices, "uint16");
                    // A pass starts with the full-target scissor, so unclipped frames never set it.
                    scissor.fill(0);
                    scissor[2] = targetWidth;
                    scissor[3] = targetHeight;
                    let start = 0;
                    while (start < frame.count) {
                        const first = frame.order[start];
                        const id = frame.textures[first] ?? "";
                        clips?.bounds(first, targetWidth, targetHeight, run);
                        const end = runEnd(frame, start, id, clips, targetWidth, targetHeight);
                        const handle = textures.get(id);
                        if (handle === undefined) throw new Error("Texture is not ready: " + id);
                        // Empty intersections are all zeros and draw nothing.
                        if (clips && run[2] === 0) {
                            start = end;
                            continue;
                        }
                        if (clips) applyScissor(pass);
                        pass.setBindGroup(0, registry.get(handle));
                        pass.setVertexBuffer(1, instances, start * BYTES_PER_QUAD);
                        pass.drawIndexed(6, end - start);
                        stats.drawCalls++;
                        start = end;
                    }
                    stats.sprites = frame.count;
                } finally {
                    pass.end();
                }
            },
            dispose,
        };
    } catch (error) {
        try {
            dispose();
        } catch (cleanup) {
            throw new AggregateError([error, cleanup], "Quad initialization failed");
        }
        throw error;
    }
}
