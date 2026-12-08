# Architecture

R6 Replay Viewer turns two kinds of local files into an interactive replay:

- **`.rec` replays** (`<game>\MatchReplay\Match-*\*-Rxx.rec`): who was where, looking where, doing what, and when.
- **`.forge` archives** (the game install, 314 files, about 77.5 GB): what the world looks and sounds like.

Both are read-only inputs. Everything derived from them (parsed rounds, the forge index, map scenes, characters, decoded audio) is cached in the user's profile. This page describes the processes, the packages and the data flow. Building, testing and releasing: [DEVELOPMENT.md](DEVELOPMENT.md) and [RELEASING.md](RELEASING.md). Byte-level details are in [docs/research/](research/), and the shared conventions (time, coordinate frame, ids) are in [packages/shared/CONVENTIONS.md](../packages/shared/CONVENTIONS.md).

## Processes

```mermaid
flowchart LR
  subgraph Main["Electron main (Node)"]
    D[domains: app · settings · install · library · assets · sound]
    P[protocols: r6asset:// · r6snd://]
    PW[[parse worker: @r6/rec-parser]]
    EW[[extract worker: @r6/forge + koffi → Oodle]]
    OW[[oodle worker: DLL validation]]
    SW[[sound worker: WEM → Ogg/WAV]]
  end
  subgraph Renderer["Renderer (Chromium, sandboxed)"]
    UI[React UI: library · player · settings · sound lab · first run]
    ENG[engine: three.js + systems]
    AUD[audio engine: WebAudio]
  end
  PRE[preload: typed IPC bridge]
  D <--> PRE <--> UI
  P -- files / audio --> ENG
  P -- audio --> AUD
  D --> PW & EW & OW & SW
```

- **Main** (`apps/desktop/src/main`) boots in a fixed order: `userData` isolation, switches, privileged schemes, then the domains, protocols and window. Each domain is a `registerX(ctx)` module that registers typed IPC handlers (`ctx.handle('library', …)`) and can provide a service to other domains (`ctx.provide` / `ctx.use`).
- **Workers** are Node `worker_threads` built as separate chunks with electron-vite `?nodeWorker`. They speak a small RPC (`{ id, method, args }` → `{ id, result | error | progress }`), start lazily and restart after a crash. Heavy or risky work runs there, never on the main thread: replay parsing, forge indexing and extraction, loading the user's Oodle DLL through koffi (validated in its own worker first), and Vorbis decoding (ww2ogg-ts needs Node `Buffer`).
- **Preload** is a sandboxed CommonJS bundle. It exposes only the typed `IpcInvokeMap` / `IpcEventMap` channels (`packages/shared/src/contracts/ipc.ts`).
- **Renderer** (`apps/desktop/src/renderer`): React 19 screens, zustand stores, and one three.js engine (`features/engine`) that features plug into as **systems** (map, camera, tactical, characters, audio) and **camera-mode controllers**.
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
4. **`RoundData`** contains only plain objects and typed arrays. Tracks are column arrays (`t: Float32Array` with stride-3 positions and stride-4 `[x,y,z,w]` quaternions). Time is **seconds from recording start**, and space is the **replay frame: metres, Z up, feet positions**. Player references are indices into `players`. The structure crosses IPC and worker boundaries by structured clone and is cached under `<userData>\cache`.

## Data flow 2: forge → 3D map (`MapScene`)

```text
.forge ─► container walker (+Oodle) ─► uid index ─► World(worldid) ─► entities ─► mesh wrappers ─► meshes
                                                                       └► materials ─► texture specs ─► texture maps ─► BCn
                                                   ─► <cache>\mapscene\<worldId>\{manifest.json,*.bin,textures\*.bin} ─► r6asset:// ─► three.js
```

1. **Oodle.** Siege links Oodle statically, so the app discovers `oo2core_*_win64.dll` from another installed game (v8 and v6 both work). It validates the DLL by loading it in a separate worker, then calls `OodleLZ_Decompress` through koffi. The DLL is never bundled.
2. **Index** (`forge-format.md` §2): the app hops container headers (it never uses the obfuscated FAT), masks TOC sizes with `& 0x3FFFFFFF`, and dedupes by uid. A full scan of the install takes about 95 s and finds 1.9 M unique uids. The index is stored as sorted typed arrays at `<cache>\index\forge-index.bin`.
3. **Map** (`map3d.md`): the World resource whose uid equals the replay's `worldid` → entities (row-vector 4×4 matrices, already in the replay frame) → mesh wrappers (mesh uid plus material list) → `CompiledMeshObject` (LOD0 islands, int16 positions × scale, packed normals and UVs) → materials → texture specs (albedo, normal, masks) → texture maps → a tier-capped (Settings) BCn payload in `textures{k}.forge`. Prefabs are shared between maps, so all map forges are indexed.
4. **MapScene cache** (frozen format, `contracts/mapscene.ts`): a manifest plus binary buffers and raw texture payloads. Static architecture is merged per material, repeated props are instanced, and distant backdrop is culled. A cold build takes about 15–40 s per map. Later loads take a few seconds.
5. **Renderer**: the engine loads the manifest over `r6asset://`, uploads BCn as `CompressedTexture` (S3TC, RGTC or BPTC), or falls back to RGBA decoded by `texture2ddecoder.js` (WASM). It places everything under a world root group with `rotation.x = −π/2` (`worldToThree`: `(x, y, z) → (x, z, −y)`). The same mesh BVH (three-mesh-bvh) serves camera collision, the aim indicator and sound occlusion.

## Data flow 3: characters and the first-person camera

- **Models** (`characters.md` §3): the header `heroname` → operator record → item slots (body, head, weapons) → appearance → model container (skin binding with inverse binds, skeleton, materials) → skinned `CompiledMeshObject`. The result is cached as a `CharacterAsset` (GLB plus metadata) per operator.
- **Pose**: animations are not decodable yet. A procedural rig does the work instead: two-bone leg IK driven by the replay's foot IK targets, spine and neck pitch from the view pitch, lean as spine roll, and the weapon on the right hand.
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
5. **Audio engine** (`features/audio`, §6): WebAudio with a 25 ms scheduler tick and 120 ms lookahead that maps replay time to `ctx.currentTime`. Each voice runs source → gain (distance curve) → low-pass (floor and BVH occlusion) → panner (HRTF near the listener) → one of 7 buses → master compressor. Voice caps and stealing apply. The **listener is the active camera**, so first-person view sounds like the player heard it. Seeking stops voices and restarts loops at their offset. Pause suspends the context. Above 2× speed only key cues play.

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
