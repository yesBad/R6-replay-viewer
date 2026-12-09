# Unit 32: loading screen

Branch `t3/player-loading-overlay` (from tag `phase4`). Owned paths: `features/{player,loading,hud}/**`, `data/**`
(not `data/gadgets*.ts`), `main/{library,workers}/**`, a minimal hook in `features/engine/mapSystem.ts`.

Opening a round used to show an empty viewport until everything had loaded. Now a full-screen loading screen
covers the player from the first frame until the scene is ready. It shows real progress for each stage and
fades out when the map is on screen.

## What I built

### Progress sources (all real, none simulated outside mock mode)

| Stage                    | Source                                                                                                                                                                                                                                                                                | Where                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **Replay data**          | new `library:roundProgress` event: queued → cache lookup (memory / disk) → read → container → each decoder → assemble → transfer                                                                                                                                                      | `main/workers/parseProgress.ts`, `main/library/{roundCache,service}.ts` |
| **Map scene** (build)    | `assets:progress` of the `mapScene` job for the round's world (index job, queue position, build phases with counts), `data.loadMapScene` ensure state                                                                                                                                 | `data/loading.ts`, `data/index.ts`                                      |
| **Map** (renderer load)  | `loadMapSceneGroup` `onProgress` (textures, merge), plus `compile` and the end / ghost / failure, through `mapLoadProgress`                                                                                                                                                           | `features/engine/mapSystem.ts` (5 hook lines)                           |
| **Operators**            | `assets:progress` of `characters` jobs while models are extracted, then every GLB file and the animation library ([unit 92](92-operator-readiness.md))                                                                                                                                | `features/loading/stages.ts`, `features/characters/readiness.ts`        |
| **Equipment** (unit 93)  | the equipment prefetch (`equipment/progress.ts`): models settled / total, then shaders compiled; `gadgets` and `attachments` jobs                                                                                                                                                     | `characters/equipment.ts`                                               |
| **Renderer** (last gate) | frame pacing (`requestAnimationFrame`) once every other gate is done: waits until there has been no frame over 250 ms for 500 ms (`SETTLE_MS`), capped at 8 s                                                                                                                         | `features/loading/session.ts`                                           |
| **Sound**                | `audio` readiness flag and `sound` jobs, in the **background** (weight 0). Since unit 95 the **warm window** gates: the cues of the first 3 s at the start time decode before the reveal (weight 1, capped at 6 s); the sound map JSON gates for at most 4 s; a bank build never does | `features/loading/stages.ts`, `features/audio/warm.ts`                  |

- **Why the Renderer gate exists.** Without it the screen faded into a frozen frame. On the warm first open, the renderer stalled for **3.2 s** (frames of 539 ms and 2683 ms) right after every other stage reported done. On a same-map switch it stalled for 1.0 s.
  - A CPU profile of the switch (`switch.cpuprofile`) shows the cause: 6.2 s of self time in `getProgramInfoLog`, which is synchronous WebGL program linking. In the 5.4 s stall, 4.1 s of it was under the tactical minimap's render-target pass, compiling program variants of materials on first use.
  - The gate keeps the loading screen up during these stalls. It shows "Compiling shaders" until frames are smooth.
  - A frame that is overdue when the session checks counts as a stall, so a timer that runs just after a blocked frame cannot end the loading early.

- **Parse progress without touching the rec-parser.** The parse worker runs the public pieces `parseRound` runs: `readContainer` → `PacketStream` → `parseRoundFromStream(ps, opts, table)`. It runs them with a decoder table that wraps every `DEFAULT_DECODERS` entry in `DECODER_ORDER`, so it reports progress before each decoder and after the last one (assembly).
  - A container that cannot be read falls back to `parseRound(file)` itself.
  - The result equals `parseRound`'s, apart from the `ms` timings (R6_REAL test below).
  - Step weights come from timings measured on the Outback corpus round (`PARSE_COST`). Unknown future decoders get a default cost.
- **Round cache.**
  - `RoundCache.get(file, { onProgress })` reports the lookup, a disk hit and the mapped parse steps (0.05 → 1, monotonic).
  - A caller that joins an in-flight load first gets that load's latest step replayed. Example: the player joining the launch prefetch.
  - A listener that throws never breaks the load.
