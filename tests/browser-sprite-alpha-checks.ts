import { Frame, WebGPURenderer } from "../src/index.js";

const COLOR = 0x66cc33,
    BACKGROUND = 0x40;
/** Displayed RGB of COLOR at `alpha` over the grey background: colour × alpha saturates at 1. */
function expected(alpha: number): number[] {
    const a = Math.min(Math.max(alpha, 0), 1);
    return [16, 8, 0].map(
        (shift) =>
            Math.min(((COLOR >>> shift) & 255) * Math.max(alpha, 0), 255) + BACKGROUND * (1 - a),
    );
}

/** Rect alpha: above 1 brightens and saturates, 0–1 blends, negative shows the background. */
export async function checkBrowserSpriteAlpha(
    check: (condition: unknown, message: string) => void,
): Promise<void> {
    const alphas = [2, 1.5, 0.5, -0.5];
    const canvas = document.createElement("canvas");
    canvas.width = alphas.length * 4;
    canvas.height = 4;
    const read = document.createElement("canvas");
    read.width = canvas.width;
    read.height = canvas.height;
    const reader = read.getContext("2d", { colorSpace: "srgb", willReadFrequently: true })!;
    reader.globalCompositeOperation = "copy";
    const diagnostics: unknown[] = [];
    const renderer = await WebGPURenderer.create(canvas, canvas.width, canvas.height, (error) =>
        diagnostics.push(error),
    );
    try {
        const frame = new Frame();
        alphas.forEach((alpha, i) => frame.rect(i * 4 + 2, 2, 4, 4, COLOR, alpha));
        renderer.render(frame, BACKGROUND * 0x010101);
        reader.drawImage(canvas, 0, 0);
        const shown = reader.getImageData(0, 0, canvas.width, canvas.height).data;
        alphas.forEach((alpha, i) => {
            const at = (2 * canvas.width + i * 4 + 2) * 4;
            const rgb = Array.from(shown.subarray(at, at + 3));
            const want = expected(alpha);
            check(
                shown[at + 3] === 255 && rgb.every((value, c) => Math.abs(value - want[c]) <= 1),
                `WebGPU rect alpha ${alpha} shows ${rgb.join()} within ±1 of ${want.map((v) => v.toFixed(1)).join()}`,
            );
        });
        check(diagnostics.length === 0, "WebGPU rect alpha checks raise no renderer diagnostics");
    } finally {
        renderer.dispose();
    }
}
