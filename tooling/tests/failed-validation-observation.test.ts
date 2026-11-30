import assert from "node:assert/strict";
import { test } from "node:test";
import {
    ENVIRONMENT_EXPRESSION,
    ENVIRONMENT_PENDING,
    RENDERING_DEVICES_EXPRESSION,
    observeFailedValidation,
    parseAdapterEnvironment,
    rendererOf,
    type AdapterEnvironment,
    type RenderingDevice,
} from "../suites/verification/validation-observation.js";

const nvidia: RenderingDevice = {
    vendor: "nvidia",
    architecture: "lovelace",
    device: "",
    description: "NVIDIA GeForce RTX 4060 Laptop GPU",
    isFallbackAdapter: false,
    submissions: 3,
    canvasConfigurations: 1,
};
const environment: AdapterEnvironment = {
    userAgent: "Chrome/158",
    secureContext: true,
    adapter: {
        vendor: "nvidia",
        architecture: "lovelace",
        device: "",
        description: "NVIDIA GeForce RTX 4060 Laptop GPU",
        isFallbackAdapter: false,
    },
};

/** A validation page whose environment text changes after a number of reads, on a fake clock. */
function page(options: {
    devices?: unknown;
    environmentTexts: string[];
    failDevices?: boolean;
    failEnvironment?: boolean;
}) {
    let now = 0;
    let environmentReads = 0;
    const reads: string[] = [];
    return {
        reads,
        clock: {
            now: () => now,
            sleep: async (ms: number) => {
                now += ms;
            },
        },
        async evaluate<T>(expression: string): Promise<T> {
            reads.push(expression);
            if (expression === RENDERING_DEVICES_EXPRESSION) {
                if (options.failDevices) throw new Error("Execution context was destroyed");
                return options.devices as T;
            }
            if (expression === ENVIRONMENT_EXPRESSION) {
                if (options.failEnvironment) throw new Error("Execution context was destroyed");
                const texts = options.environmentTexts;
                return texts[Math.min(environmentReads++, texts.length - 1)] as T;
            }
            throw new Error(`unexpected expression ${expression}`);
        },
    };
}

test("a failed validation records the devices and environment the page observed", async () => {
    const validation = page({
        devices: [nvidia],
        environmentTexts: [JSON.stringify(environment)],
    });
    assert.deepEqual(await observeFailedValidation(validation, validation.clock), {
        renderingDevices: { page: "validation", devices: [nvidia] },
        environment,
        renderer: "hardware",
    });
});

test("a failed validation waits for a pending environment, then reads the devices", async () => {
    const validation = page({
        devices: [{ ...nvidia, submissions: 0, canvasConfigurations: 0 }],
        environmentTexts: [ENVIRONMENT_PENDING, ENVIRONMENT_PENDING, JSON.stringify(environment)],
    });
    const observation = await observeFailedValidation(validation, validation.clock);
    assert.deepEqual(observation.environment, environment);
    assert.equal(observation.renderer, "hardware");
    // Devices are read once the environment settles, so its own device is included.
    assert.equal(validation.reads.at(-1), RENDERING_DEVICES_EXPRESSION);
    assert.deepEqual(observation.renderingDevices, {
        page: "validation",
        devices: [{ ...nvidia, submissions: 0, canvasConfigurations: 0 }],
    });
});

test("a failed validation leaves environment absent and renderer unknown when none was published", async () => {
    for (const text of [
        ENVIRONMENT_PENDING,
        "WebGPU adapter unavailable: enable browser hardware acceleration",
        "Error: device request failed",
        "",
    ]) {
        const validation = page({ devices: [], environmentTexts: [text] });
        const observation = await observeFailedValidation(validation, validation.clock, 1_000);
        assert.equal(observation.environment, undefined, text);
        assert.equal(observation.renderer, "unknown", text);
        assert.deepEqual(observation.renderingDevices, { page: "validation", devices: [] }, text);
    }
});

test("a pending environment is bounded by the settle limit", async () => {
    const validation = page({ devices: [], environmentTexts: [ENVIRONMENT_PENDING] });
    await observeFailedValidation(validation, validation.clock, 1_000);
    assert.equal(validation.clock.now() >= 1_000, true);
    assert.equal(validation.clock.now() < 1_200, true);
});

test("a failed validation page that cannot be read records nothing and does not throw", async () => {
    const validation = page({
        environmentTexts: [],
        failDevices: true,
        failEnvironment: true,
    });
    assert.deepEqual(await observeFailedValidation(validation, validation.clock, 1_000), {
        renderer: "unknown",
    });
    const unobserved = page({ devices: undefined, environmentTexts: [""] });
    assert.deepEqual(await observeFailedValidation(unobserved, unobserved.clock, 1_000), {
        renderer: "unknown",
    });
});

test("a failed validation observation carries no expected-adapter verdict", async () => {
    // Even when every device matches NGNE_EXPECT_GPU_VENDOR, a failure only records what was seen.
    const validation = page({
        devices: [nvidia],
        environmentTexts: [JSON.stringify(environment)],
    });
    const observation = await observeFailedValidation(validation, validation.clock);
    assert.deepEqual(Object.keys(observation).sort(), [
        "environment",
        "renderer",
        "renderingDevices",
    ]);
});

test("the environment parser and renderer classification match the pass path", () => {
    assert.deepEqual(parseAdapterEnvironment(JSON.stringify(environment)), environment);
    assert.equal(parseAdapterEnvironment("not json"), undefined);
    assert.equal(parseAdapterEnvironment("null"), undefined);
    assert.equal(parseAdapterEnvironment(JSON.stringify({ userAgent: "x" })), undefined);
    assert.equal(rendererOf(undefined), "unknown");
    assert.equal(rendererOf(environment), "hardware");
    assert.equal(
        rendererOf({
            ...environment,
            adapter: { ...environment.adapter, isFallbackAdapter: true },
        }),
        "software",
    );
    assert.equal(
        rendererOf({
            ...environment,
            adapter: { ...environment.adapter, vendor: "google", description: "SwiftShader" },
        }),
        "software",
    );
});
