# Unit 80: builds-ui

The Settings **Game files** section, the Steam QR sign-in dialog and download progress, in the app's existing
Options look (setting groups, hover rows with the accent bar, the right-hand hint panel, badges, `Modal`).

## What was built

All of it is under `apps/desktop/src/renderer/src/features/builds/`.

- **`store.ts`** is a zustand store in the style of `firstRun/jobs.ts`.
  - It loads `depot:getStatus`, then subscribes once to `depot:status`, `depot:progress` and `depot:qr` through the
    `data/events.ts` bridge (one bridge listener per event).
  - It polls the status every 2 s while a job is active or the tool is downloading, so a missed event never leaves
    a row stuck.
  - Snapshots are ordered: an in-flight `getStatus` answer is dropped when a pushed status, a delete or a
    tool/login answer arrived after the request.
  - While a QR login runs, a snapshot never turns the local "pending" login back to "none".
  - Tool, login and builds stay `undefined` until the service answers, and the UI shows "Unknown" rather than
    inventing "Not installed".
  - The local install comes from the shared `install:detect` store (`shell/install`), not a second detect call.
- **`model.ts`** holds the pure, unit-tested logic:
  - job merging (newest `updatedAt` wins; a job the status no longer lists is kept for 10 s while active, then
    dropped);
  - smoothed transfer rate (exponential smoothing, falling back to the average since the start), ETA and
    formatting;
  - scope labels (`core` → Core files, `map:<worldId>` → Map · Clubhouse, `all` → Full game);
  - build completeness, and the optional `InstallInfo.season/code/manifests` handled defensively;
  - QR geometry: the SVG path is one rectangle per horizontal run of dark modules, offset by a 4-module quiet
    zone, scaled by a whole-pixel factor.
- **`LoginDialog.tsx`**:
  - `requestDepotLogin(): Promise<boolean>` opens the dialog, starts `depot:login`, and draws each `depot:qr` as
    an SVG (black on `#FFFFFF`, `shape-rendering="crispEdges"`, integer px per module, a white quiet zone; 29
    modules → 37 × 7 = 259 px). Each new prompt replaces the code.
  - The dialog shows a countdown to the next code (`expiresAt`, else 30 s after arrival), the instruction
    "Steam app → Steam Guard → scan" as three numbered steps, and **Cancel** (`depot:cancelLogin`).
  - It closes and resolves `true` when `depot:login` returns `remembered`, and resolves `false` on cancel.
  - A failed login stays open with its reason, **Try again** and **Close**.
  - Concurrent callers share one dialog, and a call resolves `true` at once if a login is already remembered.
  - QR events are accepted only while this renderer's `depot:login` is in flight, never after an error or a
    cancel.
  - There is no password field anywhere.
  - Because unit 81's screens call it, the dialog mounts in its own small React root (with `MotionConfig` for
    reduced motion) unless a `<DepotLoginHost/>` is rendered. `App.tsx` and `AppShell` are frozen.
