# Unit 72: depot-tool

This unit gets, verifies and runs DepotDownloader, and parses its output: progress, QR codes and errors. The
code is in `apps/desktop/src/main/depot/tool/`. It is plain Node with no `electron` import. Unit 75 passes
`userData` in, and vitest runs it directly.

DepotDownloader is GPL-2.0. The app downloads the official release at runtime and runs its CLI. No code is
copied. The wording the parser matches was read from DepotDownloader's public source on GitHub (tag
`DepotDownloader_3.4.0`, files `ContentDownloader.cs`, `Steam3Session.cs` and `Program.cs`) and from real
runs.

## What was built

| File         | Contents                                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`   | The stub's exports, unchanged: `DEPOT_TOOL_RELEASE`, `ensureTool`, `runDepot`, `parseDepotLine`, `depotTool: DepotToolApi`. Plus additive exports (below). |
| `install.ts` | `ensureTool`: override or `R6_DEPOT_TOOL`, otherwise the pinned release (SHA-256 checked) is installed to a fixed path.                                    |
| `run.ts`     | `runDepot`: spawn the tool, parse lines, assemble QR codes, cancel, and handle "login ok, then silent".                                                    |
| `parse.ts`   | `parseDepotLine` (every `DepotLine` kind) and `redactUsername`.                                                                                            |
| `stream.ts`  | `LineSplitter` (CR, LF and CRLF, also across chunks; bytes decoded as Latin-1) and `QrAssembler`.                                                          |
| `args.ts`    | `buildDepotArgs` for unit 75. It has no password parameter.                                                                                                |
| `testing.ts` | Test-only helpers: synthetic QR grids drawn the way DepotDownloader draws them, and a scripted fake tool process.                                          |

### `ensureTool({ userData, override, onProgress })`

- **Override.** `override`, or `R6_DEPOT_TOOL`, must point to an existing file, which is returned as is. A
  missing path throws `DepotDownloader not found at the configured path / R6_DEPOT_TOOL: …`. An empty string
  counts as unset.
- **Pinned release.** Otherwise it downloads `DEPOT_TOOL_RELEASE.url` with `fetch`, hashing the stream as it
  goes. Progress is reported in steps of about 1% (99 reports on the real 33 MB zip) and then a final `1`.
  The download is aborted after 60 s without data (`idleTimeoutMs`). A SHA-256 mismatch throws and installs
  nothing.
- **Extraction.** `C:\Windows\System32\tar.exe -xf` unpacks the zip into `<parent>/.tmp-<ver>-<pid>-<rand>`. A
  marker file `.r6-install.json` (version, sha256, exe size) is written last. The temp dir is then renamed to
  `<userData>/tools/DepotDownloader/3.4.0/` in one step. The zip and the temp dir are always removed.
- **Broken installs.** An install with no marker, or whose exe size differs from the marker, is removed and
  redone.
- **Concurrency.**
  - Two calls in one process share one download. A caller that joins a running install gets its progress
    too.
  - If another app instance finishes the same install first, its copy is kept: it is checked before the
    `rm`, and again if the rename fails.
- **Why the path is fixed.** This is documented in `install.ts`. DepotDownloader keeps the remembered Steam
  login in .NET IsolatedStorage, keyed by the exe's location. The exe must therefore never move. A new pinned
  version means a new path, and so one new QR login.

### `runDepot(tool, args, opts)`

- **stdin.** It is `'ignore'` (the null device) for every run except `-qr`. During a QR login stdin is a pipe,
  and it is closed the moment `Success! …` arrives.
- **Output.** stdout and stderr are read as bytes and decoded as Latin-1. Lines are split on CR, LF or CRLF.
  Each line goes to `opts.onLine(parseDepotLine(raw), raw)`. Blank lines and QR rows are not forwarded.
- **QR codes.**
  - A CP437 `0xDB` byte (or U+2588, if the console is UTF-8) is a dark module. There are two characters per
    module and a 4-module quiet zone.
  - The grid is sent to `opts.onQr({ promptId, modules, expiresAt })` as soon as its last row arrives. The
    process then waits for the scan, so the end of the block cannot be detected from the next line.
  - The size comes from the first dark row, which is the top edge of both upper finder patterns.
  - `promptId` stays the same for every rotation within one run. `expiresAt` is now + 30 s.
  - Each rotation gives exactly one `qrStart { changed: true }`: the repeated start line that follows it is
    consumed.
  - Empty lines (trimmed quiet-zone rows) are accepted.
- **Cancellation.** On `AbortSignal`, the process tree is killed with `taskkill /PID <pid> /T /F`. If taskkill
  fails it falls back to `child.kill()`, and the result has `cancelled: true`.
- **"Login ok, then silent".**
  - After `loginOk`, a watchdog runs until the first `depot`, `manifest` or `progress` line.
  - If the process prints nothing for `silentAfterLoginMs` (default 60 000 ms), it is killed. The result
    carries `stalledAfterLogin: true` and the `username`, so the caller can retry with
    `-username <name> -remember-password`.
  - Once real work starts the watchdog is turned off, because a multi-GB forge prints nothing until it is
    complete.
- **Result.** `{ exitCode, cancelled, error?, username?, stalledAfterLogin? }`.
  - `error` is the first error line.
  - `login` and `network` errors printed while waiting for the scan are cleared by a later `loginOk`. The real
    transcript has `Failed to authenticate … / Unable to get steam3 credentials. / Error: InitializeSteam
    failed` in the middle of a login that then succeeded.
  - A spawn failure gives `error.code: 'other'` with the message `could not start DepotDownloader: …`.

### `parseDepotLine`

**Non-error kinds:**

| Kind        | Lines                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `progress`  | `{0,6:#00.00}% path`. The comma decimal mark of other cultures is accepted.                    |
| `depot`     | `Processing depot N`, `Downloading depot N manifest` and `Downloading depot N`                 |
| `manifest`  | `Manifest <id> (<date>)` and `Already have manifest <id> for depot N.`                         |
| `depotDone` | `Depot N - Downloaded …`                                                                       |
| `total`     | `Total downloaded: …`                                                                          |
| `qrStart`   | The QR start line, with `changed: false`, and `The QR code has changed:`, with `changed: true` |
| `loginOk`   | `Success! Next time you can login with -username <name> …`                                     |

**Error codes:**

| Code           | Lines                                                                                                                                                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notAvailable` | `… is not available from this account`, `Depot N not listed for app`                                                                                                                                                                                                                           |
| `accessDenied` | `Encountered 401/403 for depot manifest/chunk`, `No valid depot key`, `Got depot key … result: <not OK>`, `Insufficient privileges`, wrong branch password                                                                                                                                     |
| `manifest`     | `Encountered 404 for depot manifest`, `Unable to download manifest`, `No manifest request code was returned`, `request code … result: 0`, manifest download errors, `missing public subsection`, branch not found, no depots                                                                   |
| `login`        | `Failed to authenticate with Steam`, `Unable to login to Steam3`, `Unable to get steam3 credentials`, `InitializeSteam failed`, `Access token was rejected`, `has stored credentials. Did you forget …`, Steam Guard, 2FA or email-code prompts, password prompt, `Unable to get license list` |
| `network`      | `Could not connect to Steam after N tries`, `Failed to find any server with chunk`                                                                                                                                                                                                             |
| `other`        | `Error: …` (argument errors), `Warning: Unable to load filelist`, unused arguments, unhandled exception, `App N was not completely downloaded`, file allocate or resize failures                                                                                                               |

Retries that DepotDownloader recovers from on its own stay `text`: `Connection to Steam failed. Trying
again`, `Lost connection … Reconnecting` and `Connection timeout … Retrying.`.

### `buildDepotArgs({ app, depot, manifest, username, qr, rememberPassword, dir, filelist, manifestOnly, validate, maxDownloads, loginId })`

It emits `-depot a b` and `-manifest x y` (several values per flag). It throws on everything DepotDownloader
itself rejects:

- `-qr` together with `-username`;
- `-remember-password` without `-username` or `-qr`;
- a manifest count that does not match the depot count;
- an id that is not a decimal number;
- an empty username, or one containing whitespace or starting with `-`;
- a `-max-downloads` that is not a positive integer;
- a `-loginid` that is not a 32-bit unsigned integer.

## Findings (with numbers)

- **QR geometry, real login transcript.** The transcript is 23,634 bytes. It has 8 QR codes, all 29×29
  modules, each drawn as 37 rows of 74 chars: 4 + 29 + 4 rows, and 8 + 58 + 8 chars. There is one text row per
  module row. Line endings are CRLF.
  - Replayed byte for byte through `runDepot`, it gives 8 `onQr` calls with one promptId, 8 `qrStart` events
    (1 start + 7 changes), 3 mid-login errors that the login clears, and 1 `loginOk`.
  - The final result is `{ exitCode: 0, username: '<user>' }` with no error.
- **Real `-manifest-only -depot 377237` (remembered login, `-loginid 72`).** It took about 3.0 s and exited 0.
  It reported manifest `3411406870158493012 (11/25/2026 22:54:33)`, still the live manifest, and
  `Total downloaded: 0 bytes … from 1 depots`. `Got 21 licenses for account!`.
- **Real `-filelist` download of `streaminginstall.ini`.**
  - The file is 40,239 bytes, with SHA-1 `1158662a4670823e9603073994721822399d84cc`. Both equal the live
    listing row.
  - The transfer was 4,320 bytes compressed. One progress line, at `100.00%`.
  - Only `streaminginstall.ini` and `.DepotDownloader/` were written.
- **Real error classification.**
  - `-manifest 1` on depot 377237 printed `No manifest request code was returned …` (→ `manifest`), then
    `Encountered 401 for depot manifest 377237 1. Aborting.` (→ `accessDenied`), then
    `Unable to download manifest 1 …`. The process exited 1, and `result.error.code` is `manifest`.
  - A redistributable depot with `-manifest 1` printed `Encountered 404 for depot manifest` (→ `manifest`).
- **`ensureTool` with the real pinned release.**
  - It downloaded 33 MB, and the SHA-256 matched the pinned hash.
  - It installed to `<tmp userData>/tools/DepotDownloader/3.4.0/DepotDownloader.exe`, which is 78,840,739
    bytes, the same as the coordinator's copy.
  - `-V` printed `DepotDownloader v3.4.0+c553ef4d…` and `Runtime: .NET 9.0.4`.
  - There were 99 progress reports.
- **Encoding.** The real process writes CP437 (`0xDB`) when its stdout is a pipe. U+2588 from a UTF-8
  console code page is handled too, but untested against the real tool, since this machine uses CP437.

## E2E evidence (`%TEMP%\r6-e2e\72\`)

The username is redacted to `<user>` in every file. `grep -ic <username>` returns 0 for all of them.

- `real-manifest-only.log`: the parsed transcript of the vitest real run, `-manifest-only -depot 377237`.
- `real-filelist.log` and `real-filelist.sha1`: the `streaminginstall.ini` download, with its SHA-1 and size.
- `real-ensure-tool.log`: the installed exe path, its `-V` output and the progress count.
- `run-depot-script.log`: output of the standalone bun script, which calls `runDepot` on the real tool and
  prints every parsed line. It covers:
  - the live listing;
  - two error runs;
  - the real QR-login transcript replayed through `runDepot`, without printing modules.
- `manifest-only/`, `filelist/`, `script/` and `userdata/`: the tool's outputs.

The real tests are in `tool.real.test.ts`. They are gated on `R6_DEPOT_TOOL` and `R6_DEPOT_USERNAME`, and
3 of 3 pass. The unit tests are in `tool.test.ts`: 66 pass. They need no network, except a local HTTP server
for `ensureTool`.

No QR login was started. The real runs used about 33 MB (the zip) plus 4 KB of depot data.

No UI e2e spec was written, because this unit has no UI. Unit 80 owns the login dialog.

## Contract changes

None. `depot/contracts.ts` and `@r6/shared` are unchanged. The following are additive exports from
`tool/index.ts`, and every stub signature is unchanged or widened:

- **`ensureTool` options.** `ensureTool(opts: EnsureToolOptions)`, a superset of the stub's options, with
  `idleTimeoutMs?` and the test-only `release?` and `ignoreEnv?`.
- **`runDepot` options and result.** `runDepot(tool, args, opts?: RunDepotOptions)`, where `RunDepotOptions`
  extends `DepotRunOptions` with `silentAfterLoginMs?`. It returns `RunDepotResult`, which extends
  `DepotRunResult` with `stalledAfterLogin?`.
- **New exports.**
  - `buildDepotArgs` and `DepotArgsOptions`
  - `redactUsername`
  - `QR_START` and `QR_CHANGED`
  - `systemTar` and `toolInstallDir`
  - `ToolRelease`
  - `DEFAULT_SILENT_AFTER_LOGIN_MS`

## Integration needs

**Unit 75 (depot service)** imports the module directly: `import { ensureTool, runDepot, buildDepotArgs,
redactUsername } from './tool'`.

- **Tool install.** Call `ensureTool({ userData: app.getPath('userData'), override: settings.depot?.toolPath,
  onProgress })`, and map the progress to `DepotToolStatus.progress`.
- **QR login.** Run `buildDepotArgs({ app: 359550, depot: 377237, qr: true, rememberPassword: true,
  manifestOnly: true, dir: <scratch>, loginId })`.
  - Forward `onQr` to `depot:qr`.
  - Store `result.username` in `settings.depot.username`.
  - If `result.stalledAfterLogin`, retry the job with `-username <name> -remember-password`. The login is
    remembered by then.
- **Downloads.** Run `buildDepotArgs({ …, username, rememberPassword: true, depot, manifest, dir, filelist,
  loginId, maxDownloads })`.
  - Map `progress`, `depotDone` and `total` to `DepotJob`.
  - Map `result.error.code` to `missing: 'login'` (code `login`) or to a "not available" message (code
    `notAvailable`).
- **Logging.** Pass every raw line you log through `redactUsername(raw, username)`.
- **Tool path.** Never copy or move the installed exe. The remembered login is tied to its path. Point at the
  installed exe or the override.

**Unit 80** draws `DepotQrPrompt.modules`. Each grid has no quiet zone and should be drawn with one.

## Dependencies needed

None.

## Known gaps

- **The QR login itself is not exercised live.** Only the user can scan the code. The QR pipeline was verified
  on the coordinator's real transcript, replayed byte for byte through `runDepot`, and on synthetic grids. The
  post-login stall handling was verified with a fake process.
- **Cross-pipe ordering.** stdout and stderr are separate pipes, so their relative order is not guaranteed.
  `result.error` is "first seen", which may differ from the order in a console.
- **The `expiresAt` value is an estimate.** It is set to 30 s from the coordinator's observation. DepotDownloader
  does not print the real expiry.
- **Untested setups.** A UTF-8 console code page (U+2588) and comma-decimal progress lines are only
  unit-tested.
- **`bun run lint` fails on `ownership.json` as tagged in `phase5`.** This is a Biome format error in a frozen,
  coordinator-owned file, and it predates this unit. `bun run format` rewrites the file. This unit restored the
  file to its `phase5` content, so `check-owned` passes. Every file of this unit passes `biome check`.
- **No game install, Steam client or Oodle DLL on this machine.** That does not limit this unit: it only runs
  the tool and checks files by size and SHA-1.
