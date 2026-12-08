# Unit 75: depot service — builds store, download queue, login, `depot:*` IPC (`depot-service`)

Unit 75 replaces the `registerDepot(ctx)` stub with the real service. It keeps downloaded game builds on disk,
runs DepotDownloader jobs one at a time, holds the tool and Steam login state, and serves every `depot:*`
channel plus `ctx.provide('depot', DepotServiceApi)`. The service never starts a download by itself: unit 76
decides when one is needed.

## What was built

All code is in `apps/desktop/src/main/depot/`.

| File                 | What it does                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| `index.ts`           | `registerDepot`: wiring, the IPC handlers, settings-change rescans, the quit hook                |
| `store/index.ts`     | `BuildStore`: the builds folder, `.r6-build.json`, keys, safe delete, file verification          |
| `queue/index.ts`     | `DepotQueue`: serial FIFO queue, dedupe, cancel, throttled progress, `DepotJobError` (`missing`) |
| `login/index.ts`     | `runQrLogin`: the QR-only login run                                                              |
| `service/index.ts`   | `DepotService`: the job pipeline, tool status, login state, redaction                            |
| `service/testing.ts` | Test-only stand-ins for units 72 and 74: a minimal runner and a minimal listing parser           |

### Build store

- **Folder.** Builds live in `settings.depot.buildsDir`, else `R6_DEPOT_BUILDS_DIR`, else `<userData>/builds`.
- **Layout.** Each build is `<buildsDir>/<key>/`:
  - the game files at the install's relative paths;
  - `.r6-build.json`;
  - DepotDownloader's own `.DepotDownloader/` folder.
- **Keys.** The key is the replay code (`10048442`). Without a code it is `m<manifest of 359551>`, or
  `m<depot>_<manifest>` when depot 359551 is not in the request. A request that gives only manifests is keyed
  by the catalog code when `buildForManifest` knows it.
- **Allowed keys.** Keys must match `^(\d+|m\d+(_\d+)?)$`. They are always a single folder name, so `..`, `live`
  and paths are rejected.
- **`.r6-build.json`** (`BuildMeta`, version 1) holds:
  - `codes`, `season` and `manifests`;
  - `listings`: the parsed `-manifest-only` listing per depot (483 + 21 rows for 10048442, about 90 KB);
  - `files`: each present file's path, size, SHA-1 and depot, plus how it was verified (`sha` or `size`);
  - `scopeFiles`: scope → paths, with scope `core`, `map:<worldId>` or `all`;
  - the derived `scopes` (scopes whose files are all present);
  - `lastScope`, `bytes`, `createdAt` and `updatedAt`.
- **`GameBuild`.**
  - `complete` means every file of the last requested scope is present.
  - `files` is `{present, total}` for that scope.
  - `bytesOnDisk` and `scopes` are also set.
  - `source` is `'depot'` and `label` is `Y11S3 · 10048442 (downloaded)`.
- **Listing and `refresh`.**
  - The list is served from memory.
  - `refresh()` rescans the folder and re-checks each present file's size. Vanished or resized files are
    dropped and the corrected meta is written back.
  - `save`, `delete` and `refresh` run one at a time, so a rescan never overwrites a save made during it.
- **`delete`.** It refuses anything that is not a build key, and a folder that:
  - is not directly under `buildsDir`, including after `realpath`, so a junction pointing out is refused;
  - is a symlink;
  - has no `.r6-build.json`;
  - overlaps the live game install.

  Active jobs of the build are cancelled and awaited first.
- **The game install is never written.**
  - A job fails if the builds folder is inside the detected install.
  - Copies only read from the install.
  - A test checks the install's files and mtimes before and after.

### Download queue and pipeline

The queue is separate from the asset job runner and runs one job at a time.

