import type { InspectionValue } from "../src/index.js";

type InspectionRecord = { readonly [key: string]: InspectionValue };

function isList(value: InspectionValue): value is readonly InspectionValue[] {
    return Array.isArray(value);
}

/** Narrows inspection data to a record; any other shape throws a `TypeError`. */
export function record(value: InspectionValue): InspectionRecord {
    if (value === null || typeof value !== "object" || isList(value))
        throw new TypeError("Inspection value is not a record");
    return value;
}

/** Narrows inspection data to a list; any other shape throws a `TypeError`. */
export function list(value: InspectionValue): readonly InspectionValue[] {
    if (!isList(value)) throw new TypeError("Inspection value is not a list");
    return value;
}

/** Reads a path through inspection data: string keys index records, number keys index lists. */
export function at(value: InspectionValue, ...path: readonly (string | number)[]): InspectionValue {
    let current = value;
    for (const key of path)
        current = typeof key === "number" ? list(current)[key] : record(current)[key];
    return current;
}
