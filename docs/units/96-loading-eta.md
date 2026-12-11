# Unit 96: loading bar accuracy, time left, alive during stalls

Branch `batch/96-loading-eta`. Files: `features/loading/{stages,session,eta,history,LoadingOverlay}.ts(x)` and
their tests, `packages/shared/src/contracts/mapscene.ts` (one constant, additive),
`packages/forge/src/mapscene/phases.test.ts` (test only; forge output unchanged), `e2e/96-loading-eta.spec.ts`,
and the real-data part of `e2e/32-loading.spec.ts`.

The loading screen of unit 32 showed real progress, but it had four problems:

- The map scene stage dropped back during phases it had no share for.
- Single-step phases left the bar still for seconds.
- It never said how long the load would take.
- It froze whenever the renderer's main thread was blocked.

## What changed

### Build phases: complete, guarded, re-measured

- **The bug.** The forge map scene build reports `lighting` (`forge/src/lighting/hook.ts`) and `emissive-bake`
  (`mapscene/builder.ts`). Neither was in `BUILD_PHASES`, so `phaseFraction` returned undefined and the build
  stage fell back to the index share plus 0 during those phases. The stage bar dropped, and the overall bar
  stalled because it never goes back.
- **The guard.** `MAP_SCENE_BUILD_PHASES` in `@r6/shared` (contracts/mapscene.ts, additive) lists the phases in
  build order. Two tests enforce it:
  - `packages/forge/src/mapscene/phases.test.ts` reads every forge source that is handed the build's hooks
    (`BuildHooks`), plus the job wrapper `mapscene/index.ts`. It collects the phase literals at the `progress(`
    calls and checks that each reported phase is listed, each listed phase is reported, and the builder reports
    them in the listed order.
  - `stages.test.ts` checks that `BUILD_PHASES` has exactly those phases, in order, with shares that sum to 1.
  - `BUILD_PHASES` is typed with `MapSceneBuildPhase`, so a misspelled name fails the typecheck.
- **Fallback.** A phase that still has no share (for example, a newer forge than the renderer) now holds the
  stage at the progress it last showed instead of dropping it (`StageInput.previous`).
