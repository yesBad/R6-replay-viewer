# Unit 19 — Asset service & jobs (main process)

Owned: `apps/desktop/src/main/assets/**`. The 3D map, the characters and the sound map all reach the
renderer through this service: it builds them in the extract worker, caches them in the asset cache dir
and serves them through `r6asset://cache/…` and the `assets:*` IPC.

## What I built

| File                          | Role                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jobRunner.ts`                | Serial queue. Ordered by priority, FIFO within a priority. Handles dedupe by (kind, key), `after` dependencies, cancel (queued: dropped; running: `executor.cancel` plus an `AbortSignal`, and the next job waits until the abort finishes), throttled `ExtractionProgress` (state changes and `done == total` are always sent), errors (first line of the worker message), automatic retry of transient worker crashes, bounded history |
| `service.ts`                  | `AssetService`: Oodle resolution, forge index lifecycle, on-demand `ensureMapScene` / `ensureCharacters` / `getSoundMap` / `getManifest`, `startJob` / `cancelJob`, validity stamps, cache sizes and clearing, `assets:status` broadcast                                                                                                                                                                                                 |
| `executors.ts`                | `workerExecutor` runs `runJob` in `ctx.workers.extract`; cancel terminates the worker. `mockExecutor` (R6_MOCK) simulates phases with progress and writes the mock outputs                                                                                                                                                                                                                                                               |
| `cache.ts`                    | Layout helpers, stamps, install fingerprint, a header-only read of the R6FI index (no 80 MB load, no Oodle), staleness, dev-index seeding, sizes                                                                                                                                                                                                                                                                                         |
| `oodle.ts`, `oodle.worker.ts` | Static PE check (x64, exports `OodleLZ_Decompress`), discovery (`findOodleCandidates` with sizes/versions), validation by loading (koffi `loadOodle`). These run in a small, unref'd worker that stops after 30 s idle, so koffi and the Steam-library walk stay off the main thread                                                                                                                                                     |
| `mock.ts`                     | The mock MapScene and characters written to the cache (same as the scaffold, plus a stamp)                                                                                                                                                                                                                                                                                                                                               |
| `index.ts`                    | `registerAssets(ctx)` wiring. Provides `assets` (`ensureMapScene`, unchanged) and the new `assetService` main service (declaration merging on `MainServices`)                                                                                                                                                                                                                                                                            |

### Behaviour

- **Oodle.** The effective DLL is the configured path if it validates, otherwise the best validating
  candidate (shallow search first, then a deep one).
  - `assets:setOodlePath(p)` validates by loading and only saves a usable DLL; an invalid DLL rejects with the reason. `null` clears the path (stored as `''`, because the settings merge ignores `undefined`).
  - `assets:findOodle` runs a deep search, returns `ok` per candidate and re-resolves, so a newly installed DLL is used straight away.
  - A good result is reused while its file exists; a failure is retried after 30 s.
- **Forge index.** It lives at `<cache>/index/forge-index.bin`.
  - Freshness comes from the header metadata compared with the install's `.forge` names, sizes and mtimes (the same rule as `staleForges`).
  - When `R6_FORGE_INDEX` is set, an empty cache is seeded from it by hard link, or by copy across volumes. Rebuilds replace the file through tmp+rename, so the fixture is never written.
  - An `index` job always runs in the worker (load and verify; incremental rebuild when stale; `force` deletes the index first). The worker is reset whenever the index is not fresh, because the worker caches its `Forge`.
  - Every other job is queued behind an index job when the index is not fresh, and fails fast if that job fails.
- **Jobs.**
  - `ui`; `mapScene` keyed by worldId; `characters` keyed by a sorted, deduped heroName list, building only the missing heroes; `sound` (media index and soundmap).
  - Keys are validated as decimal U64 (no path traversal).
  - Priorities: on-demand map > characters > sound > ui, then user `startJob`, then background warm-up.
  - Warm-up queues index, ui and sound 4 s after start. It is off in e2e and in mock mode, and only runs when `autoExtract` is on.
  - A non-forced job for an asset that is already fresh completes without touching the worker. A forced request is never folded into a running non-forced job.
- **Validity.** The `.r6-stamp.json` file records the install fingerprint and texture tier (tier only for meshes).
  - It is removed when a job starts and written only for outputs whose mtime changed during the run, so a cancelled, failed or skipped build never counts as fresh.
  - A patch or a texture-tier change makes assets stale, and they are rebuilt on demand. If the rebuild fails, the stale build is still served.
  - A failed on-demand build backs off for 60 s; `startJob` retries straight away.
- **On demand.**
  - `ensureMapScene` / `ensureCharacters` / `getSoundMap` / `getManifest` wait for an active job or start one (when `autoExtract` is on). They return `null` when the asset can't be produced: no install, no Oodle, a build error, or autoExtract off.
  - Heroes already in an active characters job are waited on, not rebuilt.
- **Cache.** `cacheBytes` plus `cacheByKind` come from an async walk that reruns after jobs. `clearCache(kind | 'all')` first cancels that kind's jobs and waits for the worker to stop, then deletes. The index is kept.
- **Mock (`R6_MOCK=1`).** As before: the mock MapScene for any worldId, mock characters, the mock soundmap from memory, `getManifest` → null and `findOodle` → []. `startJob` runs on the mock executor with real progress and cancel.

## Key findings and numbers (this machine)

- The fixture index matches the current install: 0 stale forges, **4,521,444 entries**, 86.6 MB. It is seeded into the cache, and the index job verifies it in a few hundred ms (warm OS cache).
- Oodle candidates (shallow search): v8 (steam) ok and v6 (steam) ok; the deep search finds 3. v8 is picked and validated by loading.
- `ensureMapScene(corpus[0] = 409325881472)` → `null`, and status shows `error: mapscene: building real maps is not implemented yet (unit 12)`. This is the expected scaffold error being surfaced; once unit 12 is merged it returns a ref.
- `ui` job (scaffold) → an empty manifest, served by `getManifest`.

## Tests and e2e evidence

- `vitest` (`desktop-main`): 58 unit tests.
  - `jobRunner.test.ts` (fake worker): queue order, priority bump, dedupe and force, cancel queued and running (the next job waits for the worker teardown), abort signal, throttled progress with a trailing event, log lines, errors, transient retry, dependencies, history.
  - `service.test.ts` (fake extract worker): index-first, dev-index reuse, patched install, forced and stale index, concurrent dedupe, ids, cooldown and retry, stale fallback, characters per round, sound map and manifest, autoExtract off, kind ordering, warm-up, cancel before the worker is reached, no stamp on leftover output, sizes and clearing, Oodle set/find, mock mode.
  - `cache.test.ts`: covers the stamps, the install fingerprint, the index header and the cache sizes.
  - `oodle.test.ts`: tests the static PE check on synthetic DLLs.
- `R6_REAL=1`:
  - `real.test.ts` runs the index job, then ui and a corpus map, with an in-process copy of the extract worker's logic. It writes `%TEMP%\r6-e2e\19\status.json`.
  - `oodle.test.ts` (real) loads the machine's DLL and lists candidates.
- E2E `apps/desktop/e2e/19-asset-service.spec.ts`:
  - **Mock:** status; `ensureMapScene(MOCK_WORLD_ID)` → ref and the manifest fetched over `r6asset://`; `waitForFeature('map')` with `mapLoaded`; a bad id → null; a job streams queued → running (several phases) → done; a duplicate joins it; cancel → `cancelled`; an invalid request rejects; status, `cacheByKind` and `assets:status` events; characters and soundmap; `clearCache`.
  - **`R6_REAL=1`** (opt-in): the real Oodle worker and extract worker inside Electron. 4,521,444 entries, Oodle v8, 3 candidates, and the map error surfaced.
  - `smoke.spec.ts` still passes.
  - Screenshots, all read:
    - `apps/desktop/e2e/artifacts/19-asset-service/player-map.png`: the mock building in FPV with the HUD.
    - `after-jobs.png`
    - `real-settings.png`

