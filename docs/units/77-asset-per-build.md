# Unit 77: asset caches per game build (`asset-per-build`)

The asset service now knows which game build a request reads. Each build has its own game folder, forge
index, cache and jobs. The live install (build key `live`, or no key) behaves exactly as before. Its cache
layout, stamps and forge index are untouched, so nothing is rebuilt on upgrade.

This machine has **no Oodle DLL and no Siege install**, so real assets (map scenes, characters, …) could
not be extracted. Everything that runs without Oodle was checked on real files that the real
DepotDownloader downloaded (see "Findings").

## What was built

### Build key → game dir, cache dir, index (`apps/desktop/src/main/assets/builds.ts`, `service.ts`)

- **Requests.** Every asset request may carry `buildKey`: the `AssetBuildOptions` argument of `ensureMapScene`,
  `ensureCharacters`, `ensureGadgets`, `ensureAttachments` and `clearCache`, and `JobRequest.buildKey`.
  - An omitted key, `''` and `live` all mean the detected install.
  - Any other key resolves to a `GameBuild` through `ctx.use('builds').list()` (new dep `listBuilds`), and
    that build's `gameDir` is used.
  - Keys must match `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`. Anything path-like is refused with `bad game build key`
    and never reaches the file system.
- **`AssetService.scope(buildKey)`** returns `{ buildKey, cacheDir, gameDir, build, error, additive }`.
  - A non-depot build whose folder _is_ the live install's (unit 76 may key the Steam install by its code) is
    the live install. Its caches are shared, never duplicated.
  - An unknown key, or a build whose folder is missing, comes back with `error` set. Its jobs fail with that
    message, and its cached assets are still served but reported as out of date.
- **Cache layout.**
  - The live install keeps `<cacheDir>/…` exactly as before.
  - Every other build uses `<cacheDir>/builds/<buildKey>/…`, with the same layout inside.
  - All the top-level cache dirs in the code go per build: `index/forge-index.bin`, `ui/`, `mapscene/`,
    `characters/`, `gadgets/`, `attachments/`, `sound/` (asset service), and `decals/`, `anims/`, `fx/` (the
    unit 41/45/44 libraries, now one instance per build via `perBuild`).
- **Refs.**
  - A non-live build's refs carry `builds/<key>/…` paths (`buildCacheUrl` in `@r6/shared`). The r6asset://
    handler already serves paths relative to `<cacheDir>`, so the protocol needed no change. A unit test runs
    URL → `new URL` → `safeJoin` → `serveFile`.
  - Some builders write absolute live-layout URLs into their manifests: characters, gadgets, and ui
    fonts/operators. `relocateManifests` rewrites `r6asset://cache/…` to `r6asset://cache/builds/<key>/…` in
    the JSON files of each output dir the job wrote. It runs after success, failure or cancel, before
    stamping, and is idempotent.

### Jobs (`jobRunner.ts`, `service.ts`)

- **`JobEnv` per job.** `gameDir`, `indexPath` and `cacheDir` come from the job's own build (`runJob` →
  `scope(req.buildKey)` → `canExtractIn`). The extract worker already keys its cached `Forge` by
  `gameDir|indexPath|oodle`, so it reopens when the build changes. No worker change was needed.
- **Dedupe key.** It is `kind:build:key`, with `live` for the install (`dedupeKey`). `JobRecord.buildKey`
  is undefined for live. `findActive` and `latest` take an optional build. Failure cooldowns are per build.
- **Index per build.** A job chains behind its own build's index job, and the index job runs per build.
  `warmup()` stays live-only (tested).
- **Live requests keep their pre-phase-5 shape.** Live requests have no `buildKey` field, live progress
  events have no `buildKey`, and live stamps have no forge list (tested).
- **Stale fingerprints within a build.**
  - The live install and local non-depot builds keep the whole-install fingerprint.
  - A **downloaded** build (`source: 'depot'`) only grows: unit 75 adds a map's forges to it. So its stamps
    record the forges they were built from (`AssetStamp.forges`), and an asset stays fresh while those
    forges are unchanged.
  - A forge that changes (re-downloaded, different) makes the asset stale (tested).
- **Partial builds.**
  - Indexing works over whatever forges are present.
  - A forge list that differs from the index header marks the index stale. The next index job is
    incremental: `buildIndex` reuses every unchanged forge.
  - Before a job reaches the worker, `missingScopes(build, kind, key)` checks `GameBuild.scopes`. A map scene
    needs `core` and `map:<worldId>`; everything else needs `core`; `all` covers both. If scopes are missing
    the job fails with a `MissingBuildFilesError`, for example
    `game build 10030685 does not have the files for map 407193663917: download scope map:407193663917`.
  - A build folder with no `.forge` files fails `canExtract` with `… download scope core`.
  - A worker failure on an incomplete build gets a hint in its first line:
    `(game build K is a partial download with scopes …: the asset may need another download)`.