- **Dedupe.** The key is `build + scope`. A queued duplicate absorbs `force`.
- **Events.**
  - `depot:progress` is sent at most every 250 ms per job, with a trailing update. State changes are sent at
    once.
  - `depot:status` is sent on every state, build, tool or login change.
  - The finished-job history keeps 20 jobs.

Each job runs these steps:

1. **Manifests.** Use `request.manifests`, else the build's own, else `manifestsForCode(code)`. If none are
   known, the job fails with `missing: 'manifest'`. The message names the code and season, for example
   "No Steam depot manifests are known for game build 10030685 (Y11S3)…". A build that already holds other
   manifests is refused.
2. **Tool.** Call `ensureTool({ userData, override })`, where the override is `settings.depot.toolPath` or
   `R6_DEPOT_TOOL`. In mock mode without an override the job fails with `missing: 'tool'` and names
   `R6_DEPOT_TOOL`.
3. **Login.** No remembered username means `missing: 'login'`. The service never prompts by itself.
4. **Manifest listing.** One `-manifest-only` run fetches every depot that is not cached
   (`-depot 359551 377237 -manifest A B`). Listings are cached in `.r6-build.json` and reused by later jobs
   and other builds.
5. **Selection.** Call `selectDepotFiles(listing, { scope, worldId, textureTier: settings.assets.textureTier })`
   per depot. Directory rows (flag `0x40`) are dropped. Files already present with the listed SHA-1 and size
   are skipped, unless `force` is set.
6. **Reuse.** A needed file whose SHA-1 and size match a file of another local build, or of the live install,
   is copied to `<file>.r6copy` and checked, then renamed into place. It is never hard-linked.
   - The live install's SHA-1s come from the listing of its `InstallInfo.manifests`, fetched with
     `-manifest-only` when no build has it cached.
   - Copies that pass a SHA-1 check (≤ 64 MiB) are done.
   - Larger copies are checked by size only. They stay in the file list and the run gets `-validate`, so
     DepotDownloader checks them chunk by chunk and downloads only the chunks that differ.
   - `diffListings` (unit 74) does not exist in the stub or in the `@r6/forge` exports, so the service matches
     SHA-1s itself.
7. **Download.** Write `toFilelist(files)` and run:

   ```
   -app 359550 -depot … -manifest … -dir <build> -filelist <f> -username <u> -remember-password -loginid <n>
   ```

   `-validate` is added when `force` is set or a size-only copy is waiting, and `-max-downloads` when it is
   set in settings. All depots go in one run, which is one Steam login, unless a wanted path also exists in
   another depot of the run (the file list applies to every depot). The login id is `R6_DEPOT_LOGINID`, else
   `0x72360075`.
8. **Progress.** `filesDone` and `bytesDone` come from the listing sizes of the files DepotDownloader reports
   finished (`<pct>% <dir>\<path>`). Its percentage moves `bytesDone` between finished files.
9. **Verify.** Check every file's size, and its SHA-1 when it is ≤ 64 MiB. Then update `.r6-build.json` and
   emit `onBuildChanged`.
   - Files that fail are named in the error, for example "1 of 4 downloaded files failed verification
     (datapc64.forge: sha1 …)". Files that pass are kept.
   - On cancel or error, the files that had already finished are verified and recorded.

**Cancel.** Cancelling aborts the job's `AbortSignal`, which `runDepot` uses to kill the tool. A queued job is
dropped.

**Builds folder moves.** If the builds folder moves during a job, the job fails ("the builds folder changed…")
and does not write a meta file into the new folder. Separately, `registerDepot` cancels running jobs when
`settings.depot.buildsDir` changes.

**Quit.** `before-quit` calls `dispose()`, which stops the QR login and every job.

**Steam rate limits.** Steam rate-limits logins per account. When DepotDownloader prints
`Unable to login to Steam3: RateLimitExceeded`, the job fails with "Steam is limiting logins for this account
right now (RateLimitExceeded); wait a few minutes". The remembered login is **not** marked as rejected.

### Login (QR only)

