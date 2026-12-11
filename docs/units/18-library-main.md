# Unit 18 — Install, library, archive & settings (main process)

Owned: `apps/desktop/src/main/{install,library,settings}/**`. All three domains keep their exported
`registerX(ctx)` signatures and the `MainServices` members (`settings`, `install`, `library`).

## What was built

### Settings (`settings/`)

- `store.ts`, `SettingsStore`: `<userData>/settings.json` as `{ schemaVersion: 1, settings, meta }`.
  - Schema migrations through a `MIGRATIONS` table. v0 is the scaffold's bare `Settings` object.
  - Load = `mergeSettings(defaultSettings(), file)` + `sanitizeSettings`: every leaf is type-checked against the defaults, ranges are clamped, enums validated, empty optional paths dropped, and `__proto__` keys stripped.
  - Patches go through `applySettingsPatch`. It is a `mergeSettings` deep merge (arrays replace). An explicit `null` or `undefined` value resets the key: optional paths such as `gameDir` and `oodlePath` are cleared, required ones fall back to their default. This makes `update({ assets: { oodlePath: undefined } })` (unit 19) actually clear the path.
  - `update()` applies synchronously. It emits `settings:changed` only on a real change, then resolves after the write.
- `atomicWrite.ts`: temp file + fsync + rename, retrying EPERM/EBUSY/EACCES. `CoalescingWriter` collapses a burst of updates into at most 2 writes, and the last state always wins.
- Robustness:
  - A corrupt file is moved to `settings.json.corrupt-<ts>`.
  - A file that exists but cannot be read (after retrying transient locks) puts the store in memory-only mode for the session, so the user's real file is never replaced by defaults.
  - A newer `schemaVersion` (app downgrade) keeps its label and any unknown envelope keys.
- `quit.ts` `flushOnQuit()`: defers the first `will-quit` (2 s cap) so settings and library caches reach the disk.
- Mock mode (`R6_MOCK`): in memory only, as before.

### Install (`install/`)

- Discovery order (`discovery.ts`):
  1. `settings.core.gameDir`
  2. `R6_GAME_DIR`
  3. Steam: every library in `libraryfolders.vdf` of every Steam root (HKCU `SteamPath`, HKLM `InstallPath`, default roots). Libraries that list app `359550` come first; the folder comes from `appmanifest_359550.acf` `installdir`.
  4. Ubisoft Connect: `Installs\635` `InstallDir`, the `Uplay Install 635` uninstall entry, `<launcher>\games\…`, and the default launcher path.
  5. The default Steam path.

  A dir counts when it contains `datapc64.forge` or `RainbowSix.exe`. Registry values are read through `reg.exe query` (`execFile`, no shell, read-only), and every OS dependency is injectable for tests.
- `vdf.ts` is a KeyValues parser: quoted and bare tokens, escapes, `//` comments, `[$WIN32]` conditionals, case-insensitive lookups. It reads both the current and the legacy `libraryfolders` format, and the app manifest.
- `ini.ts` is a `GameSettings.ini` reader. `readDefaultFov()` reads `[DISPLAY_SETTINGS] DefaultFOV` (vertical degrees, plausible range 30–150).
- `install:detect` returns `gameDir`, `replayDir`, `source`, `exists`, plus:
  - `buildId` (Steam)
  - `version` (newest replay header)
  - `replayCount`
  - `defaultFov` and `gameSettingsPath`

  Results are cached per `settings.core.gameDir` value. An explicit IPC call re-detects.
- FOV import (`gameInfo.ts` `importFovOnce`):
  - Runs at startup in real mode. It picks the newest `Documents\My Games\Rainbow Six - Siege\<profile>\GameSettings.ini` (Electron documents path, `%USERPROFILE%\Documents`, OneDrive variants).
  - The read is synchronous, so the imported FOV is in place before the renderer's first `settings:get`.
  - It writes `settings.camera.fovDeg` once (recorded in `meta.fovImport`) and never overwrites an FOV the user already changed. If the file is not found it tries again on the next launch.
  - Nothing in Documents or the game folder is ever written.