- **`BuildsSection.tsx`** is the section itself:
  - **Local files › Local install.** When found: path, season, `code <n>` and `manifest <359551>` chips (or
    "Build not identified" while unit 76's fields are absent), and the note "No download is needed for replays
    of this build". When not found: "Game files can be downloaded per replay: the core files plus the map that
    replay needs, for the exact game build it was recorded on."
  - **Downloads** (shown only when there are jobs, placed above the options so `openBuildsPanel()` lands on
    them). Each job shows its scope and map, season and build key, %, a progress bar, bytes, files, speed, ETA,
    the state text (queued, getting the tool, signing in, reading the manifest, downloading, verifying, done,
    error, cancelled) and **Cancel** (`depot:cancel`). A failed job shows its reason in red (for example
    "manifest unknown for build 10030685"). Finished jobs can be dismissed.
  - **Steam downloads.**
    - DepotDownloader: status (not installed, downloading with % and a bar, ready with `v<version>` and its
      path, error) and **Install / Reinstall / Retry install** (`depot:installTool`).
    - Tool path: a file `PathPicker` for `.exe` (`app:showOpenDialog`, then `depot:setToolPath`); clearing it
      sends `null`, which returns to the pinned release.
    - Steam account: not signed in, waiting for scan, signed in with the username, or the error with its text,
      plus **Sign in with Steam app** and **Sign out** (`depot:logout`).
    - Download automatically (`settings.depot.autoDownload`, default off). Its text says it applies only when no
      local install or downloaded build has the files.
    - Parallel downloads (`settings.depot.maxDownloads`, options 1 to 32, default 8).
  - **Downloaded builds.** Each row shows season, key, `code` chips, scope chips, completeness ("Complete" or
    "Partial · 31/52 files"), size and **Delete**. Delete asks for confirmation, then calls `depot:deleteBuild`.
    Only `source: 'depot'` builds can be deleted. The group header shows the count and total size.
  - A **"Game downloads unavailable"** banner (with Retry) appears when `getStatus` fails, or when the preload
    refuses the event subscriptions.
- **`transport.ts`** is the e2e seam. `depotInvoke` and `depotSubscribe` wrap the bridge. In `launch.e2e` runs
  only, the `depot.inject` test hook can:
  - stub chosen `depot:*` answers;
  - make an answer reject (`{ error }`);
  - hold an answer until released (`{ hold: true }`, used for a pending `depot:login`);
  - emit `depot:*` events;
  - list the invokes seen.
- **`index.ts`** exports `openBuildsPanel()`, which calls `openSettings('builds')` (the existing deep-link
  pattern: it sets the section, then `navigate('settings')`), and `requestDepotLogin()`. It also exports
  `BuildsSection`, `DepotLoginHost`, `QrCode` and the store hooks.
- **Settings hooks** (`features/settings/**`):
  - a `'builds'` section id, labelled "Game files" and placed after "Game & replays";
  - its intro text;
  - `sectionDefaults('builds')`, which resets only the two download options;
  - the render line in `SettingsScreen`;
  - `'builds'` added to the tab-walk test.

## Findings

1. **Blocker for integration: the preload refuses every `depot:*` channel.** Resolved on master (e226a39):
   the preload regex includes `depot`. The text below records the state at the time.
   - `apps/desktop/src/preload/index.ts` (frozen, owned by no unit) has its own copy of the allow-list,
     `/^(app|install|library|settings|assets|sound):[A-Za-z]+$/`, without `depot`. The `phase5` scaffold added
     `depot` only to `IPC_CHANNEL_PATTERN` in `contracts/ipc.ts`.
   - In the real app, every `invoke('depot:…')` rejects with `blocked channel depot:getStatus`, and `on('depot:…')`
     throws synchronously.
   - The e2e run against the real stub service shows exactly this (`real-default.png`). The UI handles it: a
     banner, and "Unknown" for tool and login.
   - **Coordinator fix:** add `depot` to the preload regex, or import `IPC_CHANNEL_PATTERN`. This affects units
     75 and 81 too.
2. **`ownership.json` fails `bun run lint` at `phase5`** (Biome: "Formatter would have printed…"). This file is
   frozen, and `bun run format` rewrites it, so I restored it before each commit. It is the only lint error;
   the 3 warnings are pre-existing (`data/index.ts`, `Viewport3D.tsx`).
3. **Numbers:**
   - Unit tests: 21 in `builds.test.tsx`, plus the settings suite, 36 in total for both files.
   - Full suite (`R6_WORKER=1 bun run test`): 183 files passed and 36 skipped; 1870 tests passed and 163 skipped.
   - e2e: 2 Playwright tests, about 10 s, 11 screenshots.
   - QR: a 29-module code is drawn at 7 px per module (259 px with the quiet zone) in a 264 px box.
   - Rate check: two events 2 s apart with 96 MB more done show 48.0 MB/s.
4. Unit 75's stub answers `depot:getStatus` with `tool: missing` and `login: none`. Through the real preload it
   cannot be reached at all (finding 1).

## E2E evidence

Run: `bun run --cwd apps/desktop e2e 80-builds-ui.spec.ts`. Both tests pass, with no console errors. Logs are in
`%TEMP%\r6-e2e\80\e2e-run*.log`.

The screenshots are in `apps/desktop/e2e/artifacts/80-builds-ui/`, and I read each one:

| File                       | State                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `tool-missing.png`         | No install, tool "Not installed" with Install, "Not signed in" with Sign in with Steam app                    |
| `tool-downloading.png`     | Tool downloading, 64% with its bar                                                                            |
| `login-qr.png`             | QR dialog: crisp black-on-white code with quiet zone, the three steps, "New code in 24 s", Cancel             |
| `login-qr-rotated.png`     | After a `depot:qr` rotation: new code, countdown reset to 30 s                                                |
| `remembered.png`           | Tool ready v3.4.0 with path, "Signed in" `<user>`, Sign out                                                   |
| `job-downloading.png`      | Core files at 35%: bar, 2.2 GB / 6.2 GB, 18 / 46 files, 48.0 MB/s, ETA 1:26, Cancel; queued "Map · Clubhouse" |
| `build-listed.png`         | Two builds: 10030685 Partial 31/52 (Core files, Map · Clubhouse) 9.4 GB; 10048442 Complete 12.1 GB            |
| `build-delete-confirm.png` | The delete confirmation                                                                                       |
| `error.png`                | Failed job "manifest unknown for build 10030685", tool SHA-256 error with Retry install                       |
| `error-job.png`            | The same, scrolled to the job and the login error                                                             |
| `login-error.png`          | Failed QR login kept open with its reason, Try again and Close                                                |
| `real-default.png`         | Real (stub) service through the real preload: "Game downloads unavailable: blocked channel depot:getStatus"   |

The QR in the screenshots is a QR-shaped rendering fixture (finder, timing and alignment patterns plus random
data). It is not a decodable code. No real QR login was started.

## Contract changes

None. All `depot:*` types are used exactly as `phase5` defines them.

## Integration needs

- ~~**Coordinator:** the preload allow-list must include `depot` (finding 1).~~ Done (e226a39).
- **Unit 75** (`depot:*` service; coded against the stub and contract):
  - `depot:setToolPath` should also persist `settings.depot.toolPath`. The picker shows that value as the
    override.
  - Push `depot:status` when the tool's state or progress changes. The UI also polls while the tool is
    downloading.
  - `depot:login` should resolve only when the login ends (`remembered`, `error`, or `none` after
    `depot:cancelLogin`), with `depot:qr` events in between.
  - `DepotQrPrompt.expiresAt` is read as epoch ms; without it, the countdown assumes 30 s.
  - `GameBuild.scopes` entries are `core`, `map:<worldId>` and `all`.
- **Unit 76:** the install row reads `InstallInfo.season`, `code` and `manifests['359551']`. Until those are set
  it shows "Build not identified".
- **Unit 81:**
  - Call `requestDepotLogin()` when `ReplayBuildNeed.missing === 'login'`. It needs no host component.
  - Call `openBuildsPanel()` for "Manage game files".
  - The download progress rows are exported as `JobRow` from `BuildsSection.tsx` if they are useful there.

## Dependencies needed

None.

## Known gaps

- ~~The real flow is untested end to end, because the preload blocks `depot:*` and unit 75 is a stub.~~ Fixed
  since: the preload allows `depot:*` and unit 75's service is real; `e2e/75-depot-service.spec.ts` drives it
  through the bridge with a real DepotDownloader env, and this unit's "real (stub) depot service" test now
  reaches it. The QR login, download and delete states in the screenshots are still injected through the e2e
  seam, because they need a Steam login and the network.
- No scannability check: no QR encoder or decoder is available without new dependencies. Rendering follows the
  usual rules (4-module white quiet zone, pure black on white, whole-pixel modules, no anti-aliasing).
- The mock main reports no install, so the "Local install: found" state is covered by unit tests only, not by a
  screenshot.
- The username is shown as the service reports it. The tests and screenshots use `<user>`.