- **`depot:login`.** It runs
  `-app 359550 -depot 377237 -qr -remember-password -manifest-only -dir <temp> -loginid <n>`.
  - Each QR code from `onQr` is relayed as `depot:qr`.
  - On `loginOk`, the run gets 20 s to finish on its own before it is stopped. This covers the post-QR stall
    the brief mentions.
  - The username is then stored in `settings.depot.username` and the call resolves
    `{ state: 'remembered', username }`.
  - A login already in progress is joined.
- **`depot:cancelLogin`.** It kills that run. A login cancelled after the scan succeeded is **not** remembered.
- **`depot:logout`.** It clears `settings.depot.username`, and `R6_DEPOT_USERNAME` for the rest of the session.
  It does **not** touch DepotDownloader's IsolatedStorage `account.config`:
  - that store is keyed by the exe's location, so the right `Url.<hash>` folder cannot be found reliably;
  - the file is a compressed serialized store holding every remembered account;
  - deleting it would also delete the logins of other tools.

  Without a username the app never uses the token again. The user can revoke it in the Steam mobile app
  (Authorized devices).
- **`R6_DEPOT_USERNAME`.** It pre-seeds `{ state: 'remembered' }` and is not persisted.
- **Login rejected during a job.** If a job's run reports a login error, the status becomes
  `{ state: 'error', username, error }` until the next successful login or logout.

### IPC and services

- **Handlers.** Every `depot:*` handler is implemented:
  - `getStatus`, `installTool`, `setToolPath`;
  - `login`, `cancelLogin`, `logout`;
  - `download`, `cancel`, `deleteBuild`;
  - `resolveReplay`, which delegates to `ctx.use('builds').resolve(q).need` and never downloads.
- **Services.** `ctx.provide('depot', service)` serves `DepotServiceApi`. `ctx.provide('depotService', service)`
  gives other main modules the full class.
- **Tool status.**
  - An override path (settings or env) is `ready` if the file exists, else `error`.
  - In mock mode without an override the status is `missing`.
  - Otherwise the status is `ready` with the path and version `3.4.0` when the pinned exe exists under
    `<userData>/tools` (found up to three levels deep), else `missing`.
  - `installTool` reports `downloading` with `progress`, then `ready` or `error`. `setToolPath(p | null)` stores
    the override and returns the new status.
- **Redaction.** The username (from settings and env, case-insensitive) becomes `<user>` in every log line, job
  message and error.

## Findings (numbers)

Real DepotDownloader 3.4.0, live build of code 10048442, `-loginid 75`. The source is
`%TEMP%\r6-e2e\75\real-run.json`, from the run that passed.

- **Manifests.** `manifestsForCode(10048442)` gives 359551 → 4626296325385318099 and 377237 →
  3411406870158493012. The cached listings have **483** and **21** rows, which matches the brief.
- **Core scope** (stand-in selection: `streaminginstall.ini` + five small `datapc64_dmtx*` files): **6 files,
  1,451,121 B**, done in **12.5 s**. Most of that time is the Steam login and manifest fetch of each run.
- **Map scope** (`datapc64_dmtx_bnk_textures0.forge`, 40,960,000 B): done in **3.4 s**, using the cached
  listing with no `-manifest-only` run.
- **Cancel** (`datapc64_dmtx_bnk_textures1.forge`, 114,098,176 B): cancelled 1.8 s after the start; the job
  ended `cancelled`.
