# Unit 108: "world … not found" when a map is built (`world-not-found`)

A user on 0.2.0-beta.5 opened a Y11S3 Clubhouse replay (`Y11S3_Alpha04`, world `407193663917`). The loading screen
showed **MAP UNAVAILABLE** with `Map build failed: world 407193663917 not found (kind 0xB4F9751B)`.
`collectEntities` (`packages/forge/src/world/placements.ts`) throws that message when the forge index has no
resource under the replay's `worldid`. The raw message names neither the build nor the cause, and it gives no fix.

This unit finds the ways an install can get there and fixes the ones in the app. Every other case now fails up
front, in words. The unit also adds a **Copy diagnostics** report for remote reports. Forge output for a good
install is unchanged: the index file keeps the same bytes when every TOC decodes, and no builder version moved.

## Causes

Each cause was checked on copies of the real Y11S3 and Y11S4 Clubhouse forges in `%TEMP%`. The script is
`repro.ts`, kept outside the repo: it copies `datapc64_pvp04_clubhouse_mod.forge` and its gidata forge into a
scratch install and indexes them with the real Oodle DLL.

|     | Cause                                                                                                                                                                                                                                                                                                            | Before (beta.5)                                                                                                                                                                                             | After                                                                                                                                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | **Lossy index.** Any TOC that does not decode during the index walk is dropped without a trace. That happens with an Oodle DLL older than 2.6, which cannot decode Leviathan, or with a read error or a file being written. The index then counts as fresh forever, because forge size and mtime did not change. | R3: 3 TOCs fail, and the World's asset (445 resources) is not indexed. Reopening with a good DLL still gives `world 407193663917 not found (kind 0xB4F9751B)`, the user's exact message. `staleForges` = 0. | The walk records `skipped` per forge (plus the first error and the DLL name), and the next refresh walks those forges again. R3: reopened, `ok (13833 entities)`. An old lossy index from beta.5 (no records) heals in the worker: R3b, below. |
| B   | **The extract worker kept a stale `Forge`.** Another opener (the sound backend) rebuilt the shared index after a game patch. The service then saw a fresh index and never reset the worker, so the worker read at old offsets.                                                                                   | R2: the worker reads `no container at 61440`; a fresh opener reads `ok`.                                                                                                                                    | The worker reopens when the index file's size or mtime changed (`forgeIndexStamp`). R2: `ok (13876 entities)`. If a read still fails under an open index, the service resets the worker and builds once more.                                  |
| C   | **The map is not in these game files.** The game folder lacks the map's package: wrong folder, a partial copy, or another game.                                                                                                                                                                                  | R4: the same message as A.                                                                                                                                                                                  | Main checks the index before the job and fails at once, in words: "Clubhouse is not in the game files of …".                                                                                                                                   |
| D   | **A class-id dialect the app does not know** (a newer game build re-hashed ids, like Y11S4 did). The uid is indexed but is not a World.                                                                                                                                                                          | Not reproducible: Y11S3 and Y11S4 both read.                                                                                                                                                                | "… is stored in a format this version of the app cannot read: the game files (…) may be newer than the app. Update R6 Replay Viewer".                                                                                                          |
| E   | **Oodle DLLs older than 2.6 were accepted.** Siege ships no Oodle DLL, so the app borrows one from another game. `oo2core_3/4/5` load fine and export `OodleLZ_Decompress`, but they return 0 for every Leviathan chunk (decoder byte 12).                                                                       | The probe only loads the DLL.                                                                                                                                                                               | Candidates below v6 are skipped and rank last. Settings refuses them with "Oodle v5 (oo2core_5) is too old for Siege X: its data needs Oodle 2.6 or newer".                                                                                    |

These are **not** causes:

- **A normal game patch.** R1: the patched forge is stale, it is walked again, and the World reads
  (`ok (13876 entities)`).
- **The Y11S4 build.** Y11S4.0 has world `407193663917`. Its Clubhouse package still names it.
- **Build resolution.** A Y11S3 replay on a Y11S4 install falls back to the live install (unit 76), and that
  install has the World. Unit 77's depot file selection includes the map's package forge.

### Before / after (`%TEMP%\r6-108\repro-before.json`, `repro-after.json`)

```
R1 patch, reopen            before: ok → ok                      after: ok (13833) → ok (13876)
R2 worker after other open  before: ERROR no container at 61440  after: stamp changed → reopen → ok (13876)
R3 dropped TOCs             before: ERROR world … not found      after: skipped=3 recorded → stale → ok (13833)
R3b beta.5 lossy index      (new)                                after: package re-walk found 445 more → all forges → ok
R4 map not in install       before: ERROR world … not found      after: "Clubhouse is not in the game files of <build>"
```

## Fix

### Forge (`packages/forge`)

