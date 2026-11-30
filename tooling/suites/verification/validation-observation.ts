/**
 * What the browser validation run reads from a page about the WebGPU devices it used: the
 * devices recorded by the run's injected observer and the environment the validation page
 * publishes. A failed validation is observed best-effort, without any pass verdict.
 */
export interface AdapterEnvironment {
    userAgent: string;
    secureContext: boolean;
    adapter: {
        vendor: string;
        architecture: string;
        device: string;
        description: string;
        isFallbackAdapter: boolean;
    };
}

export interface RenderingDevice {
    vendor: string;
    architecture: string;
    device: string;
    description: string;
    isFallbackAdapter: boolean;
    submissions: number;
    canvasConfigurations: number;
}

export type Renderer = "software" | "hardware" | "unknown";

export interface FailedValidationObservation {
    renderingDevices?: { page: "validation"; devices: RenderingDevice[] };
    environment?: AdapterEnvironment;
    renderer: Renderer;
}

interface Page {
    evaluate<T>(expression: string): Promise<T>;
}

interface Clock {
    now(): number;
    sleep(ms: number): Promise<void>;
}

export const RENDERING_DEVICES_EXPRESSION = "window.__ngneRenderingDevices";
export const ENVIRONMENT_EXPRESSION =
    "document.getElementById('webgpu-environment')?.textContent ?? ''";
/** validation.html's text until the page's environment check settles. */
export const ENVIRONMENT_PENDING = "Checking WebGPU environment...";

const pollMs = 100;

/** The published environment, or undefined when the page reported none or an error instead. */
export function parseAdapterEnvironment(text: string): AdapterEnvironment | undefined {
    try {
        const value = JSON.parse(text) as Partial<AdapterEnvironment> | null;
        return typeof value?.adapter === "object" && value.adapter !== null
            ? (value as AdapterEnvironment)
            : undefined;
    } catch {
        return undefined;
    }
}

export function rendererOf(environment: AdapterEnvironment | undefined): Renderer {
    if (!environment) return "unknown";
    const adapter = environment.adapter;
    return adapter.isFallbackAdapter ||
        /swiftshader|software|llvmpipe|lavapipe/i.test(
            [adapter.vendor, adapter.architecture, adapter.device, adapter.description].join(" "),
        )
        ? "software"
        : "hardware";
}

/**
 * Reads a failed validation page: the environment once its check settles (at most `settleMs`),
 * then the devices observed so far. Unreadable values are left out; this never throws, so the
 * run's own failure is reported unchanged.
 */
export async function observeFailedValidation(
    page: Page,
    clock: Clock,
    settleMs = 5_000,
): Promise<FailedValidationObservation> {
    const environment = parseAdapterEnvironment(await settledEnvironment(page, clock, settleMs));
    const devices = await read<unknown>(page, RENDERING_DEVICES_EXPRESSION);
    return {
        ...(Array.isArray(devices)
            ? { renderingDevices: { page: "validation", devices: devices as RenderingDevice[] } }
            : {}),
        ...(environment ? { environment } : {}),
        renderer: rendererOf(environment),
    };
}

async function settledEnvironment(page: Page, clock: Clock, settleMs: number): Promise<string> {
    const deadline = clock.now() + settleMs;
    for (;;) {
        const text = (await read<string>(page, ENVIRONMENT_EXPRESSION)) ?? "";
        if (text !== ENVIRONMENT_PENDING || clock.now() >= deadline) return text;
        await clock.sleep(pollMs);
    }
}

async function read<T>(page: Page, expression: string): Promise<T | undefined> {
    try {
        return await page.evaluate<T>(expression);
    } catch {
        return undefined;
    }
}
