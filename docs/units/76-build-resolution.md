# Unit 76 — build-resolution

Which game build serves a replay; the library keeps old and unsupported replays; opening a round routes to the
build (and, with `settings.depot.autoDownload`, queues the missing files as a fallback).

## What was built

**Install identity** (`main/install`)

- `vdf.ts`: `parseAppManifest` now also returns `installedDepots` (depot → manifest, from the acf
  `InstalledDepots` block) and `lastUpdated` (`LastUpdated`, epoch s). New `installedDepotsOf`.
- `discovery.ts`: Steam candidates carry `manifests`/`lastUpdated`; `DiscoveryResult` returns them. A settings or
  `R6_GAME_DIR` dir laid out like a Steam library (`<lib>/steamapps/common/<dir>` + `<lib>/steamapps/appmanifest_359550.acf`
  whose `installdir` names it) gets its build id and manifests from that acf (`appManifestNear`).
- `identity.ts` `installIdentity`: code + season from the catalog (`buildForManifest('359551', …)`), else from the
  newest replay header of the install's own MatchReplay folder. With a manifest that the catalog lacks, the replay
  (code and season) only counts when it was recorded after the acf's `LastUpdated` — an install updated since its
  last replay gets no guessed code.
- `index.ts`: `InstallInfo.manifests/season/code` are filled; `R6_REPLAY_DIR` overrides the replay folder (also
  with no game install, so the library lists `MatchReplay/` on this machine). `gameInfo.replayDirInfo` also returns
  the newest replay's `code` and `startTime`.

**`registerBuilds` / `BuildResolverApi`** (`install/builds.ts`, `createBuildResolver` is testable without Electron)

- `list()`: the detected install as `live` (label `Steam install · Y11S3 · 10048442`, `source`
  steam/settings/env, `codes`, `season`, `manifests`, `buildId`, `scopes: ['all']`), then `ctx.use('depot').builds()`.
- `resolve({ version, code, worldId })`, never downloads:
  1. a local install whose code matches → `available`, `buildKey: 'live'`;
  2. a local install when the code is unknown on either side but the season matches → available, `reason` starts
     with `weaker match: …`;
  3. a downloaded build with the code whose `scopes` cover `core` + `map:<worldId>` (or `all`);
  4. else `missing`: `manifest` (no code, or `manifestsForCode` has none) → `tool` (no depot service, or tool
     `error`) → `login` (login not `remembered`) → `map` (build has `core` but not the map; `buildKey` set) →
     `build`. `reason` always says what the install is (`the game install is build 10048442` / `no game install found`).
  - Fallback rule: local installs are checked first, so a download is never recommended when local files serve.
- A missing or throwing depot service counts as "no downloads" (`list` still works).

**Library** (`main/library`)

- `format.ts`: `identifySummary` adds `code` (first readable round header), `season` (`parseGameVersion`) and
  `format` to every summary; a summary that already has them (unit 78) keeps them. `formatOfVersion`: Y10S1+ is
  `full`; older is `legacy` when `isLegacyFormat` claims it (unit 79), else `unsupported` with a reason;
  unparseable versions are `full` (as instructed).
- A match whose `summarize` fails is **kept**: `fallbackSummary` reads each round header in main (header-only),
  lists unreadable rounds from their files, and sets `format: 'unsupported'` + `formatReason` (the error, e.g. the
  `UnsupportedReplayError` message) when no header reads, else the version's format with
  `N of M round(s) unreadable: …`. Fallbacks are not disk-cached, so the next scan retries.
- `getRound`: an `unsupported` match fails immediately with `This replay's format is not supported: <reason>`;
  a round that fails to parse fails alone (`<file> is incomplete or damaged (read past end); the match's other
  rounds can still be opened` for truncation errors). Warm-up skips unsupported matches.
- `getRound` sets `RoundData.build` from `ctx.use('builds').resolve` (real rounds only; mock rounds get none).
  With `settings.depot.autoDownload` and `missing` `build`/`map`, it queues `depot.download({ code, scope: 'core' })`
  (only for `build`) and `{ code, scope: 'map', worldId }`, without waiting for them; `build.jobId` is the map job.
  Requests for the same code/scope/map join the job in flight until `depot.waitFor` resolves. A refused download
  (the unit-75 stub throws) keeps the round loading, with `download not started: …` in `build.reason`.
- `library:roundProgress`: one `{ phase: 'assemble', step: 'gameFiles', message }` before `transfer` whenever the
  round is not served locally (`Game files: downloading build 10030685 (core files + map) in the background`,
  `Game files: download not started (…)`, or `Game files: <reason>`).
- `SUMMARY_CACHE_VERSION` 1 → 2 (old summaries lack season/code/format).

## Findings (numbers)

- **35 matches listed**, all `Y11S3_Alpha04`, `format: 'full'`: **23 × 10030685** (2026-11-21 … 11-25) and
  **12 × 10048442** (11-26 … 11-30). The truncated match `Match-2026-11-30_21-40-24-4668` is listed with 5 rounds.
- **Truncated rounds open.** `parseRound` already degrades: the header data loads and the frame stream is skipped
  with a warning. **R05** (744,376 B): `container: frame stream unreadable: read past end (744372+8 > 744376)`.
  **R02** (696,939 B) is truncated too: `read past end (696937+4 > 696939)`. Both open with 10 players and the
  header duration (184 s / 203 s) but no tracks. R01, R03 and R04 parse fully.
