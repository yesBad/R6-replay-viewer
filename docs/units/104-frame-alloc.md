# Unit 104: per-frame allocation churn

Playback allocated tens of megabytes a second on a real round. On a low-end CPU this means a minor GC every few frames and a major GC (with compaction) every few seconds, each one a dropped frame. This unit removes the allocations the engine loop makes every tick in its own code: the scene snapshot, raycasts, events, the audio listener pose and the effects frame. It also measures the rest, so the owners of the remaining hot spots (units 103, 105 and 106) have numbers.

## How it is measured: spec 104

`apps/desktop/e2e/104-frame-alloc.spec.ts` (real data: `R6_REAL=1`, `R6_SHOTS_ROUND`, `R6_SHOTS_CACHE`) plays windows of a real round at 1× under each variant of `R6_104_EXP`. Variants are interleaved per window (A B, then B A). For each window it records:

- **Allocation.** A sampled heap profile (`HeapProfiler.startSampling`, 8 KB interval) that keeps the objects already collected by minor and major GCs, so short-lived garbage counts. Bytes are charged to the allocating function. A builtin (`hypot`, `replace`, an iterator's `next`) is charged to its nearest scripted caller as `builtin ← caller`. The summary gives MB per second of play, KB per drawn frame and the top 30 functions.
- **GC.** A trace of the renderer main thread (`v8` category): MinorGC / MajorGC count and pause per minute.
- **Frames.** rAF gaps over 20 ms and 50 ms per minute, drawn frames per second, and the engine tick p50 (`engine.trace`).

Knobs: `R6_104_WINDOWS` (start times, default `30,60,90`), `R6_104_SECONDS` (10), `R6_104_VIEWS` (`fpv,follow3p`), `R6_104_HEAP=0` (no heap profile), `R6_104_RAW=1` (the raw profiles), `R6_104_TAG`. The report goes to `%TEMP%\r6-e2e\104\<tag>-alloc.json`.

The test VM's frame rate swings with the load from other jobs, and the byte rate swings with it. **KB per frame** is the steadier number; compare variants only within one interleaved run.

## Where the bytes went (before)

MEASUREMENTS_BASELINE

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

Neither default-on switch changes the image: the pool gives the same values as `getSceneAt` (unit tests over random seeks on every mock round), and RESULTS_LOOK.

## Results

MEASUREMENTS_RESULTS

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

Not owned by this unit; numbers from the baseline above, for their owners:

HOTSPOTS