## Contract changes (additive, `packages/shared/src/contracts/assets.ts`)

- `JobState.jobId?: string`
- `AssetStatus.oodle.version?: number`, `.ok?: boolean`, `.error?: string`
- `AssetStatus.cacheByKind?: Partial<Record<AssetKind, number>>`
- `AssetStatus.queue?: ExtractionProgress[]` (queued and running jobs, running first)

Also, not a contract: `MainServices.assetService` (declaration merging from `main/assets/index.ts`).

## Integration needs

- **Units 07, 12, 13, 14/17 (job outputs).** Write into the frozen layout under the `cacheDir` you are given, and **rewrite the main file on every run**: `ui/manifest.json`, `mapscene/<id>/manifest.json` (write it last), `characters/<hero>/manifest.json`, `sound/soundmap.json`. A run that leaves the main file untouched is reported as "finished without writing its output". Report progress through `ctx.progress`; `ctx.log` lines go to the main log, not to progress.
- **Unit 14 (sound service).** The media index is at `<cache>/sound/media-index.json`. Use `ctx.use('assetService')` for:
  - `cacheDir()`, `indexPath()`
  - `canExtract()`, which returns `{ gameDir, oodlePath, indexPath, cacheDir, textureTier }`
  - `getSoundMap()`, `startJob()`
  - `runner` events
