/**
 * Page expressions for the platformer start sequence that browser automation relies on: wait for
 * `PLATFORMER_START_READY`, click Start as a user gesture, then wait for `PLATFORMER_STARTED`.
 *
 * The static HTML already reads "Start level 1" while the deferred module script that attaches
 * Start's click handler is still loading, so a click then is lost. Module scripts run before the
 * document finishes loading, and main.ts attaches the handler synchronously at its top level, so a
 * complete document with that label is ready.
 */
export const PLATFORMER_START_READY = `document.readyState === "complete" && document.getElementById("start")?.textContent === "Start level 1"`;
/** The HUD replaces the static "Ready" status on the first frame after the level starts. */
export const PLATFORMER_STARTED = `document.getElementById("status")?.textContent !== "Ready"`;
