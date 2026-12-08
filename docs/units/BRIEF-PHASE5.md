# Phase 5 worker brief (units 72–81): game downloads and older versions

This brief applies to every phase-5 unit, alongside the unit's own task. Read it fully, then read
`docs/units/BRIEF.md` (the phase-1 brief). Its toolchain, safety, licence and style rules still apply
unless this page says otherwise.

## The user's goal (verbatim)

> Implement DepotDownloader support (aka downloading the files) and older versions support. Added
> "MatchReplay" for some replays to test with.
>
> DepotDownloader shouldn't need logins for a free game, so use real depotdownloader. only if it cant find
> game files
>
> They are not current. There has been already a new update.

The user chose:

- **Older versions, part (a).** A replay recorded on an older game build is rendered with _that build's_
  files, downloaded by manifest.
- **Older versions, part (b).** Older `.rec` formats parse, or fail with a clear message.
- **DepotDownloader.** It is auto-downloaded (a pinned release with a SHA-256 check), and its path can be
  overridden.
- **Fallback only.** DepotDownloader is used only when no local install or downloaded build serves a replay.
  Then it downloads an on-demand subset: the core files plus the maps that are needed.
- **Login.** Steam refuses anonymous access (see below), so the login is a **Steam mobile app QR code only**.
  The app never asks for or sees a password.
- **Testing.** Use the real DepotDownloader with the user's remembered login, and the real parser on
  `MatchReplay/`.

## Facts the coordinator verified (2026-12-08)

### DepotDownloader

DepotDownloader 3.4.0 (`DepotDownloader-windows-x64.zip`, SHA-256
`41c9e9f0df54b3ad02e67a11726756e5c73283bd7c2e1b04acfa5ae4c2ed3767`) is a self-contained single exe, so no
.NET is needed. It is unpacked at `<repo>/.cache/depotdownloader/DepotDownloader.exe`. `.cache/` is
gitignored; from a worktree, use the main checkout's path. Git Bash's `tar` cannot read the zip, but
`C:\Windows\System32\tar.exe -xf` can.

**Anonymous access is refused.** `-app 359550` (also with `-depot 359551` or `377237`) prints
`App 359550 (Tom Clancy's Rainbow Six Siege) is not available from this account.` and exits.

**QR login works.** `-qr -remember-password` prints a QR code drawn in CP437 full blocks (`0xDB`, two
characters per module, a 4-module quiet zone). It is reprinted after `The QR code has changed:` about every
30 s. On success it prints
`Success! Next time you can login with -username <name> -remember-password instead of -qr.`

**After a QR login.** In our run, the process then stalled with `-manifest-only` and stdin attached. It ran
normally with `-username <name> -remember-password` and stdin set to `/dev/null`. Unit 72 must handle this:
close stdin, and treat "login ok, then silent" as a step it can retry with `-username`.

**Where the remembered login lives.** DepotDownloader keeps it in .NET IsolatedStorage, under
`%LOCALAPPDATA%\IsolatedStorage\…\Url.<hash>\AssemFiles\account.config`. The store is keyed by the exe's
location, so a copy of the exe at another path does **not** see the login. Unit 72 installs the tool once
at a fixed path. In tests, always use the coordinator's exe through `R6_DEPOT_TOOL`, which is already logged
in.

**The username.** It is in `<repo>/.cache/depotdownloader/username.txt`. Pass it as
`R6_DEPOT_USERNAME="$(cat …/username.txt)"`. **Never write it into a committed file, a report, a test or a
log line.** Write `<user>` instead.

### Depots of app 359550 (from `-manifest-only`)

| Depot  | What it is                                                                                | Live manifest (date)                      |
| ------ | ----------------------------------------------------------------------------------------- | ----------------------------------------- |
| 359551 | The game: `RainbowSix.exe`, 285 `.forge` files; 483 files, 52,963,963,405 bytes           | 4626296325385318099 (2026-11-25 22:52:33) |
| 377237 | Support: `359550_install.vdf`, `defaultargs.dll`, `streaminginstall.ini`, readmes; 5.7 MB | 3411406870158493012 (2026-11-25 22:54:33) |
| 359552 | A readme (2016)                                                                           | 5936426082516413629                       |

Without `-depot`, `-app 359550` also walks the redistributable depots of app 228980 and depot 1716751 of
app 1716750 (a 263 MB `UbisoftConnectInstaller.exe`). Always pass `-depot`. Real listings are in
`docs/research/depot/`, in DepotDownloader's format:

- a header block: `Manifest ID / date`, `Total number of files`, `Total bytes on disk`;
- then rows of `Size Chunks SHA Flags Name`, where flags `40` is a directory, `100` the install script and
  `0` a file. Paths use backslashes.

