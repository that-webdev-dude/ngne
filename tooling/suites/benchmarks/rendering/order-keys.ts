/** Key fixtures of the ordering workload; `tilemap` is emitted by `tilemap-fixture.ts`. */
export const ORDER_KEY_FIXTURES = [
    "layers",
    "mixed-depth",
    "late-depth",
    "late-depth-down",
    "late-swap",
    "wide-layers",
    "scenes",
    "tilemap",
] as const;
export type OrderKeyFixture = (typeof ORDER_KEY_FIXTURES)[number];

/**
 * Depth of quad `i` of `count`, or `undefined` for fixtures packed without one. Only the last
 * quads differ in the late fixtures, which assume the default order (layers in contiguous
 * quarters, at least 8 quads); `order=shuffled` interleaves the layers and voids these notes.
 * `late-depth` stays in insertion order and keeps the sort's fast path. `late-depth-down`
 * moves the last quad to the start of its layer. `late-swap` swaps the last two quads, so the
 * sorted order departs from identity only at its second-to-last index. Both of those fail the
 * fast path and pay the comparator sort, so only their `gather` and `validation` stage
 * columns compare with `late-depth`, not `sort` or whole-frame time.
 */
export function keyDepth(keys: OrderKeyFixture, i: number, count: number): number | undefined {
    switch (keys) {
        case "mixed-depth":
            return (i % 3) * 0.25;
        case "late-depth":
            return i === count - 1 ? 0.25 : 0;
        case "late-depth-down":
            return i === count - 1 ? -0.25 : 0;
        case "late-swap":
            if (i === count - 2) return 0.5;
            return i === count - 1 ? 0.25 : 0;
        default:
            return undefined;
    }
}
