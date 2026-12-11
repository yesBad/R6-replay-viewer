# Architecture

R6 Replay Viewer turns two kinds of local files into an interactive replay:

- **`.rec` replays** (`<game>\MatchReplay\Match-*\*-Rxx.rec`): who was where, looking where, doing what, and when.
- **`.forge` archives** (the game install, 314 files, about 77.5 GB): what the world looks and sounds like.

Both are read-only inputs. Everything derived from them (parsed rounds, the forge index, map scenes, characters, decoded audio) is cached in the user's profile. This page describes the processes, the packages and the data flow. Building, testing and releasing: [DEVELOPMENT.md](DEVELOPMENT.md) and [RELEASING.md](RELEASING.md). Byte-level details are in [docs/research/](research/), and the shared conventions (time, coordinate frame, ids) are in [packages/shared/CONVENTIONS.md](../packages/shared/CONVENTIONS.md).

## Processes

```mermaid
flowchart LR
  subgraph Main["Electron main (Node)"]
    D[domains: app · settings · install · library · assets · sound · depot]
    P[protocols: r6asset:// · r6snd://]
    PW[[parse worker: @r6/rec-parser]]
    EW[[extract worker: @r6/forge + koffi → Oodle]]
    OW[[oodle worker: DLL validation]]
    SW[[sound worker: WEM → Ogg/WAV]]
    XW[[anim · decal · fx workers]]
  end
  DD([DepotDownloader child process])
  subgraph Renderer["Renderer (Chromium, sandboxed)"]
    UI[React UI: library · player · settings · sound lab · first run]
    ENG[engine: three.js + systems]
    AUD[audio engine: WebAudio]
  end
  PRE[preload: typed IPC bridge]
  D <--> PRE <--> UI
  P -- files / audio --> ENG
  P -- audio --> AUD
  D --> PW & EW & OW & SW & XW
  D --> DD
```