### Status (`AssetStatus.builds`)

- `status().builds?: Record<buildKey, AssetBuildStatus>` adds, per non-live build:
  - `index`, `ui`, `sound`, `mapScenes`, `characters`, `gadgets`, `attachments`;
  - `label`, `gameDir`, `scopes`, `forges` (count), `cacheDir`, `cacheBytes`;
  - `error`, and `orphan` (a cache folder whose build is gone).
- Every top-level field stays the live install's, except `queue`. The queue is one serial queue for every
  build, and its non-live entries carry `ExtractionProgress.buildKey`.
- `builds` is omitted when there are none, so a live-only status looks exactly as before.
- Per-build cache sizes are memoised per build. Only that build's jobs or clears invalidate them.

### Cache hygiene

- **`assets:clearCache(what, { buildKey })`** clears that build's kinds. The index is kept, as for the live
  install. A key that is the live install clears the live cache. For a build that no longer exists (status
  `orphan`), `'all'` removes its whole `builds/<key>` folder.
- **`assetService.clearBuildCache(key)`** removes a non-live build's whole cache folder, forge index
  included. It refuses `live`.
- **`assetService.orphanBuildCaches()`** lists cache folders whose build is gone. It deletes nothing, because
  a build on an unplugged drive looks the same.
- **`assetService.onBuildChanged(build)`** is subscribed to `ctx.use('depot').onBuildChanged`, in a
  microtask because `registerDepot` runs after `registerAssets`.
  - If the build's folder still exists (files were added), the forge listing is re-read. Its index then
    shows stale and the next index job is incremental. Result: `'refreshed'`.
  - If the folder is gone, the cache is cleared **only after a check**: the builds list must serve the key
    from no other existing folder, and a cache folder must exist. Result: `'cleared'`; otherwise `'kept'`.

## Findings with numbers

### Unit tests (mock executors, temp dirs)

