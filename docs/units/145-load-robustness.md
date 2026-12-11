# Unit 145: loading for older builds and load robustness

Branch `feat/145-load-robustness`. Files: `features/characters/{roundLoad,anim,heroRetry,index,equipment}.ts`,
`features/loading/{eta,session,stages}.ts`, `features/equipment/warmOrder.ts` (new), `renderer/src/bridge.ts`,
`preload/index.ts`, `main/index.ts`, `main/ipcCancel.ts` (new), `main/assets/{anim,index}.ts`, the additive
contracts `AnimLibraryEnsure.{buildKey,fallback}`, `assets:ensureAnimLibrary` options, `buildAnimLibraryUrl` and
`IpcCancelled`.

This unit closes five gaps left by units 92, 93, 96, 97 and 123:

1. An older build's animation library was built but never read.
2. Operators whose models failed were never loaded again while the build stayed the same.
3. Every cancelled `library:getRound` printed "Error occurred in handler" in main's console.
4. On a cold build the time left rose after the map stage.
5. The equipment warm-up ran in planning order, so its 60 s cap could leave what a round shows first for play.

## 1. The round's build animation library

**Before.** `assets:ensureCharacters` started the round build's library (unit 92), but `assets:ensureAnimLibrary`
waited for the live install's, and the renderer read only `animLibraryUrl()`. A round of an older season played the
live build's clips, melee and death sets.

**Now.**

- **Contract (additive).** `assets:ensureAnimLibrary` takes optional `AssetBuildOptions`. The answer may carry
  `buildKey` (the build whose library is ready) and `fallback` (why the requested build has none).
  `buildAnimLibraryUrl(buildKey, file)` is `buildCacheUrl(buildKey, 'anims/…')`, the same as `animLibraryUrl` for
  the live install.
- **Main** (`ensureRoundAnimLibrary`, `main/assets/anim.ts`). A request for another build joins that build's
  `AnimLibraryService` (the build `ensureCharacters` started). If that build has no library (it can't be
  extracted, the build failed, its index is not ready, or the key is unknown), main serves the live install's
  library and names the reason in `fallback`. It logs this once per build and reason:
  `anims: build <key> library unavailable (<reason>), using the live install's`. Live requests are unchanged.
- **Renderer.** `AnimLibraryStore` reads one build's library at a time: `use(buildKey)` picks the build,
  `libBuild` says which build `lib` came from, and `serves(buildKey)` checks it. `loadRound` takes the round's
  `buildKey`. The library counts as ready for a round only if it is complete and from that round's build
  (`animLibraryServes`); otherwise the round asks main again.
- **`ensureAnimations` falls back with a recorded reason.** Each fallback is logged as `console.info` and recorded
  in the diagnostics fallbacks (unit 124) as `library of build <key>` → "the live install's library":
  - main answered with `fallback`;
  - the build's library exists but can't be read (the live one is then read);
  - the live library can't be read while another build's is held (that one stays: better than procedural
    motion).
- **No needless re-read.** A library the store already holds for the build main answered with is not read again,
  so a build that falls back every round does not re-download the live clip file every round.
- **Switch.** `engine.experiment({ animBuildLibrary })`, on by default. Off, every round reads the live
  install's library, as before this unit.

**Image.** Live-install rounds never take the new path: they ask without `buildKey`, main answers as before, and
the same library is read. So the look-parity rounds (spec 86: all on the live build) are unchanged by
construction. Only rounds of another downloaded build change, and that change is the fix: their own clips. No
other build is downloaded on the development machine (`assets/builds/` is empty), so that path is covered by unit
tests, not by an e2e on real data.

## 2. Bounded retry of failed operator models

**Before.** An operator whose load failed went to `unavailable` (stand-in mannequin), or kept its failed files.
That lasted until the build changed or the operator was evicted. Only a new open of a kept engine (unit 99,
`retryUnavailable`) tried again.

**Now** (`characters/heroRetry.ts`, wired in `characters/index.ts`):

- **Backoff.** A failed load, whole or partial, is counted per operator. A later round that opens after the
  backoff loads it again: 90 s after the first failure, 5 min after the second, and no more after that
  (`RETRY_BACKOFF_MS`). A permanent failure costs three loads in a session, not one per round.
