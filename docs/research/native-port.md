# Native port: should the app move to Rust?

Status: research, December 2026. Code references are to `e982cf7`. Update, unit 122: two per-frame kernels were
ported to Rust (built to WebAssembly) and measured. The answer is in
[Measured answer: Rust kernels](#measured-answer-rust-kernels-unit-122).

## Recommendation

**Do not port the app now. Keep Electron and the TypeScript renderer. Fix the measured hot spots in
TypeScript first. Add Rust only inside the main-process workers, through N-API, where a benchmark shows
a gain. Treat a native renderer as a time-boxed spike against the frozen MapScene format, with a
numeric go/no-go gate.**

The reasons, in one paragraph each:

1. **Bun is not the runtime.** Bun is the package manager, script runner and (with vitest) test
   runner. The shipped app is Electron 45: Node in main and workers, and Chromium (V8, ANGLE → D3D11)
   in the renderer. Replacing Bun with Rust changes no runtime number. The real question is whether
   Electron, three.js and the TS packages should give way to Rust.
2. **The frame rate is limited by three.js's per-draw JavaScript, not by WebGL or the language.**
   Unit 46 found `setProgram` at 58 %, uniform `upload` at 23 % and `getProgram` at 5.6 % of frame
   CPU. That is about 6–11 µs of CPU per draw (scene CPU ms divided by draws). ANGLE's own draw path costs tens of nanoseconds per
   draw on its null backend, so the API layer is not the bottleneck. A native renderer wins because
   it would be a _different renderer architecture_ (persistent per-material buffers, pipeline-sorted
   draws, indirect or bundled submission), not because it is Rust. Much of that architecture is
   available in WebGL2 too (uniform buffers, `BatchedMesh` / multi-draw, fewer material variants).
3. **The parser, decompression and decoders are already off the frame path, and partly native.**
   zstd runs in libzstd (`node:zlib`). Oodle is the game's DLL through koffi. BCn textures are
   uploaded compressed. The parser runs once per round in a worker and caches the result (1–2 ms per
   round on a cache hit). The new micro-benchmark below shows the parser's largest JS cost is a
   generator plus string-id allocation that a tight TS loop already makes 6.5× faster.
4. **Map load (about 60 s) is dominated by shader compile and link** (compile wait 15 s plus
   first-use stalls inside the 21 s buffer fetch, after unit 71). A native D3D12 or Vulkan backend
   still compiles shaders. The fixes are fewer program variants and a persistent cache, and the cache
   may already exist but miss (see "Load" below).
5. **The memory figures are formats, not languages.** The 750 MB of character textures is PNG
   decoded to RGBA. Encoding them to BC7 at extraction time gives about a 4× cut in any stack. A
   native BC7 encoder is a good first Rust crate. The 61–109 MB GI atlas is an R11G11B10F render
   target, and it costs the same in wgpu.
6. **A full rewrite costs about 90–140 person-weeks** and loses three.js, the React UI, 63 e2e specs
   with their readiness hooks and screenshot baselines, hot reload, and the visual tuning of
   about 70 units. Tauri (B) costs about 30–50 person-weeks and gains no frame rate, because
   WebView2 is the same Chromium with the same WebGL and ANGLE path.

## Measured answer: Rust kernels (unit 122)

[Unit 122](../units/122-rust-kernels.md) ported the two best pure-compute, per-frame kernels on the renderer's main
thread to Rust (`native/kernels`). They were built to `wasm32-unknown-unknown` with SIMD128, take their inputs
through linear memory, and sit behind `engine.experiment({ wasmKernels })`. Both ports give the same output as the
TypeScript, bit for bit. The timings are from this test VM: a QEMU vCPU at 2.2 GHz and a Quadro P2200 shared with
other workers.

| Kernel (per frame)                                                        | TS            | Rust / WASM, boundary included | Saved per frame           | Share of 16.6 ms |
| ------------------------------------------------------------------------- | ------------- | ------------------------------ | ------------------------- | ---------------: |
| Locomotion blend (`sampleBlend`), per posed player, real clips            | 20.5–21.8 µs  | 5.8–6.8 µs (kernel alone 4.5)  | about 0.2 ms (10 players) |        about 1 % |
| Light-cluster build, moving camera (62 → 256 lights), after unit 119      | 0.37–1.91 ms  | 0.28–1.33 ms                   | 0.09–0.6 ms               |        0.5–3.6 % |
| Light-cluster build, still camera (unit 119 reuses the lists: no binning) | 0.006–0.02 ms | the same (the TS path runs)    | 0                         |                0 |

- **Where WASM wins.** On code that allocates (the blend: a tuple per key lookup, a 4-argument `Math.hypot`), WASM
  was 3.3–3.6 times faster. On a typed-array loop that does not allocate (the cluster binning), it was 1.3–1.5 times
  faster for the whole build. V8 already compiles that kind of loop well. SIMD128 added about 6 % to the binning,
  because the loop is branchy and scalar at heart.
- **A better algorithm in TS beat the port.** Unit 119 rewrote the cluster build in TypeScript: it reuses the lists
  while the inputs stay the same, skips the cells the range sphere misses per slice and row, caches each full cell's
  weakest slot, uploads only the changed texels, and fixed the cell cache key (the projection kept in a
  `Float32Array` never matched, so the cells were rebuilt every frame). That took the 62-light build from 0.83 ms to
  0.37 ms, more than the WASM port of the old build saved (0.78 → 0.27 ms, half of it the cell-cache fix). Ported
  onto 119's build, WASM saves 0.09 ms at 62 lights (it saved 0.5 ms on the old build) and 0.6 ms at 256, and nothing
  on a still camera.
- **What the boundary costs.** Copying 672 doubles out and the per-sample writes cost 1.5–2 µs per blend call. The
  cluster replica writes its inputs straight into linear memory, reads the texture's header range and the index slots
  in use before packing, and copies back only the changed spans. With the light records, the input key and the corner
  projections that stay in TS, that is 65–190 µs of its build. Big inputs (clips, skeletons) are copied in once.
- **Ship it on by default? No.** Both kernels are exact by construction and faster in the micro-benchmark, but the
  saving is small: about 0.3–0.8 ms per frame on a moving camera, 0.2 ms when it is still. Each kernel is a parallel
  copy of TS that other units keep changing (unit 119 changed the cluster build in the same batch, and the Rust port
  had to follow). The exactness tests catch drift, but every change to `sampleBlend` or `LightClusters.buildFast` now
  needs a Rust change too. The switch stays off unless a real-round A/B (spec 46) shows the drops are worth that.
- **The main CPU cost is untouched.** Draw submission (three.js's per-draw JavaScript: `setProgram`, uniform
  uploads, about 14.5 ms of CPU per frame on Chalet R04) is most of the frame, and a WASM kernel cannot reach it. It
  is a cost of the renderer's architecture, not of the language. Cutting it needs fewer, fatter draws: multi-draw or
  `BatchedMesh` for the merged chunks, persistent uniform buffers, fewer program switches. Units 116 and 121 attack
  that in TypeScript. A native renderer (Stage 3b below) would win for the same reason, not because it is Rust.
- **The round-change freeze is not a kernel.** The 1.82 s frame is GL work queued by the rebind (unit 101) and
  object-heavy round setup (`Map`s, string ids, three.js objects). Neither moves to WASM without serialising objects,
  and a setup 2 times faster still freezes for about 0.9 s. Units 110 and 111 spread and defer it.
- **Where Rust still pays: load time, in workers.** A BC7 encoder for the character textures (750 → about 250 MB of
  GPU memory) remains the best native case. These kernels show that it needs no N-API binary: a no-dependency crate
  built to WASM SIMD128, run in the forge worker, with the committed-artifact and source-hash check from unit 122.
  The parser's walks would gain about 2 times over tuned TS (about 30 ms per round, once, in a worker): tune the TS
  first.

## What was measured

### Existing numbers (repo docs)

| Area                     | Number                                                                                                                                                                                 | Source                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Real-map frame rate      | Outback R02, 1600×900, high: 16–27 fps                                                                                                                                                 | [unit 46](../units/46-frame-cost.md), INTEGRATION "Open items" |
| Main-view draws          | 1,801–3,549 in first and third person; 4,249–4,557 overhead                                                                                                                            | unit 46                                                        |
| Main-view CPU            | scene 20–37 ms in first and third person; stress scene 10.2 ms at about 1,218 draws                                                                                                    | unit 46                                                        |
| Frame CPU profile        | `setProgram` 58 % (`refreshMaterialUniforms` 15 %, `refreshUniformsCommon` 11 %, light arrays 15 %), `upload` 23 %, `getProgram` 5.6 %, `projectObject` 5 %, `updateMatrixWorld` 4.8 % | unit 46 "Where the time goes now"                              |
| GPU vs CPU               | "GPU timer ms almost the same": the frame is CPU-bound in three's draw path                                                                                                            | unit 46                                                        |
| Minimap                  | 28.1 → 4.1 ms per refresh with the tile cache; frame CPU 41.2 → 17.1 ms (software GL on the test VM)                                                                                   | INTEGRATION "Minimap tile cache"                               |
| Map ready (warm cache)   | 62 s: buffer fetch 21 s (including 6–7 s of compile stalls), compile wait 15 s, first frame 6 s. Before unit 63 it was 41 s, with 8.6 s compiling                                      | INTEGRATION "Real-data check"                                  |
| First switch into a view | up to 2.0 s stall (follow3p after load), 0.4–0.6 s stalls entering first person                                                                                                        | unit 46 "Known gaps"                                           |
| Cold MapScene build      | 15–40 s per map (one time, cached)                                                                                                                                                     | [ARCHITECTURE](../ARCHITECTURE.md)                             |
| Forge index              | 45 s (downloaded Y11S3.3 build) to 95 s (full install), one time                                                                                                                       | ARCHITECTURE, INTEGRATION phase 5                              |
| Character textures       | about 20 MB of PNG per operator, about 750 MB of RGBA for 10 operators plus the first-person set                                                                                       | [unit 39](../units/39-characters-look.md)                      |
| GI atlas                 | 61 MB (Outback) to 109 MB (Villa), R11G11B10F, plus the 15 MB BC6H bake                                                                                                                | [unit 60](../units/60-light-balance.md)                        |
| Map geometry             | 139–175 MiB with destruction fragments                                                                                                                                                 | [unit 34](../units/34-destruction-map.md)                      |
| Install size             | 313 MiB unpacked (`app.asar` 2.8 MB), 108.9 MiB NSIS installer                                                                                                                         | [unit 30](../units/30-packaging.md)                            |

The GPU caveat: the current test VM has no GPU (software GL), so its GPU timings are not
representative. Every renderer decision below is gated on a run on a machine with a hardware GPU.

### New: parser micro-benchmark (this study)

The 6 newest Siege X matches in the local `MatchReplay` corpus: 41 rounds, 313 MB of `.rec`. Bun
1.4.5 (JavaScriptCore; the app's parse worker runs V8, so absolute numbers will differ somewhat).
zstd backend `node:zlib` (native libzstd). The scripts are in the appendix.

| Stage (per round, mean)                                 |      ms | Notes                                               |
| ------------------------------------------------------- | ------: | --------------------------------------------------- |
| **`parseRound` total**                                  | **762** | p50 816, max 1,271                                  |
| `container` report                                      |     190 | read + zstd + frame-stream split                    |
| ↳ zstd of the frame stream (native)                     |     133 | 7.4 MB → 60.2 MB, 454 MB/s output                   |
| ↳ `readContainer` + `parseFrameStream` + `byType` demux |      14 | 18,290 packets                                      |
| `pawns` (entities)                                      |     190 | walks every entity update (generator)               |
| `possession`                                            |     152 | walks every entity update again, plus byte searches |
| `devices`                                               |     108 | its own walk of the entity channel                  |
| `destruction`                                           |      87 | its own walk of the entity channel                  |
| `matchEvents`, `weapons`, `assembly`, the rest          |      30 |                                                     |

The entity channel holds about **153,000 updates per round**, and it is walked four times.

| One walk of the entity channel                                                                                | ms per round |
| ------------------------------------------------------------------------------------------------------------- | -----------: |
| `entityUpdates()` as used today: a generator, `u64().toString(10)` ids, a `DataView` and an object per update |        104.8 |
| The same walk as a tight loop over one `DataView` (numeric ids, no allocation)                                |  16.1 (6.5×) |

So about 540 ms of the 762 ms is JS decoding, and most of it is allocation-heavy iteration that tuned
TypeScript removes. A rough projection, to be confirmed in Stage 1:

| Variant                                 | Projected ms per round | Bound by                                           |
| --------------------------------------- | ---------------------: | -------------------------------------------------- |
| Today                                   |         762 (measured) | JS decoders                                        |
| Tuned TS (one shared walk, numeric ids) |          about 250–350 | zstd 133 ms + decoders                             |
| Rust via N-API, sequential zstd         |          about 170–230 | zstd                                               |
| Rust via N-API, zstd chunks in parallel |           about 80–150 | memory bandwidth; each chunk is its own zstd frame |

A parse runs once per round, in a worker, and is cached. The user sees it only on the first open of
a round (the loading screen's "replay data" stage). It is a nice-to-have, not the bottleneck.

## Q1. Where native wins, and where it does not

| Area                            | Today                                                                                                                                                        | What native (Rust, wgpu, D3D12 or Vulkan) changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Verdict                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **GPU-bound shading**           | Not the limit (CPU-bound in unit 46)                                                                                                                         | Nothing. It is the same GPU and the same shading work. HLSL produced by ANGLE and by wgpu (via naga) is of similar quality.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | No win                                                                             |
| **Per-draw CPU**                | about 6–11 µs per draw in three's JS (`setProgram`, uniform refresh, light arrays)                                                                           | The large cost is three's generic per-object path, not WebGL: ANGLE's draw path is measured in tens of ns per draw ([ANGLE DrawCallPerf](https://chromium.googlesource.com/angle/angle/+/HEAD/src/tests/perf_tests/DrawCallPerf.cpp)). Chromium adds a command-buffer hop and re-validation per call ([Chrome guidance](https://developer.chrome.com/docs/modern-web-guidance/guides/performance/large-scene-rendering)), on the order of a few µs per draw (estimate, not measured here). A purpose-built wgpu renderer with persistent buffers and pipeline-sorted draws or render bundles ([wgpu bundles](https://docs.rs/wgpu-core/29.0.4/src/wgpu_core/command/bundle.rs.html)) should cut CPU per draw several-fold, an **estimate the Stage 3 spike must measure**.                                          | Real win, but it comes from the renderer design. Part of it is reachable in WebGL2 |
| **WebGL vs WebGPU in Chromium** | WebGLRenderer r187                                                                                                                                           | three's WebGPURenderer is currently _slower_ on CPU in many-mesh scenes: about 2× CPU and 5–10× first frame in r183 ([forum](https://discourse.threejs.org/t/webgpurenderer-2x-slower-cpu-and-5-10x-slower-first-frame-than-webglrenderer-on-many-mesh-scenes-r183-same-on-both-backends/91904), [three#30560](https://github.com/mrdoob/three.js/issues/30560), [r182 regression](https://discourse.threejs.org/t/webgpu-significant-performance-drop-and-shadow-quality-regression-in-r182-vs-webgl-r170/89322)). It also drops `onBeforeCompile` and `ShaderMaterial` ([manual](https://threejs.org/manual/en/webgpurenderer)), which this renderer uses in 16 and 41 places.                                                                                                                                    | Not now. Re-measure in a spike                                                     |
| **Parsing**                     | 762 ms per round, cached                                                                                                                                     | About 2–3× over _tuned_ TS; zstd is already native. Parallel zstd across chunks is the one native-only gain.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Small gain, off the hot path. Tune the TS first                                    |
| **Asset decoding**              | Oodle native (koffi), zstd native, BCn uploaded as is; RGBA decode is a WASM fallback                                                                        | Mesh, material and world decoding in `@r6/forge` (TS) could gain 2–4× (estimate). It is one-time, cached work (a 15–40 s cold build, a 45–95 s index that is largely I/O). A **BC7 encoder** is where native clearly pays: encoders are SIMD-heavy and much slower in JS. See [Aras's BCn decoder comparison](https://aras-p.info/blog/2022/06/23/Comparing-BCn-texture-decoders/) for the native decoder landscape.                                                                                                                                                                                                                                                                                                                                                                                                | Targeted: a BC7 encoder, then measured decoders                                    |
| **Memory**                      | about 750 MB of character RGBA, a 61–109 MB GI atlas, 139–175 MiB of geometry (CPU copies already dropped with `onUpload`), plus Chromium's process overhead | Native saves the browser and JS-heap overhead, roughly 150–300 MB (estimate). The textures are a format question: BC7 gives about 190 MB plus mips in any stack.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | The format fix is worth about 3× more than a port                                  |
| **Startup and load**            | Map ready in about 60 s, of which about 15 s is compile wait plus first-use stalls                                                                           | wgpu still compiles WGSL → HLSL → DXIL (or SPIR-V). Its persistent `PipelineCache` works only on Vulkan ([wgpu](https://wgpu.rs/doc/src/wgpu/api/pipeline_cache.rs.html), [PR 5319](https://github.com/gfx-rs/wgpu/pull/5319)). Native engines fight the same stutter with precaching ([Unreal](https://www.unrealengine.com/en-US/tech-blog/game-engines-and-shader-stuttering-unreal-engines-solution-to-the-problem)) and async pipelines ([Bevy](https://deepwiki.com/bevyengine/bevy/5.7-pipeline-specialization-and-caching)). Chromium already keeps a GPU program and shader disk cache ([gpu_disk_cache.cc](https://chromium.googlesource.com/chromium/src/+/main/gpu/ipc/host/gpu_disk_cache.cc)); every e2e run uses a fresh `userData`, so whether it hits on a user's second launch is **unmeasured**. | The win comes from fewer variants and a working cache, in any stack                |
| **App start and install**       | Electron start of about 1 s (not measured precisely); 109 MiB installer                                                                                      | Tauri or native: an installer of tens of MB. Tauri's memory saving on Windows is smaller than blog headlines suggest, because WebView2 is Chromium too ([comparison](https://dev.to/levminer/tauri-vs-electron-real-world-application-eah), [tauri#5889](https://github.com/tauri-apps/tauri/issues/5889)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Cosmetic                                                                           |

## Q2. Options compared

Effort is in person-weeks (pw) for one engineer who knows the codebase, porting to parity with the
existing tests as the oracle. The figures are estimates from the line counts below at roughly
400–800 ported lines per week. Re-doing visual tuning is excluded and could add 30–50 % to C.

Sizes (non-test lines): renderer 61k (engine 12.7k, characters 11.7k, fx 6.7k, destruction 3.4k,
tactical 3.1k, audio 3.0k, UI screens about 14k); main 12.6k; `@r6/forge` 44.7k (sound 11.1k,
mapscene 6.2k, character 4.8k); `@r6/rec-parser` 14.6k; `@r6/shared` 8.4k; `@r6/game-data` 4.0k.
Tests: 243 unit-test files and 63 e2e specs.

| Subsystem                                        | (A) Electron + Rust hot paths + WebGPURenderer        | (B) Tauri, web UI kept                | (C) Full native (wgpu + winit + egui/iced, or Bevy) |
| ------------------------------------------------ | ----------------------------------------------------- | ------------------------------------- | --------------------------------------------------- |
| Parser                                           | 1–2 (tuned TS), then 4–6 (Rust N-API) if gated        | 4–6 (required)                        | 4–6                                                 |
| Forge: decoders, BC7, mapscene, character, sound | 3–5 (hot crates only)                                 | 15–25 (all 44.7k)                     | 15–25                                               |
| Main: library, depot, protocols, IPC             | 0                                                     | 8–12                                  | 8–12                                                |
| Renderer core, map, materials                    | 12–20 for the WebGPURenderer/TSL migration (optional) | 0                                     | 12–20                                               |
| Lighting, GI, post                               | (included above)                                      | 0                                     | 10–16                                               |
| Characters, animation, optics                    | 0                                                     | 0                                     | 10–15                                               |
| FX, decals, destruction                          | 0                                                     | 0                                     | 8–12                                                |
| Minimap, cameras, playback                       | 0                                                     | 0                                     | 4–6                                                 |
| Audio (WebAudio graph, HRTF, 7 buses)            | 0                                                     | 0                                     | 4–6                                                 |
| UI: library, settings, HUD, loading, sound lab   | 0                                                     | 0                                     | 10–16                                               |
| Packaging, installer, file association           | 1 (prebuilt `.node` next to koffi)                    | 2–3                                   | 2–3                                                 |
| Test harness                                     | 0                                                     | 3–5 (Playwright over CDP to WebView2) | 4–6 (new visual-diff and readiness harness)         |
| **Total**                                        | **5–10** without WebGPU; **17–30** with it            | **32–51**                             | **about 90–140**                                    |

| Criterion       | (A)                                                                               | (B)                                                                                                                                                                                                                                                         | (C)                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Frame-rate gain | None from Rust. The WebGPURenderer is negative today.                             | **None**: the same Chromium WebGL/ANGLE path in WebView2. WebGPU in WebView2 needed a flag in Tauri ([tauri#6381](https://github.com/tauri-apps/tauri/issues/6381)).                                                                                        | Potentially several-fold lower CPU per draw (unmeasured), and GPU-bound on real GPUs                                            |
| Load-time gain  | Parser 762 → about 200 ms; nothing on shader compile                              | Same as A                                                                                                                                                                                                                                                   | Only with fewer variants and a pipeline cache (Vulkan)                                                                          |
| Memory gain     | BC7 characters, about −500 MB (also possible in TS with a WASM or native encoder) | About −100–200 MB of process overhead                                                                                                                                                                                                                       | About −150–300 MB of overhead, plus the BC7 gain                                                                                |
| Risk            | Low. Each crate is behind a TS fallback and an identical-output test.             | High for little gain. WebView2 is evergreen, so its Chromium version can change under you unless you ship the Fixed Version runtime. Large binary payloads go through custom protocols (`r6asset://`, `r6snd://` with Range). The UI must run without Node. | Very high: two years of visual and behaviour tuning to reproduce; parity unprovable until done                                  |
| Reused          | Everything                                                                        | Renderer, React UI, shared contracts, mocks                                                                                                                                                                                                                 | Research docs, the frozen MapScene, CharacterAsset and SoundMap cache formats, the replay format knowledge, and the test corpus |
| Lost            | Nothing (WebGPU: the GLSL hooks and `EffectComposer`-style post)                  | Node APIs in workers, koffi, the Electron e2e harness, `?nodeWorker` workers                                                                                                                                                                                | three.js, three-mesh-bvh, React, WebAudio, 63 e2e specs and screenshot baselines, Vite HMR (Rust compile loops instead)         |

A hybrid (D) is worth naming for later: a native wgpu renderer for the 3D view only, with the
React UI kept in a transparent webview over it (Tauri can host both in one window). It keeps the UI
and the library and moves only the frame loop. It is unproven on Windows (WebView2 composition over
a swapchain, input routing, HUD sync) and inherits C's renderer cost, about 45–70 pw. It is the
shape Stage 4 would take if the spike wins.

## Q3. Staged plan

Each stage ends at a gate. Nothing proceeds on a projection: a stage passes only on numbers from
the benchmarks named in its gate.

### Stage 0: baselines on real hardware (about 1 pw, first)

- Commit the parser bench (appendix) as a script, and record the 41-round corpus numbers under V8
  (the Electron parse worker), not only Bun.
- Run `46-frame-cost` (stress and real round), `82-minimap-tiles` and `real-shots` (map ready,
  compile wait, first frame) on a machine **with a hardware GPU**. Add process private bytes and an
  estimate of GPU memory to the real-round spec.
- **Gate:** each number repeats within ±10 % over 3 runs on that machine.

### Stage 1: TypeScript wins, no new toolchain (3–5 pw)

| Work                                                                                                                                                                                                                                                                                                                                                                                                                        | Gate (benchmark)                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parser: one shared walk of the entity channel for `pawns`, `possession`, `devices` and `destruction`; numeric (hi, lo) ids; no generator or per-update objects                                                                                                                                                                                                                                                              | Parser bench: mean ≤ 350 ms per round; `RoundData` deep-equal to today on all 55 local matches (`R6_REAL=1` rec-parser tests green)                   |
| Shader cache: launch twice on the same `userData` and log compile wait and programs compiled                                                                                                                                                                                                                                                                                                                                | If the second launch still compiles more than 50 % of programs, find out why (ANGLE blob cache, D3D, sandbox). Gate: warm-relaunch compile wait ≤ 5 s |
| Per-draw CPU: fewer draws (merge more static map materials, `BatchedMesh` / multi-draw for merged chunks), fewer program variants, and skipping `refreshMaterialUniforms` / `refreshUniformsCommon` when the same material draws again under the same program. Unit 46 already tried a uniform buffer for the light-pool arrays (within noise), and since unit 65 the lights are in a cluster texture, so don't repeat that | `46-frame-cost` real round: main-view scene CPU −30 % at the same view; settled screenshots within unit 46's "same look" thresholds                   |
| Glass and decal side variants (unit 46 "Known gaps")                                                                                                                                                                                                                                                                                                                                                                        | Program keys per frame from 50–80 to about 0                                                                                                          |

### Stage 2: Rust in the workers via napi-rs (3–6 pw)

- Toolchain: a `crates/` workspace, napi-rs builds of a prebuilt `.node` shipped in
  `app.asar.unpacked` exactly like koffi, and a TS fallback for every function. Electron copies
  buffers returned from N-API ([napi-rs](https://napi.rs/docs/concepts/typed-array)), so return
  large results by writing into caller-provided `ArrayBuffer`s or by transferring them.
- **First crate: a BC7 (and BC5 for normals) encoder for character textures at extraction time.**
  Gates: GPU memory for 10 operators plus the first-person set ≤ 250 MB (from about 750 MB);
  `real-shots` character crops within the existing difference thresholds; per-operator build time
  ≤ 1.5× today (0.6–2.6 s).
- **Second crate, only if Stage 1 leaves the parser above 350 ms:** the container, entity walk and
  parallel per-chunk zstd. Gates: ≥ 2× over tuned TS on the corpus, and identical `RoundData`.
- Forge decoders: only those that a profile of the cold MapScene build shows above 20 % of its time.

### Stage 3: renderer spikes, time-boxed and in parallel (4–6 pw)

Both read the frozen MapScene cache (`contracts/mapscene.ts`: manifest, binary buffers, BCn
payloads). That cache is the seam that makes a fair comparison cheap.

- **3a. three WebGPURenderer**, map only (no lighting hook), on Outback R02's MapScene. Measure CPU
  per frame, draws and first frame against WebGLRenderer on the same camera path.
- **3b. Minimal wgpu viewer (Rust)**: the same MapScene, the same camera path and a simple PBR
  material. Measure CPU and GPU per frame.
- **Decision gate:**
  - If 3b's CPU per frame is ≤ ⅓ of the best web path at the same draw count, **and** after Stage 1
    the app is still CPU-bound below 60 fps on the reference GPU machine, plan Stage 4.
  - Otherwise close the native track.
  - Switch to the WebGPURenderer only if 3a is at least as fast as WebGL in CPU per frame and first
    frame.

### Stage 4 (conditional): hybrid native renderer (about 45–70 pw)

Host the wgpu view next to a webview (D above). Port in this order: engine core and map, lighting,
characters, fx and destruction, then the minimap. Keep the TS renderer as the reference, with
screenshot-diff tests running on both until the native renderer passes `real-shots` within the
current thresholds. The parser and forge crates from Stage 2 are reused as they are.

### What to do first

1. Stage 0 on a GPU machine.
2. The parser's shared entity walk: the largest measured, cheapest win (the walk is 6.5× faster as a
   tight loop).
3. The two-launch shader-cache experiment. It is an hour of work and may remove most of the 15 s
   compile wait for returning users.

## Sources

Repo: [ARCHITECTURE](../ARCHITECTURE.md), [INTEGRATION](../../INTEGRATION.md), units
[05](../units/05-assembly-stats.md), [30](../units/30-packaging.md), [34](../units/34-destruction-map.md),
[39](../units/39-characters-look.md), [46](../units/46-frame-cost.md), [60](../units/60-light-balance.md).

External (accessed December 2026; the forum posts are anecdotal):

- three.js manual, WebGPURenderer (unsupported `ShaderMaterial`, `onBeforeCompile`, `EffectComposer`): <https://threejs.org/manual/en/webgpurenderer>
- WebGPURenderer about 2× slower CPU and 5–10× slower first frame, r183: <https://discourse.threejs.org/t/webgpurenderer-2x-slower-cpu-and-5-10x-slower-first-frame-than-webglrenderer-on-many-mesh-scenes-r183-same-on-both-backends/91904>
- three.js issue 30560 (many draws, WebGPURenderer): <https://github.com/mrdoob/three.js/issues/30560>
- r182 WebGPU regression vs r170 WebGL: <https://discourse.threejs.org/t/webgpu-significant-performance-drop-and-shadow-quality-regression-in-r182-vs-webgl-r170/89322>
- Chrome, rendering scenes with thousands of objects (WebGL per-draw validation, render bundles): <https://developer.chrome.com/docs/modern-web-guidance/guides/performance/large-scene-rendering>
- ANGLE DrawCallPerf: <https://chromium.googlesource.com/angle/angle/+/HEAD/src/tests/perf_tests/DrawCallPerf.cpp>
- wgpu render bundles (validated up front, replayed at the hal level): <https://docs.rs/wgpu-core/29.0.4/src/wgpu_core/command/bundle.rs.html>
- wgpu PipelineCache (Vulkan only): <https://wgpu.rs/doc/src/wgpu/api/pipeline_cache.rs.html>, <https://github.com/gfx-rs/wgpu/pull/5319>
- Bevy pipeline cache and async compilation: <https://deepwiki.com/bevyengine/bevy/5.7-pipeline-specialization-and-caching>
- Unreal on shader stutter and PSO precaching: <https://www.unrealengine.com/en-US/tech-blog/game-engines-and-shader-stuttering-unreal-engines-solution-to-the-problem>
- Chromium GPU disk cache: <https://chromium.googlesource.com/chromium/src/+/main/gpu/ipc/host/gpu_disk_cache.cc>
- napi-rs typed arrays (Electron copies instead of zero-copy): <https://napi.rs/docs/concepts/typed-array>
- Rust/WASM in practice, and boundary-crossing costs: <https://hacks.mozilla.org/2018/01/oxidizing-source-maps-with-rust-and-webassembly/>, <https://dev.to/kunal_d6a8fea2309e1571ee7/rust-wasm-vs-typescript-performance-why-the-faster-language-lost-by-25-2026-4n51>
- Tauri and WebGPU in WebView2: <https://github.com/tauri-apps/tauri/issues/6381>; WebGPU on Windows via D3D12 since Chrome/Edge 113: <https://web.dev/blog/webgpu-supported-major-browsers>
- Tauri vs Electron memory: <https://dev.to/levminer/tauri-vs-electron-real-world-application-eah>, <https://github.com/tauri-apps/tauri/issues/5889>
- BCn decoders compared: <https://aras-p.info/blog/2022/06/23/Comparing-BCn-texture-decoders/>; texture2ddecoder (Rust): <https://github.com/UniversalGameExtraction/texture2ddecoder>

## Appendix: benchmark scripts

Run them with `bun <script>.ts <repo root>`. They read `<repo>/MatchReplay` and print counts and
timings only, never names.

`parse-bench.ts`, `parseRound` per round and per decoder (from `diagnostics.decoders`):

```ts
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const repo = process.argv[2];
const { parseRound, zstdBackend } = await import(join(repo, 'packages/rec-parser/src/index.ts'));
const root = join(repo, 'MatchReplay');
const folders = readdirSync(root)
  .filter((f) => f.startsWith('Match-2026'))
  .sort()
  .slice(-6);
const files = folders.flatMap((f) =>
  readdirSync(join(root, f))
    .filter((r) => r.endsWith('.rec'))
    .map((r) => join(root, f, r)),
);
const agg: Record<string, number[]> = {};
const totals: number[] = [];
await parseRound(readFileSync(files[0])); // warm-up
for (const file of files) {
  const t0 = performance.now();
  const r = await parseRound(new Uint8Array(readFileSync(file)));
  totals.push(performance.now() - t0);
  for (const [k, v] of Object.entries(r.diagnostics?.decoders ?? {}) as [string, { ms: number }][])
    (agg[k] ??= []).push(v.ms);
}
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
console.log('zstd', zstdBackend(), 'rounds', files.length, 'parseRound mean ms', mean(totals).toFixed(0));
for (const [k, v] of Object.entries(agg)) console.log(k, mean(v).toFixed(1));
```

`walk-bench.ts`, one walk of the entity channel, today's generator against a tight loop:

```ts
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const repo = process.argv[2];
const { readContainer, PacketStream, CHANNEL, entityUpdates } = await import(
  join(repo, 'packages/rec-parser/src/index.ts')
);
const root = join(repo, 'MatchReplay');
const folders = readdirSync(root)
  .filter((f) => f.startsWith('Match-2026'))
  .sort()
  .slice(-6);
let n = 0,
  ups = 0,
  tGen = 0,
  tTight = 0,
  chk = 0;
for (const f of folders)
  for (const r of readdirSync(join(root, f))) {
    if (!r.endsWith('.rec')) continue;
    const c = readContainer(new Uint8Array(readFileSync(join(root, f, r))));
    if (c.truncated) continue;
    const ps = new PacketStream(c);
    const pk = ps.byType(CHANNEL.entities);
    n++;
    let t = performance.now();
    for (const u of entityUpdates(ps)) {
      ups++;
      chk += u.mask;
    }
    tGen += performance.now() - t;
    t = performance.now();
    for (const p of pk) {
      const d = p.data;
      if (d.length < 2) continue;
      const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
      const cnt = dv.getUint16(0, true);
      let o = 2;
      for (let i = 0; i < cnt && d.length - o >= 12; i++) {
        const len = dv.getUint32(o + 8, true);
        o += 12;
        if (len > d.length - o) break;
        if (len >= 6) chk += dv.getUint16(o + 4, true);
        o += len;
      }
    }
    tTight += performance.now() - t;
  }
console.log(
  `updates/round ${(ups / n) | 0}; generator ${(tGen / n).toFixed(1)} ms; tight ${(tTight / n).toFixed(1)} ms; chk ${chk % 7}`,
);
```

The zstd split (readContainer, `decompressBlob` on `frameLocator`, `parseFrameStream`, `byType`) used
the same loop, timing each call separately.