- **resolve() results** (real replays, worldId from the match):

  | Situation                                            | 10048442                                    | 10030685                                                    |
  | ---------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------- |
  | No install (this machine), depot stub                | `missing: 'login'` (needs a Steam QR login) | `missing: 'manifest'` (catalog has no manifests)            |
  | Fake live install (acf manifest 4626296325385318099) | **available, `buildKey: 'live'`**           | `missing: 'manifest'`, "the game install is build 10048442" |

  The fake install's code comes from the catalog (`codeFrom: 'catalog'`); `install:detect` returns
  `{ exists, source: 'env', code: 10048442, season: 'Y11S3', manifests: { 359551: … } }`.
- Lint at `phase5` already fails on `ownership.json` (biome formatter); `bun run format` rewrites it. I left it as
  it is (frozen file). Typecheck, tests (1869 passed) and `check-owned 76` pass.

## E2E evidence

- `%TEMP%\r6-e2e\76\real-replays.json` — `builds.real.test.ts` (`R6_REAL=1`): all 35 matches with season/code,
  the resolve table, the truncated match's 5 rounds, a 10030685 round's `RoundData.build`.
- `%TEMP%\r6-e2e\76\e2e-evidence.json` — Playwright `76-build-resolution.spec.ts` (real mode, `R6_REPLAY_DIR` =
  `MatchReplay/`): `install:detect`, `library:list` (35, `{10030685: 23, 10048442: 12}`), `RoundData.build` of a
  10030685, a 10048442 and the truncated R05 round, with the fake install and with none. 2 passed.
- Screenshots: `%TEMP%\r6-e2e\76\shots\01-library-fake-live.png`, `02-truncated-match-detail.png`,
  `03-library-no-install.png` (also `apps/desktop/e2e/artifacts/76-build-resolution/`). The only 404s are the
  hub videos the fake install lacks (`r6asset://game/videos/ui/*.webm`); the spec allows only those.

## Contract changes

- `packages/shared/src/contracts/depot.ts`: `ReplayBuildNeed.jobId?: string` — the download job started for this
  replay's files (autoDownload), to follow with `depot:progress`. Additive.

## Integration needs

- **Unit 75 (depot service; coded against the stub `DepotServiceApi`)**
  - Delegate `depot:resolveReplay` to `ctx.use('builds').resolve(q)` and return `.need`. The stub still answers
    "not implemented".
  - `builds()`: set `codes` and `scopes` (`core`, `map:<worldId>`, `all`); the resolver matches by them. Never use
    the key `live`.
  - `status().login.state === 'remembered'` means downloads can run; `tool.state === 'error'` means they cannot.
    `missing` (not yet downloaded) is treated as "will be fetched by the job".
  - `download()` resolves with the job id immediately; `waitFor(jobId)` resolves when the job ends. The library
    re-queues only after that. Deduping identical requests in the queue is still welcome, because several windows
    or callers can ask for the same files.
- **Unit 73**: once `GAME_BUILDS` has 10030685's manifests, its rounds move from `manifest` to `login`/`build`.
  The install's code depends on `buildForManifest('359551', …)`; a new live manifest missing from the catalog
  leaves the code unknown unless a replay was recorded after `LastUpdated`.
- **Unit 77**: the renderer will pass `RoundData.build.buildKey` (`live` or a downloaded key) to
  `assets:ensureMapScene(worldId, { buildKey })`; `live` must keep using the existing install caches.
- **Unit 78**: `summarizeMatch` may set `format`, `formatReason`, `code` and `season`; the library keeps them.
  Throw `UnsupportedReplayError` for formats it cannot read, and the library lists the match as `unsupported`
  with that message. The truncated R02/R05 already degrade to header-only rounds; a clearer "truncated" diagnostic
  in `RoundData` would help the UI.
- **Unit 81 (renderer; not edited here)**. I checked `features/library` against summaries with missing stats and
  fallback summaries. No reads crash: `players`, `rounds`, `teamNames` and `finalScore` are always set, and
  `m.stats?` is optional. The detail view shows "No player stats for this match". The UI should show:
  - a season/code badge per match (`Y11S3 · 10030685`);
  - for `format: 'unsupported'`, a muted row with `formatReason`, Watch disabled, and `mapName: 'Unreadable replay'`
    with `worldId: '0'` for fallback summaries; for `'legacy'`, a "partial" badge;
  - on the loading screen, the `step: 'gameFiles'` progress message;
  - in the player, `RoundData.build`: available → pass `buildKey`; otherwise a "game files needed" state that names
    `missing` (`manifest`: not downloadable yet; `login`: open the QR login; `build`/`map`: Download; `jobId`:
    follow `depot:progress`).

## Dependencies needed

None.

## Known gaps

- No game install, Oodle or depot service here, so a downloaded build has never served a round. Scopes and
  `buildCovers` are tested with fake `GameBuild`s only.
- The resolver cannot check that the install really holds a map's forge; an install is trusted for every map.
- A Ubisoft Connect install has no depot manifests. Its code comes only from its newest replay, and the
  `LastUpdated` guard doesn't apply to it.
- Fallback (failed) summaries are not disk-cached, so every scan re-summarises those matches.
- `formatOfVersion` treats pre-Y10S1 as unsupported until unit 79's `isLegacyFormat` claims it. That boundary is
  from `version.ts`. The corpus now has Y9S3 replays (4 matches), which the parser decodes in full with its
  `Y9S3` profile ([unit 137](137-y9s3-full.md)); the desktop's copy of the rules is not checked against them.
