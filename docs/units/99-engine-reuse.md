# Unit 99: keep the engine across replay opens

Every open of a replay used to build a new `Engine` and WebGL context in `<Viewport3D/>`, and every return to the
library disposed it. So every open compiled every shader program again (hundreds; seconds of linking, see
[unit 32](32-loading.md)), uploaded every map texture and buffer again, and loaded every operator again. Only a
same-map round switch inside one player mount kept the map.

Now one engine lives for the app session, outside React. The player's viewport borrows it; the library leaves it
stopped, or gives its memory back when the machine needs it.

## What was built

All of it is under `apps/desktop/src/renderer/src/features/engine/` unless named otherwise.

- **`EngineHost.ts`**: owns the engine, its canvas and the keep decision (no three.js in it, unit-tested with a
  fake engine).
  - `acquire(container)` moves the canvas into the viewport and resumes the loop, or creates the engine on the
    first open (or after a release). A kept engine that fails to resume is replaced by a new one.
  - `release(container)` stops the loop and takes the canvas out of the page, then asks the keep policy. The
    policy reads the memory asynchronously (`auto` only; `on` and `off` decide at once, with no IPC). An open
    before it answers cancels it (React StrictMode re-mounts, quick back-and-forth).
  - A kept engine re-checks the memory every 60 s while the library is shown. A change of the setting re-checks at
    once, so switching to Off frees a kept engine right away.
  - DOM that systems mount next to the canvas (the overhead's floor list) leaves the released viewport with the
    canvas and goes into the next one. So no detached player page stays reachable while the engine is kept.
  - Context loss:
    - lost while kept: the engine is freed at once, and the next open builds a new one;
    - lost on screen: the engine is rebuilt on a new canvas when the browser restores the context;
    - lost on screen and the player closed before the rebuild, or restored after it closed: freed, not kept.

    Map, operators and textures are all built again, because the memory unit releases CPU copies after upload and
    three's own restore could not upload them again.
  - After a dispose, the host calls `forceContextLoss()`, so the context's memory comes back now and not when the
    canvas is collected. Before, a disposed engine's context stayed until garbage collection.
- **`engineKeep.ts`**: the keep policy (pure, unit-tested). Settings › Graphics › **Keep 3D view loaded**
  (`render.keepLoaded`, new optional field; missing means `auto`):
  - `on`: always kept; `off`: disposed on leave (the previous behaviour);
  - `auto`: kept, except on machines with 8 GB of RAM or less (an integrated GPU's VRAM is the same RAM), when
    less than 1.5 GB or 12 % of the RAM is available, or when the renderer's JS heap is over 75 % of its limit.
    Facts that cannot be read never release (nothing says memory is short).
- **`appEngine.ts`**: the app's host instance (`new Engine(canvas)`, the setting, the memory facts) and
  `getEngine()`, which returns the engine only while a viewport shows it. The memory facts come from the new IPC
  channel `app:getMemoryInfo` (main: `os.totalmem()` / `os.freemem()`, contracts `SystemMemoryInfo`) and
  `performance.memory`. A kept engine is freed on `pagehide`.
- **`Viewport3D.tsx`** (same props): acquires on mount, releases on unmount. The canvas lives in an inner
  `engine-host` div; `data-testid="engine-canvas"` is unchanged.
- **`Engine.ts`**: `suspend()` and `resume()`.
  - `suspend()`: no rAF, the resize observer lets go of the old container, the camera controller deactivates,
    the test camera (`engine.setCamera`) and the loading hold are cleared, `engine` readiness goes false, and
    systems with a `suspend` hook run it.
  - `resume()`: observes the new container, resizes, runs the systems' `resume` hooks, re-activates the camera
    controller in the new container (the overhead's floor list mounts there), resets the fps window and starts
    the loop.
  - While suspended, `resize()` does nothing (the canvas is out of the page, its size 0) and a camera-mode change
    is only recorded.
  - `isContextLost()` and `listenerCounts()` are new; engine stats carry `listeners`.
- **`context.ts`**: `EngineSystem` gets optional `suspend` / `resume` hooks (additive).
- **`mapSystem.ts`**:
  - When the round goes away (leaving the player), a fully loaded map stays. The next round of the same world
    keeps it, and the loading screen shows the build and map stages as "Already loaded". Another world unloads it
    before loading its own, so two maps are never held at once. A load still running is abandoned, as before.
  - A kept map built at another quality (Settings changed while the library was shown) loads again when the next
    round arrives, under the loading screen.
  - `suspend` drops a test scene (`engine.loadStress`, `engine.loadWorld`), so it never reaches the next open.
- **`audio/index.ts`**: `suspend` stops the 25 ms scheduler timer and suspends the AudioContext; `resume` starts
  the timer again (playing resumes the context).
- **`App.tsx`** installs the host (test hook, `pagehide`).

Unchanged on purpose:

- `characters/index.ts` dispose path. The characters system is disposed only with the engine, and then
  `clearGltfCache()` must run: released image copies cannot be uploaded to a new context. While the engine is kept
  the system stays alive, so its `gltfCache` survives opens.
- `PlayerScreen.tsx`: its unmount still pauses and loads the null round, which every system already handled.

## What is kept, and how much

While kept, the engine holds no more than the player held for the last round:

- the WebGL context and its shader programs. Programs outlive their materials, and idle ones past 160 are
  released ([unit 46](46-frame-cost.md#cpu-frame-time-and-hitches));
- the last map, and only one map;
- the last round's operators. The memory unit's per-round eviction (`evictStaleCharacters`, two rounds) bounds the
  character `gltfCache`; leaving the player counts as a round, so in the library only the last round's operators
  stay, and an open of another match frees those it doesn't use before loading its own.

So keeping never raises peak memory. It only stops returning the memory between opens, and the keep policy
returns it when the machine needs it.

## Switches and defaults

- Settings › Graphics › **Keep 3D view loaded**: Auto (default), On, Off. Off is the old behaviour, for A/B runs
  and as a safety valve.
- Test hook `engineHost`:
  - `{ mode }` overrides the setting for the session (`null` returns to it) and, like a settings change,
    applies to a kept engine at once;
  - `{ simulate: { totalBytes, freeBytes, heapUsedBytes, heapLimitBytes } | null }` replaces the memory facts;
  - `{ check: true }` re-runs the policy for a kept engine;
  - `{ release: true }` frees a kept engine;
  - it returns the host state (`engines`, `serial`, `opens`, `reuses`, `releases`, `rebuilds`, `kept`,
    `lastDecision`, `lastRelease`).

## Measurements

**Mock rounds**, spec 99 (f): one app, the setting forced Off, On, On, Off (A B B A), each run opening a round,
the same round again and a round of the other match (all mock rounds share one world). Open to ready, wall time:

| Re-open                  | Off (disposed on leave) | On (kept)    |
| ------------------------ | ----------------------- | ------------ |
| Same round               | 11.1 s, 5.5 s           | 3.1 s, 3.2 s |
| Other match, same world  | 8.2 s, 10.7 s           | 4.0 s, 4.4 s |
| Median                   | 9.5 s                   | 3.6 s        |
| Loading session (median) | 7.2 s                   | 3.1 s        |

On kept re-opens the map stage says "Already loaded". The first open of a run is 18–22 s with Off. These runs
shared a Quadro P2200 (5 GB) with 14–18 app instances of parallel units at 100 % CPU, so every figure is inflated;
in a quieter run (spec 99 (a)) a kept re-open took 1.1–2.0 s and the first open 10–15 s.

Memory over five mock cycles (spec 99 (a)): JS heap after GC 18.1 → 19.4 MB, textures 57 and geometries 42 flat,
programs 67 → 76 (once per new operator and view combination), no listener growth. In the library the kept engine
holds what the player held for its last round and nothing more (see above).

**Real rounds, quiet machine (integration batch, 2026-12-10).** Spec 99 `-g real`, Chalet R04, then R05 (same
map), Clubhouse R03 (other map) and R04 again, Off / On / On / Off in one session each, warm asset cache. Open to
ready, wall time (the two runs per setting):

| Open                 | Off (disposed on leave) | On (kept)    |
| -------------------- | ----------------------- | ------------ |
| First                | 48.4 s, 46.2 s          | 57.6, 48.0 s |
| Same round again     | 42.1 s, 41.2 s          | 4.1, 4.2 s   |
| Same map, next round | 45.8 s, 45.6 s          | 13.6, 13.4 s |
| Other map            | 50.3 s, 50.4 s          | 41.3, 35.9 s |
| First round again    | 45.0 s, 46.0 s          | 34.8, 28.8 s |

Kept re-opens say "Already loaded" for the build and the map (the same round also "36 sounds ready"); every
open still runs the Equipment stage (unit 93). In the library, the kept engine holds about
1.5 GB more (all processes: 2.3 GB with Off, 3.8–3.9 GB with On), as designed. Over the five opens, Off grows: the
renderer's working set 1.7 → 3.0 GB and the JS heap 149 → 242 MB at the fifth open, against 2.0–2.2 GB and
150–180 MB with On. The engine is disposed each time, so something outside it accumulates (a known gap below).

The test records, for Off and On: open-to-ready time, the loading stages, programs, textures and geometries,
the JS heap and the working sets per process (`app.getAppMetrics()`, so the GPU process too), in the library and
in the player. To run it again:

```
source .cache/realenv.sh
R6_REAL=1 R6_99_ROUND=<Chalet R04 .rec> R6_99_SAME_MAP=<R05 .rec> R6_99_OTHER_MAP=<a round on another map> \
  R6_99_CACHE=<asset cache> R6_99_VARIANTS=off,on,on,off \
  bun run --cwd apps/desktop e2e 99-engine-reuse.spec.ts -g real --retries=0
```

It writes `real-reopen.json` and the canvas shots to `%TEMP%\r6-e2e\99-engine-reuse` (never commit the shots).

## E2E evidence

`apps/desktop/e2e/99-engine-reuse.spec.ts`:

- **(a) Five cycles** of library → round → library over two matches (all mock rounds share one world), with the
  setting forced on:
  - one engine throughout (serial 1, 4 reuses);
  - in the library, no canvas in the page, no frames (the frame counter stands still), `engine` not ready, and
    the audio context not running;
  - every open shows the overlay and gates on it (all gate stages done or skipped), and the map stage says
    "Already loaded" from the second open on;
  - playback starts fresh: settings view, recording player, even though the previous open had seeked, followed
    another player and switched to 3P.
  - Nothing grows: engine event listeners, test hooks (71), and window / document DOM listeners (21, CDP) are
    identical in all five cycles. Textures (57) and geometries (42) are flat from cycle 2 on. The JS heap after GC
    goes 18.1 → 19.4 MB over cycles 2–5. Programs go 67 → 76: the kept cache picks up the new rounds' operator and
    view combinations once.
  - Open to ready: 10–15 s on the first open (machine load), 1.1–2.0 s on later ones (the loading session
    0.7–1.9 s, mostly the 500 ms smooth-frame gate).
- **(b) State reset**:
  - a test scene loaded with `engine.loadStress` and a test camera in one open are gone in the next (the round's
    own map, a camera that follows the view);
  - the overhead's floor list is in the new viewport and only there, also when leaving in overhead and
    re-opening in overhead (the mode doesn't change, the controller re-activates).
- **(c) Release**:
  - a simulated 8 GB machine releases on leave (`low-ram`);
  - with plenty of memory the engine is kept, and a later re-check with low memory releases it (`low-free`);
  - setting Off disposes on leave;
  - every next open builds a working engine (non-blank canvas, map ready).
- **(d) Context loss** on screen (`WEBGL_lose_context`): the engine is rebuilt once the context is restored, on
  one new canvas. The map is back, frames run, and the rebuilt engine is kept across the next open as usual.
- **(e) Parity**: the same round paused at the same time, in fpv, overhead and 3P, drawn by the kept engine
  (warmed by another round and view first), by a new engine after a release, and by the kept engine again. Each
  shot waits until the program gate holds nothing back (a busy machine links the viewmodel's programs for the
  first time in the kept run). Kept against new: mean difference 0 in overhead and 3P, 0.002 levels in fpv (no
  pixel off by more than 8).
- **(f) Re-open time**, kept against disposed (see Measurements): the kept median must be lower.

Other specs, run on 2026-12-09 with the machine saturated by parallel runs (14–18 app instances, CPU at 100 %):
31-open-replay (mock) passes. 32-loading: the unreadable-replay test passes. The overlay test fails at its round-switch
timing check (the switch session within 3 s of the round stage) on master (2cd8b63) and on this branch, run back to
back. 22-playback times out at 120 s on master and on this branch alike. 24-engine: three of four pass; the stress
fps check fails under load, as it does on master. 83-memory is real-data only and waits for a quiet machine, like
the real re-open measurement.

## Known gaps

- The keep policy sees system RAM, not VRAM: WebGL can't query a discrete GPU's free memory. A discrete GPU with
  little VRAM next to plenty of RAM keeps the engine, and the driver pages it out if something else needs it.
- `auto` releases on machines with 8 GB of RAM or less without measuring whether keeping would be safe there.
  Unit 107 (hardware tiers) may refine it.
- A context loss while a round is shown rebuilds the scene without bringing the loading screen back (the session
  is complete). The map and operators pop in as they load, as before this unit.
- With Off (dispose on leave, master's only behaviour), memory grows over re-opens on real rounds: the
  renderer 1.7 → 3.0 GB and the JS heap 149 → 242 MB over five opens (Measurements). Not traced yet.
- Weapon attachments (`optics/index.ts`): an open of another game build drops the attachment models without
  disposing their GPU buffers. That happened before within one player mount; a kept engine meets it whenever
  matches of different seasons are opened in turn. The parts are small (sights, grips, muzzles), and the memory
  goes back when the engine is released.