- **Service.**
  - `LibraryService.getRound(ref)` emits `library:roundProgress` for exactly the `ref` it was given. The sequence is `queued` 0 → cache / parse steps scaled to 0.9 → `transfer` 0.9 (the structured clone to the renderer). On failure it emits `error` with the first line of the message and rethrows.
  - The renderer sets `done` when the invoke resolves.
  - Mock mode adds two e2e conventions: `R6_MOCK_PARSE_MS` simulates a step-by-step mock parse, and `mock://error/…` file refs fail like an unreadable replay.

### Data layer (`data/events.ts`, `data/loading.ts`, `data/index.ts`)

- **`MaxListenersExceededWarning` fixed.**
  - `subscribe(event, cb)` keeps **one** preload `on()` listener per event and fans it out to a `Set`. It drops the bridge listener when the last subscriber leaves.
  - `useJobVersion` previously added one `assets:progress` listener per hook instance (11+ with the HUD, library and minimap mounted). It now reads a module store fed by a single subscription.
  - `useLibrary`, `useAssetStatus` and the settings sync use `subscribe` too. Unit test: 15 components using the asset hooks plus the load signals add **1** `assets:progress` and **1** `assets:status` listener.
- **`useLoadSignals`** (zustand) is fed by the shared subscriptions. It holds:
  - round progress per ref key. It is monotonic per request; late events of a finished request are ignored, while a new `queued` starts a new request.
  - jobs per kind+key. A job's clock restarts when it leaves the queue, so "Built in N s" excludes the wait.
  - map-scene ensure states per world.
  - the renderer map load (`begin`, `progress`, `fail`, `end(ghost)`).
- **`ipcErrorMessage`** strips Electron's `Error invoking remote method '…': Error:` prefix. The screen shows main's message instead.

### Stage model (`features/loading/stages.ts`, pure)

`computeStages(input)` → stages `{state pending|running|done|failed|skipped, progress, detail, note, error, weight, gate, background}`, a weighted
`overall`, `ready`, `fatal` and `degraded`, and a phase line.

- **Weights.**
  - Replay data 6. Map scene 45 when it builds, collapsing to 3 when it comes from the cache. Map 40. Operators 6, or 20 when models are being extracted. Equipment 4, or 15 while gadget or attachment models are extracted ([unit 93](93-equipment-prefetch.md)). Renderer 2.
  - Cached stages collapse their weight **only once done**, so the bar jumps forward, never back.
  - `overall` stays below 99.5 % until ready. The session keeps it monotonic with a running max.
- **Phase shares inside a stage** (calibrated on Outback, see the findings; the build shares were re-derived by unit 96):
  - build: placements .15 · meshes .08 · materials .02 · textures .44 · pack .12 (+ .01 silent writes) · lighting .09 · emissive-bake .08 · validate .01 (unit 96, from 7 cold builds; `docs/units/96-loading-eta.md`). A forge index pass first takes 30 % of the stage.
  - map: textures .83 · merge .13 · compile .04.
- **Readable details and notes.** Details: "Decoding player movement", "Building map scene: textures 844 / 1533", "Queued behind menu art (72%)", "Textures 759 / 1385", "Building geometry 218 / 700", "Compiling shaders". Notes: "From asset cache", "Built in 13 s", "Already in memory", "From round cache", "Parsed (9.1 MB)", "From memory cache" (the renderer already had the round, unit 96), "Already loaded" (same map).
- **Failure handling.**
  - **Fatal:** the replay cannot be read. The loading screen stays with the message, **Retry** and **Back to library**.
  - **Degraded:** the map build or map load failed, or no scene exists. The loading screen ends on the ghost map with the reason ("Ghost map — …"). If the build or load _failed_, a panel offers "Watch without map" plus Back, and continues by itself after 10 s.
  - **Degraded equipment** (unit 93): the extraction of the round's own gadget or attachment models failed. The panel says "Equipment unavailable" with the reason and offers "Watch with stand-ins" (proxy shapes for the missing models), and continues by itself after 10 s.
  - **Sound** never blocks on a bank build. Before ready it shows in the list. After ready a small chip ("Sound: extracting sound bank 491 / 654") stays until it finishes. The warm window ("Decoding sounds 12 / 40", unit 95) is the one part that gates, capped by the audio system.