- **Why 90 s.** The first backoff is longer than main's extraction cooldown (60 s, `failureCooldownMs`), so a
  retried extraction really runs again.
- **Partial loads.** A partly loaded operator keeps its model until the retry brings a new one. The old one is
  released on the next round change, after the views were rebuilt (`retired`). The viewmodel forgets its kept arms
  rig at once.
- **What doesn't count.** A load the round left (round switch, Back: main may have cancelled the extraction) is not
  a failure. It does not mark the operator unavailable; the next round loads it.
- **Reset.** A success, an eviction, a build change or a new open (`retryUnavailable`) starts the count over.
- While a retried operator loads, the Operators stage holds as for any other operator.

## 3. A cancelled round request is a normal result

**Before.** A released `library:getRound` (unit 97) rejected with `CancelledError` by design. Electron logs every
rejected `ipcMain.handle` as "Error occurred in handler for 'library:getRound'".

**Now.**

- **Main** (`main/ipcCancel.ts`). `ctx.handle` wraps every handler in `quietCancel`: a rejection that is a
  cancellation (`isCancelled`: `CancelledError`, name `AbortError`) becomes the resolved value
  `{ r6Cancelled: message }` (`IpcCancelled`, additive type in `contracts/ipc.ts`). Real errors still reject and are
  logged as before.
- **Callers see no difference.** The preload's `invoke` turns the value back into the same rejection Electron used
  to deliver, `Error invoking remote method '<channel>': AbortError: <message>`, so every caller, the UI and
  e2e's direct `window.r6.invoke` alike, behaves as before. The preload can't import `@r6/shared`; its literal key
  is checked against the contract in `preload/channel.test.ts`.
- **Second guard.** The renderer's `invoke` (bridge.ts) unwraps it too, for a bridge that does not.

## 4. Time left that doesn't rise after the map

Baseline: a cold build of Chalet R04 (`Match-2026-11-25_20-06-26-22976`). The cache was a copy of the warm one
without the map scene, characters, gadgets and attachments; the forge index was kept. Spec 32 `-g "real round"`,
master `863efd4`, under the GPU lock. Ready at 196 s. Build 0–69 s; operator extraction queued until 69 s, then
69–144 s; equipment's gadget extraction after it, 139–165 s; renderer gate 165–196 s.

| t (s) | time left to go | shown (master)      | why                                                                                    |
| ----- | --------------- | ------------------- | -------------------------------------------------------------------------------------- |
| 43    | 153             | 90                  | operators counted alongside the build, at 5 s                                          |
| 56–94 | 140 → 102       | 90                  |                                                                                        |
| 97    | 98              | **150**             | rate of the per-hero extraction steps                                                  |
| 111   | 84              | **180**             | the pause before the next hero read as slowness; equipment's queued wait read the same |
| 120   | 76              | 60                  |                                                                                        |
| 146   | 50              | 20, then 3 for 25 s | gadget extraction and the 31 s renderer gate                                           |

The changes (`eta.ts`, `session.ts`, `stages.ts`):

- **Queued behind the build.** The operators' job waits behind the map scene build (priority). Before, the
  overall estimate ran them alongside the build at their 5 s prior, then added their real time once the build
  ended. Now a stage whose job is queued (`Stage.queued`, new) while the build runs comes after the build in the
  critical path.
- **An extraction job has no rate.**
  - A queued stage's progress can't move: equipment sat at 46 % for 100 s behind the extractions, and that wait was
    measured as a rate. Now its rate clock starts when the job runs.
  - The equipment stage's progress does not count its own gadget and attachment extraction: it sat at 87 % through
    21 s of it. While such a job is queued or runs, the stage says how much extraction is left
    (`Stage.extractLeft`: 1 queued, 1 − done / total running). Its time left is then that share of its expected
    time, not a rate.
- **Stepped progress.** Extraction moves one operator at a time. Between steps the old rate, (1 − p) × time since
  it moved / moved, grew with every second of the pause. Now the rate runs to the progress's last change, and the
  pause since counts down from it, never below half a usual step (`steppedRemaining`). Once the pause grows past 3
  usual steps (`STALL_STEPS`) it counts in the rate again: the stage really slowed down.