### Builds and replays

Replay headers carry `version` (`Y11S3_Alpha04` for all 35 matches) and a build `code`:

- **Code 10030685:** 23 matches, 2026-11-21 … 11-25 22:12.
- **Code 10048442:** 12 matches, 2026-11-26 … 11-30.

> **Correction (unit 73, merged):** both codes are the **same Steam build**, Y11S3.3: content manifest
> 359551 `531256703915714247` and support manifest 377237 `5625441307329154784`, public 2026-11-12 … 12-01. The
> code changed without a depot change. The live manifest 4626296325385318099 is **Y11S4**: it was created 11-25
> 22:52 but became public only on 2026-12-01, and no replay has its code yet. An earlier draft of this brief said
> 10048442 was the live build; that was wrong. See `docs/research/game-builds.md`.

So one season spans several builds, and builds are keyed by the replay `code` and the 359551 manifest, not by
season. The 10030685 build's manifest ids are not known yet; unit 73 finds them (SteamDB's depot manifest
history, or other cited sources). `GAME_BUILDS` in `packages/game-data/src/builds.ts` holds what is known.

### Replay corpus and environment

- `MatchReplay/` (repo root, gitignored) holds 35 matches. `testEnv()` finds it when there is no game
  install: `R6_REPLAY_DIR` falls back to the nearest `MatchReplay` walking up from cwd, which works from
  worktrees.
- New flag `testEnv().realReplays` (`R6_REAL=1` and the replays exist) gates the rec-parser real tests.
  They need no game files.
- `MatchReplay/Match-2026-11-30_21-40-24-4668/…-R05.rec` (744,376 B) is **truncated**:
  `readContainer` throws `read past end`, and `melee.real.test.ts` fails on it. Unit 78 handles it: report
  it, never crash, keep the test meaningful. `R02` of the same match (697 KB) is also small; check it.
- This machine has **no Siege install, no Steam client and no Oodle DLL**. Forge real-data tests and map
  builds cannot run here. Files can be downloaded and checked by size and SHA-1, but not decoded. Say so in
  your report and never fake it.
- `node` is at `C:\Program Files\nodejs` and is not on Git Bash's PATH, so start each shell with
  `export PATH="/c/Program Files/nodejs:$PATH"`. `gh` is not installed.

## Shared contracts (coordinator, in `phase5`)

- **`packages/shared/src/contracts/depot.ts`**
  - Types: `GameBuild`, `DepotToolStatus`, `DepotLogin`, `DepotQrPrompt`, `DepotDownloadRequest`,
    `DepotJob`, `DepotStatus`, `ReplayBuildQuery`, `ReplayBuildNeed`, `ReplayFormatSupport`,
    `DepotSettings`.
  - IPC `depot:*`, with events `depot:status`, `depot:progress` and `depot:qr`.
  - Optional fields: `InstallInfo.season/code/manifests`, `MatchSummary.season/code/format/formatReason`,
    `Settings.depot?`.
  - `IpcDomain` now includes `depot`.
- **`packages/shared/src/contracts/assets.ts`**: `AssetBuildOptions { buildKey? }`, and
  `JobRequest.buildKey?`. `assets:ensureMapScene` and `assets:ensureCharacters` take an optional second
  argument, `AssetBuildOptions`.
- **`apps/desktop/src/main/depot/contracts.ts`**
  - `DepotLine` (parsed tool output), `DepotRunOptions`, `DepotRunResult`.
  - `DepotToolApi` (unit 72), `DepotServiceApi` (`ctx.use('depot')`, unit 75) and `BuildResolverApi`
    (`ctx.use('builds')`, unit 76).
  - `MainServices.assets.ensureMapScene(worldId, opts?)`.
- **`packages/rec-parser/src/core/version.ts`** (real code): `parseGameVersion`, `compareGameVersions`,
  `UnsupportedReplayError`.

Change these only additively: new optional fields or new members. Report every change.

## Stubs (filled in by their owners; everyone else codes against their signatures)

