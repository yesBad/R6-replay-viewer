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
   included), so a slow machine still gets in; a frame that is running then still has to end. The first frame with the map's lighting can hold the main thread for a long
   time (known gaps): counted from the stage start, or with that frame counted in, the cap ran out during
   it and the round was let through without a sweep (real runs `new4`–`new6`).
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

**The frame after the lighting.** About 90 of the map's programs are built a second time once the lighting
is in (real Chalet R04, with and without this unit: `mat594`, `mat615:emissive`, …, same names, new cache
keys), in one frame. The sun bounce (unit 60, `engine/lightingBounce.ts`) renders the whole scene into its
own target once the GI is on the GPU. That render does not go through the program gate, so three builds
every program for that target synchronously, in the frame that runs it. The sweep cannot take that frame
over (it compiles for the main view and the clipped key); the scene gate makes it fall behind the loading
screen instead of into play (known gaps).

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
  wall-time cap, the frame pacing counted from when the warm-ups were done, the render hold while the
  warm-ups run.
- `apps/desktop/e2e/94-scene-gate.spec.ts`:
  - mock (always): the reveal waits for the lighting and every warm-up. No program is built after the
    reveal, in 5 s of play or on the first switch into each camera mode, except the mock's placeholder
    viewmodel of a followed player and the particle material (`MOCK_LATE`, known gaps).
  - real (`R6_REAL=1`, `R6_94_ROUND`, `R6_94_CACHE`, `R6_94_EXP`, `R6_94_TAG`, `R6_94_SHOTS`): the same
    phases, reported to `%TEMP%\r6-e2e\94\<tag>.json` with the load-time compile log.

<!-- RESULTS -->

## Known gaps

<!-- GAPS -->