| File                           | Tests     | What                                                                                                                                                                                                                                                                             |
| ------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assets/perBuild.test.ts`      | 23        | two builds, separate caches and indexes; live layout file by file; pre-phase-5 cache reused with 0 jobs; dedupe across builds; index chaining per build; partial-build errors; incremental index after a map download; hygiene; relocation (also after a cancel); aliasing; mock |
| `assets/builds.test.ts`        | 7         | keys, dirs, scopes, `relocateManifests`, `perBuild`                                                                                                                                                                                                                              |
| `protocol/buildUrls.test.ts`   | 2         | `buildCacheUrl` → URL → `safeJoin` → `serveFile` for live, `10030685` and an `m<manifest>` key; traversal                                                                                                                                                                        |
| `assets/perBuild.real.test.ts` | 1 (gated) | real DepotDownloader files (below)                                                                                                                                                                                                                                               |

- The existing asset tests (`service.test.ts`, `jobRunner.test.ts`, …) pass unchanged, so live behaviour is
  as before.
- Full gate: `R6_WORKER=1 bun run test` → 185 files passed, 37 skipped; 1881 tests passed, 164 skipped.
- `typecheck` passes. `lint` passes, with 3 earlier warnings in the renderer. `check-owned 77 --base phase5`
  is ok.

**The live layout, file by file.** After a map, characters, gadget, attachment and sound map, the live
cache holds exactly these files, as before phase 5: `attachments/55/{.r6-stamp.json,manifest.json}`,
`characters/<h>/…`, `gadgets/77/…`, `index/forge-index.bin`,
`mapscene/<w>/{.r6-stamp.json,geometry.bin,manifest.json}` and `sound/{.r6-stamp.json,soundmap.json}`.
There is no `builds/` folder. The stamp keys are still
`builtAt, fingerprint, jobId, key, kind, textureTier, v`. A cache written in the old format (index + stamped
scene) is served with **0 jobs**, both with no key and with `live`.

### Real files: the real DepotDownloader, no Oodle (`%TEMP%\r6-e2e\77\`)

- **Download 1 (core-like set).** 7 small forges of depot 359551, manifest 4626296325385318099 (build
  10048442), into `%TEMP%\r6-e2e\77\builds\10048442`:
  `-username <user> -remember-password -loginid 77 -filelist …`, stdin `/dev/null`.
  - 4,223,712 bytes downloaded (4,620,288 on disk). Exit 0, no QR prompt.
- **Download 2 (a "map").** `datapc64_onb00_shootingrange_mod.forge` into the same folder.
  - 1,105,936 bytes downloaded (1,179,648 on disk).
  - The 7 existing forges were not touched: same size and mtime.
- **Total download:** 5.3 MB.

**How far the index step got without Oodle** (`perBuild.real.test.ts`, report `real-index.json` and
`real-index-run1.json`):

| Step                                                                          | Run 1 (7 forges)                                                                                                            | Run 2 (+1 map forge)      |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Size + SHA-1 vs `docs/research/depot/manifest_359551_4626296325385318099.txt` | 7/7 match                                                                                                                   | 8/8 match                 |
| Forge headers (`readForgeInfo`)                                               | 7/7 `scimitar` v34; no package descriptor in these files                                                                    | 8/8 v34                   |
| Service `indexInfo('10048442')` before                                        | `missing`                                                                                                                   | `stale`, `staleForges: 1` |
| `buildIndex` without Oodle: forges walked / reused                            | 7 / 0                                                                                                                       | **1 / 7** (incremental)   |
| Assets indexed / entries                                                      | 35 / 122                                                                                                                    | 40 / 131                  |
| TOCs skipped because they are Oodle-compressed                                | 32                                                                                                                          | 9 more                    |
| Time                                                                          | 16 ms                                                                                                                       | 6 ms                      |
| Service after saving to `cache/builds/10048442/index/forge-index.bin`         | `fresh`, 122 entries; `status.builds['10048442']`: `forges: 7`, `index.state: done`; the live index untouched (`not built`) | same, 131 entries         |
| `canExtract('10048442')`                                                      | `false`: "No Oodle DLL (oo2core_*_win64.dll) found …"                                                                       | same                      |

So without Oodle:

- Every container header is walked.
- Assets whose TOC is stored uncompressed are indexed: 35 of 67 TOC pairs in run 1, 52 %.
- The rest need Oodle, and no asset data can be decoded.

The incremental claim holds on real files: a later download leaves the existing forges' mtimes alone, so the
index rebuild reuses them, and the additive stamps keep earlier assets fresh.

### e2e (Playwright, mock)

`apps/desktop/e2e/77-asset-per-build.spec.ts` passed (24 s). It checks:

1. `assets:getStatus` still works and has no `builds`.
2. `ensureMapScene` returns `mapSceneUrl(MOCK_WORLD_ID)` with no key and with `live`.
3. The mock player loads (`engine` and `map` features, canvas not blank).
4. `ensureMapScene(…, { buildKey: '10030685' })` returns
   `r6asset://cache/builds/10030685/mapscene/<id>/manifest.json`, fetched through the real r6asset://
   handler. Its contents match the live manifest.
5. `ensureCharacters` returns a `builds/…` URL for the build and `characterUrl` for live.
6. `status.builds['10030685']` lists the scene and the character. `clearCache('all', { buildKey })` clears
   only that build.
7. A key `../x` returns null.
8. No console errors.

Notes:

- One first attempt, right after a fresh build, logged renderer wasm fetch errors (`wasm streaming compile
  failed … ERR_FILE_NOT_FOUND`) and passed on retry. Four later runs were clean. This looks like an earlier
  renderer flake; this unit changes nothing in the renderer.
- `19-asset-service.spec.ts` fails at its "cancel a running job" step: the mock characters job is done
  before the cancel arrives. It **also fails at tag `phase5` without this unit's changes** (checked by
  building the `phase5` sources). It is not caused by this unit.

## e2e evidence

- `%TEMP%\r6-e2e\77\mock-player.png`: the mock player after the per-build requests started.
- `%TEMP%\r6-e2e\77\after-build-requests.png`.
- `apps/desktop/e2e/artifacts/77-asset-per-build/`: the same screenshots.
- `%TEMP%\r6-e2e\77\real-index-run1.json`, `real-index.json`: the real-file report.
- `%TEMP%\r6-e2e\77\depot-core.log`, `depot-map.log`: DepotDownloader output, with the username replaced by
  `<user>`.
