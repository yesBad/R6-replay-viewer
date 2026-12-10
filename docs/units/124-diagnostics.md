# Unit 124: debugging and diagnostics (`diagnostics`)

A user on 0.2.0-beta.6 saw several things fall back without a word:

- the animation library failed ("melee state machine not found");
- proxy guns and scopes appeared instead of the real models;
- scope recoil was absurd;
- rappelling and cameras were wrong;
- the sun was too shiny.

Unit 123 fixed the library and named its read errors. This unit makes every silent fallback visible and gives a user one file to send:

- persistent, redacted log files;
- a registry of every fallback;
- a Diagnostics section in Settings with the report, the debug report file and the logs;
- a "Check game files" self-test.

## What a user sees

**Settings › Diagnostics** has three groups:

| Group                  | What it does                                                                                                                                                                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Report                 | **Copy diagnostics** builds the report for the round last opened, or with no round at all, copies it and shows it below. **Save debug report…** writes the report plus the last 256 KB of the logs to one `.txt` file the user picks. **Open logs folder** opens the folder. The row shows how many log files there are and their size. |
| Check game files       | Runs the self-test in a worker. It shows the progress, a **Cancel** button, and each check with its state, time and error text. The last result goes into every report.                                                                                                                                                                 |
| Fallbacks this session | The live list: area, item, what was used instead, how often, the first reason and the time. **Clear** empties it.                                                                                                                                                                                                                       |

The **F3** performance overlay (`perf-fallbacks`) and the loading screen (`loading-fallbacks`) show **N fallbacks · Settings › Diagnostics** once anything has fallen back. The loading screen's **Copy diagnostics** now sends the same client data, so the GPU, fallbacks, quality and switches appear in its report too.

## Logs (`apps/desktop/src/main/log/`)

- **Files.** The app writes `%APPDATA%\R6 Replay Viewer\logs\r6-replay-viewer.log`. When the file passes 2 MB it is renamed to `r6-replay-viewer.1.log`, so at most 2 × 2 MB is kept (`RotatingLog`). The folder is `ctx.paths.logs`, the one value every log user reads; nothing hard-codes `%APPDATA%`. A portable build (unit 125) puts it at `R6ReplayViewer-data\logs`, Electron's logs path, and the report's `App:` line names the data mode (`portable data`, `env data` or `default data`).
- **Buffering.** Writes are buffered and flushed after 250 ms, at 64 KB, before a report is saved, and on quit. A write error is kept in `RotatingLog.error` and never thrown.
- **What is captured** (`AppLogger`):
  - `ctx.log` of every main service;
  - main `console.warn`/`console.error` and worker stderr, both teed from `process.stderr` (asset jobs, the depot service, the anim and self-test workers, forge read errors);
  - the renderer's warnings and errors, through `webContents` `console-message`, including every new `[fallback] …` line;
  - `render-process-gone`.

  Info lines from the renderer are not captured.
- **Line format.** `ISO LEVEL [scope] message`. Messages that span several lines keep 8 lines, then `… N more lines`.
- **Rate limit.** Messages are grouped by shape: digits and hex runs are collapsed, so `texture 123 failed` and `texture 456 failed` count as one shape. Each shape gets 5 lines per minute. After that, `… N similar lines suppressed` is written once when the minute is over. A global cap of 400 lines per minute adds its own summary line. A warning logged every frame therefore costs a map lookup and a counter, never a file write.
- **Redaction.** Every line goes through `createRedactor` before it is buffered:
  - `redactUserPaths` turns `C:\Users\<name>` into `%USERPROFILE%` or `<user>`;
  - `NameScrubber` replaces every name it has learned with a placeholder. It matches case-insensitively on Unicode word boundaries and ignores names shorter than 3 characters. Player names, the recording player and custom team names become `<player>`; the Steam username (setting or `R6_DEPOT_USERNAME`) becomes `<steam>`.

  Names are learned in main from every library payload (match summaries, parsed rounds, the cached round sent to the renderer) before it leaves the service. A name logged before it was learned is scrubbed again when the debug report is written.

## Fallback registry

The contract is `FallbackEntry { area, item, fallback, reason?, firstAt, lastAt, count }` in `packages/shared/src/contracts/diagnostics.ts`. `FallbackRegistry` in `packages/shared/src/util/fallbacks.ts` stores them:

- entries are keyed by `area + item + fallback`;
- a repeat only bumps `count` and `lastAt`; the first non-empty reason is kept;
- the registry holds at most 400 entries and counts the ones it drops;
- listeners are notified once per microtask.

The renderer has a single registry (`features/diagnostics/fallbacks.ts`). Its `onNew` logs one `[fallback] area: item → fallback (reason)` warning, and that is how entries reach the log file.