- **Priors and pace.**
  - A stage that extracts first and has no history gets its own prior (`PRIOR_EXTRACT_MS`): operators 50 s
    (measured 75 s at pace 1.7 and 54 s at pace 1.0), equipment 25 s (21 s and 28 s). `equipment:extract` is a new
    history key.
  - The renderer gate after a cold map scene build compiles the new map's shaders ("Compiling shaders (2652 left)"):
    23 s and 31 s, against 1.5 s on a warm load. It is its own kind of work, `scene:cold`, with a 20 s prior
    (`PRIOR_SCENE_COLD_MS`) and its own history key.
  - Guessed durations are scaled by this load's pace: how much slower than expected the map scene build ran
    (measured total over prior), or the map load when nothing was built (`measurePace`). The pace counts from 30 %
    of that stage, eases in fully at 60 % (an early rate is noisy), is bounded to 0.75–3, and stays for the rest of
    the load.
  - A scaled guess (`paced`) counts as known for the confidence rule.
  - The pace's own stage is estimated unscaled, so the pace can't feed itself.

### Results on two cold runs

The first real run of this branch (`after`, before the `extractLeft` / `scene:cold` changes; ready at 142 s, with a
faster build than the baseline: pace 1.0) still showed one weakness:

- the time first appeared at 21 s as 60 s, with 120 s to go;
- one small rise, 35 → 50 s at 68 s;
- then it read 1 s for the last 42 s (gadget extraction, then a 23 s renderer gate).

The last two changes fix that tail. Both recorded traces, replayed through the final estimator (the stage states
and progress of each run's `states.json` fed through `eta.ts` with the session's clock logic; samples are about
2 s apart):

| run                                    | first shown             | later                                                                     | rises                                       |
| -------------------------------------- | ----------------------- | ------------------------------------------------------------------------- | ------------------------------------------- |
| baseline trace (master: 90 → 180)      | 46 s: 240 s (150 to go) | 97 s: 120 (98); 142 s: 60 (54); 165 s: 35 (30); 172 s: 6 (24)             | one, 35 → 50 at 159 s (a second gadget job) |
| `after` trace (live: 60, … 1 for 42 s) | 23 s: 120 s (119 to go) | 70 s: 60 (72); 93 s: 45 (49); 103 s: 20 (39); 122 s: 9 (19); 137 s: 4 (5) | none                                        |

On a slow build (the baseline, pace 1.7–2.0) the time left now starts high and counts down faster than real time,
converging by 97 s. Unit 96's smoothing allows that ("ahead of schedule"), and it no longer rises after the map.
The final real run is under "Measurements".

## 5. The equipment warm-up compiles what is drawn first first

`features/equipment/warmOrder.ts`: each warm-up group gets a rank, and `enqueueRanked` keeps the queue ordered
by rank, stable within one.

| rank    | what                                                                                                           |
| ------- | -------------------------------------------------------------------------------------------------------------- |
| `first` | the players' weapons (third-person holders and viewmodel), the device templates of the round, the accent probe |
| `soon`  | held items (gadgets, shields in hand), a barricade's holed clones                                              |
| `late`  | barricade planks, holed reinforcements (only after a break or a cut)                                           |