### Session (`features/loading/session.ts`)

- **Lifecycle.**
  - `beginLoading(key)`, `feedLoading(key, {loaded, error, worldId, heroes, round})` and `endLoading` drive a zustand session. It recomputes on every signal and on a 100 ms tick while something is pending.
  - "Attached" means the engine's `ctx.round` is the round fed for this key. Only then do the map, operator and sound readiness flags count for it.
  - **Once complete, always complete.** After the screen has gone (ready, not held), the session never becomes active again for that round. A later map reload cannot bring the loading screen back over a round being watched, whether it comes from a texture-quality change, a restored GL context or a test hook such as `engine.loadStress`. Gate stages are frozen; background stages keep updating the chip. The full e2e suite caught this: the 24-engine stress test measured its fps under a re-raised overlay.
- **Frame monitor.** A `requestAnimationFrame` loop runs while a session is pending and feeds the Renderer gate (`LONG_FRAME_MS` 250, `SETTLE_MS` 500, `SETTLE_CAP_MS` 8000). The stage note records what happened: "Smooth after 4.2 s", or "Still busy after 8.0 s, continuing".
- **Lighting and warm-ups (unit 94).** Before the frame pacing, the Renderer gate waits for the map lighting ("Loading map lighting"), asks the engine for a scene sweep, and waits for every registered warm-up and gated program ("Compiling shaders (12 left)", with a determinate bar). A lighting failure continues with the default sun and sky and says so in the stage note. See [unit 94](94-scene-gate.md).
- **`__r6test.call('loading')`** returns `{key, active, ready, overall, phaseText, fatal, degraded, elapsedMs, startedAt, readyAt, stages[{id, state, progress, detail, note, error, elapsedMs}], log}`. `startedAt` and `readyAt` are on the performance.now() clock.
  - `log` is the overall-progress history. Bursts of counter updates fold to one sample per 250 ms.
  - The existing readiness features (`map`, `playback`, `characters`, `audio`) keep their meaning.

### Overlay (`features/loading/LoadingOverlay.tsx`, `LoadingBackground.tsx`, `info.ts`)

- **Layout.**
  - Full screen and opaque. It covers the viewport, HUD, control bar and minimap while the engine loads underneath.
  - The backdrop is the map's aerial art (`MapArt` / `resolveMapArt`; the blueprint glyph until the art exists). It drifts slowly (40 s ease-out), with gradients and a vignette.
  - Top bar: "Match replay", the date chip, the mode, and **Esc Back**.
  - Bottom left: "Round 2 of 4", the map name at 96 px, team names (`teamLabel`), sides and the score before the round.
  - Right: the stage list, each row with an icon, %, elapsed time, detail or note, and a mini bar. Bottom: the phase line, a big %, and the determinate bar (`role=progressbar`).
- **Ready.** The overlay fades out over 350 ms (instantly with `ui.reducedMotion`) and stops taking pointer events at once. It is up from the very first frame, before the session exists.
- **Playback hold.** Playback is loaded paused under the overlay. It starts when the overlay goes, if it was meant to play (auto-advance, or play carried over). A user toggle cancels the hold.
- **Round switches** (U menu, auto-advance, OS open, `app:openReplay`) show the overlay again.
  - On a same-map switch the old round stays loaded (paused) underneath, so the map does not reload. Map scene and map show "Already loaded" and the overlay goes as soon as the new round arrives.
  - `PlayerView` no longer remounts per round. Retry remounts it (`key={attempt}`) after invalidating the round's cache entry.
- **`data-ready` on `player-screen`** now also requires the loading screen to be gone. Only `real-shots.spec.ts` reads it, so that tool's timed shots never capture the overlay; its `load-NN.png` now show the loading screen.
- **A failed file ref** shows the file name as the round line and "Not loaded" as the heading, instead of "Loading".

## Findings and numbers