- **Main** (`apps/desktop/src/main`) boots in a fixed order: `userData` isolation, switches, privileged schemes, then the domains, protocols and window. Each domain is a `registerX(ctx)` module that registers typed IPC handlers (`ctx.handle('library', …)`) and can provide a service to other domains (`ctx.provide` / `ctx.use`).
- **Workers** are Node `worker_threads` built as separate chunks with electron-vite `?nodeWorker`. They speak a small RPC (`{ id, method, args }` → `{ id, result | error | progress }`), start lazily and restart after a crash. Round loads use a pool of the parse worker (`main/workers/pool.ts`) whose calls are cancelled by terminating their worker. Heavy or risky work runs there, never on the main thread: replay parsing, forge indexing and extraction, loading the user's Oodle DLL through koffi (validated in its own worker first), Vorbis decoding (ww2ogg-ts needs Node `Buffer`), and the animation, decal and effect libraries built from the game data.
- **Depot domain** (`src/main/depot`): downloads game builds for older seasons by running the pinned DepotDownloader release as a child process (Steam QR login, a download queue, a builds folder). See [Data flow 5](#data-flow-5-game-builds-and-older-seasons).
- **Preload** is a sandboxed CommonJS bundle. It exposes only the typed `IpcInvokeMap` / `IpcEventMap` channels (`packages/shared/src/contracts/ipc.ts`).
- **Renderer** (`apps/desktop/src/renderer`): React 19 screens, zustand stores, and one three.js engine (`features/engine`) that features plug into as **systems** (map, camera, tactical, characters, audio) and **camera-mode controllers**. The engine lives for the app session, not per player mount ([Engine lifecycle](#engine-lifecycle)).
- **Custom schemes**: `r6asset://cache/<path>` serves files from the asset cache, and `r6asset://game/videos/…` serves allow-listed hub videos from the install (read-only). `r6snd://…` is answered by the sound service, which decodes on demand and caches.

## Packages

| Package          | Role                                                                                                                                          | Runs in                        |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `@r6/shared`     | Contracts (`RoundData`, `MapSceneManifest`, `CharacterAsset`, `SoundMap`, `SoundCue`, IPC, settings, hotkeys), math, mocks, stats, sound cues | everywhere (browser-safe)      |
| `@r6/rec-parser` | `.rec` → `RoundData` / `MatchSummary`                                                                                                         | parse worker, CLI              |
| `@r6/forge`      | `.forge` → index, textures, meshes, materials, map scenes, characters, UI art, fonts, sound media, codecs, Wwise banks, sound map             | extract and sound workers, CLI |
| `@r6/game-data`  | ids → names (maps by `worldid`, operators, weapons)                                                                                           | everywhere                     |
| `apps/desktop`   | Electron app                                                                                                                                  | main, preload, renderer        |

All `@r6/*` packages are TypeScript sources that electron-vite bundles into `out/`. Only `koffi` (a native addon) stays in `node_modules` at runtime.

## Data flow 1: replay → `RoundData`

```text
.rec ─► container ─► zstd chunks ─► frame stream ─► channel decoders ─► RoundData ─► cache ─► IPC ─► renderer
```

1. **Container** (`rec-format.md` §1): a `dissect\0` header with key/value pairs (players, operators, `worldid`, scores), a frame table (`u32 index, f64 seconds`, about 3.6 ms apart), stream infos and locators.
2. **Chunks**: `CMPRV002` chunks, each one zstd frame (`node:zlib` zstd, with `fzstd` as the pure-JS fallback). A round's frame stream is 30–90 MB decompressed.
3. **Channels** are identified by a stable `typeId`:
   - `E3C4A520` entities: pawn feet position, body quaternion, and the **camera block** (view quaternion, stance, lean, ADS zoom, speed), foot and hand IK targets, plus drones, gadgets and cameras.
   - `35C4A4AC` possession: which pawn, drone or camera each player controls or views.
   - `0BDD8FA9` property tree (ported from r6-dissect, MIT): players, round clock, kill feed, plant and defuse, scoreboard, **ammo**. Magazine decrements become shots, and increases become reloads.
   - `D354FE63` health, plus the loadout, misc and device channels.
4. **Version profiles** (`rec-parser/src/core/formatSupport.ts`, `profiles.ts`): the header's `version` and build `code` pick the decoder constants. Y9S3 (its players come from the body records, through the legacy reader, because its header lists one team; [unit 137](units/137-y9s3-full.md)), Y10S4 (also used for Y11S1), Y11S3 and Y11S4 are full layouts ([rec-y10s4.md](research/rec-y10s4.md), [rec-y11s4.md](research/rec-y11s4.md)); a newer season decodes with the newest layout, marked unverified. A header whose `version` is not a season string takes its season from the build `code`. Seasons from Y7S1 to Y11S2 otherwise go to the legacy reader (header, players, kill feed, outcome; [rec-legacy.md](research/rec-legacy.md)). Anything else is `unsupported` and stays listed with its reason.
5. **`RoundData`** contains only plain objects and typed arrays. Tracks are column arrays (`t: Float32Array` with stride-3 positions and stride-4 `[x,y,z,w]` quaternions). Time is **seconds from recording start**, and space is the **replay frame: metres, Z up, feet positions**. Player references are indices into `players`. The structure crosses IPC and worker boundaries by structured clone and is cached under `<userData>\cache`.
6. **Loading and cancelling** ([unit 97](units/97-cancel-load.md)): a round opened in the player is parsed, or decoded from its `.r6rd` disk cache, in a small pool of round workers (one call per worker), so main only stats and forwards. The renderer holds each round request while a view shows it; Back or a round switch releases it (`library:releaseRound`), and when nobody else waits for that load (the launch prefetch and the match stats warm-up keep theirs), main terminates its worker and confirms with `library:roundCancelled`. Asset jobs the player asked for carry a demand token that is released when the player closes: queued ones are dropped, a running one finishes as cache warm-up unless another map's on-demand job is waiting behind it.

## Data flow 2: forge → 3D map (`MapScene`)

```text
.forge ─► container walker (+Oodle) ─► uid index ─► World(worldid) ─► entities ─► mesh wrappers ─► meshes
                                                                       └► materials ─► texture specs ─► texture maps ─► BCn
                                                   ─► <cache>\mapscene\<worldId>\{manifest.json,*.bin,textures\*.bin} ─► r6asset:// ─► three.js
```

1. **Oodle.** Siege links Oodle statically, so the app discovers `oo2core_*_win64.dll` from another installed game (v9, v8 and v6 all work), or downloads v9 from a free Steam game's depot. It validates the DLL by loading it in a separate worker, then calls `OodleLZ_Decompress` through koffi. The DLL is never bundled.
2. **Index** (`forge-format.md` §2): the app hops container headers (it never uses the obfuscated FAT), masks TOC sizes with `& 0x3FFFFFFF`, and dedupes by uid. A full scan of the install takes about 95 s and finds 1.9 M unique uids. The index is stored as sorted typed arrays at `<cache>\index\forge-index.bin`. A TOC that does not decode is recorded per forge (`skipped`, with the Oodle DLL's name). A refresh with another DLL walks that forge again; with the same DLL the gap stays, since it would fail the same way. Before a map scene is built, main checks that the map's World is in the index. When the World is missing but the map's package forge is there, the extract worker walks that forge again first ([unit 108](units/108-world-not-found.md)). Y11S4 re-hashed the class ids of its data forges; the reader translates them back per sub-file, so the rest of the code sees one set of ids ([forge-format.md §7](research/forge-format.md#7-class-id-dialects-y11s4)).
3. **Map** (`map3d.md`): the World resource whose uid equals the replay's `worldid` → entities (row-vector 4×4 matrices, already in the replay frame) → mesh wrappers (mesh uid, material list, and the LOD selector `0x150C9436` with each LOD's end distance in bounding radii) → `CompiledMeshObject` (LOD islands, int16 positions × scale, packed normals and UVs) → materials → texture specs (albedo, normal, masks) → texture maps → a tier-capped (Settings) BCn payload in `textures{k}.forge`. Prefabs are shared between maps, so all map forges are indexed.
4. **MapScene cache** (frozen format with additive fields, `contracts/mapscene.ts`, build version 10): a manifest plus binary buffers and raw texture payloads. Static architecture is merged per material into chunks, and each merged item keeps its own coarser LODs after the LOD0 vertices. Repeated props are instanced and switch LOD per instance at the game's own distances (`lodDistances`). The scene also carries the breakables table, the GI bake, lamps and the environment (sun, sky, fog, grading). A cold build takes about 15–40 s per map. Later loads take a few seconds.
5. **Renderer**: the engine loads the manifest over `r6asset://`, uploads BCn as `CompressedTexture` (S3TC, RGTC or BPTC), or falls back to RGBA decoded by `texture2ddecoder.js` (WASM). It places everything under a world root group with `rotation.x = −π/2` (`worldToThree`: `(x, y, z) → (x, z, −y)`). The same mesh BVH (three-mesh-bvh) serves camera collision, the aim indicator and sound occlusion. A renderer worker (`engine/map/mapPrep.worker.ts`) fetches the geometry buffers, merges the static chunks and builds every BVH while the main thread uploads textures, so the BVHs are complete when the map appears ([unit 98](units/98-map-load.md)).

## Data flow 3: characters and the first-person camera

- **Models** (`characters.md` §3): the header `heroname` → operator record → item slots (body, head, weapons) → appearance → model container (skin binding with inverse binds, skeleton, materials) → skinned `CompiledMeshObject`. The result is cached as a `CharacterAsset` (GLB plus metadata) per operator (character build version 8). Body and head also get `<part>_lods.glb` with the game's own LOD 1–5 (`CharacterPart.lods`); the renderer picks a level by the character's projected height (`[400, 200, 120, 64, 32]` px), keeping the followed player and the viewmodel at LOD0 ([unit 13](units/13-characters-models.md), [unit 46 § Character LODs](units/46-frame-cost.md#character-lods)).
- **Pose**: the game's animation clips are decoded once into an animation library (`<cache>\anims`, [unit 45](units/45-animations.md)). Third-person characters play the locomotion clips phase-synced to the replay's footfalls ([unit 49](units/49-locomotion.md)), the death, DBNO and revive machines ([unit 51](units/51-actions.md)), melee, weapon aim sweeps and holster / draw ([units 64](units/64-tp-aim.md) and [68](units/68-tp-weapons.md)) and gadget clips ([unit 61](units/61-tp-items.md)), with leg IK to the replay's foot targets on top. The first-person viewmodel plays each weapon's FP clips ([unit 54](units/54-viewmodel-anim.md)). Shields (Blitz, Montagne, Fuze, Clash's CCE) ride their own sockets in first and third person ([unit 83](units/83-shields.md)).
- **First-person camera** (`characters.md` §2): eye = feet + up·h(stance) + right·lean, smoothed over about 120 ms. Position uses centripetal Catmull-Rom through the samples, and rotation slerps between camera-block quaternions (the lean roll is already in the quaternion). The vertical FOV comes from the user's `GameSettings.ini` `DefaultFOV`, with ADS zoom `fov = 2·atan(tan(base/2)·zoom)`. On death the camera freezes, then shows the killer's view. Device view follows possession to the drone or camera.
- Other modes: overhead (floor-aware, `[` `]` `\`), free cam, third-person follow.

## Data flow 4: sound

```text
sound forges ─► media index ─► Wwise banks (HIRC) ─► SoundMap ─┐
RoundData ──────────────────────────────────────────────────────┴► buildSoundCues ─► SoundCue[] ─► audio engine
audio engine ─► fetch r6snd://media/<id>.wav ─► sound service (main/worker): WEM → Ogg (ww2ogg-ts) / PCM / PLUG → WAV ─► decodeAudioData
```

1. **Media index** (`sound.md` §1): about 47.8 k raw WEM files on 4 KiB boundaries in the soundmedia forges, plus in-memory media in the bank forges. The newest patch forge wins. Streamed sources resolve through the `cacheID` (the first 4 bytes of the WEM `hash` chunk).
2. **Codecs** (§2): Wwise Vorbis is rebuilt into Ogg Vorbis with ww2ogg-ts and the aoTuV codebooks, then Chromium decodes it. PCM `0xFFFE` is rewritten as plain WAV. Automatic-weapon fire uses Ubisoft's gunfire plugin (`PLUG`): raw PCM plus a per-shot slice table.
3. **Wwise** (§3): banks (v154) → events → Play actions → sound, random/sequence, switch and layer containers. Names come from the optional wwnames list (downloaded at runtime, never bundled) or from structural classification. Weapon banks are classified into 3P single shots, 3P automatic (PLUG), 1P and reload parts. The output is the `SoundMap` (recipes per weapon and per category).
4. **Cues** (`packages/shared/src/cues`): `RoundData` + `SoundMap` → a time-ordered `SoundCue[]`. Shots come from magazine decrements (ms-accurate), then reloads, kills and headshots, damage, footsteps (synthesised from position and foot IK), gadgets and explosions, drones, the defuser and the round clock.
5. **Audio engine** (`features/audio`, §6): WebAudio with a 25 ms scheduler tick and 120 ms lookahead that maps replay time to `ctx.currentTime`. Each voice runs source → gain (distance curve) → low-pass (floor and BVH occlusion) → panner (HRTF near the listener) → one of 7 buses → master compressor. Voice caps and stealing apply. The **listener is the active camera**, so first-person view sounds like the player heard it. Seeking stops voices and restarts loops at their offset, once the media of the first instants at the new time are decoded (at most 250 ms). While paused, the media of the next 3 s are decoded ahead; the loading screen waits for them before the reveal (unit 95). Pause suspends the context, except under the loading screen and during a timeline drag (quiet while dragging). Above 2× speed only key cues play.

## Data flow 5: game builds and older seasons

```text
replay header (version, code) ─► build catalog (@r6/game-data builds.ts) ─► builds service (install or downloaded build) ─► RoundData.build
RoundData.build ─► renderer data/assetBuild.ts ─► assets:ensure* { buildKey } ─► <cache>\builds\<key>\… (own index, scenes, characters, …)
missing build ─► depot service ─► DepotDownloader (core files + the replay's map) ─► <userData>\builds\<key>
```

1. **Catalog** ([game-builds.md](research/game-builds.md), [unit 73](units/73-build-catalog.md)): replay build codes, seasons and the Steam depot manifests of each public build. One Steam build can serve several codes, so a download is keyed `m<content manifest>` and shared.
2. **Resolution** ([unit 76](units/76-build-resolution.md)): the library sets `RoundData.build`: which build serves the round, and whether its files are on disk (`available`, or what is missing).
3. **Asset routing** ([unit 77](units/77-asset-per-build.md)): the renderer's `data/assetBuild.ts` holds the current round's build key, set before the engine emits `round`. Map scene, character, gadget and attachment requests carry it, and the renderer's caches are keyed by it. The live install keeps the original cache layout; every other build gets its own tree under `<cache>\builds\<key>\`. When the build cannot give the map, the installed game's map of the same world is used.
4. **Downloads** ([units 72](units/72-depot-tool.md), [74](units/74-depot-filelist.md), [75](units/75-depot-service.md), [80](units/80-builds-ui.md)): the depot service installs the pinned DepotDownloader release (SHA-256 checked), signs in with a Steam QR code (no password), and downloads a file list (the core files plus one map, or the whole build) through a queue. **Settings › Game files** shows the tool, login, jobs and builds. The same login fetches the Oodle DLL when none is found.

## Rendering

The engine (`features/engine`) renders the map, characters, destruction, decals, effects and the tactical views with three.js on WebGL 2.

- **Look**: the game's materials, its GI bake with the sun added by the probe update, clustered lamps, sky, fog, the grading LUT and auto-exposure from each map's post settings. See [research/lighting.md](research/lighting.md) and units [38](units/38-lighting.md), [47](units/47-lighting-match.md), [53](units/53-lighting-reference.md), [57](units/57-exposure-data.md), [60](units/60-light-balance.md), [65](units/65-lamps-emissive.md) and [70](units/70-interior-light.md).
- **Destruction** comes from the replay's events and the map's breakables table ([units 33](units/33-destruction-rec.md), [34](units/34-destruction-map.md), [35](units/35-destruction-render.md)).
- **Overhead and minimap** ([unit 27](units/27-tactical.md)): the overhead cuts the map at the floor with the ortho near plane and caps cut walls; ground caps outside buildings are grey and a basement's exterior is dimmed (`features/tactical/footprint.ts`). The minimap draws cached 48 m tiles (one shared material) plus marker icons.
- **Rust kernels** ([unit 122](units/122-rust-kernels.md)): two per-frame kernels (the locomotion blend, the light-cluster binning) also exist as Rust built to WebAssembly, behind the `wasmKernels` switch (off). The `.wasm` is committed as base64 (`engine/wasm/kernelsWasm.gen.ts`), and the TS paths stay the reference.
- **Frame cost** ([unit 46](units/46-frame-cost.md)): a program gate keeps objects whose shader is not linked yet out of the draw list, so no frame waits on a compile. Viewmodels, decals and gadgets are compiled ahead, and programs outlive their materials (`EngineProgramKeep.ts`). Every optimisation is a switch on the `engine.experiment` test hook for A/B runs ([DEVELOPMENT.md § Renderer switches](DEVELOPMENT.md#renderer-switches-and-test-hooks)).

### Engine lifecycle

One engine (one WebGL context) serves the whole app session ([unit 99](units/99-engine-reuse.md)). It lives outside
React, in `features/engine/EngineHost.ts` with the app's instance in `appEngine.ts`.

- **Open**: `<Viewport3D/>` moves the engine's canvas into the player and starts the loop. The engine is created
  only on the first open, or after its memory was given back.
- **Back to the library**: the player loads the null round. Every system resets its per-round state; the map
  system keeps a fully loaded map. Then the engine suspends: no rAF, no audio timer (the AudioContext suspends),
  the canvas leaves the page, and the camera controller deactivates. Programs, the last map and the last round's
  operators stay.
- **Next open**: the loading screen runs as always. A kept map of the same world shows as "Already loaded".
  Another world's open disposes the kept map before loading its own, so two maps are never held at once.
- **Keep policy** (Settings › Graphics › Keep 3D view loaded, `engineKeep.ts`): Auto keeps the engine unless the
  machine has 8 GB of RAM or less, or memory runs low. The check runs on leave and every 60 s while the library
  is shown; the RAM figures come from main (`app:getMemoryInfo`). Off disposes the engine on leave.
- **Dispose** (unit 146): the renderer's `dispose` listeners on objects that outlive the engine (module-level
  materials, cached textures) are removed (`disposeLedger.ts`), so nothing keeps a disposed engine reachable. The
  data layer keeps the last two finished rounds no view shows, and evicts older ones.
- **Context loss**: a kept engine is freed. On screen, the engine is rebuilt on a new canvas once the context is
  restored.

## UI and HUD

The UI follows the Siege X look (`ux-style.md`): dark `#0C0F16` surfaces, `#FF3D2C` accent bars, blue and orange team colours, hard-edged panels, and open fallback fonts (Barlow Condensed, Archivo, IBM Plex Mono) until the game's Scout fonts are extracted locally. The HUD has a top bar (scores, timer, defuser and portraits), the kill feed, caster cards, the first-person HUD, a tactical minimap, a hold-`Tab` scoreboard, and the control bar with timeline markers. Keys mirror the in-game Match Replay (`contracts/hotkeys.ts`).

## Testing seams

- **Mocks** (`@r6/shared` `src/mock`): `createMockRound`, `createMockMapScene`, `createMockCharacter`, `createMockSoundMap` and synthetic tones on `r6snd://media/<id>.wav`. `R6_MOCK=1` runs the whole app on them with no game.
- **Readiness hooks**: in e2e mode, `window.__r6test.isReady('<feature>')` drives Playwright and `--r6-selftest`. The packaged self-test waits for `engine`, `map` and `hud`.
- **Real data**: `R6_REAL=1` tests and the package CLIs validate against the numbers in the research docs.

## Packaging

```text
release\win-unpacked\
  R6ReplayViewer.exe                 Electron 45 runtime (renamed), version-stamped
  resources\app.asar                 package.json, out\main (+ worker chunks, wasm\), out\preload, out\renderer,
                                     node_modules\{koffi, texture2ddecoder.js, ww2ogg-ts}
  resources\app.asar.unpacked\       node_modules\@koromix\koffi-win32-x64\…\koffi.node (native)
  resources\THIRD_PARTY_NOTICES.md
  LICENSE.electron.txt, LICENSES.chromium.html, locales\en-US.pak, …
```

The NSIS (per-user) and portable targets wrap the same folder. See [DEVELOPMENT.md § Packaging](DEVELOPMENT.md#packaging) for the configuration, the self-test and code signing.

## Future

[research/native-port.md](research/native-port.md) assesses moving to Rust: Rust hot paths in Electron, Tauri, or a full native wgpu app. The recommendation is to keep Electron and the TypeScript renderer for now:

- The frame rate is bound by three.js's per-draw JavaScript, not by WebGL or the language.
- Map load is bound by shader compiles, and the memory figures are texture formats.

The plan is staged and each stage is gated on a benchmark: baselines on a GPU machine, TypeScript fixes (the parser's shared entity walk, the shader cache, draw count), Rust N-API crates in the workers (a BC7 encoder first), then time-boxed WebGPU and wgpu spikes on the frozen MapScene format, with a numeric go/no-go for a native renderer.
