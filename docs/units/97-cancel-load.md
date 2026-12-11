# Unit 97: cancel abandoned loads; decode cached rounds off the main thread

Before this unit, leaving a load did not stop it:

- **Rounds.** Back or a round switch during a round load left its parse running to the end, in the one shared
  parse worker that also builds the library's match summaries. The next round waited behind it.
- **Assets.** The asset jobs the player had asked for (map scene, operators, gadgets, attachments) stayed queued
  at on-demand priority. A cold map build takes 1–2 minutes, and the next replay's map waited behind the old one.
- **Disk-cache hits.** A round already in the round cache (`<userData>/cache/rounds/*.r6rd`) was decoded on
  the main thread, which blocks every IPC reply and progress event while it runs.

Now every load the renderer starts is held by whoever shows it, and it stops when nobody does. Disk-cache hits
decode in a worker.

## Round loads

### Who holds a round load (renderer, `data/roundHolds.ts`, `data/index.ts`)

- `useRound(ref)` holds its round key while the view shows it. The hold is released on unmount (Back) and on a
  key change (round switch).
- `loadRound` sends `library:getRound(ref, { handle })` with a fresh handle per request.
- When a key has no holders left and its request is still pending, `RoundHolds` releases it
  (`library:releaseRound(handle)`) after `graceMs` (0: the next tick, so a StrictMode re-mount or a re-render
  that re-holds at once keeps it). It also forgets the request:
  - the promise-cache entry goes (only if it is still that request's), so re-opening starts a new request;
  - the round's load signal goes, so the loading screen does not start from the abandoned load's progress or
    show its error.
- A released request that settles later finishes nothing: no `finishRound`, no error signal.
- `prefetchRound(ref, signal)` (unit 101's next-round warm-up) holds its key while its request is pending, also
  when it shares a view's pending request, until `signal` aborts (the warm-up rebinds or unbinds). Once nothing
  holds the request, it is released as usual. Before the integration batch a prefetch held nothing, so its
  request was released on the next tick and main cancelled the parse (`data/prefetch.test.ts`).
- `useAsync` and the prefetch cache now delete a failed cache entry only if it is still their own. A released
  request that rejects later must not delete the new request for the same key.

### Contract (additive)

| Addition                                                  | What it is                                                      |
| --------------------------------------------------------- | --------------------------------------------------------------- |
| `library:getRound` second argument `RoundLoadOptions`     | `{ handle?: string }`: the request's cancel handle              |
| `library:releaseRound(handle)`                            | the renderer no longer wants that request                       |
| event `library:roundCancelled` `{ ref, handle }`          | main cancelled it; sent after the request's last progress event |
| `assets:releaseDemand(token)`, `AssetBuildOptions.demand` | asset demand sessions (below)                                   |

Older callers (no handle) behave as before: their request cannot be released.

### Main (`library/service.ts`, `library/roundCache.ts`)

- `getRound` with a handle registers an `AbortController`. `releaseRound(handle)` aborts it.
- The request then rejects at once with `CancelledError` (`workers/abort.ts`). It sends no further progress and
  no `error` phase. Then main emits `library:roundCancelled`.
- The request leaves the round cache load it waits for. The round cache counts the consumers of each in-flight
  load, and when the **last consumer with a signal** leaves, the load's own controller aborts:
  - a parse in progress terminates its worker (below);
  - a disk-cache decode in progress terminates its worker too;
  - nothing is written to the cache, and the in-flight entry goes, so the next request starts afresh.
- Consumers without a signal keep a load alive: the launch prefetch (`R6_OPEN_REPLAY`) and the match stats
  warm-up. Their result is still useful (the round's stats, and the disk cache for the next open), so a request
  that joined one of them leaves, and the load goes on.
- Mock rounds (`R6_MOCK_PARSE_MS`) stop between their simulated steps.

### Round worker pool (`workers/pool.ts`, `library/index.ts`)

Round parses and disk-cache decodes run in a `WorkerPool` of the parse worker, not in the shared one:

- **One call per worker.** Cancelling a call terminates its worker: the CPU stops at once, and the parse's
  30–90 MB frame stream is freed. No other call is touched: the library's summaries stay on `ctx.workers.parse`.
  A cooperative abort was not an option: the decoders are synchronous loops over array inputs.
- **At most 2 calls at once** (the user's round next to a stats warm-up parse). More wait in FIFO order, and a
  waiting call that is cancelled just leaves the line.
- **One idle worker** is kept for 120 s, so a round switch does not pay a worker start. `library:getMatch` calls
  `warm()`: opening a match starts the worker ahead of the round that is likely to follow.
- The RPC is the frozen `WorkerClient` protocol. A crash rejects its call as before. A cancelled call's
  progress never reaches its listener after the cancel.

### Disk-cache hits in a worker (`workers/decodeFile.ts`)

- `RoundCache` stats the `.r6rd` file on main (a miss costs one `access`, not a worker round trip), then asks
  the pool's `decodeRoundFile(file)`.
- The worker reads and decodes the file. Every typed array `decodeRound` makes owns a fresh buffer, sliced from
  the file bytes, so the worker returns the round with a transfer list (`serve.ts` `Transfer`,
  `transferables`). The arrays move to main instead of being copied.
- Main then only deserialises the object graph. A unit test checks that every listed buffer belongs to the
  round alone. A future `decodeRound` that returned views over the file bytes would make it fail: it would
  transfer the whole file buffer.
- A cold parse's result is still structured-cloned, not transferred: the parser's output may share constant
  arrays.

## Asset jobs: demand tokens

### Sessions (renderer, `data/demand.ts`, `PlayerScreen.tsx`)

- The player screen begins a demand session on mount and ends it on unmount: **one token per player**, not per
  round.
  - The rounds of a match share the map and most operators.
  - The engine keeps a same-map load going across a round switch without asking again.
  - A per-round token would release a map the next round is waiting for.
- `assetBuildOptions()` adds `demand: <token>` to every `assets:ensure*` request (map scene, characters,
  gadgets, attachments). The live-install map fallback in `loadMapScene` carries it too (`liveAssetOptions()`).
- After the player closes, requests keep carrying its (released) token until the next player opens. Only the
  player's engine sends these requests. A chain still running from the closed player (a fallback after its
  cancelled job, the optics default-skin retry) then starts no work in main, instead of a job nobody could
  release.

### Policy in main (`assets/demand.ts`, `assets/service.ts`)

A job is held by the tokens of the requests that wait for it. An untagged request, a Settings › Assets job
(`startJob`) or a warm-up job **pins** it. A job whose every holder was released is **abandoned**.

| Situation                                                                   | What happens                                                  | Why                                                                                                           |
| --------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Player closed, its job still **queued**                                     | cancelled                                                     | nothing was built yet; re-opening queues it again                                                             |
| Player closed, its job **running**                                          | demoted to warm-up priority, keeps running                    | finishing it fills the cache for the next open; nothing waits behind it yet                                   |
| Next replay asks for the **same kind** (another map, other operators)       | the running abandoned job is cancelled, unless nearly done    | the new replay's job would wait behind it                                                                     |
| ... and the running abandoned job is **nearly done**                        | it finishes first                                             | a map build in `pack` / `emissive-bake` / `validate`, or any other job ≥ 60 % done: finishing beats a rebuild |
| Next replay's map is **already built** (cache hit)                          | the running abandoned map build is cancelled                  | the next replay does not need it, and its other jobs would wait behind it                                     |
| Next replay asks for **another kind** first (e.g. operators before its map) | nothing is cancelled                                          | its map request may still be on its way and join the running build (same map re-opened)                       |
| Next replay asks for the same job                                           | it joins and holds it again, back at on-demand priority       | it is wanted again                                                                                            |
| Request of a closed session (late, or released while main awaited)          | starts nothing, boosts nothing; a job it submitted is dropped | the session is gone                                                                                           |
| Index jobs                                                                  | never touched                                                 | every asset of their build needs them                                                                         |
| Jobs held by another live session, pinned, user or warm-up jobs             | never touched                                                 | someone still wants them                                                                                      |
| Renderer reload or crash (`did-navigate`, `render-process-gone`)            | every live token is released                                  | its sessions are gone, without `assets:releaseDemand`                                                         |

A job is preempted only by a request of its own kind, so a request that cannot yet know whether its replay needs
the running job never cancels it. The cost: a running abandoned job of another kind (e.g. gadgets) can still
hold the next replay's map for as long as it takes to finish.

## Measurements

Chalet R04 (`Match-2026-11-25_20-06-26-22976`), this machine (QEMU VM, 76 vCPU at 2.2 GHz, shared with other
workers' runs).

Standalone (the parser and codec only; bun, then Node under vitest):

| Step                           | Time     | Notes                                          |
| ------------------------------ | -------- | ---------------------------------------------- |
| parse (`.rec`)                 | 905 ms   | cold                                           |
| `encodeRound`                  | 10 ms    | `.r6rd` 3.2 MB                                 |
| `decodeRound`                  | 14–34 ms | 446 owned typed arrays (2.7 MB), 6 096 objects |
| `computeRoundStats`            | 1–2 ms   | runs on main for every load; left as is        |
| `structuredClone` of the round | 10–20 ms | about what a copy across a boundary costs      |

### Cancel (spec 97 real)

The match alone in a temp replay dir, its round cache emptied, so R04 parses cold. Measured in the page, on the
idle library screen:

| What                                                     | Branch                                                                  |
| -------------------------------------------------------- | ----------------------------------------------------------------------- |
| request → release (on the worker's `container` progress) | 20 ms                                                                   |
| release → request rejected (`Round load cancelled`)      | 4 ms                                                                    |
| release → `library:roundCancelled`                       | 2 ms                                                                    |
| progress after the cancel                                | none                                                                    |
| main log                                                 | `round load cancelled: …-r04.rec` once; the worker is terminated        |
| re-open: fresh parse, request → data                     | 1 191 ms (master's cold parse: 1 143 ms)                                |
| re-opened round vs. the three later disk-cache loads     | identical (duration, players, 1 117 events, 23 920 samples, 67 devices) |

### Disk-cache hits (spec 97 real, from the library)

Measured inside main with Playwright's Electron `evaluate`. A 1 ms timer measures event-loop stalls, and
`webContents.send` is wrapped to timestamp main's own progress sends. Three launches each; the branch and
master ran back to back (interleaved A/B). Times are ms from main's `queued` send.

| Run    | disk hit sent | reply (`transfer`) sent | stall around the decode / reply                  |
| ------ | ------------- | ----------------------- | ------------------------------------------------ |
| master | 19 / 12 / 5   | 51 / 71 / 54            | 39 / 71 / 59 ms (decode on main, then the reply) |
| branch | 5 / 4 / 2     | 80 / 97 / 77            | 31 / 42 / 31 ms (the reply only)                 |

- Main no longer decodes. The decode runs in the round worker while main stays free, and the longest stall per
  load drops from 39–71 ms to 31–42 ms.
- The data reaches the page about 25 ms later (the worker round trip, on a loaded machine). That is noise
  against the map and operators that load after it.
- What is left is Electron IPC: the reply to the renderer is serialised on main (2.7 MB of arrays and 6 000
  objects), and no transfer list can cross processes.
- Both builds also stall 50–118 ms just before `queued`, while main answers the player's other first requests.
  This unit does not change that.

Follow-up: send the `.r6rd` bytes (one buffer) to the renderer and decode there in a web worker. Main would
then stall only for one 3 MB copy.

## Tests

- Unit:
  - `workers/pool.test.ts`: slots, FIFO, cancel while waiting or running, idle reuse and expiry, `warm()`,
    progress after cancel, `transferables`;
  - `workers/decodeFile.test.ts`: decode equals `decodeRound`, transfer list owned by the round, corrupt and
    missing files;
  - `library/roundCancel.test.ts`: the last consumer aborts, other consumers keep the load, signal-less
    consumers keep it, disk hits use `decode`, cancel during decode does not fall back to a parse, `releaseRound`
    sends `roundCancelled` last and no `error`, prefetch keeps the parse, mock cancel between steps;
  - `assets/demand.test.ts`, `assets/service.test.ts` (unit 97 block), `assets/jobRunner.test.ts` (`demote`):
    the policy table above;
  - `renderer/data/roundHolds.test.ts`, `renderer/data/assetBuild.test.ts`.
- E2E `97-cancel-load.spec.ts`:
  - mock: Back mid-load cancels it; another match's round loads in its own parse time; a round switch during a
    switch-load cancels the first; re-opening starts from 0 and loads fully;
  - real (`R6_REAL=1 R6_97_ROUND=<.rec>`): above.

Results on this branch, on a machine shared with about 15 other e2e runs (CPU at 93 %):

| Spec                                     | Result                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| 97 mock                                  | passed (1.9 min)                                                                 |
| 97 real (Chalet R04), master baseline    | passed (2.6 min); baseline run on master passed (2.4 min)                        |
| 18-library-main, 19-asset-service (mock) | passed                                                                           |
| 21-library-ui (both)                     | passed                                                                           |
| 31-open-replay (mock, all three)         | passed                                                                           |
| 32 "a replay that cannot be read"        | passed                                                                           |
| 22 playback, 32 loading overlay          | failed on `page.screenshot` timeouts (30 s), the same on master run back to back |

The 97 mock test first used a 5 s mock parse. Under that load the player page stalled for about 3 s while
mounting, and the progress events came in one burst. The load finished before Back reached main, so nothing was
left to cancel. The mock parse now takes 15 s.

## Known gaps

- A cancelled parse is lost: re-opening parses from zero.
- A cold parse's result is cloned from the worker, not transferred, and `encodeRound` (about 10 ms for R04) still
  runs on main after it.
- One demand token per player screen. Opening a replay of another map from the OS while the player is open keeps
  the old map's job held until the player closes.
- Only same-kind preemption (see the policy).
- Electron prints every cancelled `library:getRound` in the main console as "Error occurred in handler". The
  rejection is how the renderer learns of the cancel; the main log file stays quiet. Fixed in
  [unit 145](145-load-robustness.md): main answers `IpcCancelled`, the preload rejects as before.
- Round requests of a reloaded renderer are not released: their parse completes and is cached.
- `loadMapScene` (unit 98's function) changed in one line: its live-install fallback carries the demand token.