**Parse** (`parseProgress.test.ts`, R6_REAL, in-process): the progress parse returns the same `RoundData` as `parseRound` (timings aside) on 4 corpus rounds (8.6–9.7 MB), with 11 steps reported in order. Speed is the same: 430–624 ms against parseRound's 413–467 ms after the first (JIT warm-up) round, and 940 ms against 803 ms on that first round. On the cold e2e run the player's own parse of the 5.7 MB Outback round took 0.24 s in the worker ("Parsed (5.7 MB)").

**Warm open of the Outback round** (`%TEMP%\r6-e2e\32\real-warm`, seed-cache copy, 1600×900): ready in **11.6 s** on the calibration run without the Renderer gate (42 log samples, monotonic). The final run took **21.4 s**: the map took 15.8 s this time (machine load varies between runs), then the Renderer gate held 4.2 s through a 3.1 s stall. No long frame followed the overlay.

| Stage       | Time         | Note                                                                                                          |
| ----------- | ------------ | ------------------------------------------------------------------------------------------------------------- |
| Replay data | 0.18 s       | the launch prefetch had already parsed the round ("Already in memory")                                        |
| Map scene   | 0.75 s       | "From asset cache"                                                                                            |
| Map         | 0.9 → 11.6 s | 0 % "Fetching map scene" for 1.3 s; textures to 9.6 s; geometry (700 chunks) to 11.3 s; shader compile 0.36 s |
| Operators   | 3.4 s        | in parallel with the map                                                                                      |

- `engine.map` stats: `loadMs` 9518; phases fetchBuffers 5399, textures 2263 and merge 1661 ms (fetch and textures overlap).
- The largest gap between overall % and elapsed time is −16 % at 5.4 s: textures complete slowly while the buffers download.

**Cold open** (`%TEMP%\r6-e2e\32\real-cold`, cache with only the seed `index` folder; UI, characters and sound extract too): ready in **43.1 s** on the calibration run, 176 log samples, monotonic. The final run took **49.9 s**: the build took 16 s, the map 12.1 s, and the Renderer gate 4.4 s through 2.3 s and 1.4 s stalls.

| Stage                 | Time           | Note                                                                                                                    |
| --------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Wait in the job queue | 0.9 → 18.0 s   | behind menu art, then operator models. The bar holds at 12.4 %; the phase line updates ("Queued behind menu art (72%)") |
| Map scene build       | 18.0 → 33.4 s  | "Built in 15 s"                                                                                                         |
| Map                   | 33.4 → 43.1 s  | 9.65 s                                                                                                                  |
| Operators             | done at 12.1 s | extracted while the build waited                                                                                        |
| Sound                 | ~50 s          | still extracting at ready (285 / 654). Background only: shown in the list, then as a chip over the HUD                  |

**Calibration** (stage phase shares from the cold build and both map loads):

- Build, 15.2 s: placements 2.1 s (14 %) · meshes 1.0 s (6 %) · materials 0.1 s · textures 10.1 s (66 %) · pack 1.6 s (10.5 %) · validate 0.25 s (1.6 %).
- Map: textures (including the buffer fetch) 82–83 % · merge 13 % · compile 4 %. This held on both the cold (9.65 s) and warm (10.7 s) loads.
- The constants (`BUILD_PHASES`, `MAP_PHASES`) were set to these shares. Unit 96 re-derived `BUILD_PHASES` from 7 cold builds of the current builder, which added `lighting` and `emissive-bake`. Stage weights follow the same timings: build 45 against map 40, and replay data and operators 6 each, since they are short or run in parallel.

**Same-map switch** (real, U menu → round 3, `switch.json`, `switch-NN.png`): ready in **7.7 s**. Map scene and map show "Already loaded" (no map reload; before this unit a switch reloaded the map). The round arrived in 0.13 s.

| Step           | Time        | Note                                                                                                                                            |
| -------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Renderer stall | 3.7 s       | right after the round is attached. The bar holds at 6 % on "Preparing the scene"; the profile puts it in the tactical minimap's program linking |
| Operators      | 6.7 s total | GLB loads of the new round's models                                                                                                             |
| Renderer gate  | 0.9 s       |                                                                                                                                                 |

No long frame followed the overlay.

## e2e evidence