- **Verification.** All 7 files are SHA-1-verified. `bytes` = **42,411,121**, scopes = `core`, `map:1`.
- **Progress events.** 30 in total, at most **6 per second** per job, including the immediate state changes.
- **Progress granularity.** DepotDownloader 3.4.0 prints progress **once per finished file**
  (` 00.23% <dir>\Support\ReadMe\ReadMe-en.txt`, `100.00% <dir>\defaultargs.dll`). The path mixes `/` from
  `-dir` with `\`. A multi-GB forge shows no byte progress until it finishes.
- **Logins and rate limits.** Every DepotDownloader run is one Steam login. That first run used 4 logins for
  the core job, because the code then ran one process per depot. A later rerun hit Steam's per-account
  limit: `Unable to login to Steam3: RateLimitExceeded`, then `Error: InitializeSteam failed`. Ten units share
  the account. The service now batches depots, so a job costs **2** logins (manifest listing + download), or
  **1** when the listings are cached. Rate limits get their own error.
- **Total real traffic of this unit:** about 45 MB per run of the real test, plus a 5.4 MB probe
  (`defaultargs.dll`) and a few MB of the cancelled file. This is under 150 MB in total, within the 500 MB
  budget.

## E2E evidence

- **Unit tests** (fakes for units 72 and 74), 37 tests:
  - `apps/desktop/src/main/depot/service/service.test.ts`
  - `apps/desktop/src/main/depot/store/store.test.ts`
  - `apps/desktop/src/main/depot/queue/queue.test.ts`

  They cover: the pipeline and run arguments, `.r6-build.json`, scope extension from the cached listing, no
  login, an unknown code, reuse by copy (`nlink == 1`), a copy from the live install that leaves it unchanged,
  a builds folder inside the install, verification failure, `-validate`, cancel, dedupe, a rejected login,
  redaction, rate limits, malformed requests, manifest-only keys, safe delete (including a junction), restart
  and rescan, tool status, installTool, QR login, cancel and logout during login, the env pre-seed, and the
  builds folder moving mid-job.
- **Real-tool integration test.** `apps/desktop/src/main/depot/service/real.test.ts` runs with `R6_REAL=1` and
  `R6_DEPOT_TOOL`, `R6_DEPOT_USERNAME`. It wires `DepotService` to `spawnDepot` and `parseListingText` from
  `service/testing.ts`. Its outputs:
  - `%TEMP%\r6-e2e\75\real-run.json` (summary, with the username redacted);
  - `%TEMP%\r6-e2e\75\cached_359551_4626296325385318099.txt` and
    `%TEMP%\r6-e2e\75\cached_377237_3411406870158493012.txt` (the listings as cached);
  - `%TEMP%\r6-e2e\75\builds\10048442\` (the build folder, with `.r6-build.json`).
- **Playwright.** `apps/desktop/e2e/75-depot-service.spec.ts` passes. It launches mock mode with the real
  tool env. Every call goes through the renderer bridge (`window.r6.invoke` / `window.r6.on`). The spec ran
  with the coordinator's preload fix (master e226a39, which adds `depot` to the preload allow-list) applied
  locally; that fix is not committed on this branch. The spec checks that:
  - `depot:getStatus` reports login `remembered` with the env username and tool `ready` at `R6_DEPOT_TOOL`;
  - a `depot:download` of code 10030685 fails with `missing: 'manifest'` and names the code, and the renderer
    receives the job's `depot:progress` events (`queued` … `error`) and `depot:status` events;
  - `depot:resolveReplay` answers without downloading;
  - `depot:deleteBuild('..')` is refused.

  Evidence is in `%TEMP%\r6-e2e\75\e2e-status.json` (redacted) and the screenshots
  `apps/desktop/e2e/artifacts/75-depot-service/{01-app,02-after-ipc}.png`.

## Contract changes

- **`packages/shared/src/contracts/depot.ts`** (additive): `DepotJob.missing?: ReplayBuildNeed['missing']`.
  It is set on `error` jobs, so the UI can offer the right fix: `login` (QR dialog), `manifest` (build not in
  the catalog) or `tool`.
- **`apps/desktop/src/main/depot/contracts.ts`**: unchanged.
- **`MainServices.depotService: DepotService`**: added by declaration merging in `depot/index.ts`, not in
  `context.ts`.

## Integration needs

- **Coordinator: preload allow-list.** At `phase5` the preload blocked every `depot:*` call. Master e226a39
  fixes this, and this unit's e2e needs that commit merged.
- **Unit 72 (`depot/tool`).** Coded against `ensureTool`, `runDepot` and `parseDepotLine` through
  `DepotToolApi`. The service relies on:
  - `ensureTool({ override })` returning the override when it exists;
  - `runDepot` killing the process on `signal`, closing stdin, setting `cancelled`, and reporting `onQr` and
    `loginOk` (with `username`) plus the first `error` line;
  - `progress` lines carrying the finished file's full path as printed;
  - a way to find the installed pinned exe without downloading it (`findToolUnder(<userData>/tools)` scans
    for it now). Exporting `toolPath(userData)` would be better.
- **Unit 74 (`forge/depot`).** Coded against `parseManifestListing`, `selectDepotFiles` and `toFilelist`.
  - `selectDepotFiles` must accept `scope: 'core' | 'map' | 'all'` with `worldId` and `textureTier`.
  - Listing paths must stay as printed (backslashes).
  - `depotId` and `manifestId` must be the decimal strings; the service checks them against the request.
  - `toFilelist` paths must match DepotDownloader's file names.
- **Unit 73 (`game-data/builds`).** Uses `manifestsForCode`, `buildForCode(code).season` and
  `buildForManifest(depot, manifest).code`. Code 10030685 fails clearly until its manifests are added.
- **Unit 76 (`install/builds`).**
  - `depot:resolveReplay` delegates to `ctx.use('builds').resolve`.
  - Unit 76 should list downloaded builds from `ctx.use('depot').builds()` and start downloads with
    `ctx.use('depot').download` when `autoDownload` is set.
  - It should pass `InstallInfo.manifests` so the live install can be a copy source.
- **Unit 77 (assets per build).** Use `onBuildChanged(cb)`. It fires after a job adds files, and after
  `deleteBuild` with the removed build (`complete: false`, `files.present: 0`, `scopes: []`).
- **Unit 80 (UI).** `DepotStatus.builds` lists **downloaded builds only**; local installs come from unit 76.
  `tool.state: 'error'` carries the tool problem when a login fails because the tool is unavailable.

## Dependencies needed

None.

## Known gaps

- **The final code has not passed against real Steam.** `real.test.ts` passed once, on the code before depot
  batching, which ran one DepotDownloader process per depot. The numbers above and `real-run.json` come from
  that run. After the change, three reruns (the last after a 10-minute wait) all failed on Steam's
  per-account `RateLimitExceeded`, which the service reported as designed. So the batched multi-depot form
  (`-depot 359551 377237 -manifest A B`, in `-manifest-only` and in downloads) is covered by the fakes only.
  DepotDownloader's `GetParameterList` reads several values after one flag. If the batched form fails, the
  fallback is a one-line change in `fetchListings` and `downloadFiles`: always use one run per depot, as the
  collision path already does. Rerun with `R6_REAL=1` once Steam stops rate-limiting the shared account.

- **No byte progress inside large files.** DepotDownloader 3.4.0 prints one line per finished file.
  `bytesDone` moves only when a file finishes, using the run's percentage. A 9 GB forge shows no progress
  until it is done.
- **Large copies are checked by size only.** Copies over 64 MiB are size-checked and then `-validate`d by
  DepotDownloader. That validation reads the whole file locally, which is slow for tens of GB, but it does not
  download anything.
- **The real test only uses stand-ins for units 72 and 74.** The runner and the name-based selection come from
  `service/testing.ts`. Nothing here exercises the real scopes; that needs unit 74 merged.
- **Logout does not delete DepotDownloader's stored token** (see Login).
- **Untested path.** Splitting depots into separate runs when a wanted path appears in two depots is not
  covered by a unit test. No such path exists in today's two depots.
- **The decoded data was not checked.** This machine has no game install and no Oodle. Downloaded forges are
  checked by size and SHA-1 against the manifest only.
