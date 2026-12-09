# Unit 94: the scene gate covers lighting and every warm-up

The loading screen's last gate (Renderer, unit 32) waited for the program gate's pending programs and then
for 500 ms of smooth frames. Several things ran outside that count and could finish after the overlay had
gone, so the first seconds of play compiled shaders, uploaded textures or changed the lighting:

- the map lighting (GI bake and environment), loaded after the `map` event with a default sun and sky
  until then;
- the viewmodel warm-up (unit 46), groups 150 ms apart, started once the replay weapons loaded;
- the gadget and decal warm-ups (unit 46);
- the map's clipped programs, queued 15 s after the map showed;
- everything the first view did not draw: the program gate learns about programs from render lists only,
  so operators off screen or at another LOD, gadgets, markers and caps compiled on their first draw.

Real Chalet R04 with the change switched off (master behaviour, `R6_94_EXP='{"sceneWarm":false}'`, run
`off3`): 87 programs were built after the reveal.

| Phase (spec 94)                   | Programs | Slow first uses | Longest frame | Shader GL time |
| --------------------------------- | -------: | --------------: | ------------: | -------------: |
| Reveal (first ~3 s)               |        4 |               0 |        721 ms |           0 ms |
| First 10 s of play                |       56 |               3 |      1,400 ms |         492 ms |
| First switch to third person      |       10 |               2 |      9,462 ms |       8,905 ms |
| First switch to free camera       |        4 |               0 |        669 ms |          14 ms |
| First switch to overhead          |        5 |               1 |        864 ms |         221 ms |
| First switch to first person      |        4 |               0 |        700 ms |           8 ms |
| Follow players 1–3 (fpv, then 3P) |        4 |               2 |      2,030 ms |         129 ms |

The play phase builds the map's destruction variants and decals. The third-person switch builds the map's
glass and decal materials and a weapon (one 9.5 s frame).

All real runs in this unit share the machine with 15 other workers' builds and e2e runs. Frame times are
2–3× those of a quiet machine and swing between runs. Program counts are stable; times are not.

## What changed

### Warm-up registry (`engine/warmups.ts`)

A module any system reports pending warm-up work to. The scene gate waits until it is empty.

- `registerWarmup(name, pending)`: a source the gate polls (every 100 ms while the overlay is up). It
  returns the items it still has to do. For queues that fill over time. Returns the unregister function.
- `trackWarmup(name, promise)`: one item until the promise settles. An item stops counting after 20 s
  (`TRACK_TIMEOUT_MS`) even if its promise never settles, so a lost context cannot hold the loading screen.
- A source whose count stays the same (above 0) for 20 s while loading counts as stalled, so 0 (a weapon
  fetch that hangs, a compile that never links). `engine.warmups` lists it under `stalled`. Each new load
  gives every source its full time again.
- **Main-thread stalls do not count** towards either 20 s. While loading, the gate polls every 100 ms; a gap
  of 1 s or more between two polls (`STALL_GAP_MS`) is a stall, one long frame in which no warm-up could
  move. The first frame with the map's lighting held the main thread for 11–220 s on the loaded machine
  (known gaps). Counted as time, it expired every warm-up pending across it, and the gate let the round
  through with the sweep not started.
- `warmupState.loading`: the overlay covers the scene. Warm-ups may then use the GPU harder.
  `onWarmupLoading(cb)` tells when it changes (the engine stops a running sweep then).
- A source that throws or returns a bad number counts as 0.
- `engine.warmups` (test hook): pending items by name, finished items, sources, the map lighting, the last
  scene sweep, and what was pending when the gate let the round through (`atReveal`).

Registered warm-ups:

| Name         | Where                                          | Counts                                                                                                         |
| ------------ | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `viewmodels` | `characters/index.ts` → `characters/vmWarm.ts` | 1 while the replay weapons load, then the viewmodel groups queued or compiling                                 |
| `decals`     | `decals/system.ts`                             | the library's first fetch, a model to rebuild, definitions waiting for textures, and their compiles            |
| `gadgets`    | `characters/index.ts` (`devices.warm`)         | each gadget template compile                                                                                   |
| `clip`       | `engine/EngineSceneWarm.ts`                    | the clipped key of what compiled under the loading screen (map, gadget templates, decals), queued or compiling |
| `scene`      | `engine/EngineSceneWarm.ts` (`pending`)        | representatives and textures the scene sweep has left before its clipped step; at least 1 while it runs        |