- **Mock** (`apps/desktop/e2e/32-loading.spec.ts`; screenshots in `apps/desktop/e2e/artifacts/32-loading/`):
  - `01-mid-load` (parse running, R6_MOCK_PARSE_MS=4000)
  - `02-ready` (overlay gone, playback started after the hold)
  - `03-switch-mid-load` and `04-switch-ready` (U menu round 2, map "Already loaded", map done < 2 s after the round)
  - `05-parse-error` (`mock://error/R01.rec` stays on the loading screen with Retry and Back)
  - `06-back-to-library`
  - Hook states: `%TEMP%\r6-e2e\32\mock-first-open.json` and `mock-switch.json`.
  - Asserted: no `MaxListenersExceededWarning`, no console errors.
- **Real warm:** `%TEMP%\r6-e2e\32\real-warm\load-NN.png` (one per second), `ready.png`, `states.json` (hook state per shot, final log, `engine.map` stats) and `console.txt`. Switch: `switch-NN.png`, `switch-ready.png`, `switch.json`.
- **Real cold:** `%TEMP%\r6-e2e\32\real-cold\…` (same files).
- **States and profile:** every real run's `states.json` holds `longFrames` (frames over 150 ms, relative to the session start). `%TEMP%\r6-e2e\32\real-profile\switch.cpuprofile` is the renderer CPU profile of a same-map switch (`R6_LOAD_PROFILE=1`).

- **Full mock e2e suite** (head before the commit): 35 passed, 14 skipped, 1 failed.
  - The failure is `24-engine` "stress scene … holds 60 fps" (fpsAvg 47.9 < 58). It fails on the phase4 base too, so it is not caused by this unit.
  - Its screenshots show the loading screen gone. An earlier failure, where the overlay re-raised during `engine.loadStress`, is what the completed-session latch fixes.
  - A/B on this machine while other units' e2e runs were active: alternating runs of the phase4 base and this branch, built once each. Logs and evidence are in `%TEMP%\r6-e2e\32\stress-{mine,phase4}-{1,2}.{log,json}`. Every run failed the 58 fps threshold. Draw calls were the same for both builds (1201–1205 / 1260 / 868).

    | run | build   | CPU % | aerial orbit fpsAvg | street fpsAvg | inside fpsAvg |
    | --- | ------- | ----- | ------------------- | ------------- | ------------- |
    | 1   | unit 32 | 24    | 40.2                | 51.6          | 79.4          |
    | 1   | phase4  | 37    | 40.5                | 35.9          | 62.3          |
    | 2   | unit 32 | 52    | 32.5                | 31.8          | 64.6          |
    | 2   | phase4  | 32    | 29.0                | 40.3          | 62.2          |

How to run (the real runs use their own cache copies):

```
bun run --cwd apps/desktop e2e 32-loading.spec.ts
set R6_REAL=1
set R6_LOAD_ROUND=<…\Match-2026-11-26_20-04-49-3440-R02.rec>
set R6_LOAD_CACHE=%TEMP%\r6-e2e\32\assets-warm      (or a folder holding only the seed `index`)
set R6_LOAD_OUT=%TEMP%\r6-e2e\32\real-warm
set R6_LOAD_SWITCH=1
bun run --cwd apps/desktop e2e 32-loading.spec.ts -g "real round"
```

Unit tests:

- `features/loading/{stages,session,LoadingOverlay}.test.*` (stage model, session, overlay, loadInfo)
- `data/{events,loading}.test.*`
- `main/library/roundProgress.test.ts` (cache / service progress, join replay, disk hit, errors, mock)
- `main/workers/parseProgress.test.ts` (plan, invalid file, R6_REAL equivalence with `parseRound`)

## Contract changes (additive)

- `packages/shared/src/contracts/library.ts`: new `RoundLoadProgress { ref, phase, step?, progress, source?, bytes?, message? }`.
- `packages/shared/src/contracts/ipc.ts`: new event `IpcEventMap['library:roundProgress']: RoundLoadProgress`.

## Integration needs

