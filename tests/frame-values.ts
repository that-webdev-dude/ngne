import type { Frame } from "../src/renderer.js";
import { QUAD_STRIDE } from "../src/quad-layout.js";

/** Independently reconstruct the authoring center from the packed unit-quad transform. */
export function centerX(frame: Frame, sprite = 0): number {
    const offset = sprite * QUAD_STRIDE;
    return frame.data[offset] + (frame.data[offset + 2] + frame.data[offset + 4]) / 2;
}
export function centerY(frame: Frame, sprite = 0): number {
    const offset = sprite * QUAD_STRIDE;
    return frame.data[offset + 1] + (frame.data[offset + 3] + frame.data[offset + 5]) / 2;
}
/**
 * One axis of a snapped quad: the packed centre's distance from its rounding target. The
 * target is the composed centre, or half a pixel before it when the half extent, quantized to
 * 2^-20 like the renderer, is a whole number plus one half.
 */
export function snapCentreShift(t: number, i: number, j: number, centre: number): number {
    const half = Math.round(((i + j) / 2) * 2 ** 20) / 2 ** 20;
    return t + (i + j) / 2 - centre + (half - Math.floor(half) === 0.5 ? 0.5 : 0);
}