- `walker.ts`: `onSkip({ offset, error })` reports every TOC that does not decode. The walk still leaves those
  TOCs out.
- `forgeIndex.ts`: changes to the index build and its file.
  - `ForgeFileInfo.skipped` and `skipError` are set only when the count is above 0.
  - `ForgeIndexData.oodle` records the DLL file name, but only when a forge has skips.
  - `buildIndex` never reuses a forge with skips, and walks the names in `rewalk` again.
  - `staleForges` lists forges with skips; `incompleteForges` returns them.
  - An index without skips serializes byte-for-byte as before. A unit test checks that no new keys are written.
- `forge.ts`: `openForge({ rewalk })` walks named forges again on refresh.
- `oodle.ts`: `MIN_OODLE_VERSION = 6`. `oodleTooOld(v)` gives the reason, and too-old candidates rank last.
- `world/missing.ts` (new):
  - `WorldNotFoundError(worldId, reason, detail)` has three reasons: `not-indexed`, `wrong-kind` and
    `unreadable`. The first line is plain words; the type id and the forge go on a second line, for logs only.
  - `parseWorldMissing` reads the reason back after the message crossed the worker RPC.
  - `worldPackageForges` finds a map's package forges: by the trailer's world id, or by file name when the
    trailer names none.
  - `ensureWorldIndexed` handles a World missing from the index:
    1. It walks the map's package forge again.
    2. If that walk finds more resources than the index had for the forge, the earlier walk was lossy (a beta.5
       index), so it walks every forge again.
    3. When the build has no package for the map, it does nothing.
- `world/placements.ts`: `readWorld` gives each failure its reason. `collectEntities` uses it, so a raw
  `kind 0x…` no longer reaches users.

### Desktop main (`apps/desktop/src/main`)