| Stub                                                     | Owner | Exports                                                                                                                                    |
| -------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/desktop/src/main/depot/tool/index.ts`              | 72    | `DEPOT_TOOL_RELEASE`, `ensureTool`, `runDepot`, `parseDepotLine`, `depotTool`                                                              |
| `packages/game-data/src/builds.ts`                       | 73    | `SIEGE_APP_ID`, `SIEGE_DEPOTS`, `GAME_BUILDS`, `seasonOfVersion`, `compareSeasons`, `buildForCode`, `buildForManifest`, `manifestsForCode` |
| `packages/forge/src/depot/index.ts`                      | 74    | `parseManifestListing`, `selectDepotFiles`, `toFilelist` and the types                                                                     |
| `apps/desktop/src/main/depot/index.ts`                   | 75    | `registerDepot(ctx)`: every `depot:*` handler plus `ctx.provide('depot')`                                                                  |
| `apps/desktop/src/main/install/builds.ts`                | 76    | `registerBuilds(ctx)`: `ctx.provide('builds')`; the live install serves everything                                                         |
| `packages/rec-parser/src/legacy/index.ts`                | 79    | `isLegacyFormat`, `parseLegacyRound`                                                                                                       |
| `apps/desktop/src/renderer/src/features/builds/index.ts` | 80    | `openBuildsPanel()`, `requestDepotLogin()`                                                                                                 |

## Units

| NN  | Slug             | One line                                                                                            |
| --- | ---------------- | --------------------------------------------------------------------------------------------------- |
| 72  | depot-tool       | Get, verify and run DepotDownloader; parse its output (progress, QR, errors); QR login              |
| 73  | build-catalog    | Build catalog: header code ↔ season ↔ depot manifests (find 10030685's manifests), with sources     |
| 74  | depot-filelist   | Parse manifest listings; choose the core and per-map file subsets; emit the `-filelist`             |
| 75  | depot-service    | Builds store, download queue, login state, `depot:*` IPC; download only as a fallback               |
| 76  | build-resolution | Which build serves a replay; library keeps old and unsupported replays; opening routes to the build |
| 77  | asset-per-build  | Asset jobs, caches and forge indexes per build; the live install's caches stay valid                |
| 78  | rec-version      | Version profiles and dispatch, clear unsupported errors, truncated files, `cli versions`            |
| 79  | rec-legacy       | Pre-Y11S3 formats from r6-dissect (MIT): header, players, kill feed, outcome                        |
| 80  | builds-ui        | Settings "Game files": tool, QR login dialog, builds, download progress                             |
| 81  | library-ui       | Build/season badges, "game files needed" states, download action, loading stage                     |

Owned paths are in `ownership.json`, which also lists the shared and reported paths.

## Setup, gates, e2e

```
export PATH="/c/Program Files/nodejs:$PATH"
bun install --frozen-lockfile
node scripts/guard.mjs
# gates before every commit
bun run typecheck && bun run lint && R6_WORKER=1 bun run test
bun run check-owned <NN> --base phase5
```

**Real replays:**

```
R6_REAL=1 bunx vitest run --project rec-parser
bun run --cwd packages/rec-parser cli match "C:/Users/Windows/R6-replay-viewer/MatchReplay/Match-2026-11-26_21-21-48-3440"
```

**Real DepotDownloader.** Set up:

```
export R6_DEPOT_TOOL="C:/Users/Windows/R6-replay-viewer/.cache/depotdownloader/DepotDownloader.exe"
export R6_DEPOT_USERNAME="$(cat C:/Users/Windows/R6-replay-viewer/.cache/depotdownloader/username.txt)"
export R6_DEPOT_BUILDS_DIR="$TEMP/r6-e2e/<NN>/builds"
```

Rules for the real tool:

- **Budget:** use `-manifest-only` freely. Download at most about 500 MB of real files per unit; small
  forges and `streaminginstall.ini` are good choices. Never a full depot.
- **One instance at a time per login**, or pass a unique `-loginid <n>` (use your unit number). Ten units
  share one account.
- **Never start a QR login yourself.** Only the user can scan it, and the login is already remembered. If
  `R6_DEPOT_USERNAME` stops working, say so in your report.
- Gate real-tool tests behind `R6_DEPOT_TOOL` and `R6_DEPOT_USERNAME` being set, the way `R6_REAL` gates
  the others. CI has neither.

**UI.** Write `apps/desktop/e2e/<NN>-<slug>.spec.ts` with
`launchApp({ mock: true, env: { R6_DEPOT_TOOL, R6_DEPOT_USERNAME, R6_DEPOT_BUILDS_DIR } })`. Drive the flow,
call `shot(page, '<NN>-<slug>', '<step>')` at each step, end with `expectNoConsoleErrors`, and run it with
`bun run --cwd apps/desktop e2e <NN>-<slug>.spec.ts`.

**Outputs** go to `%TEMP%\r6-e2e\<NN>\`.

**Never:**

- write into a game install;
- commit replays, game files, DepotDownloader binaries, `account.config` or the username;
- copy any of DepotDownloader's GPL-2.0 code. Calling its CLI is fine.

## Report

Write `docs/units/<NN>-<slug>.md` with these sections:

- what was built;
- findings, with numbers;
- e2e evidence paths;
- contract changes;
- integration needs: what you need from another unit, and which stub you coded against;
- dependencies needed (normally none);
- known gaps.
