import assert from "node:assert/strict";
import { test } from "node:test";
import { Frame, WebGPURenderer } from "../src/index.js";
import { deferred, fakePlatform, platformFor } from "./gpu-fixture.js";

// Creation limits are host-chosen timeout signals; these tests use real, short browser-style timers.
const LIMIT_MS = 10;
const never = new Promise<void>(() => {});
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const elapsed = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isTimeout(error: unknown): boolean {
    return error instanceof DOMException && error.name === "TimeoutError";
}
/** Settles `promise` against a later timer; a hung creation reports "pending". */
async function outcome(promise: Promise<unknown>, ms: number) {
    const settled = promise.then(
        () => "resolved",
        () => "rejected",
    );
    return Promise.race([settled, elapsed(ms).then(() => "pending")]);
}
function drawOnce(renderer: WebGPURenderer): void {
    const frame = new Frame();
    frame.rect(1, 1, 1, 1, 0xffffff);
    renderer.render(frame);
    assert.equal(renderer.drawCalls, 1);
}

for (const stage of ["adapter", "device"] as const) {
    test(`a timeout signal rejects creation with TimeoutError while the ${stage} request never settles`, async (t) => {
        const platform = platformFor(t);
        if (stage === "adapter") platform.delayAdapter(never);
        else platform.delayDevice(never);
        await assert.rejects(
            WebGPURenderer.create(
                platform.canvas,
                64,
                64,
                undefined,
                AbortSignal.timeout(LIMIT_MS),
            ),
            isTimeout,
        );
        // The rejected creation released the canvas; a responsive browser can create again.
        platform.delayAdapter(Promise.resolve());
        platform.delayDevice(Promise.resolve());
        const renderer = await WebGPURenderer.create(platform.canvas, 64, 64);
        t.after(() => renderer.dispose());
        drawOnce(renderer);
    });

    test(`without a signal creation stays pending while the ${stage} request never settles`, async (t) => {
        const platform = platformFor(t);
        if (stage === "adapter") platform.delayAdapter(never);
        else platform.delayDevice(never);
        const creation = WebGPURenderer.create(platform.canvas, 64, 64);
        assert.equal(await outcome(creation, LIMIT_MS * 5), "pending");
        await assert.rejects(
            WebGPURenderer.create(platform.canvas, 64, 64),
            /already has a renderer owner/,
        );
    });
}

test("a host abort composed with a timeout keeps the first reason", async (t) => {
    const hostFirst = platformFor(t),
        host = new AbortController(),
        reason = new Error("host cancelled creation");
    hostFirst.delayAdapter(never);
    const cancelled = WebGPURenderer.create(
        hostFirst.canvas,
        64,
        64,
        undefined,
        AbortSignal.any([host.signal, AbortSignal.timeout(60_000)]),
    );
    host.abort(reason);
    await assert.rejects(cancelled, (error) => error === reason);

    const timeoutFirst = fakePlatform();
    Object.defineProperty(navigator, "gpu", { configurable: true, value: timeoutFirst.gpu });
    timeoutFirst.delayDevice(never);
    await assert.rejects(
        WebGPURenderer.create(
            timeoutFirst.canvas,
            64,
            64,
            undefined,
            AbortSignal.any([new AbortController().signal, AbortSignal.timeout(LIMIT_MS)]),
        ),
        isTimeout,
    );
});

test("a device that resolves after the timeout is destroyed and cannot disturb a new owner", async (t) => {
    const platform = platformFor(t),
        gate = deferred<void>();
    platform.delayDevice(gate.promise);
    await assert.rejects(
        WebGPURenderer.create(platform.canvas, 64, 64, undefined, AbortSignal.timeout(LIMIT_MS)),
        isTimeout,
    );
    platform.delayDevice(Promise.resolve());
    const renderer = await WebGPURenderer.create(platform.canvas, 64, 64);
    t.after(() => renderer.dispose());
    const configured = platform.surface.configureCalls,
        unconfigured = platform.surface.unconfigureCalls;
    gate.resolve();
    await turn();
    const [current, late] = platform.devices;
    assert.equal(platform.devices.length, 2);
    assert.equal(late.destroyed, 1);
    assert.equal(current.destroyed, 0);
    assert.deepEqual(
        [platform.surface.configureCalls, platform.surface.unconfigureCalls],
        [configured, unconfigured],
    );
    drawOnce(renderer);
});

test("a timeout signal that fires after successful creation has no effect", async (t) => {
    const platform = platformFor(t);
    const renderer = await WebGPURenderer.create(
        platform.canvas,
        64,
        64,
        undefined,
        AbortSignal.timeout(LIMIT_MS),
    );
    t.after(() => renderer.dispose());
    await elapsed(LIMIT_MS * 3);
    assert.equal(renderer.status, "ready");
    assert.equal(platform.devices[0].destroyed, 0);
    drawOnce(renderer);
});