- **Unit 20 (settings / first run).** Use `assets:getStatus` (the new fields above), `assets:findOodle`, `assets:setOodlePath` (catch the rejection and show its message), `startJob`/`cancelJob` (use `JobState.jobId` / `status.queue`), the `assets:progress` and `assets:status` events, and `assets:clearCache`.
- **Coordinator.**
  1. `WorkerClient.fail()` (`main/workers/client.ts`) is not per-worker. A late `exit` from a terminated or crashed worker rejects calls already sent to its replacement and clears `this.worker`, which orphans the new worker. I work around it: the next job waits for `terminate()`, plus a retry delay. Fix: ignore events from a worker that is no longer `this.worker`.
  2. Optional: a cooperative `cancelJob` in `extract.worker.ts` that passes `JobContext.signal`. Today cancel terminates the worker, so the next job reopens the Forge, which takes about 0.3–2 s.
  3. `useAssetManifest` / `useSoundMap` in `renderer/src/data` cache their first result forever. They should refetch when `assets:status` reports ui/sound `done` (for example after a retry from Settings).
  4. `bun run lint` fails on the base commit because of `docs/units/BRIEF.md` (Biome's markdown formatter), not because of this unit.

## Dependencies needed

None.

## Known gaps

- **No preemption.** One extract worker runs one job at a time. On a first run, App's `getManifest` (ui job) can start before the player asks for its map; the map is queued first but waits for the running job. A second worker "lane" for ui/sound would fix this and needs coordinator buy-in (two Forge instances, about 2× index memory).
- A stale asset (after a patch or tier change) is rebuilt **in place** while the viewer waits. Serving it while rebuilding would need staging dirs and a swap, which isn't done.
- The cancel granularity is the whole worker (see integration need 2).
- `getSoundMap` / `getManifest` can wait for a long first build (index ~95 s cold + job). The renderer's audio `markReady` follows that wait.

## Follow-up

- **Coordinator need 1 is fixed** in `main/workers/client.ts`. Each pending call now records the worker it was posted to. A worker's `message`, `error` and `exit` events only touch that worker's calls, and they clear `this.worker` only while that worker is still the current one. So a late `exit`, after `terminate()` or after the `error` of a crash, no longer rejects calls sent to the replacement or orphans it. The calls of a terminated worker still reject with `<name> worker exited (code)` when it exits, at the latest when `terminate()` resolves, so JobRunner cancel behaves as before. A `postMessage` that throws (an uncloneable argument) now rejects the call instead of leaving it pending forever. The wire protocol is unchanged.
- **Tests.** `main/workers/client.test.ts` uses a fake worker for terminate-then-call before `exit`, a crash with a call between `error` and `exit`, late messages from a replaced worker, progress routing, and a worker that never emits `exit`. It runs a real `eval` worker for terminate during a call. It also runs a real worker under `JobRunner` and `workerExecutor`: cancelling a job and starting the next one at once completes on the first attempt with no `retrying` message. A `run()` started without waiting for `cancel()` also survives the old worker's exit.
- `terminate()` now also waits for terminations that are still in flight. So `executor.reset()` right after a cancel does not resolve while the cancelled worker is still alive. A factory that throws rejects the call instead of throwing synchronously.
- **Workaround kept.** JobRunner still waits for `executor.cancel()` before it starts the next job. That is still required: `workerExecutor.cancel` terminates whichever worker is current, so a cancel that lands after the next job starts would kill that job. The transient retry (`/worker exited|worker crashed|terminated/`, 500 ms) stays for real worker crashes. Cancel no longer reaches that path.