A weapon that loads late still goes before the later ranks. Only the compile order changes: the same groups are
compiled, so the image does not change. Reveal-on-first-part (unit 93's other idea) is not done.

## Defaults

| switch / constant                         | value                          | where                   |
| ----------------------------------------- | ------------------------------ | ----------------------- |
| `engine.experiment({ animBuildLibrary })` | on                             | characters/roundLoad.ts |
| `RETRY_BACKOFF_MS`                        | 90 s, 5 min                    | characters/heroRetry.ts |
| `PRIOR_EXTRACT_MS`                        | operators 50 s, equipment 25 s | loading/eta.ts          |
| `PRIOR_SCENE_COLD_MS`                     | 20 s                           | loading/eta.ts          |
| `PACE_FROM` / `PACE_FULL_AT`              | 0.3 / 0.6                      | loading/eta.ts          |
| `PACE_MIN` / `PACE_MAX`                   | 0.75 / 3                       | loading/eta.ts          |
| `STALL_STEPS`                             | 3                              | loading/eta.ts          |

## Tests

- `main/assets/anim.test.ts`:
  - a build's own library;
  - the fallback with its reason, logged once;
  - live rounds, demand-only options and malformed keys.
- `main/ipcCancel.test.ts`: a cancellation answers `IpcCancelled`, real errors still reject, the type guard.
- `preload/channel.test.ts`: the preload's literal key matches `IpcCancelled`.
- `renderer/bridge.test.ts`: `invoke` rejects a cancelled answer with the old message (`ipcErrorMessage` →
  "Round load cancelled").
- `characters/roundLoad.test.ts`:
  - the build's library is read from `builds/<key>/anims/`;
  - main's fallback, and an unreadable build library, both fall back to live with the reason recorded;
  - a live round switches back;
  - `loadRound` waits when the store holds another build;
  - no re-read on repeated fallbacks;
  - the switch off.
- `characters/heroRetry.test.ts`: backoff, bound, reset; the first backoff is longer than main's cooldown.
- `loading/eta.test.ts`:
  - the extract priors and variants, `scene:cold` and its history key;
  - queued means no rate; a running equipment extraction counts by its job;
  - stepped countdown and stall;
  - the pace (from, eased, bounded);
  - paced guesses are known;
  - operators queued behind the build come after it, so the total does not jump at the build end.
- `loading/stages.test.ts`: a queued operators job is flagged; an equipment extraction's share left.
- `equipment/warmOrder.test.ts`: rank order, stable within a rank.

Gates: `bun run typecheck`, `bun run lint` (4 warnings, all on master too) and `R6_WORKER=1 bun run test` pass.

## Measurements

**Cancelled loads, main's console** (spec 97 mock, `R6_E2E_MAIN_LOG`): master `863efd4` printed "Error occurred
in handler for 'library:getRound': CancelledError [AbortError]: Round load cancelled" twice; this branch prints it
0 times (specs 92, 93, 96 and 97 mock in one run, 5 passed). The spec's own checks (Back cancels, the next round
loads, a re-open starts fresh) pass unchanged.

**Real round, Chalet R04** (`Match-2026-11-25_20-06-26-22976`, under the GPU lock):

- **Spec 97 real** passes. A cold parse released at the `container` phase rejects 2 ms after the release, with the
  same message as before (`Error invoking remote method 'library:getRound': AbortError: Round load cancelled`).
  Main's log has **0** "Error occurred in handler" lines.
- **Spec 92 real** (warm cache) passes: 9 operators, 63 / 63 files, animation library `ready`, `animLoco` 1, no
  early reveal in 2,160 frames. The operators stage took 8.2 s.
- **Spec 93 real** passes: 179 / 179 items and 189 / 189 warm-up groups compiled before the reveal (span 19.7 s,
  Equipment stage 47.4 s), and **0** equipment programs built in 60 s of play.
- **Spec 32 cold** (this branch's first build, `after`): passes, ready at 142 s, the overall bar monotonic. The
  time left is in "Results on two cold runs" above.
- **Spec 32 cold, final build** (fresh cold cache; with spec 96 mock, 4 passed; ready at 143 s). The time left
  **never went up**:

  | t (s) | time left to go | shown |
  | ----- | --------------- | ----- |
  | 21    | 122             | 120   |
  | 31    | 113             | 90    |
  | 95    | 48              | 55    |
  | 101   | 43              | 30    |
  | 108   | 35              | 20    |
  | 122   | 21              | 10    |
  | 128   | 16              | 1     |
  - It first showed within 2 % of the real time.
  - It read 90 s from 31 s to 95 s, while the build and the operators' extraction ran.
  - The renderer gate's last 16 s read 1 to 4 s (master: 3 s for 25 s; the first build of this branch: 1 s for
    42 s).

## Known gaps

- **On a slow cold build the first time shown is high** (baseline trace: 240 s with 150 s to go), because the
  extraction priors scale with the build's pace. It counts down to the real time within about 50 s. History
  replaces the priors after the first load.
- **A second extraction job of the same stage** (gadgets, then attachments) restarts its share left, so the
  time left can rise once by a few seconds near the end.
- **Older-build animation libraries** are covered by unit tests only: this machine has no other build downloaded.
- **Retries happen on a round change**, not in the middle of a long round.
- **Equipment warm-up:** reveal once the `first` rank is through is not done; the cap still ends the stage.
