import assert from "node:assert/strict";
import { test } from "node:test";
import {
    PLATFORMER_START_READY,
    PLATFORMER_STARTED,
} from "../suites/verification/platformer-start.js";

type ReadyState = "loading" | "interactive" | "complete";
interface FakeDocument {
    readyState: ReadyState;
    getElementById(id: string): { textContent: string } | null;
}

/** The page elements the start sequence reads, at a given document readiness. */
function page(readyState: ReadyState, start: string | undefined, status = "Ready") {
    return {
        readyState,
        getElementById: (id) =>
            id === "start" && start !== undefined
                ? { textContent: start }
                : id === "status"
                  ? { textContent: status }
                  : null,
    } satisfies FakeDocument;
}

function evaluate(expression: string, document: FakeDocument): unknown {
    return new Function("document", `return (${expression});`)(document);
}

test("platformer start readiness waits for the module script, not the static Start label", () => {
    // Before the document completes, the static HTML already reads "Start level 1", but the
    // deferred module script that attaches Start's click handler may not have run; a click is lost.
    for (const readyState of ["loading", "interactive"] as const)
        assert.equal(
            evaluate(PLATFORMER_START_READY, page(readyState, "Start level 1")),
            false,
            readyState,
        );
    assert.equal(evaluate(PLATFORMER_START_READY, page("complete", "Start level 1")), true);
    assert.equal(evaluate(PLATFORMER_START_READY, page("complete", "Starting…")), false);
    assert.equal(evaluate(PLATFORMER_START_READY, page("complete", undefined)), false);
});

test("platformer start completes when the HUD replaces the static Ready status", () => {
    assert.equal(evaluate(PLATFORMER_STARTED, page("complete", "Starting…")), false);
    assert.equal(
        evaluate(PLATFORMER_STARTED, page("complete", "Starting…", "Reach the blue gate")),
        true,
    );
});
