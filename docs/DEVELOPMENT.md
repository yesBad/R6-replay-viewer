# Development guide

How to build, run, test and package R6 Replay Viewer. For how the pieces fit together, see [ARCHITECTURE.md](ARCHITECTURE.md); for cutting a release and refreshing the README screenshots, see [RELEASING.md](RELEASING.md). Users: [USER_GUIDE.md](USER_GUIDE.md).

## Prerequisites

- Windows 10/11 x64 (the app and packaging target Windows only).
- [Bun](https://bun.sh) 1.4+ (workspaces, scripts, CLIs) and Node.js 24+ (release scripts, electron-builder).
- Git.
- Optional, only to change the Rust kernels in `native/kernels`: Rust with `rustup target add wasm32-unknown-unknown`.
  The built module is committed, so nothing else needs Rust ([unit 122](units/122-rust-kernels.md)).
- For real-data work: Rainbow Six Siege X installed, some replays in `<game>\MatchReplay`, and an Oodle DLL from another installed game. Everything also runs without the game in **mock mode** (`R6_MOCK=1`).

## Setup

```sh
bun install --frozen-lockfile   # hoisted workspaces; also fetches the Electron binary (scripts/postinstall.mjs)
node scripts/guard.mjs          # checks every workspace package resolves inside this checkout
```

Never commit `bun.lock` changes. New dependencies need the maintainers' approval.

## Repository layout

| Path                  | What                                                                                                                                                                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/shared`     | Browser-safe contracts (`src/contracts`, frozen and additive only), math (`worldToThree`, track sampling), mocks, sound cues and stats. `@r6/shared/node` holds Node-only test helpers.                                                                                                                |
| `packages/rec-parser` | `.rec` replay parser: container, zstd frame stream, channel decoders → `RoundData`. Has a CLI.                                                                                                                                                                                                         |
| `packages/forge`      | `.forge` archive reader (Oodle via koffi), uid index, textures, meshes, materials, map scenes, characters, UI art, fonts, sound media, codecs, Wwise, sound map. Has a CLI.                                                                                                                            |
| `packages/game-data`  | Static ids → names: maps by `worldid`, operators, weapons and items.                                                                                                                                                                                                                                   |
| `apps/desktop`        | Electron app: `src/main` (domains, protocols, workers), `src/preload` (sandboxed bridge), `src/renderer` (React UI and the three.js engine), `e2e/` (Playwright).                                                                                                                                      |
| `native/kernels`      | Rust crate of per-frame renderer kernels, built to wasm32 (SIMD128) by `node native/kernels/build.mjs` into the committed `engine/wasm/kernelsWasm.gen.ts`. Run it after editing the crate: a unit test fails when the module is not the build of the sources ([unit 122](units/122-rust-kernels.md)). |
| `scripts/`            | Repo tooling (`guard`, `typecheck`, `check-owned`, `fixtures-build`, `check-readme-shots`). `scripts/release/` holds the packaging helpers, `scripts/accuracy/` the first-person accuracy tools.                                                                                                       |
| `docs/research/`      | Ground-truth format notes with byte layouts and validation numbers. `test-corpus.json` lists the reference matches.                                                                                                                                                                                    |
| `docs/units/`         | Work-unit brief and per-unit reports.                                                                                                                                                                                                                                                                  |

Conventions (time, coordinate frame, ids, the "plain objects and typed arrays" rule) are in [packages/shared/CONVENTIONS.md](../packages/shared/CONVENTIONS.md).

## Scripts

Run from the repo root.

| Script                     | What it does                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| `bun run dev`              | electron-vite dev server with hot reload (renderer) and restart (main).                                |
| `bun run build`            | Production bundles into `apps/desktop/out/{main,preload,renderer}`.                                    |
| `bun run typecheck`        | Guard, then the TypeScript 7 native `tsc` over every package.                                          |
| `bun run lint` / `format`  | Biome check, or check and write. Biome also formats Markdown, JSON and YAML.                           |
| `bun run test`             | Vitest projects: `shared`, `rec-parser`, `game-data`, `forge`, `desktop-main`, and the renderer.       |
| `bun run e2e [spec]`       | Builds, then runs the Playwright + Electron specs in `apps/desktop/e2e`.                               |
| `bun run dist:dir`         | Build, then `electron-builder --win --dir` → `apps/desktop/release/win-unpacked/R6ReplayViewer.exe`.   |
| `bun run dist`             | Build, then the NSIS installer and the portable exe in `apps/desktop/release/`.                        |
| `bun run check-owned <NN>` | Fails if the branch touches paths outside work unit NN (see `ownership.json`).                         |
| `bun run fixtures:build`   | Regenerates `.fixtures/` (forge index, mock map scene, position clouds) from the real install.         |
| `bun run readme:shots`     | Regenerates the README screenshots in `docs/images/` from a real round ([RELEASING.md](RELEASING.md)). |
| `bun run readme:check`     | Fails when `docs/images/shots.json` is not from the current version (run by the release workflow).     |

Package CLIs (read-only on the game; output goes to `--out` or `%TEMP%\r6-e2e\<name>`):

```sh
bun run --cwd packages/rec-parser cli dump "<file.rec>" [--decoder <name>] [--json]
bun run --cwd packages/rec-parser cli plot-tracks "<file.rec>" out.png
bun run --cwd packages/rec-parser cli match "<Match-folder>"
bun run --cwd packages/forge cli oodle             # list Oodle DLL candidates
bun run --cwd packages/forge cli index [--rebuild] # build the persistent forge index
bun run --cwd packages/forge cli texture <uid> out.png
```

Weapon and optic coverage of an install (unit 129; run it for every new game build): list every replay weapon of
the corpus, then build each part with the app's own path and validate it (one row per weapon and sight, exit 1 on
a failure).

```sh
bun run --cwd packages/rec-parser cli weapon-parts MatchReplay --out %TEMP%\parts.json
bun run --cwd packages/forge cli attachment coverage --parts %TEMP%\parts.json --code <build,…> [--skins] [--operators] [--json report.json]
```

## Environment variables

### App launch (`apps/desktop/src/main/launch.ts`)

| Variable              | Effect                                                                                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `R6_MOCK=1`           | Mock data everywhere (library, rounds, map scene, characters, sound map). No game needed.                                                                                          |
| `R6_E2E=1`            | Test mode: no single-instance lock, no background throttling, `window.__r6test` readiness hooks.                                                                                   |
| `R6_SCREEN`           | Start screen: `library`, `player`, `settings`, `firstRun` or `soundlab`.                                                                                                           |
| `R6_ROUND`            | `mock:<seed>` or a path to a `.rec` file. Implies the player screen.                                                                                                               |
| `R6_OPEN_REPLAY`      | Path to a `.rec` file to open in the player. Also turns mock mode off for `--r6-selftest`.                                                                                         |
| `R6_VIEW`             | Initial camera: `fpv`, `device`, `free`, `follow3p` or `overhead`.                                                                                                                 |
| `R6_SEEK`             | Initial playhead in seconds.                                                                                                                                                       |
| `R6_PAUSED=1`         | Start paused.                                                                                                                                                                      |
| `R6_USER_DATA_DIR`    | Use this folder as Electron `userData` (settings, caches, logs). Tests always set it. It wins over a portable build's `R6ReplayViewer-data` folder (`main/portable.ts`, unit 125). |
| `R6_SWGL=1`           | Software GL (SwiftShader) for machines or CI runners without a usable GPU.                                                                                                         |
| `R6_HW_TIER`          | `low`, `medium` or `high`: use that tier's graphics defaults, skip detection ([unit 107](units/107-low-end.md)). Detection under e2e/mock needs it.                                |
| `R6_GPU=default`      | Let Windows pick the GPU. Otherwise the app asks for the high-performance one on laptops with two (`force_high_performance_gpu`).                                                  |
| `--r6-selftest=<png>` | Command-line flag: opens the mock player, waits until the engine, map and HUD are ready, saves a screenshot to `<png>` and exits 0 (or 1 on timeout).                              |

**Opening a replay from the OS.** A positional `.rec` path or match folder in argv acts like `R6_OPEN_REPLAY` (which wins when both are set): `R6ReplayViewer.exe C:\…\R01.rec`, or `electron . C:\…\R01.rec` in dev. Switches and, in dev, the app path are skipped, and relative paths resolve against the working directory. This is what double-clicking a `.rec` runs once the NSIS installer has registered the association; the portable build has none. If the app is already running, the new process passes its argv and cwd to the running one through the single-instance lock and exits. Main then focuses the window, starts the parse, and sends `app:openReplay`. The same file also becomes `app:getLaunchOptions().round`, so a renderer that is still loading opens it too. On macOS, `open-file` does the same thing. Under `R6_E2E=1` there is no lock: `31-open-replay.spec.ts` emits `second-instance` itself.

Dev runs use `userData` = `%APPDATA%\@r6\desktop`. Packaged builds use `%APPDATA%\R6 Replay Viewer` (set through `extraMetadata.productName`).

### Tests and CLIs (`packages/shared/src/node/testEnv.ts`)

| Variable                                    | Default                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `R6_GAME_DIR`                               | `C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege` (read-only)                                                                                                                                                                                                                            |
| `R6_REPLAY_DIR`                             | `<game>\MatchReplay`, else the nearest `MatchReplay/` above the working directory                                                                                                                                                                                                                                     |
| `R6_OODLE_DLL`                              | The first known Oodle DLL that exists. It is never bundled or committed.                                                                                                                                                                                                                                              |
| `R6_FIXTURES_DIR`                           | The nearest `.fixtures/` folder (gitignored) walking up from the working directory.                                                                                                                                                                                                                                   |
| `R6_FORGE_INDEX`                            | `<fixtures>\forge-index.bin`                                                                                                                                                                                                                                                                                          |
| `R6_REAL=1`                                 | Enables real-data tests. They are slow and need the game install.                                                                                                                                                                                                                                                     |
| `R6_WORKER=1`                               | Fewer Vitest workers, for parallel batch runs.                                                                                                                                                                                                                                                                        |
| `R6_GAME_DIR_Y11S4`, `R6_FORGE_INDEX_Y11S4` | Unset. A Y11S4 build folder and an index of it: the opt-in Y11S4 cases of `animation.real.test.ts` (unit 123) and `coverage.real.test.ts` (unit 129).                                                                                                                                                                 |
| `R6_COVERAGE_PARTS`, `R6_COVERAGE_CODES`    | Unset. A `cli weapon-parts` file: `coverage.real.test.ts` builds every replay weapon of the listed build codes (commas or spaces, or `all`; default the Y11S3 ones; slow). Old codes (`9429324`, `9636829`) need `R6_GAME_DIR` / `R6_FORGE_INDEX` on a folder of that build; a code with no weapon in the file fails. |
| `R6_131_SOUNDMAP`, `R6_131_ROUNDS`          | Unset. A v3 `soundmap.json` (else `<R6_SHOTS_CACHE>/sound/soundmap.json`) and comma-separated `.rec` paths: `drones.real.test.ts` counts drone motor voices with `soundRtpc` off and on (unit 131).                                                                                                                   |
| `R6_148_SOUNDMAP`                           | Unset. A v5 `soundmap.json`: `actions.real.test.ts` checks the weapon switch and revive cues of the first corpus match with the real recipes instead of the mock ones (unit 148).                                                                                                                                     |

### Test replays (`MatchReplay/`)

Replays are never committed. Put match folders (`Match-*`, each holding `Match-*-R01.rec` …) in `MatchReplay/` at the repo root (gitignored). `testEnv` falls back to the nearest `MatchReplay/` walking up from the working directory when `R6_REPLAY_DIR` is unset, so worktrees find it too. `bun run --cwd packages/rec-parser cli versions <dir>` lists every match with its version, season, build code, decoding profile and failures.

What the suite and the real e2e specs expect, by season:

| Season (header `version`) | Build code(s)      | What it exercises                                                                                     | Game files to render it                                                                            | Reference round (spec 144)                                  |
| ------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Y11S3 (`Y11S3_Alpha04`)   | 10030685, 10048442 | The verified layout: every decoder, the real-data tests, the frame-cost and parity specs.             | Steam build 531256703915714247 (the Y11S3.3 hotfix)                                                | Clubhouse `Match-2026-11-22_17-54-36-21624` R02             |
| Y11S4 (`Y11S4_Alpha05`)   | 10050079           | The live season: full decoding with its own profile (10/10 tracks); see `docs/research/rec-y11s4.md`. | The live Steam build 4626296325385318099                                                           | Oregon `Match-2026-12-08_19-10-30-20168` R03                |
| Y11S1 (`Y11S1_Alpha03`)   | 9636829            | Full decoding with the `Y10S4` profile (measured, not a verified build); see `rec-y10s4.md` §5.       | Steam build 1467679724586919633 (verified, unit 141; content depot only)                           | Coastline `Match-2026-04-28_19-35-11-16108` R01             |
| Y10S4 (`Y10S4_01`)        | 9429324            | Full decoding with its own `Y10S4` profile; see `docs/research/rec-y10s4.md`.                         | Steam build 8940650768731128085 (verified, unit 141)                                               | Clubhouse `Match-2026-01-04_22-20-55-13344` R03             |
| Y9S3 (`Y9S3`)             | 8583286, 8605680   | Full decoding with its own `Y9S3` profile; players from the body records (unit 137).                  | None: `missing: 'manifest'` (recorded inside the 2024-03-12 … 2025-02-18 gap of the Steam history) | Clubhouse (old world) `Match-2024-11-19_20-41-40-13396` R04 |

Which parser reads a header is decided in `packages/rec-parser/src/core/formatSupport.ts`: full layouts for Y9S3, Y10S4 (and Y11S1), Y11S3 and Y11S4 (newer seasons decode with the newest layout, unverified), the legacy reader for Y7S1–Y11S2 otherwise, and `unsupported` for the rest.

Reference rounds used in the docs and specs: Chalet `Match-2026-11-25_20-06-26-22976` R04 (the 628-shot round; frame cost, minimap), Villa R04 (views and sound), Oregon R03 / Clubhouse R03 / Outback R02 (lighting and effects). Look parity (spec 86, `R6_86_ROUNDS` / `R6_86_NAMES`): Chalet R04, Clubhouse `Match-2026-11-22_17-54-36-21624` R02, Outback `Match-2026-11-22_15-47-23-21624` R02. Keep at least one match per season above; more maps make the real-data checks broader. The per-season reference matches are the `seasons` list of `docs/research/test-corpus.json` (`seasonCorpus()` in `@r6/shared/node`): `match/real.test.ts` parses each of them with format-aware checks, and `e2e/144-seasons.spec.ts` opens each `e2eRound` in the app ([unit 144](units/144-seasons-e2e.md)). Their maps are chosen from worlds in the installed game where the season has one: the Y10S4 Coastline, Kanal, House, Oregon and Plane worlds, the Y11S1 Outback world and every Y9S3 world are not in it.

Game files for a season other than the installed one come from Steam through the app's DepotDownloader pipeline (**Settings › Game files**, or `R6_DEPOT_TOOL` / `R6_DEPOT_BUILDS_DIR` for tests). A full build is about 53 GB; a map subset a few GB. Point `R6_GAME_DIR` at `<builds>\m<content manifest>` to run the real tests against a downloaded build.

Tooling: `ELECTRON_OVERRIDE_DIST_PATH` points the e2e harness at another Electron build. electron-vite sets `ELECTRON_RENDERER_URL` in dev.

r6-dissect, for cross-checks: `bash third_party/r6-dissect/apply.sh` builds our patched copy (CLI and DLL) in `.cache/r6-dissect/` with a local Go toolchain; Go is not an app dependency. See [third_party/r6-dissect/README.md](../third_party/r6-dissect/README.md) and [unit 109](units/109-r6-dissect-patches.md).

## Tests

- **Unit tests** are colocated `*.test.ts` files run with Vitest (`bun run test`). Gate them as `R6_WORKER=1 bun run test` together with `bun run typecheck && bun run lint`.
- **Real-data tests** check against the research numbers (scoreboard kills, kill-aim error, bank counts and so on). Opt in per package: `R6_REAL=1 bunx vitest run --project forge`. They read the game install and never write to it.
- **Fixtures** (`.fixtures/`, gitignored) are built by `bun run fixtures:build`: the full forge index, a mock map scene, and per-map pawn position clouds.
- **CI** (`.github/workflows/ci.yml`) runs the install, typecheck, lint, unit tests and the build on `windows-latest` for every push to `master` and every pull request. Real-data tests and the e2e suite stay local, because they need the game install, its replays and a GPU.

### E2E harness (Playwright + Electron)

Specs live in `apps/desktop/e2e/<NN>-<slug>.spec.ts` and use the frozen helpers in `e2e/helpers.ts`:

```ts
const app = await launchApp({
  mock: true,
  screen: 'player',
  round: 'mock:1',
  view: 'fpv',
  seek: 60,
  paused: true,
});
await waitForFeature(app.page, 'engine'); // window.__r6test.isReady('engine')
expect(await canvasNonBlank(app.page)).toBe(true);
await shot(app.page, '25-cameras', 'fpv'); // → e2e/artifacts/25-cameras/fpv.png
expectNoConsoleErrors(app);
await app.close();
```

Other helpers: `audioGraphStats` (the live WebAudio graph), `engineStats`, `decodeAudioInRenderer` (Chromium `decodeAudioData` on bytes), `fetchInRenderer`, `press`. Each launch gets a fresh temporary `userData`. Run with `bun run --cwd apps/desktop e2e <spec>` (it builds first). For real data, pass `env: { R6_OPEN_REPLAY: '<.rec>' }`.

### Renderer switches and test hooks

In e2e mode the renderer registers hooks on `window.__r6test` (`__r6test.call('<name>', …)`, or the spec's `hook(page, …)` helper). The ones used most:

| Hook                                                  | What it does                                                                                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine.experiment({…})`                              | Turns renderer optimisations on and off for interleaved A/B runs; `{ reset: true }` restores the defaults. Switches below.                               |
| `engine.tune({…})`                                    | Look-dev scales (`ao`, `aoPower`, `lamps`, `specRough`, …); `{ reset: 1 }` restores them.                                                                |
| `engine.trace({…})`                                   | Per-frame hitch tracer: rAF gap, tick, profiler sections and GL time by kind (shader, texture, buffer, read-back). `start`, then `stop` for the summary. |
| `engine.compileLog`                                   | Programs created per frame, rebuilt programs, long frames and slow first uses.                                                                           |
| `engine.warmups`                                      | Warm-ups the loading screen waits for (by name), map lighting, the last scene sweep, what was pending at the reveal ([unit 94](units/94-scene-gate.md)). |
| `engine.roundCost`                                    | The last round change: ms per system's `round` listener, parts, round work run later ([unit 111](units/111-round-listeners.md)).                         |
| `engine.profile`, `engine.drawStats`, `engine.lodTop` | CPU sections per pass; draws, triangles and GPU time per render target and subtree; the costliest instanced groups.                                      |
| `engine.cullCheck({ steps, seed })`                   | The incremental map culler against the full pass on copies of the loaded map's culler, over a random camera walk; returns the differences.               |
| `engine.pick(x, y)`                                   | Names the object that drew a pixel.                                                                                                                      |
| `tactical.capStyle`                                   | The overhead's ground-cap look (`ground`, `exterior`, `groundColor`).                                                                                    |
| `engineHost`                                          | The session's one engine ([unit 99](units/99-engine-reuse.md)): opens, reuses, releases; `{ mode }`, `{ simulate }`, `{ check }`, `{ release }`.         |
| `engine.adaptive`, `engine.dynres`                    | Target 60 fps ([unit 102](units/102-adaptive-quality.md)): state, steps and log; `simulate: { gpuMs, cpuMs }` replaces the measured ms.                  |
| `engine.perf`, `perfPrompt`                           | The performance overlay's numbers (`simulate` replaces them); the Target 60 fps prompt's state and tuning.                                               |
| `lighting.shadowRefresh`                              | Asks for a static sun shadow refresh (`'full'` or `'destruction'`); returns the static-layer cache's stats ([unit 112](units/112-shadow-refresh.md)).    |

`engine.experiment` switches (details and measurements in [unit 46](units/46-frame-cost.md)):

| Switch                                                                                    | Default     | What                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `programGate`, `mapLoad: {…}`                                                             | on          | Objects wait for their linked program instead of stalling a frame; map-load compile and hold settings.                                                                                                                                                                                                                           |
| `mapLoad: { worker, textureConcurrency, digest }`                                         | on¹         | Geometry fetch, merge and every BVH in a worker while textures load ([unit 98](units/98-map-load.md)); 12 textures in flight; `digest` (off): a hash of the built map.                                                                                                                                                           |
| `charCull`, `outlineMerge`, `minimapIcons`, `frameReadback`, `programSort`, …             | on          | Per-frame CPU work on real replays (character cull, merged outlines, icon minimap, async read-back).                                                                                                                                                                                                                             |
| `charLod` (or `{ px: [...] }`)                                                            | on          | Character LODs by projected height, `[400, 200, 120, 64, 32]` px.                                                                                                                                                                                                                                                                |
| `charPoseCull`, `boneUploadDirty`                                                         | on          | Players off the main view are not posed (their carried state still advances); bones are written and uploaded only when the pose changed ([unit 103](units/103-character-cpu.md)).                                                                                                                                                |
| `charAnimRate` (or `{ px, every }`)                                                       | off         | Small players posed every 2nd frame below 64 px and every 4th below 32 px, staggered: a low-end lever for the adaptive quality.                                                                                                                                                                                                  |
| `charSkinShare`                                                                           | on          | A glTF node’s primitives share one skeleton: one bone write, skin matrix set and bone texture per binding; changing it rebuilds the 3P characters ([unit 120](units/120-character-cpu.md)).                                                                                                                                      |
| `gameLod` (scale), `mapLoad: { chunkItemLods }`, `overheadNearCut`                        | 1 / on / on | The game's LOD distances, per-item LODs in merged chunks, the overhead floor cut by the near plane.                                                                                                                                                                                                                              |
| `foliagePrepass`                                                                          | on          | Depth pre-pass for merged map chunks and cut-out cards in the main perspective camera: hidden surfaces no longer run the lit + GI shader (Chalet 60 s GPU p10 28 → 17.5 ms).                                                                                                                                                     |
| `giLoop`, `occluderFirst`, `renderScale`, `dynres`                                        | off         | Pixel-identical without a clear gain (`giLoop`, `occluderFirst`); a fixed render scale; `dynres`: the Target 60 fps controller ([unit 102](units/102-adaptive-quality.md)).                                                                                                                                                      |
| `adaptive: { ladder, tuning }`                                                            | default     | Target 60 fps: the step ladder as step ids (`null`: the default) and `ADAPTIVE_TUNING` overrides (shorter settle times in e2e).                                                                                                                                                                                                  |
| `prepassBatch`, `sideVariants`, `deviceMerge`                                             | on (¹)      | Draw submission ([unit 105](units/105-draw-submission.md)): chunk depth pre-pass in a few batch draws, no per-pass program re-derivation, device parts merged.                                                                                                                                                                   |
| `chunkMultiDraw`, `mapLoad: { chunkShare }`                                               | on          | Map chunks of one material share one vertex array, and a run of them in three's sorted list goes out as one multi-draw ([unit 116](units/116-chunk-submit.md)).                                                                                                                                                                  |
| `gameLodOrtho` (scale), `giBounds`                                                        | 0 / off     | LODs in ortho views, and the GI volume box test. Off: they change the look.                                                                                                                                                                                                                                                      |
| `raycastMemo`, `vmGate`, `vmWarm`, `programKeep`, `decalWarm`, `gadgetWarm`, `postNoClip` | on          | Hitch fixes: one matrix update per frame for raycasts, viewmodel gating and warm-up, program keep-alive, decal and gadget programs compiled at load, post passes without the clip plane.                                                                                                                                         |
| `scrubThrottle`, `nextRoundWarm`                                                          | on          | Drags rate-limit shadow, destruction writes, lighting snap, minimap; the next round's variants compile during the current one ([unit 101](units/101-scrub-systems.md)).                                                                                                                                                          |
| `renderWrap`, `keyFix`                                                                    | on          | Render wrapper ([unit 121](units/121-render-wrapper.md)): program ids read once per sort, gate and clip warm-up memos, one HDR clear; shadow depth materials per caster kind (no program re-derivation in the shadow pass).                                                                                                      |
| `leanCanvas`                                                                              | off         | The canvas without MSAA, depth or alpha ([unit 121](units/121-render-wrapper.md)); read at launch only: `R6_EXPERIMENT='{"leanCanvas":true}'`. Off: more foliage pixel noise than a repeat run.                                                                                                                                  |
| `destructionRebind`, `destructionShadowWarm`                                              | on          | Round change ([unit 110](units/110-round-destruction.md)): only changed destruction records reset, door fits cached and prefitted; casters' depth programs compiled first.                                                                                                                                                       |
| `tilePace`, `tileRegions`, `vmCache`                                                      | on          | Minimap tiles kept per floor and drawn one per refresh, re-drawn only where small holes changed; the viewmodel keeps its rigs and weapons ([unit 115](units/115-follow-seek-ui.md)).                                                                                                                                             |
| `tileRescale` (or stops)                                                                  | off         | Minimap tiles rescaled to the adaptation instead of re-drawn at every quarter stop: visibly different where a tile saturates ([unit 115](units/115-follow-seek-ui.md)).                                                                                                                                                          |
| `tileSettle` (or ms), `clipUseAuto`                                                       | on          | Free-camera pacing ([unit 133](units/133-frame-pacing.md)): minimap tiles rescaled while the adaptation moves and drawn again once it holds its quarter stop for 1.5 s; tile renders not clipped (no `ClipUse`) while the overhead cuts with its near plane.                                                                     |
| `sceneWarm`, `mapLoad: { clipDuringLoad }`                                                | on          | The reveal waits for the map lighting and every warm-up, after a scene sweep ([unit 94](units/94-scene-gate.md)); `R6_EXPERIMENT` sets it at launch.                                                                                                                                                                             |
| `equipmentWarm`, `equipmentClip`, `equipmentCaps`                                         | on          | Hitch fix: the round's equipment (gadgets, held items, weapon parts) compiled behind the loading screen ([unit 93](units/93-equipment-prefetch.md)).                                                                                                                                                                             |
| `midroundWarm`                                                                            | on          | Hitch fix: holed reinforcements, effect programs and shadow depth programs compiled before the reveal ([unit 114](units/114-midround-programs.md)).                                                                                                                                                                              |
| `snapshotPool`, `frameScratch`                                                            | on          | Per-frame allocations ([unit 104](units/104-frame-alloc.md)): `ctx.snapshot` in reused objects (valid until the next tick), one reused raycast hit, listener pose, fx scratch.                                                                                                                                                   |
| `snapshotPoison`                                                                          | off         | Tests: the previous tick's pooled snapshot throws on any read or write. `R6_EXPERIMENT='{"snapshotPoison":true}'` turns it on for a whole e2e run.                                                                                                                                                                               |
| `capMerge`, `overheadPrepass`                                                             | off         | The overhead ([unit 118](units/118-overhead.md)): the map chunks' section caps in a few merged draws; depth first for the viewed floor's chunks. Off until real-data timing and spec 91 are in.                                                                                                                                  |
| `wasmKernels` (or `{ pose, clusters }`)                                                   | off         | The locomotion blend and the light-cluster binning on the Rust / WASM kernels, bit-exact with the TS ([unit 122](units/122-rust-kernels.md)).                                                                                                                                                                                    |
| `fpRecoil`                                                                                | on          | First-person kick and aimed hold ([unit 126](units/126-fp-recoil.md)): per-class kick with almost no pitch when aimed, bob / sway / lean cant cut to 4% aimed, the clips' fire kick cross-faded per round, their nav sway faded out and the reload yielding to the aimed pose. Off: units 26 / 54. Changes the image on purpose. |
| `lightUniformCache`, `cullGrid`, `cullFastDist`, `scanEvents`                             | on          | Per-frame CPU ([unit 106](units/106-uniforms-culling.md)): array uniforms sent only when they change, incremental map culling, culler distances by `Math.sqrt`, scene scans driven by add / remove events.                                                                                                                       |
| `shadowCache`                                                                             | on          | Destruction refreshes of the static sun shadow map redraw only the breakables over a cached static layer, without the `all` cull ([unit 112](units/112-shadow-refresh.md)). Exact.                                                                                                                                               |
| `cullBins`, `cullInside`                                                                  | on          | Map culler cost ([unit 117](units/117-culler.md)): chunks outside the view leave their per-item LOD pick to other views (`prepareRender`); groups wholly in the frustum skip per-instance tests.                                                                                                                                 |
| `meterQuery`, `bounceGpuAlbedo`                                                           | on          | Read-backs without a GPU-process round trip ([unit 113](units/113-readback-relight.md)): the exposure meter through occlusion-query bits, every frame; the sun bounce's mean albedo on the GPU.                                                                                                                                  |
| `lightCost`, `giGammaSkip`, `skyLate`                                                     | on          | Lighting cost ([unit 119](units/119-lighting-cost.md)): the light pool and cluster lists for less CPU and upload (same lists), the GI `pow` skipped at gamma 2, the sky dome drawn last, depth-tested.                                                                                                                           |
| `outlineShare`, `rigShare`, `roundViewKeep`, `roundViewSlice`, `audioRoundDefer`, …       | on          | Round change ([unit 111](units/111-round-listeners.md)): outline and rig bindings per model, light bones, changed views a few per frame, cues and markers later, proxy programs ahead.                                                                                                                                           |
| `deviceViews`                                                                             | on          | Device POVs ([unit 128](units/128-device-cameras.md)): the eye on each device's lens, Black Eyes and placed gadget cameras through a gravity-levelled gimbal. Off: the unit 25 rules.                                                                                                                                            |
| `rappel`                                                                                  | on          | Rappelling ([unit 127](units/127-rappel.md)): players on a rope hang from the game's rappel clips in the replay's body frame, with the rope; the FP eye hangs.                                                                                                                                                                   |
| `animBuildLibrary`                                                                        | on          | A round of another game build plays that build's own animation library, else the live install's with the reason in the diagnostics ([unit 145](units/145-load-robustness.md)).                                                                                                                                                   |
| `destructionMapDepth`, `destructionDepthDirect`, `destructionPace`, `compilePace`         | on          | Round change ([unit 130](units/130-round-shader-stall.md)): breakable depth programs at map load (`R6_EXPERIMENT` for the first load), depth stand-ins without a clipped copy, new programs one per GPU step after the reveal.                                                                                                   |
| `soundRtpc`                                                                               | on          | Looped sounds ([unit 131](units/131-looped-sounds.md)): loop layers follow the game's parameter curves (drone velocity, RPM, slope), muted layers never start, one drone motor per driving span, 100 / 150 ms loop fades. Off: units 28 / 29.                                                                                    |
| `soundVariation`                                                                          | on          | Per-play randomizer ([unit 148](units/148-sound-gaps.md)): each layer's gain and pitch are offset by a value drawn in the Wwise randomizer range the sound map carries (seeded by the cue, so a seek replays the same draw). Off: every play at the static gain and pitch.                                                       |
| `look: { gameBloom, whiteBalance, gameSpecular }`                                         | on          | Look ([unit 132](units/132-bloom-grade.md)): the game's bloom bright pass and composite (no threshold, flat bright areas not lifted), a Bradford white balance from 5400 K, the game's Blinn-Phong sun and lamp specular. Change the image on purpose.                                                                           |
| `mapLoad: { roundLayers }`                                                                | on          | Map layers ([unit 135](units/135-breakable-shells.md)): only the World layers the round loads (main layers, and optional ones its mode, settings, playlist or `additionaltags` switch on); other modes' props and the closed panels over Chalet's breakable windows are left out. Read at map load.                              |
| `charTiers`                                                                               | on          | Every quality preset draws the animated, textured operators ([unit 136](units/136-anim-model-quality.md)); off: Low capsules, Medium static meshes in fixed stance poses (unit 26).                                                                                                                                              |
| `holeEdges`                                                                               | on          | Holes in soft walls and floors ([unit 134](units/134-hole-edges.md)): jagged outline, the wall's exposed layers around the cut, soot around blast holes and rubble under large holes. Off: the unit 35 rim. A uniform, no program change.                                                                                        |

¹ `mapLoad.worker` and `prepassBatch` start off on memory-tight PCs: the hardware detection's low tier (unit 107) or
8 GB of RAM or less (unit 99's threshold). The worker raises the load's peak by 290–770 MB; the pre-pass batches hold
83–175 MB of GPU memory that switching them off later does not free (`engine/memoryDefaults.ts`;
`engine.experiment` reports `memoryDefaults`, and its `reset` restores them).

Look switches (`engine.experiment({ look: {…} })`, `lightingLook.ts`; findings in [research/lighting.md](research/lighting.md#level-2026-12-the-registered-hub-frames-and-spec-86)): `diffuseEnergy` on, `meter` off, `hubKey` on (+0.93 EV on the exposure key, fitted to four registered in-game hub frames; `engine.tune({ expoKey })` sets the base key); `gameBloom`, `whiteBalance` and `gameSpecular` on ([unit 132](units/132-bloom-grade.md): the game's bloom form, a 5400 K white balance, the game's Blinn-Phong direct specular; `engine.tune({ bloomGain, wbKelvin })`).

Real-data specs need `R6_REAL=1`, take their round from `R6_SHOTS_ROUND` or their own variables, and write their reports under `%TEMP%\r6-e2e\`:

- `36-gadgets`: close-ups of a real round's devices and barricades (`R6_GADGET_TIMES`, `R6_36_EXP` shoots each close-up again per experiment entry).
- `46-frame-cost`: GPU and CPU frame cost and hitch flows (`R6_46_EXP`, `R6_46_DRAWS`, `R6_46_SHOTS`, `R6_46_FLOWS`, `R6_46_HPROF`; `R6_46_SETTINGS` merges a settings patch such as `{"render":{"quality":"low"}}` into the real rounds' start settings (unit 107); timeline drags: the `drag` / `dragoff` flows, `R6_46_DRAG_S`, `R6_46_DRAGSHOT`, `R6_46_HEXP`; `R6_46_KEYS=1` lists each hitch flow's new programs and why they were new (unit 114); the `freecam` flow flies the free camera with keys and mouse while the round plays (`R6_46_FREECAM_T` start time, `R6_46_FREECAM_X` stretches the tour, `R6_46_LONG_MS` the long-frame threshold), and every hitch flow reports its pacing (gap p99, share over 1.5× the median, display intervals) and tile render cost (unit 133); `R6_46_PLAY=1` measures while playing, `R6_46_VIEWS` / `R6_46_TIMES` pick views and times; for slow, shared machines `R6_46_FRAMES` sets the profiled frames, `R6_46_TIMEOUT_MIN` / `R6_46_TIMEOUT_MS` the time limit and `R6_46_BENCH=0` skips the GPU bench). It also checks the incremental culler against the full pass on the loaded map (`engine.cullCheck`). Each hitch flow reports its minimap tile renders (new ones, why stale ones went stale, and which part of the tile epoch moved; unit 115). See [unit 46](units/46-frame-cost.md), [unit 101](units/101-scrub-systems.md), [unit 106](units/106-uniforms-culling.md), [unit 114](units/114-midround-programs.md), [unit 115](units/115-follow-seek-ui.md) and [unit 133](units/133-frame-pacing.md).
- `67` / `70`: the registered in-game hub frames against the viewer (`R6_67_EXP`, `R6_67_ONLY`; a `key60` variant renders with `hubKey` off).
- `83-memory`: renderer RAM / VRAM per category and load time, A/B (`R6_83_VARIANTS`; `R6_83_SETTINGS` gives each variant a settings patch, for example one per render quality).
- `86-look-parity`: the viewer against the game's own frames. Frames are clean by default, without aim indicators, x-ray outlines or name tags (`R6_86_CLEAN=0` keeps them); `R6_86_PICK=1` records what covers each view's corner; an `R6_86_EXP` entry may carry a `tune` object for `engine.tune`. Findings: [research/lighting.md](research/lighting.md#contrast-2026-12-spec-86-and-the-registered-hub-frames). The registered hub frames of specs 67 and 70 are decoded at full range (`e2e/hubFrame.ts`).
- `90-map-load`: time to ready and first-use shader stalls. `90-readme-shots`: the README images ([RELEASING.md](RELEASING.md#readme-screenshots)).
- `91-overhead-floors`: every floor of a real round in the overhead (`R6_91_EXP`, with a `caps` key for `tactical.capStyle`).
- `93-equipment-prefetch`: the programs built in the first 60 s of round time after the reveal, and which of them are equipment the loading screen should have compiled (`R6_93_EXP`, `R6_93_PLAY_S`, `R6_93_TAG`). See [unit 93](units/93-equipment-prefetch.md).
- `94-scene-gate`: programs built after the reveal, in the first seconds of play and on the first switch into each camera mode (`R6_94_ROUND`, `R6_94_CACHE`, `R6_94_EXP`, `R6_94_TAG`). See [unit 94](units/94-scene-gate.md).
- `99-engine-reuse`: re-open times with the engine kept and disposed (`R6_99_ROUND`, `R6_99_SAME_MAP`, `R6_99_OTHER_MAP`, `R6_99_CACHE`, `R6_99_VARIANTS`). See [unit 99](units/99-engine-reuse.md).
- `102-perf-overlay`: Target 60 fps off against on, interleaved, on played segments of a real round: fps p10 / p50 and the engaged steps (`R6_102_TIMES`, `R6_102_VIEWS`, `R6_102_PLAY_S`, `R6_102_SETTLE_S`).
- `103-character-cpu`: the characters' CPU per frame while playing, variants interleaved from the same seek (`R6_103_EXP`, `R6_103_TIMES`, `R6_103_VIEWS`, `R6_103_REPS`, `R6_103_TRACE`; `R6_103_UD` keeps the app profile and its GPU program cache across runs). Its mock part also diffs the image with the unit's switches on, off and on again. See [unit 103](units/103-character-cpu.md).
- `104-frame-alloc`: allocation rate (MB/s, KB per frame) with the top allocating functions, GC count and pause, dropped frames and tick p50 during 1× play, variants interleaved (`R6_104_EXP`, `R6_104_WINDOWS`, `R6_104_SECONDS`, `R6_104_VIEWS`, `R6_104_HEAP`). See [unit 104](units/104-frame-alloc.md).
- `112-shadow-cache`: destruction refreshes of the sun shadow map over the cached static layer against full refreshes, pixel diffs at the same pose and time (mock always; real: the overhead and first-person views at `R6_112_TIMES`, `R6_112_TAG`). See [unit 112](units/112-shadow-refresh.md).
- `113-readback`: the exposure meter read through occlusion queries against the fence read (readings per second, ms per read, the same `meterLog2`; also on mock data), the sun-bounce relight with the mean albedo taken on the GPU against the read-back (relit probe tiles), and a Target 60 fps `shadowMax` step that does not relight (`R6_113_TAG`). See [unit 113](units/113-readback-relight.md).
- `128-device-cameras`: views through security cameras, Black Eyes, gadget cameras and drones with `deviceViews` on and off: eye to device distance, up vector, forward clearance, centre pick and FOV per viewing span (`R6_128_ROUND`, `R6_128_CACHE`, `R6_128_PER_KIND`, `R6_128_SHOTS`). See [unit 128](units/128-device-cameras.md).
- `126-fp-recoil`: the first-person weapon through sustained fire on Chalet R04 by default (a 1x and a 2.5x aimed burst, a hip burst; `R6_126_ROUND`, `R6_126_SEQ`, `R6_126_STEP`), `fpRecoil` off and on, clip and procedural viewmodels: the sight axis against the camera axis and the reticle against the crosshair per frame. Fails when an aimed sight leaves the crosshair. See [unit 126](units/126-fp-recoil.md).
- `127-rappel`: every decoded rope span of a real round (`R6_SHOTS_ROUND`, `R6_127_MAX`, `R6_127_OUT`) with `rappel` on and off: the body tilted onto the wall from the clips, the rope from hook to waist, and the counters at zero with the switch off; the mock round covers the same checks. See [unit 127](units/127-rappel.md).
- `135-breakable-shells`: breakable walls and windows from both sides, before and after the round breaks them, per variant with the map reloaded (`R6_135_EXP`, `R6_135_TARGETS` for intact targets with a `covers` count, `R6_135_N`, `R6_135_OUT`); records the centre pick and the map layers each load drew. See [unit 135](units/135-breakable-shells.md).
- `136-anim-quality`: close-ups of every player of a real round at typical moments (run, walk, idle, crouch, prone, aim) from three clear sides, 1/15 s sequences and first-person shots, plus the pose audit while playing (`R6_136_AUDIT`: pose paths, foot and aim errors; `characters.poseAudit`); `R6_136_EXP`, `R6_136_SETTINGS`, `R6_136_PLAYERS`, `R6_136_MOMENTS`. See [unit 136](units/136-anim-model-quality.md).
- `134-hole-edges`: close-ups of a real round's bullet, shotgun, melee, blast and floor holes from the front, at an angle and from behind, each with `holeEdges` off and on (`R6_134_VARIANTS`, `R6_SHOTS_OUT`); canvas only, names hidden. See [unit 134](units/134-hole-edges.md).

## Fallbacks, logs and diagnostics

Every place that silently degrades (a stand-in model, a procedural clip, default lighting, a missing texture or sound) must say so through the fallback registry ([unit 124](units/124-diagnostics.md)):

```ts
import { recordFallback } from '../diagnostics/fallbacks';

recordFallback('weapons', `${kind} (third person)`, 'proxy gun', reason);
```

- `area` is one of `weapons`, `optics`, `characters`, `animation`, `equipment`, `map`, `lighting`, `textures`, `sound`, `fx`, `engine` (or a new one). `item` names what is missing (an operator, a weapon kind, a resource uid, a map), `fallback` what is shown instead, `reason` the error or why (an `Error`, a string; only its first line is kept).
- Call it where the decision is made: on a load, a failed fetch or a state change. **Never per frame**: a repeat only bumps a counter, but the call still costs a map lookup. Aggregate per kind when there can be many (`map textures (BC7)`, not one entry per texture).
- Never put a player, account or team name in `item` or `reason`. Operators, maps, uids and file names are fine.
- Don't record expected stand-ins: the mock build, warm-up objects, a feature the user turned off.
- The first record of an entry logs one `[fallback] …` warning, which reaches the log file; Settings › Diagnostics, the F3 overlay, the loading screen and every report pick it up.

Main-process code logs with `ctx.log(scope, …)`, `console.warn` or `console.error`; worker stderr and renderer warnings and errors are captured too. All of it is rate-limited per message shape and redacted before it is written (`apps/desktop/src/main/log/`). A new report line goes into `formatDiagnostics` (`apps/desktop/src/main/assets/diagnostics.ts`) with a test, and a new self-test check into `SelfTestService` (`apps/desktop/src/main/assets/selftest.ts`, forge reads in `selftest.worker.ts`).

## Packaging

Configuration: [`apps/desktop/electron-builder.yml`](../apps/desktop/electron-builder.yml). Helpers: [`scripts/release/`](../scripts/release).

```sh
bun run dist:dir                    # → apps/desktop/release/win-unpacked/R6ReplayViewer.exe
node scripts/release/selftest.mjs   # run the packaged self-test and the asar probes
bun run dist                        # → release/R6ReplayViewer-<v>-setup-x64.exe + -portable-x64.exe
```

### What goes into the package

- `out/**` (minus source maps) and `package.json`, in `resources\app.asar`. electron-vite bundles every `@r6/*` workspace package, all renderer dependencies, and `fzstd`, `pngjs` and `chokidar` into `out/`.
- `node_modules` holds only the externals: `koffi` with its prebuilt `@koromix/koffi-win32-x64` addon, plus `texture2ddecoder.js` and `ww2ogg-ts`. `electron.vite.config.ts` names the last two as external, but today they are bundled. Shipping them as well keeps either build layout working.
- `asarUnpack` holds only native addons (`**/*.node`, `@koromix/**`), because Windows cannot `LoadLibrary` from an archive. Worker bundles (`out/main/chunks/*.worker-*.js`, created through `?nodeWorker`) and the texture decoder's `.wasm` load from inside `app.asar` without problems, both on the main thread and in worker threads. The asar probe checks this on every build.
- `out/main/chunks/wasm/texture2ddecoder.{js,wasm}` is copied from `node_modules/texture2ddecoder.js/dist/wasm`, because the bundled decoder resolves `./wasm/…` relative to its chunk.
- `resources\THIRD_PARTY_NOTICES.md` (`extraResources`). Electron adds `LICENSE.electron.txt` and `LICENSES.chromium.html`.
- Only the `en-US` Chromium locale is kept (`electronLanguages`), which saves about 49 MB.
- `electronDist` reuses `node_modules/electron/dist`, so packaging needs no Electron download. `npmRebuild` is off because koffi ships prebuilt binaries. The first `dist` downloads the NSIS toolchain into `%LOCALAPPDATA%\electron-builder\Cache`.
- Nothing from the game, no Oodle DLL and no wwnames list is ever included. The `files` allow-list makes that structural.

### Targets

| Target   | Artifact                              | Notes                                                                                                                                                                                                                                         |
| -------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NSIS     | `R6ReplayViewer-<v>-setup-x64.exe`    | Assisted installer, per-user (`perMachine: false`, no UAC prompt by default), the user picks the folder (it asks for elevation only if that folder needs it), Start-menu and desktop shortcuts. Uninstall keeps `%APPDATA%\R6 Replay Viewer`. |
| Portable | `R6ReplayViewer-<v>-portable-x64.exe` | Single file. It unpacks to `%TEMP%` on each start and runs as the user.                                                                                                                                                                       |
| Dir      | `win-unpacked/R6ReplayViewer.exe`     | `--dir` only. Used for the self-test and for quick checks.                                                                                                                                                                                    |

Measured on this repo at 0.1.0: `win-unpacked` is 313 MiB (mostly the Electron runtime; `app.asar` is about 2.8 MB). The NSIS installer is 108.9 MiB and the portable exe 99.2 MiB. `compression: maximum` saves less than 0.1 MiB because the Electron binaries dominate, so the config keeps `normal`. Dropping the non-English locales saved about 8 MiB per installer. See [docs/units/30-packaging.md](units/30-packaging.md) for the last measured build.

### Release helpers (`scripts/release/`)

| Script           | Use                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `selftest.mjs`   | Runs the packaged exe with `--r6-selftest` (in a throw-away `userData`), checks the exit code and that the PNG is a real render, then runs `asar-probe.mjs`. `--exe`, `--out`, `--timeout`, `--no-probe`.                                                                                                                               |
| `asar-probe.mjs` | Runs inside the packaged exe (`ELECTRON_RUN_AS_NODE=1`). It loads koffi on the main thread and in a worker, pings every worker bundle, decodes a BC1 block with the bundled WASM decoder in a worker, and checks that every bare import in `out/` resolves inside `app.asar`.                                                           |
| `dist.mjs`       | Release wrapper (use it for releases; `bun run dist` builds the same artifacts but unstamped, FileVersion `<version>.0`): build, then electron-builder with a version stamp, then `release/build-info.json` (artifact sizes and sha256). `--dir`, `--selftest`, `--report`, `--no-stamp`; pass extra electron-builder flags after `--`. |
| `version.mjs`    | Computes the stamp: `buildVersion` = `<semver>.<commit count>` for the Windows file version, plus `extraMetadata.r6Build` with the commit, date and dirty flag. The marketing version is `apps/desktop/package.json` `version`.                                                                                                         |
| `make-icon.mjs`  | Regenerates `apps/desktop/build/icon.{png,ico}` from a small vector description (original artwork, no game art). `--check` verifies that the committed files are up to date.                                                                                                                                                            |
| `notices.mjs`    | Regenerates the dependency section of `THIRD_PARTY_NOTICES.md` from `node_modules/*/package.json` and LICENSE files. `--check` fails when it is stale, and `--list` prints the licences.                                                                                                                                                |

In PowerShell, quote electron-builder overrides, because PowerShell splits a bare `-c.x=y` at the dot: `node scripts/release/dist.mjs -- '-c.compression=maximum'`.

### GitHub releases (`.github/workflows/release.yml`)

The full release procedure, including the README screenshot step, is in [RELEASING.md](RELEASING.md).

The Release workflow builds on `windows-latest` and attaches four files to a GitHub Release: the
installer (`-setup-x64.exe`), the portable exe (`-portable-x64.exe`), a zip of the unpacked app
(`-win-x64.zip`) and `SHA256SUMS.txt`. Before packaging it runs the typecheck, lint and unit tests, and after
packaging the self-test (`R6_SWGL=1`, since runners have no GPU).

- **Publish a version:** bump `apps/desktop/package.json` `"version"`, commit, then `git tag v<version>` and
  push the tag. The tag must equal the version, or the run fails. A tag with a `-` suffix
  (`v0.2.0-beta.1`) is published as a pre-release.
- **Trial build:** Actions → Release → Run workflow. The files are uploaded as a workflow artifact; with
  "draft" checked, the run also creates or updates the draft release `v<version>`, which only
  collaborators can see. Publishing that draft creates the tag.

### Code signing

Builds are unsigned (`no code signing certificate configured, signing is skipped`). To sign:

1. **A certificate file (.pfx).** Set `WIN_CSC_LINK` (a path, a `file://` URL or base64) and `WIN_CSC_KEY_PASSWORD` in the environment before running `bun run dist`. electron-builder signs the app exe, the installer, the uninstaller and the portable exe with signtool. You can also use `CSC_LINK` and `CSC_KEY_PASSWORD`.
2. **A certificate in the Windows store or on a hardware token (EV).** Add the following to `electron-builder.yml`:

   ```yaml
   win:
     signtoolOptions:
       certificateSubjectName: "Your Publisher Name" # or certificateSha1: <thumbprint>
       rfc3161TimeStampServer: http://timestamp.digicert.com
       publisherName: "Your Publisher Name"
   ```

3. **Azure Trusted Signing.** Add a `win.azureSignOptions` block (`publisherName`, `endpoint`, `certificateProfileName`, `codeSigningAccountName`) and provide `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`.

Signing changes nothing at runtime. Keep `verifyUpdateCodeSignature: false` until an auto-updater is added. After signing, `publisherName` must match the certificate subject.

### Optional hardening: Electron fuses

electron-builder can flip [Electron fuses](https://www.electronjs.org/docs/latest/tutorial/fuses) with an `electronFuses` block, for example `runAsNode: false`, `enableNodeCliInspectArguments: false`, `enableEmbeddedAsarIntegrityValidation: true` and `onlyLoadAppFromAsar: true`. They are off for now because `asar-probe.mjs` relies on `ELECTRON_RUN_AS_NODE`. If you turn on `runAsNode: false`, run the probe against the build before the fuses are flipped, or use `selftest.mjs --no-probe`.

## Rules worth repeating

- Never write to the game install or touch the game process. Tests and CLIs only read it.
- Never commit replays, extracted assets (images, meshes, audio), DLLs, wwnames lists or real player names. `.gitignore` blocks the common extensions. Logs and tests print counts, not names.
- Port only MIT-compatible code (r6-dissect and its forks, 3DHeat-Ext-R6) and add an attribution header. Never copy GPL code (R6-Extractor, Reliquary, ooz) or unlicensed code (wwiser, RainbowForge, replay-tool outside `dissect/`). Learning facts from them is fine.
- After adding or upgrading a runtime dependency, run `node scripts/release/notices.mjs` and package once (the asar probe catches a missing external).