Call sites (all on load, fetch-failure or state-change paths; none per frame):

| Area       | Item → fallback                                                                                                                                                                                                                                            | Where                                                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| weapons    | `<weapon> model (<uid>)` → operator export gun, and `<weapon> <part> <name> (<uid>)` → left off the weapon, with the failed step (see below); `<kind> (first/third person)` → proxy gun when the operator export has no model either (`proxyWeaponReason`) | `optics/index.ts`, `optics/diagnose.ts`, `characters/character.ts` (only on holders that opt in with `proxyWhy`, so warm-up holders don't count) |
| optics     | `<weapon> sight <name> (<uid>)` → no sight model, with the failed step; `weapon <uid> (…)` → procedural rail optic; reticle → none                                                                                                                         | `optics/index.ts`, `characters/character.ts`, `optics/reticle.ts`                                                                                |
| characters | operator models → stand-in mannequins; `operator <hero>` → stand-in mannequin; a part → procedural proxy part                                                                                                                                              | `characters/assets.ts`                                                                                                                           |
| animation  | library → procedural motion; melee, locomotion, DBNO and revive, deaths, first-person clips or melee → procedural; library reads → clips skipped                                                                                                           | `characters/animGaps.ts` (from `anim.ts`, `roundLoad.ts`)                                                                                        |
| equipment  | `<kind> <uid>` → procedural proxy, with the extraction error (`gadgetError`)                                                                                                                                                                               | `characters/devices.ts`, `data/gadgets.ts`                                                                                                       |
| map        | map scene → ghost map (load failed, or no placements)                                                                                                                                                                                                      | `engine/mapSystem.ts`                                                                                                                            |
| lighting   | map lighting (GI, sun, sky) → default sun and sky; sun bounce → the GI bake as stored; sky environment map → no sky reflections; sky panorama → estimated sky colour                                                                                       | `engine/lighting.ts`, `engine/lightingData.ts`                                                                                                   |
| textures   | `map textures (<format>)` → untextured surfaces (counted per texture); decal textures → decal left out                                                                                                                                                     | `engine/mapLoader.ts`, `decals/library.ts`                                                                                                       |
| sound      | sound map → no game sound; sound media → silent cue; plug tables → first variation; round sound cues → no positional sound                                                                                                                                 | `audio/index.ts`, `audio/engine.ts`                                                                                                              |
| fx         | muzzle positions → estimated muzzle                                                                                                                                                                                                                        | `fx/index.ts`                                                                                                                                    |
| engine     | WebGL context → lost                                                                                                                                                                                                                                       | `engine/Engine.ts`                                                                                                                               |

The mock build records nothing: the mock library, the mock map's missing lighting and the mock sound are expected.

### Weapon and optic fallbacks

The most common report is "only the simplified gun, same with the scope". Once per round, after the replay weapons are composed, the optics library (`optics/index.ts`, `reportFallbacks`) records every weapon or part that is not drawn from its own model. The reason names the step that failed (`optics/diagnose.ts`):

| Step      | Meaning                                      | Source of the detail                                                                                                                                                                                                                                                     |
| --------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resolve` | the id did not resolve in the game data      | the attachment build's resolver error in the manifest, or a manifest without a model                                                                                                                                                                                     |
| `extract` | the extraction job failed                    | `assets:attachmentFailures` (new, read-only): the job's log line for that key (forge read or decode error), the job error, "cannot extract: …", automatic extraction off, or the retry cooldown; or the manifest's `model not installed` / `meshes could not be decoded` |
| `glb`     | the model file was missing or failed to load | the manifest fetch or the GLB load or parse error in the renderer                                                                                                                                                                                                        |
| `pending` | still loading when the round started         | the loading screen went (skipped or timed out) while the weapons were loading                                                                                                                                                                                            |
| `part`    | the part was not found on the weapon model   | the attachment's mount socket is missing on the weapon model (`composeWeapon` `unplacedParts`)                                                                                                                                                                           |

Unit 129: a part without a manifest (the extraction job failed) or whose manifest or GLB did not load (`glb`) may work later, so it is fetched again once in the round and on the next round ([unit 129](129-weapon-models.md#3-stand-ins-that-stayed-for-the-session)); a part still failing bumps its entry's count.

Items use game names: the weapon name from the loadout and the item name from the attachment record, plus the uid. The reason ends with where the assets came from: `assets of the installed game (replay Y11S3_Alpha04)`, `assets of the downloaded build y11s2-10011111`, or `assets of the installed game; the replay's own build (…) is not on this PC (build missing)`. The main process remembers each attachment's build error from the job log (`attachment <key>: <error>` lines, reticle and mesh lines excluded) to answer `assets:attachmentFailures`.

Example entries (mock data):

```
  - weapons: R4-C model (445716566863) → operator export gun (no attachments) ×2 (extract: the extraction job failed: Oodle: chunk 0 failed · assets of the installed game (replay Y11S3_Alpha04))
  - optics: R4-C sight EosHolo (238373620560) → no sight model (resolve: the id did not resolve in the game data: record 0x… not in the index · assets of the downloaded build y11s2-10011111)
```

## The report (`formatDiagnostics`)

After the unit 108/123 lines, the report adds the following. Empty sections are left out, so a report without renderer data reads as before.

- **Build identity** (`main/install/identityCheck.ts`) compares the install's Steam `appmanifest_359550.acf` (build id and depot manifests) with the build catalog and with what the app inferred:
  - **NEWER THAN THE APP KNOWS** when the content manifest or the inferred code is past the catalog;
  - **MISMATCH** when the inferred code isn't the manifest's build, when the support depot is from another build (a partly updated install), or when the replay's code differs from the install's;
  - `ok` or `unknown` otherwise, one line per finding.

  The check also fills in `installIdentity.codeFrom` (catalog or replay).
- **GPU.** The unmasked renderer, the WebGL version, the count of context losses, and the driver and adapter ids from `app.getGPUInfo('basic')` (2 s timeout). Then 11 WebGL2 limits, and the engine extensions that are missing. Without a 3D view, a throwaway WebGL2 context is created and released.
- **Quality and Changed switches.**
  - The preset, plus the adaptive state when Target 60 fps runs.
  - Every `render.*` and `playback.*` setting that differs from the defaults, plus `assets.textureTier`, `assets.autoExtract`, `ui.reducedMotion`, `ui.scale` and `ui.hidePlayerNames`. Paths, names and colours are never listed.
  - Every `engine.experiment` switch set since the last reset (`features/diagnostics/switches.ts`, recorded in `Engine.experiment`).
- **Fallbacks.** The count, how often they happened, and up to 60 entries.
- **Check game files.** The pass and fail counts, the total time, and how long ago the test ran, then one line per check.
- **Logs.** The folder, redacted.
- **Recent warnings and errors.** The first line of each of the last 20 warn/error log lines, redacted again.

The whole text goes through the same redactor as the log.

### Sample (mock data)

```
R6 Replay Viewer diagnostics (2026-12-09T12:00:00.000Z)
App: 0.2.0-beta.5 · win32 x64
Replay: Y11S3_Alpha04 · code 10030685 · Clubhouse (world 407193663917)
Replay build: available as live · the installed game
Assets read from: live · Y11S3 (build 10030685)
Game install: steam · Steam build id 20811012 · depots 377237:123 · season Y11S3 · code 10030685 (from replay) · newest replay Y11S3_Alpha04
Game folder: D:\SteamLibrary\steamapps\common\Siege
Forge files: 412 (92.4 GB)
Oodle: oo2core_5_win64.dll · v5 · steam · ok
Forge index: fresh · built 2026-12-01T12:00:00.000Z (8 days ago) · 4,512,345 entries · 412 forges
Build identity: NEWER THAN THE APP KNOWS
  - content manifest 1 is not in the build catalog
GPU: ANGLE (Vendor, Mock GPU Direct3D11 vs_5_0 ps_5_0, D3D11) · WebGL 2.0 · driver 31.0.1
GPU limits: MAX_TEXTURE_SIZE 16384 · MAX_SAMPLES 8
GPU extensions missing: EXT_disjoint_timer_query_webgl2
Quality: high (3D 100 %)
Changed switches: render.shadows=false
Fallbacks: 1 (3 times)
  - weapons: rifle (third person) → proxy gun ×3 (operator export has no weapon models)
Check game files: 1 pass · 1 FAIL · 2.5 s · 60 s ago
  - PASS Forge index (3 ms): fresh
  - FAIL Oodle datapc64.forge (12 ms): Oodle: chunk 0
Logs: %USERPROFILE%\AppData\Roaming\R6 Replay Viewer\logs
Recent warnings and errors: 1
  2026-12-09T11:59:00.000Z ERROR [assets] boom
```

The saved debug report (`r6-replay-viewer-debug-<time>.txt`) is this text, then `===== Log (last N KB, oldest first) =====`, the log tail and an end marker (`main/app/debugReport.ts`).

## Check game files (`main/assets/selftest.ts`, `selftest.worker.ts`, `packages/forge/src/core/selfCheck.ts`)

`SelfTestService.run()` runs these steps in order. Each step is timed and reports `pass`, `fail`, `skip` or `info` with a detail; a step that throws counts as a fail with the first line of the error.

1. **Forge index**: its state from the asset service.
2. **Open**: opens the index in a dedicated worker. This step is skipped when no index file exists, because `openForge` would build one.
3. **Oodle**: reads the first asset of each main forge (`datapc64`, `datapc64_ondemand`, a soundbank and a map package; a soundmedia forge only if the index holds assets of it) through Oodle.
4. **Map World**: the ranked maps first.
5. **Operator body**: ASH's model from `resolveOperator`.
6. **Weapon**: her primary weapon's model.
7. **Optic**: EOS holo, Reflex, then the 2.5×, through `resolveAttachment`.
8. **Sound bank**: a mid-size bank from the sound index, parsed for `BKHD`.
9. **Animation sections**: melee, locomotion, DBNO and revive, deaths, first-person, and rappel. Rappel shows as `info` because rappelling is posed procedurally.

Behaviour:

- **Never blocks the UI.** The forge reads run in the worker; the animation check reads only the library header.
- **Cancellable.** `assets:cancelSelfTest` aborts between steps and terminates the worker.
- **One run at a time.** A second `run()` joins the run in flight.
- **Progress.** Sent as `assets:selfTestProgress`.
- **Result.** The last result is kept for the report (`assets:lastSelfTest`) and summarised in the log.
- **Mock mode** reports the index as skipped, plus the animation sections.

## Contract additions (additive)

`packages/shared/src/contracts/diagnostics.ts` adds these types:

- `FallbackArea`, `FallbackEntry`
- `GpuDiagnostics`, `ClientDiagnostics`
- `SelfTestCheck`, `SelfTestReport`, `SelfTestProgress`
- `DebugReportResult`, `LogInfo`

It also adds the optional field `AssetDiagnosticsQuery.client` and these channels in existing domains, so the preload's allow-list is unchanged:

- invoke: `app:openLogs`, `app:getLogInfo`, `app:saveDebugReport`, `assets:selfTest`, `assets:cancelSelfTest`, `assets:lastSelfTest`, `assets:attachmentFailures`;
- event: `assets:selfTestProgress`.

`@r6/shared` util gains `FallbackRegistry`, `formatFallback` and `reasonText`. `@r6/forge` gains the `selfCheck` helpers. No new dependencies, and no renderer switch: nothing here changes the image, and no logging or registry work runs per frame.

## Tests

- `main/log/log.test.ts` covers:
  - rotation at the size cap, and the tail (oldest first, whole lines);
  - a write error that doesn't throw;
  - the names learned from payloads, and scrubbing on word boundaries;
  - path redaction;
  - a fake player name, logged before and after it is learned, that never reaches the file;
  - the per-shape rate limit and its summary line, the global cap, and stack trimming.
- `shared/util/fallbacks.test.ts`: dedup, counting, the first reason, the cap, and one notification per microtask.
- `main/assets/diagnostics.test.ts`: the exact unit 124 tail, and the "none" lines.
- `main/install/identityCheck.test.ts`: ok, an older Steam build, newer than the catalog, code and manifest mismatches, the support depot, the replay code, and no appmanifest.
- `main/assets/selftest.test.ts`: timing and throws, cancel and join, the missing index, a worker with a broken Oodle (unit 123's fake), mock mode, sections with warnings, and the candidates.
- `forge/core/selfCheck.test.ts`: a synthetic forge with a broken and a working fake Oodle.
- `optics/diagnose.test.ts`: step classification, the asset source text, entry names, and an `OpticsLibrary` round with a failed extraction, undecodable meshes and weapons still loading at the reveal.
- `main/app/debugReport.test.ts`, `diagnostics/client.test.ts`, `characters/animGaps.test.ts`, `diagnostics/DiagnosticsSection.test.tsx`.
- e2e `124-diagnostics.spec.ts` (mock):
  - the page renders;
  - Copy diagnostics works without a round;
  - Check game files runs;
  - Save debug report writes a redacted `.txt` to a temp dir (the save dialog is stubbed in main with `app.evaluate`).

## Real data (local, not committed)

- **Check game files** on the Y11S3 build 10030685 (Steam manifest 531256703915714247, copy of a built cache):
  - 12 checks pass and the rappel check reports `info`, in 7.3 s;
  - the slowest checks are the operator body (3.9 s), the weapon (1.7 s) and the optic (1.0 s);
  - the first run flagged a soundmedia forge that the asset index does not list. Media forges are read by the sound index, so `mainForges` now picks only forges the index holds assets of.
- **Privacy check on a real Y11S3 round.** The round was opened and a renderer warning carrying a player name was logged. A debug report saved afterwards contained none of the round's 10 player names, and the log files didn't either: the warning was written as `<player>`. Only counts were printed.