- `%TEMP%\r6-e2e\77\builds\10048442\`: the 8 downloaded forges (5.8 MB). `%TEMP%\r6-e2e\77\cache\builds\10048442\index\`: their index.

To re-run the real check:

```
export R6_DEPOT_BUILDS_DIR="$TEMP/r6-e2e/77/builds"
R6_WORKER=1 bunx vitest run apps/desktop/src/main/assets/perBuild.real.test.ts
```

## Contract changes (additive)

- **`packages/shared/src/contracts/assets.ts`**
  - `ExtractionProgress.buildKey?`
  - `AssetStatus.builds?: Record<string, AssetBuildStatus>` and the new `AssetBuildStatus` interface. The
    doc comment of `AssetStatus.queue` now says it covers every build.
  - `LIVE_BUILD_KEY = 'live'`, `buildCacheRel(buildKey, rel)` and `buildCacheUrl(buildKey, rel)`.
- **`packages/shared/src/contracts/ipc.ts`**: `assets:clearCache` takes an optional second argument,
  `AssetBuildOptions`.
- **`packages/shared/src/contracts/gadget.ts`**: `assets:ensureGadgets` takes an optional second argument,
  `AssetBuildOptions`.
- **`packages/shared/src/contracts/attachments.ts`**: `assets:ensureAttachments` takes an optional second
  argument, `AssetBuildOptions`.
- **Main process, in owned paths.**
  - `AssetService`: `scope()`, `canExtract(buildKey?)`, `indexInfo(buildKey?)`, `indexPath(buildKey?)`,
    `clearCache(what, opts?)` (now returns the cleared root), `clearBuildCache`, `orphanBuildCaches`,
    `onBuildChanged`.
  - The `ensure*` methods take `opts?`.
  - `AssetServiceDeps.listBuilds?`.
  - `JobRecord.buildKey?`.
  - `AssetStamp.forges?`, `Freshness.forges?`.
  - `AttachHost.url?`.
  - `jobRunner.findActive` and `jobRunner.latest` take an optional build.
  - `dedupeKey` is now `kind:build:key`.

## Integration needs

- **Unit 81 / renderer.**
  - Pass `RoundData.build.buildKey` as the last argument of `assets:ensureMapScene`,
    `assets:ensureCharacters`, `assets:ensureGadgets` and `assets:ensureAttachments`.
    - `loadMapScene` derives its `baseUrl` from `manifestUrl`, so scenes work as they are.
    - Character, gadget and attachment parts use the relocated absolute URLs.
  - URLs the renderer builds itself from live builders must use `buildCacheUrl(buildKey, rel)` for a
    non-live build:
    - `decalLibraryUrl()` in `features/decals/library.ts`;
    - `animLibraryUrl()` in `features/characters/anim.ts`;
    - `fx/…` in `features/fx/library.ts`;
    - `characterUrl(hero, FP_ANIM_FILE)` and its `bin` in `features/characters/fpanim.ts`.
  - The libraries are built per build in main after `ensureMapScene` / `ensureCharacters` with that build's
    key.
- **Unit 75.**
  - Call `onBuildChanged` listeners after a download finishes (files added) and after `depot:deleteBuild`,
    passing the build with its `gameDir`.
  - Downloaded builds must have `source: 'depot'`, because the additive freshness depends on it.
  - Set `GameBuild.scopes` to `core`, `map:<worldId>` and `all`, the names `missingScopes` checks.
  - `ctx.use('assetService').clearBuildCache(key)` / `orphanBuildCaches()` are available for a "delete build"
    flow.
- **Unit 76.** Coded against the `ctx.use('builds').list()` stub, which lists only `live`.
  - The detected install should keep key `live`. If it is listed under a code instead (`source: 'steam'`),
    the asset service treats it as the live install by its folder.
- **Unit 74.** Scope checks assume characters, gadgets, attachments, ui and sound live in `core`.
- **Unit 80.** `status.builds[k].orphan` can drive a "clear cache" button that calls
  `assets:clearCache('all', { buildKey: k })`.

## Dependencies needed

None.

## Known gaps

- **No real extraction here.** There is no Oodle DLL and no install, so no real map scene, character or
  library was built from a downloaded build. Only index walking, headers, hashes and the service plumbing ran
  on real files. The renderer was not tested on a non-live build's real assets.
- **Sound is live-only.** `getSoundMap`, `r6snd://` and the sound service (unit 14) read the live install.
  The `sound` job kind can run for a build (`startJob({ kind: 'sound', buildKey })`), but nothing serves its
  output. `assets:fxMuzzles` and `getManifest` are also live-only.
- **Libraries rebuild after a map download.** The decal, animation and fx libraries of a downloaded build
  still use the whole-install fingerprint, so each map download rebuilds them. Each rebuild takes about
  0.2–1 s, and the libraries aggregate every forge, so a rebuild picks up the new map's entries.
- **The worker reopens its index when builds alternate.** The extract worker holds one `Forge`. Alternating
  jobs between two builds reopen the index each time; it is about 80 MB for a full install.
- **Font `file` paths.** `FontEntry.file` in a build's `ui/manifest.json` stays `ui/fonts/…`. That is
  relative to the build's cache root, not to `<cacheDir>`. Its `url` is relocated.
- **Orphans are not cleared at startup.** A build whose drive is unplugged would look deleted, so orphaned
  caches are only reported. They are cleared on a depot change event (after the check) or on request.