- **Shares** come from the per-phase timings (`report.timingsMs`) of 7 cold builds with the current builder
  (`cache.json` of each map scene in the warm cache, build version 10; 27-56 s each).
  - Time spent between two reports is counted with the phase before it: `pack`'s tail covers breakables and the
    file writes.
  - `emissive-bake` varies most: 0.45-17.6 s, median 3.7 % of the build. The share it gets lies between the
    median and the pooled 11 %.

  | phase         | share | what reports                 | measured (median of 7)      |
  | ------------- | ----- | ---------------------------- | --------------------------- |
  | placements    | .15   | one step (0 / 1, then 1 / 1) | 14.6 %                      |
  | meshes        | .08   | counts                       | 8.3 %                       |
  | materials     | .02   | counts                       | 0.7 %                       |
  | textures      | .44   | counts                       | 44.0 %                      |
  | pack          | .12   | counts                       | 11.2 %                      |
  | (pack's tail) | .01   | nothing: breakables, writes  | 1.2 %                       |
  | lighting      | .09   | one step                     | ~9 %                        |
  | emissive-bake | .08   | one step                     | 3.7 % (pooled 11 %)         |
  | validate      | .01   | one step (job wrapper)       | not timed (unit 32: 0.25 s) |

- **Queued build.** A map scene job queued behind a queued forge index now shows 0, not the index's 30 % share:
  the index runs first, from 0. A build queued after the index finished keeps the 30 % share. Before this, a
  build queued after the index went back to 0.

### Bars that never stop and never go back

- **Ceilings.** A step that reports nothing until it ends sets `Stage.ceiling`: where the stage will be when the
  step ends. This covers a single-step phase (`placements`, `lighting`, `emissive-bake`, `validate`, the map's
  `compile`) and the silent tail after a phase. `phaseSpan()` computes both values. The session eases the shown
  progress toward the ceiling over the step's expected time and never gets more than `CREEP_MAX` (90 %) of the
  way there. The real report then moves the bar the rest of the way.
- **Monotonic stages.** While a stage runs, its shown progress never drops below what it showed before.
  `overall` was already monotonic.
- **Indeterminate stages.** The renderer gate (frame pacing) and the operators' GLB loads have no measurable
  progress. Their stage rows stay indeterminate (spinner, animated bar), but the overall bar eases through
  their share over their expected time (`indeterminateShare`, at most 90 %).
  - Not the map scene stage: its "Checking map cache" turns into a build with real progress starting from 0.

### Time left (`eta.ts`, `history.ts`)

- **Per stage.** Remaining time = `(1 - p) / rate`. The rate is measured from the first time the stage's real
  progress moved, so time spent waiting in a queue does not count. It is blended with
  `expected × (1 - p)`, moving toward the rate as more progress is seen (full weight after 20 % of the stage
  and 1.5 s).
- **Expected duration.**
  - It comes from the history for this map and this kind of work, else from any map, else from a built-in prior.
  - The kind of work is one of: `round:parse|memory|disk|cache|mock`, `build:built|cached|loaded`,
    `map:load|loaded`, `characters:extract|load`, `equipment:load|switch` (unit 93), `scene:settle`.
  - A same-map switch's map counts as short and known without a record. Its equipment, which reuses the compiled
    groups, is a 2 s guess (`PRIOR_EQUIPMENT_SWITCH_MS`) until a switch is recorded (`equipment:switch`).
  - Before the round arrives, a round switch inside the match assumes the match's map (the rounds of a match share
    it; the match comes from the last round's data, never from a file path), so the stages after the parse use
    that map's history at once. A stage that then runs differently (a map reload) takes its real kind of work. Added in the integration batch: the
    Equipment stage's guess otherwise kept the time left hidden through a 6 s parse (spec 96).
  - Only a record of the kind of work this load does counts as known. Priors, and any record used while the kind
    of work is still unknown, are guesses. Example: a map seen before is guessed as cached, a new map as a cold
    build (`PRIOR_BUILT_MS` 40 s).
- **Overall.** Replay data, then the longer of (map scene + map) and the other gate stages (operators), then the
  equipment (unit 93), then the renderer gate. Background stages (sound) never count.
- **When it shows.** At least 60 % of the time left comes from measured rates or history (`CONFIDENT_SHARE`).
  The time appears after 0.8 s of confidence and disappears after 2 s without it. A first load ever, or a new
  map, shows no time until the build or map rate is known.
- **Smoothing.**
  - While hidden, the value follows the raw estimate.
  - Once shown, it counts down in real time and eases toward the estimate: τ 1.5 s when the load is ahead,
    5 s when it falls behind.
  - The label rounds to whole seconds below 10 s, 5 s steps below 1 min, then half minutes and minutes.
    It only goes up when the value is 20 % plus one step above it.
  - Unit test: a ±40 % noisy estimate of a 30 s load gives a label that never goes up.
- **Text.** Overall: "about 12 s left", "about 1.5 min left", or "almost done" at 2 s or less. Each running
  stage with at least 3 s left shows "~8 s" next to its %.
- **History.** One moving average per key in `localStorage` (`r6.loading.timings.v1`).
  - The newest load weighs 1 / n, at least 40 %. At most 96 keys; the least recently used go first.
  - It is recorded once per load, when the load is ready. Fatal and degraded loads are not recorded, nor a ghost
    map, nor a map load that began before this load (a same-map switch while that map loads).
  - Every storage access is wrapped. If storage is missing, blocked, full or garbled, the estimate works without
    history.
- **Test hook.** `__r6test.call('loading')` adds `etaSeconds` and `etaText`, plus `etaSeconds` and `ceiling`
  per stage.

### Alive while the main thread is blocked (`LoadingOverlay.tsx`)

- Bar fills are full-width strips scaled with `transform: scaleX()`. Their 300 ms transitions run on the
  compositor.
- A light sweep (`sx-loading-sweep`, 1.6 s, a `translate3d` keyframe animation with `will-change: transform`)
  crosses the overall bar and the running stage bars. It is off under reduced motion, like every other
  animation except spinners.
- Spinners (rotate), the indeterminate bars (transform) and the backdrop drift (scale) were already compositor
  animations.
- Measured in `e2e/96-loading-eta.spec.ts`, while a 2 s busy loop blocked the renderer's main thread
  (`Date.now()` inside the loop brackets the captures):
  - Frames captured from the main process (`webContents.capturePage`) still change.
  - The bright band of the sweep sat at 0, 0.9, 27, 47 and 68 % of the bar's width in five frames 260 ms apart.

### Round notes

- A round the renderer already had reads "From memory cache". This is a round with no request in this session:
  no signal, or only an earlier request's signal.
- A reply whose events carry no source reads "Received from the library".
- On launch, the main process also requests the launch round (its prefetch). That request can start after the
  player's request finished, and it answers from memory. The round signal therefore keeps the earlier finished
  requests (`RoundSignal.earlier`, at most 4). The note uses the first request that finished in this session
  (`deliveredBy`). Without this, a real open read "Received from the library" or "Already in memory" instead of
  "Parsed (9.1 MB)".
- The other notes are unchanged: "Already in memory", "From round cache", "Parsed (9.1 MB)", "Mock round".

## Defaults

| constant                                              | value                  | where              |
| ----------------------------------------------------- | ---------------------- | ------------------ |
| `CREEP_MAX`                                           | 0.9                    | session.ts         |
| minimum easing time of a silent step                  | 400 ms                 | session.ts         |
| `CONFIDENT_SHARE` / `CONFIDENT_FOR_MS` / hide         | 0.6 / 800 ms / 2000 ms | eta.ts             |
| smoothing τ (ahead / behind)                          | 1.5 s / 5 s            | eta.ts             |
| priors: round, build cached, map, operators, renderer | 1, 1, 12, 5, 1.5 s     | eta.ts             |
| prior for a cold build (`PRIOR_BUILT_MS`)             | 40 s                   | eta.ts             |
| history: keys, newest weight                          | 96, ≥ 40 %             | history.ts         |
| sweep                                                 | 1.6 s per pass         | LoadingOverlay.tsx |

## Measurements

**Quiet machine (integration batch, 2026-12-10).** Chalet R04, spec 32 `-g "real round"`, master `2cd8b63`
(no time left, no Equipment stage) against the integration branch. Cold is an empty asset cache (the build reads
the game files); the two cold pairs ran in opposite orders, since the first run of a pair reads the game files
from disk and the second partly from the OS cache:

| run              | master  | integration | time left (integration): shown vs actual                                   |
| ---------------- | ------- | ----------- | -------------------------------------------------------------------------- |
| warm             | 49.4 s  | 49.7 s      | first at 11 s: 30 s vs 39 s; up to 16 s low mid-way; within 2 s at the end |
| cold, run first  | 105.9 s | 196.6 s     | first at 59 s: 300 s vs 138 s; 60 s vs 102 s at 95 s, then up to 180–240 s |
| cold, run second | 113.4 s | 162.4 s     | first at 33 s: 180 s vs 129 s; 60 s vs 106 s at 56 s, then up to 150–180 s |

- **Never backwards.** The bar never went back in any of the six runs.
- **Stalls.** The longest stretch without a visible change was 5.0 s warm and 4.4–6.9 s cold. Every run of
  both builds has one frame of 5.3–6.4 s that ends the map stage.
- **Cold is longer by design.** In the second pair the build (74 s) and the map (done at 97–98 s) take the same
  time on both. The integration then waits 34 s for the operator models (unit 92) and 25 s for the gadget models
  and equipment (unit 93), which master extracted after the reveal.
- **Time left on a cold build** counted down with the build, then rose once the map was done and the operators'
  and equipment's models were extracting, and over-estimated until the last 25 s (see Known gaps).

Real round: Chalet, `Match-2026-11-25_20-06-26-22976` R04, spec 32 `-g "real round"`. The machine was
heavily loaded during every run: about 65 other Electron processes from parallel work shared the CPU and the
P2200. All times are therefore several times longer than on an idle machine. The relative numbers still hold.

| run                             | ready   | time left: shown vs actual                                                                          |
| ------------------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| warm, no history                | 507.9 s | first shown at 130 s: 360 s vs 377 s                                                                |
| warm, with history (second run) | 529 s   | at 24 s: 480 s vs 505 s; behind, it rose once to 600 s, then counted down; at 313 s: 150 s vs 215 s |
| cold build, no history          | 681 s   | at 61 s: 60 s vs 620 s (see Known gaps)                                                             |
| cold build, with history        | 624.8 s | at the start: 660 s vs 605 s                                                                        |

- **Never backwards.** The overall bar never went back in any run (0 backward steps in each log).
- **Stalls.** The longest stretch without a visible change was 175 s (warm) and 211 s (warm, with history). Both
  were main-thread stalls (program linking). The renderer gate alone ran 165.8 s ("Still busy after 165.8 s,
  continuing"). In the warm run, 13 screenshots could not be taken within 10 s.
- **Cold build.** The build stage reported "Built in 18 s" and ran 40.7 s in total, including its queue wait.
- **Mock (spec 96, same loaded machine).**
  - First open: the longest stretch without a visible change was 463 ms, with no long frames inside it.
  - Round switch with history: time left 40 s, then 20 s, never going up. A run on a lighter machine counted
    10 s down to 5 s.
  - 2 s busy loop: the sweep's band sat at 0, 0.9, 27, 47 and 68 % of the bar in five captures.

## Tests

- Unit tests:
  - `stages.test.ts`: phase coverage and order, shares sum to 1, `emissive-bake` and `lighting` move forward,
    an unknown phase holds, ceilings, queued after or behind the index, `overallOf`, round notes.
  - `eta.test.ts`: kinds of work, expected durations, rate blending, overall critical path, confidence,
    smoothing never jumps, labels, recorded timings.
  - `history.test.ts`: moving average, LRU, throwing and garbled storage.
  - `session.test.ts`: easing through a silent build step never goes back, an unknown phase never drops,
    time left from history counts down and is recorded once, a degraded load records nothing.
  - `phases.test.ts` (forge): every reported phase is listed.
- Mock e2e `96-loading-eta.spec.ts`: first open, a round switch with history, and the 2 s busy loop.
  - First open: the overall and stage bars never go back, and the timings are saved. There are at most 2.5 s
    without a visible change, not counting indeterminate stages or long frames (≥ 250 ms; part 3 covers those).
    A stage waiting on a step in flight (below its `ceiling`, such as shader compile on a busy GPU) may wait up
    to 10 s.
  - Round switch with history: the time left shows within 4 s and never goes up.
  - Evidence: `%TEMP%\r6-e2e\96\{first-open,switch,stall}.json`, `stall-bar-N.png`,
    `e2e/artifacts/96-loading-eta/`.
- `data/loading.test.ts`: a new request for a round keeps the finished ones (`earlier`).
- Spec 32 (real) now also writes `maxStillMs` and `eta` (time left shown against the actual time left) to
  `states.json` and `switch.json`.
  - `R6_LOAD_USER_DATA=<dir>` reuses a user-data dir, so a second run has load history.
  - A screenshot the renderer cannot deliver within 10 s is skipped and listed in `skippedShots`, instead of
    failing the run. Under heavy machine load, synchronous program linking blocked the renderer for more than
    the 30 s screenshot timeout, and all three runs failed on that step.

## Known gaps

- **Numbers still freeze during a main-thread stall.** The sweep and spinners move, but %, phase and time left
  cannot update until the stall ends. The cure is asynchronous program compilation (unit 94).
- **Indeterminate stages** (renderer gate, operator model loads) move the overall bar only by their expected
  time. A stall far longer than expected leaves the overall bar near 90 % of that stage's share, with the
  spinner, the indeterminate bar and the stage clock moving.
- **Time left on a first load** is hidden until the build or map rate is known, because there is no history.
  On a cold first open, a queue wait behind menu art or operator models has no rate either.
  - Once the build's rate is known, the stages after it still use their priors (map 12 s, renderer 1.5 s). On
    the loaded machine, the cold run without history showed 60 s left with 620 s to go. The next load had
    history and was within 10 %. A prior scaled by how much slower the measured stages ran than their own
    priors would help.
  - On the quiet machine's cold builds (integration batch) the time left went the other way after the map:
    from 60 s up to 150–240 s while the operator models and the equipment extracted (50–64 s to go), so it
    went up once on a first open. Fixed in [unit 145](145-load-robustness.md) (queued extraction after the build,
    stepped rates, extraction priors scaled by the build's pace).
- **History is per machine and per user-data dir.** It is not shared between installs, and it does not know
  about texture-quality changes, which change map load time.