- **rec-parser (preferred long-term):** a `ParseOptions.onProgress(step)` in `parseRound`. The worker would then not need to rebuild `parseRound`'s steps. The equivalence test guards today's composition. The pieces used are `readContainer`, `PacketStream`, `DECODER_ORDER`, `DEFAULT_DECODERS`, `parseRoundFromStream` and `zstdBackend`. If `parseRound` gains a step, the composition must follow; the test catches it on real data.
- **mapSystem.ts (unit 35 also edits it):** my five lines are `mapLoadProgress.begin / progress (onProgress + compile) / fail / end(ghost)` around the existing load. On a merge conflict, keep them around whatever load code results.
- **Tactical minimap and characters (shader warm-up):** the minimap's render-target pass and new operator materials link WebGL programs synchronously on first use.
  - Measured: 4.1 s of a 5.4 s stall on a same-map round switch (`%TEMP%\r6-e2e\32\real-profile\switch.cpuprofile`), and 3.2 s right after the map appears on first open.
  - Precompiling with `renderer.compileAsync` (KHR_parallel_shader_compile) for the minimap's clip-plane variants and for new operator models would let the loading screen animate through it. The map system already does this for the main camera.
  - Until then, the loading screen's Renderer gate holds the overlay through the stall instead of fading into a frozen frame.
- **Characters and audio systems:** they could report into `data/loading` (like `mapLoadProgress`) instead of the loading screen reading their readiness flags through `window.__r6test.isReady` (always installed). Done for the characters by [unit 92](92-operator-readiness.md): a report the session reads (`characters/readiness.ts`), with files loaded / total and the animation library.
- **Asset job runner (main/assets, not mine):** on a cold first run, the open round's map scene waits behind the menu-art (`ui`) and operator jobs. In the cold run the bar sat at 19 % for ~15 s ("Queued behind menu art (72%)"). Starting the open round's `mapScene` (and `characters`) first would cut the cold first open by that much.
- **Conventions for other units' e2e:** `R6_MOCK_PARSE_MS` (mock round load time, mock mode only) and `mock://error/<anything>.rec` (a replay that fails to parse in mock mode).
- **`main/library` + `main/workers` are shared with unit 36.** My changes: `parse.worker.ts` (one line), `index.ts` (deps), and `roundCache.ts` / `service.ts` (progress plumbing, no behaviour change without listeners).

## Dependencies needed

None.

## Known gaps

- **Operator models:** ~~GLB load progress is indeterminate~~. [Unit 92](92-operator-readiness.md) made it determinate (files loaded / total, then the animation library), removed the 12 s forced ready, and fixed a race in which the stage latched done from the previous round's readiness flag on a first open. Failed models end the stage failed-soft with their names.
- **Mock mode** always serves a cached map scene, so the build stage shows only in real runs. It is covered by the stage-model unit tests and the real cold run.
- **Readiness for map, operators and sound** comes through the test API's readiness flags. They are always installed, and their meaning is unchanged.
- **Map load (warm):** the first ~2.4 s after the map load starts has no counter (buffers download before the first texture completes). The stage says "Fetching map scene" at 0 % for that time. _Fixed by [unit 98](98-map-load.md): the map stage counts the bytes of the geometry buffers and textures from the first chunk ("Map data 40 / 940 MB")._
- **No ETA.** Fixed by unit 96: "about N s left" overall and per stage, from this load's rates and earlier loads' timings.
- **Warm-ups outside the gate (fixed by unit 94).** The viewmodel, decal and gadget warm-ups, the map lighting and the map's clipped programs used to finish after the overlay had gone. The Renderer gate now waits for them ([unit 94](94-scene-gate.md)), so a same-map round switch also waits for the new round's viewmodel and decal warm-ups (the 3 s budget of this spec's switch check failed on the loaded unit-94 machine with and without it). Equipment model loads (unit 93) and the Renderer stage's weight (2) are not part of that change.
- **Renderer stalls freeze the overlay too.** Unit 96 made every moving part of the screen a compositor animation (bar fills are scaled, a light sweep crosses the bars, spinners rotate), so the screen keeps moving while the main thread is blocked. The numbers still cannot change during a stall; the fix for the stall itself is asynchronous program compilation (Integration needs).
- **Round note without a source.** Fixed by unit 96: a round the renderer already had reads "From memory cache"; a reply whose events carry no source reads "Received from the library"; main's own prefetch of the launch round, requested again after the player's request finished, no longer hides where the round came from.