**For unit 93 (equipment prefetch).** Register equipment loads with `registerWarmup('equipment', () => n)`
or wrap each load in `trackWarmup('equipment', promise)`. Nothing else is needed: the gate sums every name.
The registry is one plain module with no engine dependency, so a second registry can be folded into it by
re-exporting these two functions.

### Scene gate (`loading/session.ts`, `loading/stages.ts`)

Once every other gate stage is done, the Renderer stage:

1. **Waits for the map lighting** (`LightingRig.loadState()`: GI bake and environment applied, or failed).
   Detail: "Loading map lighting". A lighting change can rebuild programs, so the sweep comes after it.
   A failure continues with the default sun and sky: the stage note says "Default lighting (reason)".
2. **Asks the engine for a scene sweep** (`Engine.warmScene`, once per session).
3. **Waits until no warm-up and no gated program is pending.** Detail: "Compiling shaders (N left)", with a
   determinate bar (1 − left / most seen). The cap is 30 s (`COMPILE_CAP_MS`), counted from when the gate
   saw the lighting in (the lighting wait has its own 30 s from the start of the stage). Both caps leave out
   main-thread stalls (a gap of 1 s or more between two updates, as in the registry). Lighting and warm-ups
   together stop at 120 s of wall time from the start of the stage (`COMPILE_WALL_CAP_MS`, stalls
   included), so a slow machine still gets in; a frame that is running then still has to end. The first
   frame with the map's lighting can hold the main thread for a long time (known gaps): counted from the
   stage start, or with that frame counted in, the cap ran out during it and the round was let through
   without a sweep (real runs `new4`–`new6`).
   **On slow frames the engine draws a few frames a second meanwhile** behind the overlay (the map load's
   render hold, `mapLoad.holdMs`, 250 ms between ticks), while a frame over 250 ms is less than 2 s old. The
   sweep and the other warm-ups then get the main thread between two frames. Without it the engine drew
   every frame it could: on the loaded machine a frame of the whole map took 18–38 s, the sweep got one
   12 ms slice per frame and did 270 of 3,074 items in 75 s (`new7`). Fast frames are left alone (the
   viewmodel and decal warm-ups step once per frame). No hold while waiting for the lighting (it comes in
   through frames) nor in step 4.
4. **Waits for 500 ms of smooth frames**, as before. Detail: "Waiting for smooth frames". When the stage
   waited for lighting or warm-ups, the smooth time and its 8 s cap (`SETTLE_CAP_MS`) count from when they
   were done, not from the start of the stage. Otherwise a sweep longer than 8 s would end the stage with a
   timeout at the first long frame after it.

`setWarmupLoading(active)` follows the overlay. `noteReveal` records the state when the round is let
through.

### Scene sweep (`engine/EngineSceneWarm.ts`)

Run once the lighting is in. What it has left before its clipped step (representatives and textures) is the
`scene` warm-up, counted down as batches link: the bar moves, and a long sweep is not taken for a stuck one.
A first version tracked the sweep's promise as one item, which stopped counting after 20 s while the sweep
still worked. The steps go in the order play needs them, so whatever the cap cuts off is the least likely to
be drawn first:

1. **Main-view programs of what play draws first.** One representative per program input
   (`EngineProgramGate.representatives`: material ids, object kind, attribute names) of everything under the
   world but the map (operators at every LOD, gadgets, decals, effects, tactical markers and caps) and of the
   first-person viewmodel, compiled for the main view's key. Everything compiled is marked ready in the
   program gate, so it draws at once.
2. **Their textures.** Those not on the GPU yet go up with `renderer.initTexture`, 12 ms of uploads per task,
   so a first look at an operator does not upload its textures in a frame. The map system uploads the map's.
3. **The map's main-view programs.** Mostly found in three's cache from the map system's compile (CPU time
   only); what was added under the map since is built here.