### Library (`library/`)

- `service.ts`, `LibraryService` (Electron-free, fully unit-tested). Sources are merged by `matchId`:

  | Source    | Folder                                                                      | Match priority |
  | --------- | --------------------------------------------------------------------------- | -------------- |
  | `game`    | `<replayDir>/Match-*`                                                       | 1              |
  | `extra`   | `settings.core.replayDirs` (a dir of matches, or a single `Match-*` folder) | 2              |
  | `archive` | `settings.library.archiveDir ?? <userData>/archive`                         | 3              |

  The archive copy only sets `archived: true`. A match the game has deleted stays listed from the archive. The list is sorted newest first, and `library:scanProgress` is emitted per folder.
- Summaries are built in the parse worker (`summarizeMatch`). `summaryCache.ts` keeps an on-disk cache at `<userData>/cache/library-summaries.json`:
  - keyed by each folder's `.rec` name + size + mtime
  - also stores per-round `RoundStats`, keyed by the file's size + mtime
  - dropped entirely when the app build id changes (app version + main-bundle mtime), so parser or game-data updates never serve stale summaries
- `roundCache.ts` (`library:getRound`) layers, in order:
  1. in-flight de-duplication
  2. an in-memory LRU of 3 rounds
  3. a disk cache at `<userData>/cache/rounds/*.r6rd` (unit 05's `encodeRound`; key = path + size + mtime + build id + `ROUND_CACHE_VERSION`; 1 GiB cap, oldest evicted)
  4. `parseRound` in the worker

  Accepted refs: `{ mock }`, `mock://` files, `{ file }` (a `.rec`, or a folder, which opens its first round), and `{ matchId, roundIndex }`. Each parsed round's stats go into the summary cache.
- `library:getMatch` returns the summary, plus `stats` (`computeMatchStats`) once every round's stats are cached. Otherwise a background warm-up parses the missing rounds of the most recently viewed match. It runs one round at a time and only while no interactive `getRound` is in flight, then emits the new event `library:matchUpdated`.
- `watcher.ts` uses chokidar 6 with `depth: 1` and `awaitWriteFinish`. It ignores `DissectTmp`, `.partial`/`.tmp`/`.tmprec` and non-`.rec` files, debounces for 1.5 s, and runs an incremental rescan; `library:changed` is emitted only when the list changed. `setDirs`/`close` are serialised, so no chokidar instance leaks. The watcher follows `settings.library.watch` and the dir settings live.
- `archive.ts` (copy only):
  - Game files are only read, never moved, deleted or touched.
  - Copies are incremental (same-size files skipped), go through `<name>.partial` + rename, and keep the source mtime.
  - Files younger than the minimum age, or that change mid-copy, are left pending and retried.
  - An archive root inside the game install, the replay dir or the source is refused.
  - `library:archiveMatch` is manual and uses `<userData>/archive` when no dir is set.
  - Auto-archive runs after scans when `archiveEnabled` **and** the user chose `settings.library.archiveDir`. That choice is the opt-in, so the app never silently copies about 2.2 GB (30 matches × ~75 MB) into AppData.
- `R6_OPEN_REPLAY` (and `R6_ROUND=<file>`):
  - The launch round is prefetched in the worker at startup, and the player's `getRound({ file })` joins that in-flight parse.
  - A round outside the library still gets `library:getMatch` (its folder is summarised as `extra`, not added to the list).
  - Missing or non-`.rec` paths produce readable errors.
- Mock mode is unchanged: `createMockLibrary()`, `createMockMatchDetail()` and `createMockRound` as before. `archiveMatch` in mock only flips `archived` in memory instead of throwing.

## Key findings and numbers

- The real install is found as `steam`, build `26619377`, in `C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege`. The second Steam library (`D:\SteamLibrary`) is parsed too.
- Game version from the newest header: `Y11S3_Alpha04`. `GameSettings.ini` `DefaultFOV=90.000000` is imported as `fovDeg = 90`.
- **30 real matches** (all of MatchReplay):
  - Map counts: Villa×4, Clubhouse×3, Fortress×1, Outback×6, Oregon×2, Kafe Dostoyevsky×2, Nighthaven Labs×1, Chalet×2, Kanal×1, Calypso Casino×2, Lair×2, Border×4.
  - Every corpus match has the right `mapKey`, `worldId` and round count.
  - For every match with more than one round, `finalScore[0] + finalScore[1]` equals the round count, and per-round `scoresAfter` never decreases. Two 1-round abandoned matches are 0–0.
- Scan cost: header summaries take about 1–2 ms per match. A cold scan of all 30 takes 59 ms, a cached one 19 ms. One round parses in about 310 ms with the scaffold decoders.
- The game keeps `DissectTmp` (the `*.tmprec` recording scratch files) in the game root, not in MatchReplay; it is ignored either way.

## Tests

`R6_WORKER=1 bun run test`: 94 passed, 10 skipped. The `desktop-main` project has 63 tests, plus 6 more under `R6_REAL=1` (69 in total).

- `install/vdf.test.ts`: current and legacy libraryfolders, app manifest, escapes, comments, conditionals, truncated input.
- `install/ini.test.ts`: GameSettings sections, case-insensitive lookups, CRLF/BOM, FOV range checks.
- `install/discovery.test.ts`:
  - temp-dir Steam roots and a second library, the full order settings → env → steam → ubisoft → default, build id for a settings dir, Ubisoft registry candidates, `reg query` parsing, newest GameSettings profile, FOV import once / user-changed / persisted
  - with `R6_REAL`: real Steam detection (build, version, 30 matches) and the real DefaultFOV
- `settings/store.test.ts`: atomic and coalesced writes, v0 migration, newer-schema preservation, sanitiser, patch resets, prototype-key stripping, first run, corrupt file, unreadable file is never overwritten, mock in-memory, meta.
- `library/summaryCache.test.ts`: size+mtime keys, build-id invalidation, per-round stats survive summary refreshes, corrupt or memory-only cache.
- `library/archive.test.ts` (temp dirs): copy with the source byte- and mtime-identical, incremental passes, pending young files, refused unsafe roots, archive-to-self no-op.
- `library/service.test.ts`:
  - source merge and priority, cache across restarts, unreadable matches, `addReplayDir`
  - `getRound` by match/file/folder, a directly opened round's match, stats + warm-up + `library:matchUpdated`
  - round cache memory/disk/invalidation/eviction
  - manual and auto archive (including the retry and refusing a dir inside the game install), archive dir == extra dir
  - chokidar watch (DissectTmp ignored, add/remove → `library:changed`), watcher serialisation
  - mock mode unchanged
- `library/real.test.ts` (`R6_REAL=1`): all 30 real matches with correct map names and scores, a cached second scan, primary round by `matchId`, and the game folder byte-for-byte unchanged.

## E2E evidence

`apps/desktop/e2e/18-library-main.spec.ts`: 1 mock + 2 real tests (`R6_REAL=1`), all passing. The coordinator `smoke.spec.ts` still passes (mock mode unchanged).

- `apps/desktop/e2e/artifacts/18-library-main/mock-library.png`: three mock matches (Villa 4–1, Clubhouse 2–4, Mock House 4–3).
- `…/mock-detail.png`, `…/mock-round.png`: the mock round opens in the player (HUD, 3D view).
- `…/real-library.png`: the 30 real matches, newest first (Villa 5–3, Clubhouse 4–1, Fortress 5–3, …), win/loss bars, dates.
- `…/real-detail.png`: Villa detail with round buttons R1 0–1 … R8 5–3, consistent with the final 5–3. The scoreboard is empty until stats exist (see integration needs).
- Real e2e log:
  - `30 matches, steam Y11S3_Alpha04 build 26619377, fov 90`
  - `R6_OPEN_REPLAY → Match-2026-11-26_21-21-48-3440 R1, 8 rounds`
- Unit-test scratch goes under `%TEMP%\r6-e2e\18\*` and is removed after the tests.

## Contract changes (additive only)

`packages/shared/src/contracts/ipc.ts`:

- `InstallInfo` gained the optional fields `version?: string`, `buildId?: string` and `replayCount?: number`.
- `IpcEventMap` gained a new event, `'library:matchUpdated': MatchDetail`, emitted when background parsing completes a match's stats.

Main-process augmentation (not a contract): `MainServices.settingsStore` (`SettingsStore`: `onChange`, `getMeta`/`setMeta`, `firstRun`) and `MainServices.libraryService`.

## Integration needs

- **Unit 21 (library UI):**
  - Listen for `library:matchUpdated` and invalidate `library:match:<id>` (or merge the payload), so the match scoreboard fills in after the background parse.
  - Optionally show `archived` and `source` badges and an "Archive" action (`library:archiveMatch`).
  - Optionally show progress from `library:scanProgress`.
- **Unit 20 (settings / first run):**
  - Archiving is opt-in: add an "Archive folder" picker (`app:showOpenDialog({ directory: true })` → `settings:update({ library: { archiveDir } })`); `archiveEnabled` is the switch.
  - Provide a "Replay folders" add button (`library:addReplayDir`).
  - First run can show `install:detect` (`source`, `version`, `replayCount`, `defaultFov`).
  - To clear an optional path, send `null` (or `undefined`).
- **Unit 05:** `encodeRound`/`decodeRound`/`ROUND_CACHE_VERSION` back the round disk cache. Bump the version on format changes; a version mismatch is treated as a cache miss.
- **Coordinator:** `ownership.json`/BRIEF say "opt-in archive", while `defaultSettings().library.archiveEnabled` is `true`. I kept the frozen default and made a chosen `archiveDir` the opt-in. If you prefer `archiveEnabled: false` by default, that is a one-line contract change.

## Dependencies needed

None. This uses the existing `chokidar` 6 (already bundled into main by the electron-vite config).

## Known gaps

- `bun run lint` fails only on the pre-existing formatting of `docs/units/BRIEF.md` (coordinator-owned, untouched). Every unit-18 file passes Biome; the remaining items are warnings in other units' renderer code.
- With the scaffold decoders, parsed rounds have no kill events, so match stats are zeros until units 01–05 land. The build-id key invalidates the cached stats once they do.
- The Ubisoft Connect path is covered by tests with a fake registry; this machine only has the Steam install.
- ~~Double-clicking a `.rec` or a second-instance argv (`open-file`) is not wired.~~ Fixed: `main/index.ts` handles `second-instance` and macOS `open-file` (`openReplay`), covered by `e2e/31-open-replay.spec.ts`.

## Follow-up: archiving is opt-in by default

- `defaultSettings().library.archiveEnabled` is now `false` (`packages/shared/src/contracts/settings.ts`), matching BRIEF/`ownership.json`. Fresh installs store `archiveEnabled: false`.
- Files written while the default was `true` stored `archiveEnabled: true` without an `archiveDir`. On load, `SettingsStore` turns that off (`normalizeLoadedSettings`) and writes the file back, so the stored value matches the Settings toggle. No schema bump is needed. A stored `true` with an `archiveDir` is kept. A file that names an `archiveDir` but omits `archiveEnabled` (v0 or hand-edited) archived under the old default, so it loads as `true`. A file from a newer schema is left as it is.
- The normalisation runs on load only, not in `sanitizeSettings`, so a patch can still set `archiveEnabled` before the folder arrives (the service tests and the toggle's own `{ archiveEnabled: true, archiveDir }` write rely on this).
- The service gate (`!mock && archiveEnabled && (archiveDir || autoArchiveDefault)`, with `autoArchiveDefault: false`) remains a second guard. "Reset section" for Game restores `d.library`, which is now archive-off with the folder cleared.
