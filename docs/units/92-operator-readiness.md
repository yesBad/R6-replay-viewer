# Unit 92: operator readiness, no forced ready

Branch `batch/92-operator-readiness`. Files: `features/characters/{readiness,roundLoad}.ts` (new), `characters/index.ts`
(`setRound` only), `characters/{assets,anim,animLoco}.ts`, `features/loading/{stages,session}.ts` (operators stage and
its input), `LoadingOverlay.tsx` (degraded panel text), `main/assets/{anim,index,service,executors,mock}.ts`, the
additive contract `assets:ensureAnimLibrary`.

Before this unit the loading screen could reveal a round whose operators were capsules or proxies, or walking
procedurally:

- **Forced ready.** `characters/index.ts` marked `characters` ready after 12 s (`ASSET_READY_TIMEOUT_MS`) whether the
  GLBs were in or not. Models that failed to load stayed proxies silently (one `console.warn`).
- **Stale flag.** On a first open the operators stage never gated at all. Systems that react to the round before the
  characters system (the map system's `mapLoadProgress.begin`) update the load signals synchronously, so the session
  recomputed while the readiness flag still held the previous value (`true`, from the engine's empty round) and latched
  the stage done. Master's real spec-32 shots of Chalet R04 show **Operators ✓ "9 operators", 0.0 s** while the map is
  at 2 %.
- **Animation library.** Clip locomotion fetched the library only after the characters had loaded, then retried every
  20 s (3 tries). On a cold load the round could play its procedural walk for 20 s or more.
- **Progress.** The stage was indeterminate ("Loading 9 operator models") once extraction ended.

## What changed

### Readiness (`characters/readiness.ts`, `characters/roundLoad.ts`)

`setRound` hands the round to `loadRound`, which waits for:

1. **`assets:ensureCharacters`**: the main process extracts what is missing. The stage shows the job's own progress.
2. **Every manifest and every GLB file it lists**: body, head, `body_lods`, `head_lods`, first-person arms and each
   weapon. `loadRoundCharacters` reports each one to a `CharacterLoadTracker` (`ensured`, `manifest`, `file`, `failed`).
3. **The animation library.** Once the characters are ensured, the renderer calls the new
   **`assets:ensureAnimLibrary`**. Main resolves it when `AnimLibraryService.ensure()` finishes, joining the build that
   `ensureCharacters` already started. Then it reads the library (`AnimLibraryStore.refresh`).
   - A real round needs a complete library: locomotion, deaths and first-person clips (`locoLibraryComplete`, shared
     with unit 49's poll). A mock round accepts any library.
   - Main now says why it has none: `cannot extract (…)`, `forge index not built yet`, `build failed: …`. When it
     cannot extract but a library of the current builder version is in the cache, it serves that one (a cache without
     the game install).
   - Nothing is fetched when main has no library, so no console 404.

`characters` becomes ready when all three are finished. A file or operator that failed counts as finished, but the
load then ends **failed-soft**.

- **Failure entries** are one per file (`THERMITE body`) or per operator (`ASH (not extracted)`,
  `SLEDGE (manifest 404)`).
- **The message** lists the first three: "2 operator models failed: THERMITE body, ASH (not extracted)", "Animation
  library unavailable (cannot extract (game not found))", or both, joined by "; ".
- **Failures are remembered per hero** for the build (`CharacterSystem.failed`), and so is a library main has none of
  (`animMissing`). A later round with the same operator does not hold the overlay for them again: its stage ends done,
  with them as its note ("1 operator model failed: THERMITE body (as in an earlier round)"). Only this round's own
  failures, a newly unavailable library or a cap fail it. An evicted hero loses its entries and is loaded again.
- **Results of another build are dropped.** A load that finishes after a round of another build replaced the caches
  releases its characters instead of adding them to the new build's.

**Safety caps.** They end the wait failed-soft, never while the load is visibly moving. Whatever arrives later still
replaces the stand-ins.

| Cap             | Value  | Reason shown                                       |
| --------------- | ------ | -------------------------------------------------- |
| `ENSURE_CAP_MS` | 15 min | "Operator models still extracting after 15 min"    |
| `STALL_MS`      | 60 s   | "Operator models stalled: nothing loaded for 60 s" |
| `MODELS_CAP_MS` | 10 min | "Operator models still loading after 10 min"       |

- `ENSURE_CAP_MS` covers the main process's work. Its job reports progress meanwhile.
- `STALL_MS` starts once the main process has answered, and restarts with every manifest or file, until every
  operator has finished. The library build reports no progress, so only `MODELS_CAP_MS` bounds it.
- `MODELS_CAP_MS` is the whole time after the main process answered, the library build included.

The first cold run used a fixed 90 s cap and showed why it was the wrong shape (see the cold-run measurements below).

`LocoLibraryPoll` (unit 49) stays as the fallback. It does not fetch while the round load waits (`waitFor`). When the
wait ends without the library (main has none, or a cap ended the load first), its bounded retries (3, 20 s apart) start
over, so a library that appears later is still picked up.

### Loading screen (`loading/stages.ts`, `session.ts`, `LoadingOverlay.tsx`)

- **Determinate and monotonic.** With an extraction job, the job takes `CHARACTERS_EXTRACT_SHARE` (0.6) of the stage;
  the files and the library take the rest.
- **Progress inside the renderer's share.** Each operator counts 0 until its manifest arrives. It then counts
  0.1 + 0.9 × its files done / its files, and a failed operator counts 1. The operators' mean takes 90 %, the library
  10 %.
- **Details:**
  - "Checking operator models"
  - "Operator models queued"
  - "Extracting operator models 3 / 9"
  - "Loading operator models 34 / 63"
  - "Loading animation library"
- **Round-matched report.** The session reads the characters system's report and uses it only when it is for the
  session's round. The report carries a `roundToken` (a number per round object, from a `WeakMap`), so the module store
  does not keep a replaced round alive. With a report available, `charactersReady` also needs this round's report to be
  finished, which closes the stale-flag race.
- **Failed-soft UX.** The stage ends `failed` with the message. The round is `ready` and `degraded`, as with a failed
  map. The panel says **Operators incomplete** with the reason. **Watch anyway** continues, and it continues by itself
  after 10 s (`DEGRADED_CONTINUE_MS`). **Back to library** leaves.
- **Known gaps of earlier rounds** are the done stage's note instead of a second 10 s hold.
- **Test hook.** `__r6test.call('characters.load')` returns the report: `round` (its token), `state`, `phase`,
  `files`, `progress`, `anim`, `failures`, `error`.

### Mock e2e conventions (main, R6_MOCK only)

- `R6_MOCK_CHARACTERS_MS=<ms>`: the mock `ensureCharacters` first runs a mock `characters` job that long, through the
  job runner, so its progress events match a real extraction (`mockExecutor({ jobMs })`).
- `R6_MOCK_CHARACTER_FAIL=<n>`: the first n heroes (sorted) get a manifest listing a `body.glb` whose bytes are not a GLB.
  The renderer's load of it fails like a damaged cache file. The mock round has one operator model (THERMITE).

## Measurements

Chalet `Match-2026-11-25_20-06-26-22976` R04: 9 operators, 63 GLB files. Measured with spec 92's real test, which checks
every animation frame that the overlay is not gone while `characters` is not ready or the report is still loading.
Up to 16 workers shared the VM (76 vCPU, one Quadro P2200), so absolute times are inflated: the renderer gate reported
"Still busy after 31–132 s".

**Warm** (`.cache\assets`; `%TEMP%\r6-e2e\92\real-warm\real.json`):

| Step (from the session start)  | Time                                                           |
| ------------------------------ | -------------------------------------------------------------- |
| ensure answered                | 2.8 → 3.4 s                                                    |
| manifests in (63 files listed) | 5.0 s                                                          |
| GLB files 0 → 63               | 5.0 → 23.2 s                                                   |
| animation library in           | 24.3 s ("Loading animation library" 1.2 s after the last file) |
| operators ready                | 24.3 s (stage 23.3 s)                                          |
| map done / overlay gone        | ~100 s / 132 s                                                 |

- Checked on 2,646 frames: none revealed early.
- After the reveal: `animLoco` 3, so clip locomotion was live. 9 characters loaded, tier 2.

**Cold** (a `%TEMP%` cache holding only the seed `index`; `real-cold2\real.json`):

| Step                   | Time                                                       |
| ---------------------- | ---------------------------------------------------------- |
| operator models queued | 5.8 → 71.8 s, behind the map scene build ("Built in 65 s") |
| extraction             | 71.8 → 164.7 s                                             |
| GLB files 0 → 63       | 165.0 → 169.9 s                                            |
| animation library in   | ≤ 170.0 s                                                  |
| operators ready        | 170 s                                                      |
| overlay gone           | 330 s (map done ~197 s, then the renderer gate)            |

- Checked on 726 frames: none revealed early.
- The stage's progress was monotonic over its 247 samples (one per poll, about every 1.3 s under load).
- After the reveal: `animLoco` 3.

**First cold run, with the fixed 90 s cap** (`real-cold\real.json`):

- The models waited 270 s for extraction (154 s queued behind the map build).
- The GLB loads then crawled: 9 of 63 files in the next ~190 s, while the map load, the renderer gate and the sound
  extraction competed on the loaded machine.
- The fixed cap fired with "Operator models still loading after 2 min". The duration was misrounded (it was 90 s),
  which is fixed now.
- The stage failed soft visibly, as designed, but the load was still progressing. This is why the cap became the
  progress-aware `STALL_MS`.

**Mock** (`%TEMP%\r6-e2e\92\mock-slow.json`, `R6_MOCK_CHARACTERS_MS=6000`):

- Operators "queued" at 1.1 s, "Extracting operator models 0 / 2" from 1.2 s, "Loading animation library" at 7.1 s,
  ready at 7.2 s (stage 6.9 s). Checked on 294 frames: none revealed early.
- `R6_MOCK_CHARACTER_FAIL=1`: degraded on the operators stage, "1 operator model failed: THERMITE body", after 1.4 s.

## Tests

- **Unit:**
  - `characters/readiness.test.ts`: progress, failures, caps and messages; an earlier round's failures and library
    are a note; round tokens.
  - `characters/roundLoad.test.ts`: the library is asked for only after the ensure; no fetch without a library;
    out-of-date and mock libraries; the ensure, stall and total caps; a capped load ends the library wait; a library
    build longer than the stall time is no stall; a superseded load stops reporting.
  - `characters/animLoco.test.ts`: `waitFor`, and the bounded retries after a wait without the library.
  - `loading/stages.test.ts`: determinate and monotonic through extraction → files → library; failed-soft → degraded;
    a known gap is a note.
  - `loading/session.test.ts`: the previous round's flag never finishes the stage.
  - `main/assets/anim.test.ts`: reasons, and a cached library without an install.
- **e2e mock:**
  - `92-operator-readiness.spec.ts`: 2 tests, pass. The stage is sampled in the page on a 100 ms timer and after every
    characters job event. The timer alone missed the extraction on a loaded machine: Chromium throttles an occluded
    window's timers (one run had a 14 s gap while job events kept arriving). Main's throttled job events can also
    arrive after `ensureCharacters` answered; the stage has then moved on and does not go back.
  - `45-animations` mock test: pass.
  - Before the review fixes, `32-loading` (2 mock tests) and `26-characters` (2 tests) passed as well.
  - After them the machine was saturated (60–80 Electron processes from parallel workers, CPU 85–100 %). Under that
    load, spec 32's round-switch bound (< 3 s after the round arrived) failed at 4–13 s and `26-characters` test 2 failed
    its 500 ms 3P check. On a master build run back to back, spec 26 failed both tests (`waitForFeature` timeouts) and
    spec 32 failed on a `page.screenshot` timeout. Spec 32 test 2 passes. A mock round switch finishes the operators
    stage at attach (no missing heroes, library in), so the switch time is the scene gate waiting for smooth frames.
- **e2e real:** spec 92's real test, warm and cold (the second cold run), passes.
  - Spec 32's real test cannot finish on this machine right now. Its `page.screenshot` times out after 30 s at the first
    or third shot, on this branch and on a master build alike, with about 60 Electron processes from parallel workers
    on the shared GPU.

```
bun run --cwd apps/desktop e2e 92-operator-readiness.spec.ts
set R6_REAL=1
set R6_92_ROUND=<…\Match-2026-11-25_20-06-26-22976-R04.rec>
set R6_92_CACHE=<asset cache dir>        (a %TEMP% folder holding only the seed `index` for a cold run)
set R6_92_OUT=%TEMP%\r6-e2e\92\real-warm
bun run --cwd apps/desktop e2e 92-operator-readiness.spec.ts -g "real round"
```

## Switches and defaults

None. Readiness does not change the image, so there is no `engine.experiment` switch.

## Known gaps

- **No bytes.** Progress counts files, not bytes. GLTFLoader's byte progress would need a streamed fetch per file, and
  the shared GLB cache hands one promise to several loaders.
- **Library build has no progress.** Main's library build is not a job with progress events, so the stage shows
  "Loading animation library" without a fraction. It is about 1 s from a fresh index.
- **Queued behind the map build.** On a cold load the operator models wait behind the map scene build (priority
  `mapScene` 4 > `characters` 3). The stage says "Operator models queued" meanwhile.
- **Failed loads are not retried in the build.** A hero whose models failed keeps its failure entries, and the stand-in
  is shown again on later rounds (with the note, without a hold), until the build changes or the hero is evicted.
  Fixed in [unit 145](145-load-robustness.md): retried by a later round after 90 s, then 5 min, then no more.
- **Library for older builds.** `assets:ensureAnimLibrary` waits for the live install's library, the one the renderer
  reads (`animLibraryUrl()`). A round of another build still triggers that build's library through `ensureCharacters`,
  but the renderer does not read it. Fixed in [unit 145](145-load-robustness.md).