4. **Clipped programs** (one clipping plane: the overhead view's first frame and floor cuts, minimap tiles):
   the rest of the world first, then the map's queue (below), each representative once. The viewmodel is
   never drawn clipped.

**Pacing.** Batches of 16 representatives, at most four compiling at once, and 12 ms of main-thread work
per task (waiting is not counted); then the step waits until its programs are linked. A cached
representative costs microseconds, a new program 15–30 ms of main-thread time plus its translation in the
GPU process. The in-flight bound keeps the GPU process's queue short, so a frame's synchronous GL calls do
not wait behind a whole sweep. A first version sent one batch per task: behind the overlay the engine draws
a slow frame between two tasks, so 1,600 representatives would take one frame per 16 of them.

A sweep asked for while one runs runs once more after it. When the overlay goes (the gate's cap), a sweep
still running stops where it is: what it did not reach compiles on its first draw through the program gate,
as before, and nothing of the sweep competes with play.

**The frame after the lighting.** Once the lighting is in, map programs are built a second time (real
Chalet R04, with and without this unit: same names, new cache keys), 38 of them in one frame (23 s in
`new9`) and a few more in the next ones. The sun bounce (unit 60, `engine/lightingBounce.ts`) renders the
whole scene into its own target once the GI is on the GPU. That render does not go through the program
gate, so three builds every program for that target synchronously, in the frame that runs it. The sweep
cannot take that frame over (it compiles for the main view and the clipped key); the scene gate makes it
fall behind the loading screen instead of into play (known gaps).

### Clipped programs during the load (`mapSystem.ts`, `Engine.ts`, `EngineSceneWarm.ts`)

The clipped key (one clipping plane: minimap tiles, floor cuts) used to wait in the program gate's
low-priority queue until 15 s after the map showed (`clipped: 'later'`), so it compiled in play, four objects
at a time. The new mode `compilePrograms(…, { clipped: 'load' })` (map, gadget templates, decal warm-up)
compiles the main-view key at once and, under the loading screen, queues the clipped key with the sweep:

- **Held until the sweep.** The map's first frames still need the GPU process for their own programs. In a
  first version the clipped compile started as soon as the map showed, and the map's first four frames took
  28.6, 21.3, 6.8 and 16.5 s (master: 4.8, 2.0, 0.9 and 0.2 s on the same machine).
- **Compiled by the sweep's last step,** 16 at a time like the rest; work queued after that (a gadget
  template that comes in late) compiles at once. The scene gate counts it (`clip`).
- **When the overlay goes** (the gate's cap, or a load without a sweep), the rest goes to the program gate's
  low-priority queue with the `clipDelayMs` delay: the `later` behaviour.
- **Without a loading screen** (a map reload in play), `load` is `later`.

A second version left the clipped key in the program gate's queue and let it run faster under the overlay.
That queue only sends while no program is pending and only after a main-scene render: at the 2–5 fps the
engine draws behind the overlay, 1,600 queued representatives never drained, and the scene gate ran into its
30 s cap on every real load.

### Viewmodel warm-up (`characters/vmWarm.ts`)

While the overlay is up, four groups compile at once without the 150 ms gap. In play, nothing changes.

## Switches and defaults

| Switch                                      | Default | Off                                                                                                                                                  |
| ------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine.experiment({ sceneWarm })`          | on      | Master behaviour: the gate counts the program gate only (caps on wall time from the stage start), no sweep, `later` clipped programs, no render hold |
| `mapLoad: { clipDuringLoad }`               | on      | The map's clipped programs `clipDelayMs` after it shows, even with `sceneWarm`                                                                       |
| `R6_EXPERIMENT='{"sceneWarm":false}'` (e2e) | —       | Sets `sceneWarm` at launch, before the first map load                                                                                                |

`sceneWarm` changes what is drawn only in time (what compiles before the reveal). The image after the reveal
is the same. So it is on by default without a spec 86 diff.

## Tests

- `engine/warmups.test.ts`: sources by name, broken sources, tracked promises (resolved, rejected, timed
  out), stalled sources, a main-thread stall left out of both timeouts, the loading listeners, the loading
  flag and the reveal snapshot.
- `engine/EngineSceneWarm.test.ts`: the whole world and the viewmodel for the main view (the map counted
  apart), the clipped queue held until the sweep and compiled once per representative with the world's,
  work queued after the sweep compiled at once, the hand-off to the program gate (without disposed objects)
  when the overlay goes, a sweep stopped by `close()` and one asked for after it, a sweep asked for while one
  runs, compiles that throw or reject, the `scene` count moving as batches link.
- `loading/session.test.ts` ("scene gate: lighting and warm-ups"): the lighting first, one sweep, counts in
  the detail, a determinate bar, the loading flag, a lighting failure noted, the cap on a lighting or a
  warm-up that never finishes, the cap counted from a late lighting and without a main-thread stall, the
  wall-time cap from the stage start, the frame pacing counted from when the warm-ups were done, the render
  hold on slow frames only, and master's caps with `sceneWarm` off.
- `apps/desktop/e2e/94-scene-gate.spec.ts`:
  - mock (always): the reveal waits for the lighting and every warm-up. No program is built after the
    reveal, in 5 s of play or on the first switch into each camera mode, except the mock's placeholder
    viewmodel of a followed player and the particle material (`MOCK_LATE`, known gaps).
  - real (`R6_REAL=1`, `R6_94_ROUND`, `R6_94_CACHE`, `R6_94_EXP`, `R6_94_TAG`, `R6_94_SHOTS`): the same
    phases, reported to `%TEMP%\r6-e2e\94\<tag>.json` with the load-time compile log.

## Results (real Chalet R04, spec 94)

`off` is `R6_94_EXP='{"sceneWarm":false}'` (master behaviour). `off8`, `new8` and `new9` are the same build,
run back to back; `off3` is the first control. Programs built after the reveal, longest frame in brackets:

| Phase                             | off3          | off8          | new8          | new9         |
| --------------------------------- | ------------- | ------------- | ------------- | ------------ |
| Reveal (first ~3 s)               | 4 (721 ms)    | 17 (1,180 ms) | 1 (5,427 ms)  | 0 (368 ms)   |
| First 10 s of play                | 56 (1,400 ms) | 66 (553 ms)   | 2 (3,900 ms)  | 2 (900 ms)   |
| First switch to third person      | 10 (9,462 ms) | 0 (1,556 ms)  | 2 (26,412 ms) | 0 (1,360 ms) |
| First switch to free camera       | 4 (669 ms)    | 1 (617 ms)    | 2 (5,210 ms)  | 0 (294 ms)   |
| First switch to overhead          | 5 (864 ms)    | 3 (227 ms)    | 0 (16,979 ms) | 0 (243 ms)   |
| First switch to first person      | 4 (700 ms)    | 0 (587 ms)    | 0 (0 ms)      | 0 (419 ms)   |
| Follow players 1–3 (fpv, then 3P) | 4 (2,030 ms)  | 8 (1,641 ms)  | 0 (7,439 ms)  | 6 (650 ms)   |
| **Total**                         | **87**        | **95**        | **7**         | **8**        |
| Map stage / Renderer stage        | 101 / 30 s    | 57 / 31 s     | 65 / 274 s    | 65 / 65 s    |
| Renderer stage note               | Still busy    | Still busy    | Still busy    | Smooth       |

- **What is still built after the reveal** (`new9`): the weapon `w246545405387…` in play (twice: two
  keys) and the gadget `g382651791603` (three meshes, twice) when following a player. Both load after
  the reveal (known gaps). `new8` also built `+holes` variants of three gadgets, made when a gadget is
  first hit.
- **`new8` vs `new9`.** The same build; the machine was busier during `new8`. Its sweep finished steps
  1–3 but reached only 592 of 1,703 clipped representatives before the wall cap; the rest went to the
  program gate's queue and compiled in play. Their work in the GPU process is what made `new8`'s long
  frames (the overhead switch waited 17 s in a shader call without building a program).
- **Earlier builds** (`new4`–`new7`, not in the table): the sweep never ran or was cut in its first step,
  first by the cap counting the frame after the lighting, then by frames of 18–38 s that left it one
  compile slice per frame (this unit's stall-aware caps and render hold).

**Load-time cost.** The Renderer stage goes from the 30 s cap (`off`: it timed out in every real run, and
the rest compiled in play) to 65 s in `new9`. The map stage was the same in `off8`, `new8` and `new9`
(57–65 s). In `new9` the 65 s are:

| Step                                                              |                        Time |
| ----------------------------------------------------------------- | --------------------------: |
| Lighting in (1.7 s), the frame after it (sun bounce, 38 programs) |                        24 s |
| Sweep step 1: 400 representatives of the world and viewmodel      | 12.0 s (55 new with step 3) |
| Sweep step 2: 167 textures                                        |                      12.7 s |
| Sweep step 3: 1,212 representatives of the map                    |              74 ms (cached) |
| Sweep step 4: 1,703 clipped representatives                       |             15.7 s (81 new) |
| Smooth frames                                                     |                       0.5 s |

On this machine the sweep costs about 40 s for 136 new programs (55 main view, 81 clipped) and 167
texture uploads. With `off` they build on first use: in play (95 programs in `off8`'s phases), or never
for a view that is not opened. A quiet machine should be several times faster (all times here are 2–3×
or more); the 30 s work cap and the 120 s wall cap bound it on a slow one.

**Mock round** (spec 94, every run on the final build): no program built after the reveal in any phase.
The sweep takes 1.9 s (main view), 0.9 s (map) and 2.1 s (149 clipped); the Renderer stage is "Smooth
after 5.6–9.3 s".

**Spec 46 hitches** (real Chalet R04, flows `play,camera,follow`, `R6_EXPERIMENT` for `off`, back to
back). `off` ran while the machine was busier (the round was ready after 303 s against 114 s), so its frame
gaps are inflated; the program counts are not:

| Flow   | Programs on / off | Slow first uses on / off | Frame gap p50 / p90 / max, on | off                        |
| ------ | ----------------: | -----------------------: | ----------------------------- | -------------------------- |
| play   |           18 / 78 |                   7 / 18 | 167 / 658 / 11,842 ms         | 1,215 / 9,120 / 40,205 ms  |
| camera |             1 / 1 |                    0 / 1 | 166 / 845 / 3,544 ms          | 1,046 / 12,174 / 14,298 ms |
| follow |             5 / 7 |                    1 / 6 | 130 / 351 / 1,002 ms          | 3,093 / 10,506 / 21,319 ms |

## Known gaps

- **The frame after the lighting.** The sun bounce's first pass (`engine/lightingBounce.ts`, unit 60)
  renders the whole scene into its own target once the GI is on the GPU, outside the program gate, so
  three builds about 38 programs synchronously in that frame: 11–220 s on this loaded machine, in every
  run with and without this unit (23 s in `new9`). This unit only keeps it behind the loading screen.
  With it off it lands wherever the lighting comes in: under the overlay in `off8`, in a 12.8 s frame
  of the reveal phase in `off6`. Fix for the lighting owner: compile that pass's programs
  ahead (`compileAsync` with its target bound), or gate its render.
- **Equipment loaded after the reveal.** Weapons (`w246545405387`) and gadgets (`g382651791603`,
  `g407956311025`, `g238373642425`, `g311807951223`) of a followed player load when first shown, so their
  programs build then. Unit 93 can register its loads with the registry (above).
- **Variants made in play.** A gadget's `+holes` material and destruction variants made on a first hit,
  and the particle material on the first effect (`fx-particles`, also on the mock), build when they first
  draw.
- **The caps.** On a slow machine the sweep can still be cut: what it did not reach goes to the program
  gate's queue and compiles in play, as before (`new8`). A long frame overshoots the caps by its own
  length: the gate only checks between frames.
- **The clipped step costs load time** for views that may never be opened (minimap, overhead, floor
  cuts): 15.7 s of the 65 s in `new9`. `mapLoad: { clipDuringLoad: false }` turns it back to `later`.
- **The loading screen freezes in long frames,** as before (unit 32): the frame after the lighting and a
  frame waiting for the GPU process's queue block the main thread, bar included.
- **A same-map round switch waits for the new round's warm-ups** (its operators' viewmodels and decals)
  and a sweep (cached: fast). Spec 32's 3 s budget for that switch failed here with and without this unit
  (on: 3.2–5.5 s, off: 4.4 s, single runs on the loaded machine).
- **The machine.** Every real run shared the machine with 15 other workers' builds and e2e runs: times
  swing between runs by 2–5×. Spec 24's stress fps check (5.9 fps against 58) and spec 32's real round (a
  load screenshot timed out after 30 s in the map stage, before the Renderer gate) fail here with and
  without this unit; spec 38's low-vs-high frame-time check flaked once, then passed. Nothing was measured
  on a quiet machine.
