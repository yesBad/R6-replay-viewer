# Unit 104: per-frame allocation churn

Playback allocated tens of megabytes a second on a real round. On a low-end CPU this means a minor GC every few frames and a major GC (with compaction) every few seconds, each one a dropped frame. This unit removes the allocations the engine loop makes every tick in its own code: the scene snapshot, raycasts, events, the audio listener pose and the effects frame. It also measures the rest, so the owners of the remaining hot spots (units 103, 105 and 106) have numbers.

## How it is measured: spec 104

`apps/desktop/e2e/104-frame-alloc.spec.ts` (real data: `R6_REAL=1`, `R6_SHOTS_ROUND`, `R6_SHOTS_CACHE`) plays windows of a real round at 1× under each variant of `R6_104_EXP`. Variants are interleaved per window (A B, then B A). For each window it records:

- **Allocation.** A sampled heap profile (`HeapProfiler.startSampling`, 8 KB interval) that keeps the objects already collected by minor and major GCs, so short-lived garbage counts. Bytes are charged to the allocating function. A builtin (`hypot`, `replace`, an iterator's `next`) is charged to its nearest scripted caller as `builtin ← caller`. The summary gives MB per second of play, KB per drawn frame and the top 30 functions.
- **GC.** A trace of the renderer main thread (`v8` category): MinorGC / MajorGC count and pause per minute.
- **Frames.** rAF gaps over 20 ms and 50 ms per minute, drawn frames per second, and the engine tick p50 (`engine.trace`).

Knobs: `R6_104_WINDOWS` (start times, default `30,60,90`), `R6_104_SECONDS` (10), `R6_104_VIEWS` (`fpv,follow3p`), `R6_104_WARM` (drawn frames of unmeasured warm-up per view, default 120), `R6_104_HEAP=0` (no heap profile), `R6_104_RAW=1` (the raw profiles), `R6_104_TAG`. The report goes to `%TEMP%\r6-e2e\104\<tag>-alloc.json`; `perFrameKB` holds the top 200 functions per variant in KB per drawn frame.

The test VM's frame rate swings with the load from other jobs, and the byte rate swings with it. A function that runs once per tick costs the same **KB per frame** at any frame rate, so that is the number to compare across variants and runs. Compare totals only within one interleaved run.

## Where the bytes went (before)

The unmodified build (master `2cd8b63`) on Chalet R04 (`Match-2026-11-25_20-06-26-22976` R04): 40 s of 1× play, first person and third person at 60 and 90 s, 362 frames.

| Measure    | Value                                                  |
| ---------- | ------------------------------------------------------ |
| Allocation | 50.2 MB/s, **5,554 KB per frame**                      |
| Minor GC   | 350 per minute, 665 ms of pause per minute             |
| Major GC   | 11.9 per minute, 632 ms per minute (533 ms compaction) |
| Frames     | 9 per second on the shared test VM                     |

The code this unit owns allocated 16% of that, about 890 KB per frame:

| Function (master bundle)                                     | KB per frame |
| ------------------------------------------------------------ | -----------: |
| `proxy.raycast` (destructible barricade proxy, per ray)      |          275 |
| `barricades.get` and its `bars.map` state objects            |          236 |
| map BVH raycaster `slab` closure (per ray) and its iterators |          134 |
| `quatRotate` (destructuring iterators and the result)        |          111 |
| `quatMultiply` (destructuring iterators and the result)      |           83 |
| `MapRaycaster.raycast`                                       |           26 |
| snapshot sampling, engine and UI calls together              |           19 |
| `Engine.raycast`, fx `frame`, audio device map               |            4 |

The biggest allocators were elsewhere: three.js program selection, map culling, character animation and three-mesh-bvh. See the end of this report.

## Changes

### Pooled engine snapshot (`snapshotPool`, on)

`playback/scene.ts` now has two samplers over the same per-player and per-device code (`samplePlayerInto`, `sampleDeviceInto`):

- `getSceneAt(round, t)` builds new objects, as before. The UI (HUD, scoreboard, kill feed, minimap) keeps using it and may hold on to what it gets.
- `ScenePool.sample(round, t)` writes the same values into objects that the pool owns. After the first tick of a round it builds no new snapshot, player, device, array, IK, weapon or defuser objects. `Engine.tick` samples `ctx.snapshot` through it; `setRound` clears it.

Sampling also got cheaper. Mock round 1, 3,000 sequential ticks in Node, per tick: `getSceneAt` 22 µs, `ScenePool` 10.4 µs, poison mode 159 µs.

`snapshotSerial(snap)` gives a number that changes on every pooled sample (−1 for a `getSceneAt` snapshot). Code that caches something derived from a snapshot (the audio engine's device index) keys on it, since the object identity no longer changes per tick.

### The lifetime contract

`ctx.snapshot` and everything under it (players and their `pos`, `bodyQ`, `viewQ`, `ik`, `weapon`; devices and their `pos`, `q`; `defuser`, `scores`, `recentKills`) are **valid until the next engine tick**. Engine code copies what must persist. This is written on `EngineContext.snapshot`, on `ScenePool` and in the shared contract header.

Every consumer of `ctx.snapshot` was checked for kept references:

| Consumer                                         | Finding                                                                                                                                                                          |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Characters, tactical, camera controllers, fx     | Read within the tick; poses and views are copied into their own arrays.                                                                                                          |
| `characters/character.ts` capsule                | Kept `this.pos = pos` (the snapshot's array) for the next frame's capsule; now copies into its own `capsulePos`.                                                                 |
| Audio engine (`audio/engine.ts`)                 | The 25 ms timer re-reads `ctx.snapshot`, so it always sees the current one. The device index was a `WeakMap` per snapshot object; it now rebuilds when `snapshotSerial` changes. |
| HUD, scoreboard, kill feed, minimap, round store | Use `getSceneAt` (new objects), not `ctx.snapshot`.                                                                                                                              |

### Poison mode (`snapshotPoison`, off)

A test switch for the contract. The pool alternates two buffers and poisons the one that is no longer current:

- every property of the old snapshot, its players, devices, weapons, IK and defuser becomes an accessor that throws `[scene] stale SceneSnapshot: …`;
- its position and rotation arrays are filled with NaN.

The buffer is restored to plain data properties before it is written again. `R6_EXPERIMENT='{"snapshotPoison":true}'` turns it on for a whole e2e run (kept across `engine.experiment({ reset: true })`). In normal runs a stale read would silently see the next tick's values; in poison mode it throws, and the spec's console-error check fails.

### Reused per-frame results (`frameScratch`, on)

- **`ctx.raycast`** returns one reused `RaycastHit`, valid until the next ray. The intersections array and the local point are reused too, and the hit's `object` is cleared on a miss and when a raycast target is removed, so it never keeps an unloaded map reachable. Callers that keep a hit copy it: `camera/collide.ts` `castStatic` (its own point) and the `engine.raycast` test hook.
- **`ctx.listenerPose()`** returns one reused pose, valid until the next call, computed with scratch vectors.
- **fx frame** (`fx/index.ts`): the camera vectors, the world rotation, the smoke-veil colours and the stats object are reused. The per-kind active counts go into a kept object every frame; `stats()` copies them.
- **Destructible barricade proxies** (`destruction/realBarricades.ts`): the per-ray `barricades.get` built a state object per barricade; `barricades.drawn(id)` returns the drawn object or null without building one.

### Always on (same results, no switch)

- **Events.** `emit` no longer copies the listener list per event. Listener arrays are copy-on-write: `on` and the unsubscribe build a new array, and `emit` iterates the array it read, so a listener that subscribes or unsubscribes during an event does not change that event's delivery. A listener is still delivered once, however many times it was added.
- **Map BVH raycaster** (`engine/map/raycast.ts`): the slab test is a method instead of a closure per ray, the traversal stack and the ray origin / direction / hit point are reused, and the slab swap no longer destructures.
- **`quatRotate` / `quatMultiply`** (`packages/shared/src/math/quat.ts`) read by index instead of destructuring. Destructuring a typed array allocates an iterator result per element outside optimised code. The results are bit-identical.

## Switches

`engine.experiment({ snapshotPool, frameScratch, snapshotPoison })`; `{ reset: true }` restores the defaults (`allocFlags.ts`).

| Switch           | Default | What                                                                                                       |
| ---------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `snapshotPool`   | on      | `ctx.snapshot` from the `ScenePool` (off: `getSceneAt` every tick).                                        |
| `frameScratch`   | on      | Reused raycast hit, listener pose and fx frame scratch; the barricade proxy without per-ray state objects. |
| `snapshotPoison` | off     | Tests only: the previous tick's pooled snapshot throws on any read or write.                               |

Neither default-on switch changes the image: the pool gives the same values as `getSceneAt` (unit tests over random seeks on every mock round), and spec 86 on Chalet R04 sees no difference. That run had three views (exterior, two interior) with `R6_86_EXP='{"old":{"snapshotPool":false,"frameScratch":false},"repeat":{}}'`. Switching both off moves the mean absolute difference by at most 0.03 of 255, with a maximum of 1 and no pixel off by more than 8. A repeat of the shipped state moves it by up to 0.014, with a maximum of 1 and no pixel over 8.

## Results

Chalet R04, spec 104 with `R6_104_EXP='{"new":{},"old":{"snapshotPool":false,"frameScratch":false}}'`: three windows × two views × two variants, interleaved, 120 warm-up frames per view. `old` turns the two switches off; the always-on changes (events, map raycaster, quaternion helpers) are in both variants.

The shared test VM's GPU was saturated by other jobs during every run (4.4–4.8 GB of its 5 GB in use, 100% busy). The viewer drew 1–5 frames per second, so frame times and dropped-frame counts say little. A first run at 1–2 fps had too few frames to use. The numbers below are from the second run (`ab2`, about 300 frames per variant).

| Measure (per variant, whole run) | old   | new   | Change |
| -------------------------------- | ----- | ----- | ------ |
| KB per frame                     | 4,904 | 4,409 | −10%   |
| MB per second of play            | 24.0  | 18.9  | −21%   |
| Minor GCs per minute             | 234   | 206   | −12%   |
| Major GCs per minute             | 9.9   | 7.0   | −29%   |
| Minor GC pause, ms per minute    | 391   | 352   | −10%   |
| Engine tick p50 (median window)  | 75.5  | 78.5  | noise  |

Per function, against the master baseline above (KB per frame; these run once per tick, so they compare across runs):

| Function                                                                             | master | `old` | `new` |
| ------------------------------------------------------------------------------------ | -----: | ----: | ----: |
| `proxy.raycast`                                                                      |    275 |  18.7 |   1.6 |
| barricade state (`get` + `bars.map` → `barricadeState`)                              |    236 |   4.8 |   0.8 |
| map raycaster `slab` (+ iterators)                                                   |    134 |   6.0 |   5.8 |
| `quatRotate` (+ iterators)                                                           |    111 |  10.1 |   7.6 |
| `quatMultiply` (+ iterators)                                                         |     83 |   1.1 |   0.9 |
| `MapRaycaster.raycast`                                                               |     26 |   9.1 |   7.7 |
| engine snapshot (`old` − `new` of the sampling functions; `new`: `ScenePool.sample`) |      – |  ~6.6 |   0.9 |

The code this unit owns went from about 890 KB per frame to about 25, one sixth of all bytes on master. `getSceneAt` and its sampling still show about 28 KB per frame in `new`: that is the UI's own per-frame call (HUD, kill feed), which keeps the immutable API by design. On master the engine's and the UI's calls cannot be told apart in the profile.

Spec 46 per pass (`-g "real round: per-pass"`, `R6_46_EXP='{"old":{"snapshotPool":false,"frameScratch":false}}'`) ran on the same saturated GPU, at 5–16 fps in both variants. Over its nine paired measurements (30, 60 and 90 s × first person, third person, overhead):

- **No pass this unit touches got slower.**
  - `snapshot`: 0.20 against 0.19 ms (the browser timer's resolution is 0.1 ms).
  - `fx`: 0.12 against 0.12 ms.
  - `camera`: 0.65 against 0.66 ms.
- **The audio pass is lower in all nine pairs**: 0.05–0.13 ms against 0.11–0.36 ms, means 0.09 and 0.22 ms. That pass takes the listener pose and casts the occlusion rays through `ctx.raycast`, and both now reuse their results (`frameScratch`).
- The CPU frame total p10 has a median of 28.4 ms against 31.2 ms. The wall frame time follows the shared GPU, and the passes this unit does not touch (minimap, `scene`) swing both ways between pairs.

## Tests

- `playback/scenePool.test.ts`:
  - the pool equals a fresh `getSceneAt` (deep equality) over 1,500 random seeks and steps on mock rounds 1–3, interleaved with UI calls, plus edge times (−5, 0, the end, past the end, NaN);
  - devices, kills, DBNO and the defuser are covered, objects are reused, serials change, and a round switch rebuilds;
  - poison mode: the current snapshot equals a fresh one; reading or writing a kept snapshot, player, device or weapon throws; kept arrays read NaN; a reused buffer comes back clean; `clear` poisons; the mode can be switched off and on;
  - sampling stays well inside the `getSceneAt` time budget.
- `audio/engine.test.ts`: a device that appears in a later tick of the same pooled snapshot object gets its panner at the right place. It fails with the old per-object index.
- E2E (mock, defaults): 22-playback, 23-hud (all six), 24-engine (map scene, context loss, Target 60 fps), 26-characters, 29-audio-engine and 42-fx (frag, smoke, muzzle flash) pass. The first-person test in 26 needed `--timeout=400000` on the loaded test VM (master failed it the same way). Three time-budget checks fail on master and on this branch alike, back to back on the same machine:
  - the 24 stress-scene fps check;
  - 25-cameras: a 0.35 s blend measured in frame time that does not finish within the spec's 800 ms wait below ~4 fps, or a 60 s readiness wait;
  - the 42 all-effects 60 fps budget. The fx frame itself took 0.8 ms; the whole frame took 65 ms on the shared GPU.
- E2E (mock, `R6_EXPERIMENT='{"snapshotPoison":true}'`): a scripted session with poison confirmed on (`engine.experiment` reports `snapshotPoison: true`) played the mock round through every camera mode (first person, third person, overhead, free, device), switched players, seeked and paused. It logged no stale-snapshot errors and no console errors. The full suite in poison mode could not finish on the loaded VM: map loads took 50–90 s against the specs' 60 s readiness waits, in normal mode too.

## Known gaps and the remaining hot spots

- The pool still runs `Math.hypot` for the walking speed (it allocates outside optimised code) and `phaseAt` / `sampleClock`. Neither shows in the top 30.
- `fx/index.ts` still builds the light requests (`lights.push({ ...this.lightReq(…) })`) per active effect per frame. That region is shared with unit 93.
- The UI samples `getSceneAt` every UI frame: about 28 KB per frame (`getSceneAt` 15, its player map 5, the per-player and per-device sampling 7.5). A UI-side pool or a lower UI sampling rate would remove it; the UI may keep its snapshots today, so that needs its own audit.

Not owned by this unit. The top allocators with this unit's defaults on Chalet R04 (`ab2`, `new`, KB per frame; 4,409 in all), for their owners:

| Area (owner)                             | Functions                                                                                                                                                          | KB/frame |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------: |
| three.js program re-selection (unit 105) | `getParameters` 795, `replace ← patchLightingShader` 297, `join ← getProgram` 156, `getProgramCacheKeyParameters` 127, `customProgramCacheKey` 28, `setProgram` 27 |   ~1,430 |
| character animation (unit 103)           | `clipCanonDeltas` 100, `sampleRotInto` 96 + iterators 86 + `hypot` 46, `subarray ← sampleClipWorld` 92, `deltaBlend` 33                                            |     ~450 |
| uniform uploads (unit 106)               | `seqWithValue` 119, `setValueV3f` 103, `setValueM4` 88, `setValueV4f` 26, `refreshUniformsCommon` 26                                                               |     ~360 |
| map culling (unit 106)                   | `update` 224 + `hypot` 61, `visit` 53                                                                                                                              |     ~340 |
| three-mesh-bvh ray casts (library)       | `raycastFirst` 221, `_raycastFirst$1` 37, `checkBufferGeometryIntersection` 28                                                                                     |     ~285 |
| material variants                        | `EngineVariants.apply` 121                                                                                                                                         |      121 |
| overhead caps                            | `tactical` caps `show` 61                                                                                                                                          |       61 |
| program sort                             | the `programSort` comparator 57                                                                                                                                    |       57 |

The first row is a third of all bytes. three only calls `getParameters` / `getProgram` when it decides a material needs a program change, so some state flips for many materials every frame (a per-pass difference in clipping, tone mapping, fog or the lights state version are the usual causes). Finding that flip is likely the largest single allocation and CPU win left.