- `workers/extract.worker.ts`:
  - The cached `Forge` is reused only while the index file's size and mtime are unchanged.
  - `ensureWorldIndexed` runs before every map scene job. It reports the phase `index` (renderer: "Updating the
    game file index").
- `assets/cache.ts`:
  - `readIndexHeader` now also returns the forges (`packageWorldId`, `skipped`), the DLL name and the uid section
    offset.
  - `indexHasUid` binary-searches the uid section with 8-byte reads (about 23 reads; no index load, no Oodle).
  - `incompleteIndexForges` lists the forges with skips.
- `assets/world.ts` (new): `precheckWorld` runs before a map scene job and has three outcomes.
  - **Proceed**, when the World is indexed, the index is unreadable, the package forge is there (the worker walks
    it again), or a different DLL wrote the lossy index (the refresh walks it again).
  - **Absent**: "Clubhouse is not in the game files of Steam install · Y11S4 · 10050079".
  - **Incomplete**: "… is missing from the game file index: N tables in M game files could not be read with
    oo2core_5_win64.dll. <fix>".

  `worldFailureMessage` turns the worker's errors into the same words.
- `assets/service.ts`:
  - The pre-check runs before the worker. Map errors are mapped to words; the second line of detail goes to the
    log.
  - On `unreadable` the service resets the worker and runs the job once more.
  - `indexInfo` reports `incomplete`. It is `stale` when a DLL other than the one that wrote the index is in use
    now.
  - `resolveOodle` and `setOodlePath` refuse DLLs below v6.
  - `diagnose()` collects the asset facts for the report.
- `assets/diagnostics.ts` (new): `formatDiagnostics` writes the report, and `redactUserPaths` removes user names
  from paths:
  - the home folder becomes `%USERPROFILE%`;
  - any other `X:\Users\<name>`, `/Users/<name>` or `/home/<name>` becomes `<user>`;
  - `Public` and `Default` are kept.

  The report's inputs carry no player, account or Steam names. A main-process log gets the same block when a map
  is unavailable.
- IPC `assets:diagnostics` (an additive contract): it takes `{ worldId?, buildKey?, version?, code?, copy? }` and
  returns `{ text, copied? }`.

### Renderer (loading screen)

- **Map unavailable** now also shows a hint line when the replay's own build is not on the PC, for example "This
  replay is Y11S3 (build 10030685): … Download its map files in Settings › Game files."
  (`features/loading/mapFailure.ts`).
- **Copy diagnostics** copies the report and stops the 10 s auto-continue (`holdLoading`). The user can still
  press **Watch without map**, so the ghost-map fallback is unchanged.
- `session.ts`: every round starts from a clean state. Before, `setState` merged into the last round's state, so
  `continueAt` and `readyAt` were carried over. This was a pre-existing bug: a held `continueAt` would have kept
  the next round's degraded load up for good.

### What the report looks like

The report below is from a synthetic input (`diagnostics.test.ts`):

```
R6 Replay Viewer diagnostics (2026-12-09T12:00:00.000Z)
App: 0.2.0-beta.5 · win32 x64
Replay: Y11S3_Alpha04 · code 10030685 · Clubhouse (world 407193663917)
Replay build: available as live · the installed game
Assets read from: live · Y11S3 (build 10030685)
Game install: steam · Steam build id 20811012 · depots 377237:123 · season Y11S3 · code 10030685 (from replay) · newest replay Y11S3_Alpha04
Game folder: D:\SteamLibrary\steamapps\common\Siege
Forge files: 412 (92.4 GB)
Other builds: y11s2-10011111 (Y11S2 · map · partial)
Oodle: oo2core_5_win64.dll · v5 · steam · ok
Forge index: fresh · built 2026-12-01T12:00:00.000Z (8 days ago) · 4,512,345 entries · 412 forges
Forge index gaps: 1234 tables in 9 forges could not be read · with oo2core_5_win64.dll · Oodle: chunk 0 …
World in index: no · package datapc64_pvp04_clubhouse_mod.forge
Pre-check: proceed (package)
Map scene: cache missing · last job failed: Clubhouse is missing from the game file index
```

## Most likely cause on the reporter's machine

**A: an index built with an Oodle DLL too old for Siege X (E).** Confidence is moderate. There are no logs from
that machine yet, and the report above would settle it. The reasoning:

- The message is the one R3 and R4 produce. B gives `no container at …` and D gives a different kind, so both are
  out.
- Siege ships no Oodle DLL, and beta.5 accepts any DLL that loads. A PC whose Steam library only has a game with
  `oo2core_5` (or older) picks that DLL. The walk then drops every compressed TOC, the World's asset among them,
  and the index never heals.
- C, a game folder without the Clubhouse package, is the other candidate. It gives the same message on beta.5.

## What to do on 0.2.0-beta.5

1. **Settings › Assets › Oodle DLL**: if the DLL in use is `oo2core_5_win64.dll` or older, press **Download from
   Steam** (it fetches `oo2core_9`) or pick an `oo2core_6`…`oo2core_9` DLL from another game.
2. **Settings › Assets › Extraction › Game file index › Rebuild.** Beta.5 never walks an unchanged forge again
   by itself, so this step is needed after changing the DLL (and helps after a read error too).
3. Check that **Settings › Game & replays** points at the Siege folder that holds
   `datapc64_pvp04_clubhouse_mod.forge`. If that file is missing, let Steam or Ubisoft Connect verify the game
   files.
4. Reopen the round. **Watch without map** still plays the round on the ghost map meanwhile.

From this release on, step 2 is automatic: the index notes what it could not read and walks it again. Steps 1
and 3 are named on the loading screen, and **Copy diagnostics** gives the details.

## Tests

- Forge:
  - `core/forgeIndex.test.ts` uses synthetic forges (`core/testForge.ts`) with a fake Oodle. It checks that skips
    are recorded and persisted, that lossy forges are stale, that a rebuild heals them, that `rewalk` works, and
    that a good index writes no new keys.
  - `core/oodle.test.ts` covers the version floor and the ranking.
  - `world/missing.test.ts` covers the error text, the parse round-trip, `readWorld` reasons,
    `worldPackageForges`, and `ensureWorldIndexed` (indexed, no package, lossy, not in the package).
- Desktop main:
  - `assets/world.test.ts` covers `indexHasUid`, the gap header, the pre-check states and the messages.
  - `assets/diagnostics.test.ts` covers the report lines and the redaction.
  - `assets/service.test.ts` (unit 108 blocks) checks:
    - an absent map fails before the worker;
    - worker errors are mapped to words;
    - the `unreadable` retry;
    - a lossy index is stale with another DLL and explained with the same one;
    - `diagnose`;
    - the Oodle floor.
- Renderer: `mapFailure.test.ts`, `session.test.ts` (hold, clean state per round), `LoadingOverlay.test.tsx` (hint
  and Copy diagnostics on a real degraded load), and `stages.test.ts` (the index phase).
- E2E: the mock specs 19, 32, 76 and 77 pass. `108-world-not-found.spec.ts` (real data, `R6_108_ROUND`) opens a
  round with a fresh user-data dir in `%TEMP%`. It waits for the map and checks that the report says the World is
  indexed and contains no player names and no user folder.

## Known gaps

- The pre-check reads only the persistent index. A map whose package is in the build but not in the index is
  walked again by the worker, which costs one map forge (a few seconds), or every forge (about 95 s) when the
  index turns out to be lossy.
- A forge with a TOC that never decodes (a damaged file) is walked again on every index refresh, until the game
  files are verified.
- A wholly unknown class-id dialect (D) can only be detected, not read. It needs an app update.
- Main logs still go only to the console. The diagnostics report (button, or the logged block) is the way to get
  facts from a remote machine.
