# Browser and presentation contracts

These contracts define browser lifecycle and input, WebGPU presentation, interpolation, assets and audio.

## Platform and lifecycle

Browser presentation requires a secure context (HTTPS or localhost), an available
WebGPU adapter/device and a WebGPU canvas context. Hardware acceleration must be
enabled for the supported desktop targets. Adapter acquisition can still fail due
to browser or driver restrictions; API presence alone is insufficient. The renderer
requests no optional GPU features or raised device limits. The README owns the
current support envelope; other browsers, GPUs and physical input modes require
separate validation.

### First start

The first `start()` publishes ready platform services and mounts the prepared initial
scene, then starts the loop last. WebGPU image preparation can initialize presentation
before start; it never activates scenes or starts input/audio/ticks. Complete rollback
returns to `Stopped`; incomplete rollback enters `Failed`. Successfully initialized
WebGPU presentation remains owned across complete cold-start rollback, as specified
by the [renderer contract](#renderer).

### Stop and resume

`stop()` is a suspension, not teardown:

1. Disable future tick and render work immediately, so a late callback is harmless.
2. Stop the loop.
3. Cancel pending preparation and scene transitions.
4. Preserve initialized services, committed game state, mounted scenes, resources, RNG, freeze, cameras, and leases.

Both stop actions are attempted. If either fails, the game reports all failures and enters `Failed`; only `dispose()` is then allowed. If both succeed, it enters `Stopped`.

A later `start()` from this stopped state is a resume. It starts the loop while tick and render work remain disabled, then enables work only after loop startup succeeds. It does not initialize services or recreate the initial scene. A `Game` records whether first start has completed, so cold start and resume cannot take the same path accidentally.

If loop startup fails during resume, work stays disabled, the engine makes a best-effort attempt to stop any partially started loop, preserves the mounted scenes and initialized services for disposal, reports all failures, and enters `Failed`. Only `dispose()` is then allowed.

### Dispose

`dispose()` is terminal. It disables work, stops the loop, invalidates renderer work
before decoded sources close, cancels loading, unmounts scenes and releases all owned
services. Every cleanup is attempted. Independent cleanup does not wait for audio close.
Failures are reported together and the final state is always `Disposed`.

### Concurrent browser operations

Browser lifecycle overlaps:

| Call while another operation is pending           | Result                                                                                                                                                                       |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start()` or `stop()` during start/resume or stop | Reject before side effects; the original operation continues. Await it before retrying.                                                                                      |
| `dispose()` during start/resume                   | Immediately disable frames and begin all teardown; late start success rejects as cancelled, and late failure retains its original error. Neither changes terminal lifecycle. |
| `dispose()` during stop                           | Begin teardown immediately. Stop may settle successfully or reject its own failures; it cannot replace `Disposed` with `Failed`.                                             |
| Repeated `dispose()`                              | Return the same promise, including its aggregated rejection; cleanup is attempted once.                                                                                      |
| Start/stop after disposal begins                  | Reject without recreating services.                                                                                                                                          |

The browser operation guard spans audio promises and Game startup completion.
`game.lifecycle` describes simulation lifecycle, so it may already be `Stopped`
while browser audio suspension is pending. Use BrowserGame lifecycle methods for
a browser-owned Game. Frame callbacks belong to one run; callbacks from a previous
run remain invalid even after successful resume.

Disposal initiates each independent cleanup without waiting for audio close before
releasing renderer/input. Its promise settles after all cleanup results and aggregates
all original failures. A superseded start/stop reports its own outcome through its
own promise; callers must handle both promises. Disposal does not wait for an
unsettled resume/suspend promise.

Headless lifecycle and preparation cancellation follow the [simulation contract](simulation.md#headless-lifecycle).

`Game` is headless. `BrowserGame` owns its input, renderer, audio and host frame scheduler. The injected scheduler must follow requestAnimationFrame semantics: asynchronous callbacks, cancellable IDs and monotonic millisecond timestamps. Late callbacks do no work after disabling. Cold loop failure rolls back the initial mounted world. Resume loop failure preserves it for terminal disposal. All independent teardown actions are attempted.

Default step: 1/60 second; budget: five ticks per platform frame. Excess whole ticks are dropped and reported, fractional remainder retained. No variable simulation delta. Display dimensions are fixed logical pixels; the backing canvas matches them and CSS scales presentation. Each frame latches display once. Each consuming tick receives one frozen input snapshot shared by every selected scene; pending edges survive frames without ticks and appear only on the first tick of a multi-tick frame.

The attached canvas is the focused input surface. Keyboard presses are accepted only
when their event targets that focused canvas; key releases remain window-observed so a
focus change cannot latch a key. Buttons, inputs, text areas and selects keep normal
keyboard behavior. Pointer coordinates are recomputed from the canvas's current client
rectangle for every event and mapped to fixed logical display pixels.
`pointer.completed` contains ordered, frozen records `{ button, startX, startY, x, y }`
for matching normal pointer-up events, with logical press and release coordinates.
Repeated clicks remain separate records; later movement does not change their coordinates.
Cancellation or capture loss ends outstanding presses without completion; capture loss
after a normal up preserves its completion. Duplicate or unmatched endings cannot
complete a press. Blur, clear, stop and disposal discard pending completions. Completion
records follow the same once-per-consuming-tick delivery as other edges. Pointer cancellation
or capture loss releases every held `PointerN` action and clears pointer activity.

The lowest-index connected gamepad contributes to the same logical player only while
the canvas is focused. Disconnecting or switching pads releases the previous pad's held
buttons. Blur, `Input.clear()`, `BrowserGame.stop()` and disposal cancel held keyboard,
pointer and pad input; the same connected pad must return to neutral before it can be
acquired again. A later reconnect is a fresh pad input source. Native key codes,
`Pointer0`, `Pad0` etc. identify inputs; snapshots expose held/pressed/released arrays,
dead-zone-normalized gamepad axes, logical pointer coordinates/deltas and wheel delta.
The input contract provides one logical player and does not define explicit controller
assignment.

## Renderer

`WebGPURenderer.create(canvas, width, height, onError?, signal?)` asynchronously publishes a
complete renderer. Its synchronous `render(frame, clear?)`, `drawCalls`, `sprites`,
idempotent `dispose()` and readonly presentation `status` are separate from Game
lifecycle. Public-reachable declarations require no ambient WebGPU types; internal
device, encoder, registry and upload modules are not package subpaths.

Creation accepts creation-only cancellation. Abort rejects with `signal.reason`
promptly, prevents publication, and cleans up late resources; abort after successful
creation has no effect. One pending or active renderer exclusively owns a canvas,
including during recovery and terminal failure, until cancellation, failed creation
or `dispose()` releases it. Conflicting creation rejects before GPU acquisition;
different canvases are independent.

Creation has no time limit of its own: while the browser's adapter or device request is
pending, it waits until the request settles or the signal aborts. To bound it, pass
`AbortSignal.timeout(ms)`, or `AbortSignal.any([signal, AbortSignal.timeout(ms)])` to keep
a host abort. The limit covers the whole creation. When it elapses first, creation rejects
with the signal's reason, a `DOMException` named `TimeoutError`, releases the canvas and
cleans up late resources as an abort does; a limit that elapses after successful creation
has no effect.

`ready(signal?)` resolves when the current generation and all live retained images
are drawable in subsequent submissions; it does not promise display presentation or
completion of pending manual replacements. Already-ready calls resolve asynchronously;
recovery waits through replacement, failure rejects with the terminal recovery error,
and disposal rejects promptly. Cancelling one wait rejects with `signal.reason`
without changing renderer lifetime or other waits.

`onLifecycle(observer)` returns an idempotent unsubscribe function. It observes future
`recovering`, `ready` and `failed` transitions, with `error` on `failed`; read `status`
for current state. Delivery is synchronous, in transition and registration order,
after state/readiness publication and before readiness waiters resume. Successful
repeated recovery emits another `recovering`/`ready` pair. Subscriptions added during
delivery start with the next transition. Unsubscription and disposal prevent subsequent
calls, including remaining delivery in progress. Observer exceptions are contained
and reported through `onError`. Disposal clears observers and emits no event;
`status` remains `disposed`.

`submittedWorkDone(signal?)` resolves once GPU work submitted before the call, including
`render()` submissions and texture uploads, has completed. Frames that skip submission
are never waited on, and the renderer tracks nothing per frame. Already-complete work
resolves asynchronously. Cancelling one wait rejects with `signal.reason` without
affecting others. Device loss resolves pending waits because the lost device's work is
abandoned; a call during recovery resolves at once, and waits after recovery cover only
the replacement device. After terminal failure, calls reject with the recovery error.
Disposal rejects pending and later waits. A queue error reported by the browser rejects
the affected waits.

`BrowserGame` always renders through WebGPU; `BrowserGame.renderer` is a
`WebGPURenderer` once acquired. Unsupported WebGPU rejects with an actionable message and
there is no fallback backend.

Cold image preparation may initialize the renderer, without attaching input, mounting,
starting audio or scheduling ticks. Startup shares that acquisition. A fully initialized
WebGPU renderer belongs to BrowserGame through stop and complete cold-start rollback;
retrying an unconsumed candidate reuses it. Failed initialization clears the rejected
acquisition for retry. Incomplete rollback/terminal host failure tears down presentation.
Stop invalidates a still-pending acquisition without mounted consumers. A later prepare
can acquire again. Disposal invalidates renderer ownership before Game/Assets close
decoded sources, attempts every independent teardown and aggregates failures.

For direct callers, synchronous `resize(width, height)` sets both logical projection
and canvas backing dimensions. Readonly `width`/`height` reflect the latest accepted
size. Dimensions must be positive safe integers no larger than the current device's
`maxTextureDimension2D`. Resize throws during recovery and after failure/disposal;
validation and state rejections leave logical and backing dimensions unchanged.
Await `ready()` before retrying during recovery. Unchanged-size calls restore backing
dimensions if needed. Resize retains the device, pipeline, buffers, bindings and image
sources without re-uploading textures. The latest accepted logical size is validated
against each replacement device before readiness; an unsupported size fails recovery.
Creation keeps its existing caller-owned backing-size behavior. BrowserGame restores
its fixed logical and backing dimensions before rendering; CSS scaling and pointer
mapping are unchanged.

Invalid dimensions/count/limits, unavailable image IDs and synchronous frame faults
skip the entire submission and report once per consecutive fault episode. A successful
frame resets suppression. Diagnostics cannot throw into simulation. Uncaptured device
errors report once per message per device. Instance-buffer growth failure is detected
asynchronously: later frames reallocate below the failed capacity, and frames that
still exceed it skip under the same episode suppression. That lowered cap lasts for
the device generation and resets only after device replacement.

Presentation transitions `ready → recovering → ready`, or `failed`; disposal is
terminal from every state. Each live-device loss starts one replacement attempt.
Replacement rebuilds the white texture, pipeline, buffers, bindings and all live image
sources on a fresh adapter/device, reconciling consumer changes before publication.
Old device callbacks and released/cancelled uploads cannot publish into the replacement.
Failed replacement (including a replacement lost before readiness) reports
`WebGPU recovery failed. Reload to create a new renderer` once and requires a new
BrowserGame. A subsequent loss after successful recovery may start another attempt.

Synchronous render skips during recovery. Running simulation may continue unchanged;
no scene, tick, accumulator, RNG, camera or prepared-key mutation follows GPU completion.
Resume waits for readiness before scheduling ticks. Stop never schedules a frame when
recovery completes. Browser diagnostics go to Game.report, with a contained console
fallback when no callback was supplied. Diagnostics also receive non-error notices
such as dropped-tick overload records. Hello appends flattened `Error` reports only,
so later notices or errors cannot hide startup or terminal failures. Use BrowserGame.dispose for a browser-owned Game.

`Frame` packs 14 float32 values (56 bytes) per sprite: `tx, ty, ix, iy, jx, jy,
u0, v0, du, dv, r, g, b, a`. The first six values transform unit-square corners:
`position = translation + corner.x * (ix, iy) + corner.y * (jx, jy)`.
Authoring still uses centered XY, signed size and rotation radians. Camera/shake
subtraction and zoom scaling happen before affine conversion; with `pixelSnap` the packed translation
is then snapped to a whole pixel (see [interpolation and discontinuities](#interpolation-and-discontinuities)). Sorting
remains scene, layer, depth and insertion. Adjacent sprites with the same texture batch
without texture-driven reordering; [clips](#sprite-clipping) also split runs. CPU/GPU buffers grow geometrically; there is no
per-entity GPU object or ECS access from rendering.

`Frame.count` defines the active prefix while packing. `reset()` resets logical
contents and retains metadata array capacity; raw readers must not traverse stale
tails. `sort()` trims `order` and `textures` to the active count before ordering.
This avoids repeated backing-array growth for a steady workload.

### Sprite clipping

`Sprite.clip` is an optional `ClipRect` `{ x, y, width, height }` in integer
render-target (backing) pixels: top-left origin, exclusive right and bottom edges. It
is neither CSS pixels nor logical pixels multiplied by the device pixel ratio; when
logical and backing sizes differ, clips use backing pixels, including after resize and
device recovery. World and `screen: true` sprites use the same clip. Camera
interpolation, shake, zoom and `pixelSnap` move sprite geometry and never transform or
snap the clip. `Frame.rect` takes no clip.

`Frame.sprite` copies the four values when the sprite is added; later changes to the
caller's object, `reset()` and later unclipped sprites cannot alter a recorded clip.
Clipping adds no sort key or scene barrier: ordering stays scene, layer, depth and
insertion.

The effective clip is the rectangle intersected with the current render target; an
unclipped sprite's effective clip is the whole target. Adjacent sprites batch while
their texture and effective clip are equal by value; a change splits the draw, and
later unclipped sprites draw to the whole target again. An empty intersection,
including zero width or height, draws nothing. Instance layout and upload, texture
readiness checks (fully clipped sprites included), the full-target clear and `sprites`
are unchanged; `drawCalls` counts encoded draws.

Origins may be negative. Each value must be a safe integer, `width` and `height` must
not be negative, and `x + width` and `y + height` must be safe integers. An invalid
clip fails frame preparation before encoding with a `RangeError`: the submission is
skipped and reported under the frame-fault rules above, and later valid frames render.

### Camera coordinates

`camera.x/y` is the world position of the viewport's top-left. No-argument `cut()` copies current coordinates to previous coordinates without moving the camera. `cut(x, y)` assigns both current and previous coordinates to the supplied position. The engine's post-mount cut is the no-argument form, so scene setup must position the camera before returning.

`camera.zoom` (default 1) scales world space about the viewport's top-left: a world point maps to `(point − camera) × zoom`, so `camera.x/y` stays the world position at the top-left at any zoom. `beginTick()` copies it to `previousZoom`, frame preparation interpolates it with the scene alpha, no-argument `cut()` copies it, and `cut(x, y, zoom)` assigns both. Shake is a world-unit offset and scales with zoom. A zoom must be a finite number greater than 0: `cut(x, y, zoom)` throws a `RangeError` without changing the camera, and an invalid assigned `zoom` or `previousZoom` makes frame preparation throw a `RangeError`. Engine cuts never throw.

Camera base and gameplay poses share interpolation; snapping happens after composing camera and pose, without simulation writes. Shake is a separate offset. Authors own previous/current component fields and register resets. Presentation systems that continue during freeze own separate particle values. Mounting initializes previous/current together.

### Interpolation and discontinuities

| Boundary                                | Responsibility and rendered result                                                                                                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mount                                   | Authors initialize all previous/current poses together, including effects and later spawns. After setup/world commit, NGNE cuts the camera and invokes ordinary reset callbacks before publication.                         |
| Ordinary update                         | NGNE calls `camera.beginTick()` before the schedule. Authors copy ordinary previous poses before moving them. Camera and sprite preparation use the same scene alpha.                                                       |
| Teleport / cut                          | Authors assign previous/current together for the affected actor and call `camera.cut(x, y)` for a camera cut. These are independent operations; cutting one does not reset the other.                                       |
| Freeze activation                       | After world commit and the full schedule, NGNE cuts the base camera and invokes ordinary reset callbacks. Ordinary poses are exact even at alpha 0.                                                                         |
| Frozen update / final countdown tick    | Ordinary poses stay fixed. Separate continuing effects update previous/current and interpolate with the frame alpha, including the tick whose countdown reaches zero. Do not force the entire scene to alpha 1 for hitstop. |
| First ordinary update after freeze      | Previous poses start at the frozen current pose; movement and camera resume with the same alpha.                                                                                                                            |
| Blocking scene publication / suspension | Lower scenes render with alpha 1 immediately, including on the push commit frame. All their systems and freeze countdown remain suspended.                                                                                  |
| Uncovered scene / host resume           | Use alpha 1 until that scene next updates, then use the shared frame alpha. Preserved component/camera values are not rewritten. Stopped games perform no render work.                                                      |

`SceneInstance.canInterpolate` is presentation eligibility, excluded from simulation
inspection. Stack selection and this flag choose the same alpha for `Frame.scene`
and the authored render callback; it changes no simulation state. Frame preparation
subtracts interpolated camera plus shake, multiplies the offset and size by the interpolated
zoom, then, when `pixelSnap` is true, moves the packed translation `(tx, ty)` to a whole
pixel; the linear part `(ix, iy, jx, jy)` is unchanged. Snapping works per axis in render
pixels, after zoom: `c` is the composed centre and `h` the signed half extent of the packed
quad, quantized to 2^-20. When `h` is a whole number or a whole number plus one half,
`tx = Math.round(c) - Math.ceil(h)`. This holds for unrotated and quarter-turn quads whose
size times zoom is an integer `n`, including odd and negative (flipped) sizes, and for any
other rotation whose half extent lands on such a value. Those quads cover `|n|` whole pixels
starting at `Math.round(c) - Math.ceil(|n| / 2)`; flipping does not change the covered
pixels, and even extents keep their previous placement. Odd and even extents that share a
centre keep a constant relative offset of `|n_even| / 2 - ceil(|n_odd| / 2)` pixels for
positive and negative centres and at half-pixel ties, because both round the same centre
with JavaScript rounding (ties toward +∞). Even extents centre on `Math.round(c)`; odd
extents centre half a pixel before it, so their centre moves less than one pixel. Every other
half extent rounds the corner, `Math.round(c - h)`, with the same ties toward +∞, including
negative coordinates, and the centre moves at most half a pixel per axis.
Screen-space sprites bypass camera/shake/zoom but still snap. Packed coordinates are
float32. At integer zoom, snapped integer sizes map each texel to zoom × zoom whole pixels;
at other zooms only the translation corner is whole.

WebGPU uses the premultiplied pipeline and retained source ownership described above. The shared asset cache follows the opt-in retention policy below.

## Assets and audio

### Retention policy

Retention is opt-in via `Assets({ retention: { maxEntries, maxBytes } })` or
`GameOptions.assetRetention`. Omitted limits are unlimited; defaults retain loaded
values until disposal. Limits are nonnegative safe integers and cover all loaded
entries and their known decoded-byte estimates, including leased entries. Unknown
sizes contribute zero estimated bytes and remain explicitly counted; an entry limit
is needed to bound unknown-size content.

Acquisition order defines deterministic LRU order (no wall clock). Completion and
release trim the oldest unleased loaded entries until both limits are met or no
eligible entry remains. A live working set, including an oversize leased entry,
is never forcibly evicted. Oversize entries become eligible on final release.
`trim()` applies configured limits; `evict(id)` removes only an unleased loaded
entry. Reacquisition reloads an evicted value. Definitions must remain stable while
resident. Release remains idempotent, including after terminal disposal.

Entries are removed before cleanup. Explicit trim/evict and terminal disposal
attempt all selected cleanups and aggregate failures; failed disposal never restores
ownership. Automatic trimming contains errors through the diagnostic callback and a
cumulative failure count, without retaining error history. Terminal disposal is
idempotent and does not retry failed cleanup. Late cancelled loads dispose their
result without publishing it.

Consumer document edges end after immutable snapshot creation; flattened scene
resources do not retain each other. Releasing every external claim therefore makes
the entire unused graph eligible. Arbitrary custom loader closures are outside this
graph model: callers must release dependency leases themselves; claim labels are
diagnostics, not garbage collection or a dependency registry.

### Referenced consumer content

NGNE prepares the explicit `SceneDefinition.assets` list; it does not traverse
JSON references. Consumers resolve and validate their complete required graph before
calling `prepare`, flatten its resource definitions into that list, and reuse one
definition object per asset ID. Listing an atlas JSON value alone does not prepare
its image. Every referenced image must appear as an `ImageAsset`; decoding is not
GPU readiness. The browser hook below supplies that readiness for each listed image.

Consumers own document schemas, URL bases, missing-reference and cycle detection,
duplicate-edge deduplication, conflicting-definition rejection and deliberate retry.
Navigation targets are distinct from required dependencies: a return doorway need
not recursively load another scene. Repeated animation frames are playback data,
not additional asset claims. Immutable validated snapshots can be scene assets;
temporary document-request claims may end after creating that snapshot, before
engine preparation begins. A failed resolver must release its own claims and never
publish a partial scene. No registry, format parser or automatic discovery API is
provided by the engine.

### Decoding, upload and recovery

`ImageAsset extends Asset<ImageBitmap>` carries readonly `kind: "image"`.
`imageAsset()` uses explicit non-premultiplied, unconverted bitmap decoding; image
bytes are authored as sRGB. Custom image loaders must follow the same convention.
The WebGPU browser host waits for validated texture upload during preparation.
Setup still receives decoded values; no GPU handles enter components, assets,
prepared handles, Game state or enumeration. Headless preparation has no GPU hook.

The internal `PREPARE_ASSET` symbol returns a Promise of an optional synchronous,
idempotent cleanup callback. Game owns the CPU lease before awaiting that hook,
combines cleanup in GPU-before-CPU order and releases late results after cancellation.
All candidate-slot paths use this preparation function. Rejected decoded loads are
identity-evicted immediately, so a retry can begin while older consumers unwind.

WebGPU image entries are keyed by string ID and definition identity. Overlapping
consumers share one upload and one additional retained source lease. Cancellation
releases only its consumer; the final release unregisters bindings before destroying
the texture and releasing that lease. The decoded cache closes unleased sources on
eviction or terminal disposal. Conflicting/manual/leased IDs reject; empty ID is reserved for white.
Validation and out-of-memory scopes finish before readiness is published, including
when the copy throws synchronously. Failed uploads permit explicit retry.

`WebGPURenderer.texture(id, bitmapOrCanvas, signal?)` snapshots the caller's image
and retains its own bitmap until replacement, release or disposal. The caller can close or change
its original after resolution. Replacement is transactional; cancellation/failure
preserves the old ready binding. Already-premultiplied inputs may have lost precision
before snapshotting; the renderer cannot reconstruct those original bytes.

### Texture sampling

`TextureSampling` has optional `filter` (`"nearest"` or `"linear"`) and `address`
(`"clamp"` or `"repeat"`); omitted fields default to nearest and clamp, which match
registrations without sampling exactly. `texture()` and `createTexture()` take it as
their last argument; `imageAsset(id, url, sampling?)` validates and freezes a copy on
the definition, and custom `ImageAsset.sampling` is read at each registration. Unknown
keys, other values and non-object sampling reject before any snapshot, upload or
replacement token: an existing registration and a pending replacement for that ID are
unaffected, and a rejected asset acquisition releases its lease. `imageAsset()` throws
synchronously.

Sampling is fixed per registration and applies to both axes. `texture()` replacement
takes the replacement's sampling; `updateTexture()` keeps it. Device recovery rebinds
every registration with its sampling. Sampling does not affect batching. Repeat
tiles the whole texture when UVs leave 0–1; it cannot tile an atlas sub-rectangle, and
linear filtering samples neighbouring texels at sub-rectangle edges. Filtering
interpolates straight-alpha texels before premultiplication, so colour under
transparent texels darkens or tints edges. There are no mipmaps: linear minification
below half scale can alias.

### Editable manual textures

`WebGPURenderer.createTexture(id, width, height, signal?)` initializes a transparent,
fixed-size manual texture with reusable GPU storage and binding. Dimensions must be
positive safe integers within the current device limit; allocation can still fail.
The ID must be nonempty, absent and have no pending manual initialization/replacement.
Publication waits for upload and binding validation. Cancellation or failure before
publication leaves no registration. Concurrent `texture()` or `releaseTexture()`
supersedes pending initialization.

`updateTexture(id, source, region, signal?)` requires a live registration
created by `createTexture`. The source is an `ImageBitmap`, an `HTMLCanvasElement` or
`RgbaPixels`. `TextureRegion` contains `sourceX`, `sourceY`, `width`,
`height`, `destinationX` and `destinationY`. Coordinates are nonnegative safe integers;
width and height are positive safe integers. The source and destination rectangles
must fit their images; no clipping, scaling or resizing occurs. Empty, absent,
asset-leased and ordinary `texture()` registrations reject. Successful `texture()`
replacement changes an editable registration into an ordinary snapshot registration.

`RgbaPixels` has `width`, `height` and `data`: rows of straight-alpha sRGB RGBA8 bytes,
top row first, with no row padding. `data` is a `Uint8Array` or `Uint8ClampedArray` of
exactly `width × height × 4` elements, and may be a view at any offset. sRGB `ImageData`
is accepted. A `colorSpace` other than `"srgb"`, other typed arrays, wrong lengths and
detached buffers reject before queuing and leave accepted pixels unchanged. The call
copies the requested region before it returns its promise; the caller may then change,
reuse or transfer the buffer. Raw updates create no bitmap, draw to no canvas and read
no pixels back.

Updates to one registration execute in call order, including source capture and
overlapping writes. At most 32 calls, including the active call, may be pending;
excess calls reject without copying. Coordinates and raw source bytes are copied at
invocation. Keep a bitmap or canvas source open and unchanged until the returned
promise settles; afterwards the caller may change or close it. Capture/read failures and cancellation before submission
leave accepted content unchanged. Queued cancellation is observed when its turn
arrives; outstanding browser operations must settle before their cleanup completes.

After submission, cancellation cannot undo a write and is ignored: the promise
waits for validation and reports the write's actual result. Submitted pixels may be
drawn before that promise settles. Validation or copy failure removes the uncertain
registration; reinitialize explicitly before retrying. This in-place failure policy
is separate from `texture()` transactional replacement, which preserves its previous
binding on failure. Replacement, release or disposal invalidates older pending
updates; late work cannot affect a new registration with the same ID.

One renderer-owned straight-alpha sRGB byte image retains all accepted edits;
there is no retained patch history. Initialization and recovery transfer the full
image; ordinary edits capture, transfer and commit only the requested rectangle,
reusing storage and binding. Bitmap and canvas sources are captured through browser 2D
sRGB readback, including its premultiplication round trip and backend-dependent alpha
precision limits. Raw sources are written without colour conversion or premultiplication:
every supplied byte, including colour under zero alpha, reaches the texture and the
recovery image unchanged. Either way, the same bytes feed the GPU and the recovery image.
Displayed colour still depends on shader blending and framebuffer rounding, and raw input
cannot restore bytes lost before the call.
Transparent pixels replace destination pixels rather than blending with them.
During recovery, unsubmitted updates wait for readiness. Loss during submitted
validation rejects that update and restores the previous accepted image before
reporting ready; callers can explicitly retry. A recovered texture keeps its fixed
dimensions. Release/disposal also releases the retained byte image.

`WebGPURenderer.releaseTexture(id)` synchronously removes a manual registration,
destroys its registered GPU textures and closes its retained snapshot. It also
invalidates pending manual work for that ID, including an unpublished first upload;
late results are cleaned up when they settle. Absent IDs and repeated releases are
no-ops. The empty white-texture ID and asset-leased IDs throw without changing
ownership. Calls in failed or disposed states throw. Release is allowed during
recovery. The ID may be explicitly registered again; older work cannot publish over
or remove that registration. Frames referencing a released ID follow the existing
missing-image fault behavior.

Asset identity must map to one definition object per service. Leases release once; loaded entries follow the retention policy. Cancelling one consumer does not abort a load still needed by another. The last cancelled pending consumer aborts the loader. Late completion after cancellation disposes its returned value and cannot activate a scene.

### Audio scopes and playback

- The playback device is optional until unlocked by a user gesture. Unlock,
  resume and suspension failures propagate.
- Named scopes are internally instance-isolated, even with the same authored name.
  Effects use oscillator envelopes; clips use decoded AudioBuffers, optionally looping.
- Scope buses support independent gain; the master supports mute and ducking.
- `scope.fadeTo(target, seconds)` applies a linear gain envelope on the audio clock,
  without further ticks or renders. Finite targets clamp to `[0, 1]`; durations must
  be finite and nonnegative. Zero duration and `volume(target)` immediately set gain
  and cancel an active fade; retargeting starts at the current envelope gain.
- Before device creation, fades only remember their target: no deferred fade or
  implicit unlock. With a device, fades start when called, even before first playback.
  Suspension freezes progress; resume continues it. Mute does not pause fades.
- Fades preserve source identity, playback scheduling and scope isolation. Disposal
  cancels automation and releases scope state; later volume/fade calls are no-ops.
  Targets, durations, crossfade weights and ducking policy remain consumer-owned.
- With an unlocked, running device, mute keeps existing voices progressing behind
  zero master gain and starts newly requested looping clips at the normal flush.
  Unmute reveals those same sources without restarting them. New non-looping clips
  and oscillator effects are dropped while muted, with no backlog.
- Requests flush after simulation commit. Unmount removes queued/active scope
  voices before releasing scene asset leases.
- Scope and terminal disposal become final before cleanup, attempt every owned
  voice, gain and bus action, and aggregate failures. A failed cleanup cannot make
  that scope usable again.
- Suspension clears queued requests before awaiting the device.
- Limits: 128 pending requests and 32 active voices, including silent loops; excess
  is dropped.
- Audio presentation state is outside simulation enumeration.

The engine provides no entity collision schema. Consumers own spatial indexes and collision rules. The engine does not provide snapshot capture, restore, replay or editors.
