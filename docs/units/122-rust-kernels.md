# Unit 122: Rust kernels (does Rust help further?)

The user asked whether Rust could take the viewer further toward a stable 60 fps. The research of December 2026
([native-port.md](../research/native-port.md)) said no full port, and Rust only where a benchmark shows a gain. This unit
measures that gain. It ports two per-frame, pure-compute kernels from the renderer's main thread to Rust, builds them
to WebAssembly with SIMD128, wires each one in behind a switch, and times both paths on this machine. Both ports give
the same output as the TypeScript, bit for bit.

**Answer:** Rust as WebAssembly runs these kernels 1.3–3.6 times faster than TypeScript. That saves about 0.3–0.8 ms
of a 16.6 ms frame on this VM with a moving camera, and about 0.2 ms with a still one (micro-benchmarks; the
real-round A/B is left to the integrated master). Unit 119's TypeScript rewrite of the cluster build, merged in the
same batch, cut more than the WASM port of the old build did, and it shrank the WASM gain on clusters from 0.5 ms to
0.09 ms at 62 lights. The frame's main CPU cost is three.js draw submission (about 14.5 ms), and WASM cannot touch it.
The round-change freeze is not a compute kernel either. Rust is not the lever for 60 fps here. Details and the
per-kernel verdict are under [Verdict](#verdict).

## What was built

### The crate (`native/kernels/`)

- `src/lib.rs`: a `no_std` crate with no dependencies. It exports `extern "C"` functions over linear memory, with no
  wasm-bindgen and no allocator. The TS side lays out every array and passes byte offsets. SIMD128 is on
  (`.cargo/config.toml`), and the code uses `f64x2` lanes where the TS does the same sum per component.
- `build.mjs`: runs `cargo build --release` for `wasm32-unknown-unknown` and writes the artifact
  `apps/desktop/src/renderer/src/features/engine/wasm/kernelsWasm.gen.ts`, about 7 KB of wasm as base64. The file
  also holds the SHA-256 of the crate sources and of the wasm bytes. `node native/kernels/build.mjs --check` rebuilds
  the crate and fails unless the committed module is byte-identical. With rustc 1.100.1 the build is reproducible.
- CI has no Rust toolchain and needs none. The committed module is the artifact, and `kernels.test.ts` hashes the crate
  sources (LF line ends) against `SOURCE_SHA256`. Editing `lib.rs` without rebuilding fails the unit tests.

To rebuild: `rustup target add wasm32-unknown-unknown`, then `node native/kernels/build.mjs`.

### The TS side (`engine/wasm/`)

| File            | What                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kernels.ts`    | Async instantiation of the committed module (Chromium limits synchronous compiles on the main thread), an ABI check, and `WasmHeap`, a 16-byte-aligned bump allocator over the memory. It re-makes its typed views after `memory.grow`, and past 64 MB of registrations it resets (registrations are rebuilt). A failed `memory.grow` drops the kernels for the session (`kernelFailed`), and every caller keeps its TS path. |
| `flags.ts`      | The switch state and the two hooks the call sites test. It has no side effects, so the kernels' owners import only this file.                                                                                                                                                                                                                                                                                                 |
| `index.ts`      | `setWasmKernels` (the `engine.experiment` key), `wasmKernelState`, and the hook installation. Turning a kernel on starts the load. The TS path runs until the module is ready.                                                                                                                                                                                                                                                |
| `pose.ts`       | `sampleBlend` on `blend_pose`.                                                                                                                                                                                                                                                                                                                                                                                                |
| `clusters.ts`   | `LightClusters.buildFast` (unit 119) with its binning and packing on `cell_world`, `bin_lights`, `index_extent` and `pack_clusters`. With `lightCost` off it declines, and the TS legacy build runs.                                                                                                                                                                                                                          |
| `*.test.ts`     | Exactness tests, the source-hash check, and the opt-in benchmark (`kernels.bench.test.ts`).                                                                                                                                                                                                                                                                                                                                   |
| `testWorkloads` | The synthetic inputs (test-only).                                                                                                                                                                                                                                                                                                                                                                                             |

The call sites are one line each. Unit 120 owns `characters/animLoco.ts` and unit 119 owns `engine/lightingClusters.ts`,
and neither kernel's logic was changed:

```ts
// animLoco.ts sampleBlend, after locoRig
if (wasmKernelFlags.pose && wasmHooks.pose?.(cs, r.need, r.hips, samples, ratio, r.pose)) return r.pose;
// lightingClusters.ts LightClusters.build, first line (before 119's buildFast / buildLegacy dispatch)
if (wasmKernelFlags.clusters && wasmHooks.clusters?.(this, lights, camera, toView, perCluster)) return;
```

### Kernel 1: the locomotion blend (`blend_pose`)

`sampleBlend` runs for every posed player every frame. For each bone it needs (the canonical bones and their
ancestors, parents first), it samples 1–6 clips with a binary search over the keys and an nlerp, blends them (a
sign-aligned weighted sum, normalised by `Math.hypot`), then runs forward kinematics.

- **Copied in once.** Per skeleton: the parents, the bind-local transforms, the bones it needs and an output pose. Per
  clip: the rotation and position tracks (times and values, the decoded `Float32Array`s) and a track table. Per
  (skeleton, clip) pair: the binding.
- **Per call.** 3 doubles and 3 offsets per sample go in, and 7 doubles per bone come out (copied into the caller's
  `ClipWorldPose`).
- **Bit-exact.** Every operation is the TS one in the same order (f64, with the f32 keys widened). `Math.hypot` is
  V8's algorithm (normalise by the largest value, then a Kahan sum). `pose.test.ts` compares 600 random blends and the
  edge cases (no samples, zero weights, a NaN or infinite time, one-key tracks) as raw bit patterns.
- **Not supported:** a clip with an empty or short track, where the TS reads past its keys, and more than 32 samples.
  Those return false, and the TS path runs.

### Kernel 2: the light clusters (`cell_world`, `bin_lights`, `index_extent`, `pack_clusters`)

`LightClusters.build` lists up to 256 lights into 3,456 cells each frame. Unit 119 (merged in the same batch) rewrote
it behind its `lightCost` switch (on by default) as `buildFast`: the lists are reused while the binning inputs stay the
same, each slice and row visits only the run of cells the range sphere can reach (the cut), a full cell caches its
weakest slot, and only the changed texels are uploaded. The replica (`engine/wasm/clusters.ts`) follows `buildFast`.
It calls 119's own `updateCells`, `sameInputs` and `uploadSpan`, and keeps these parts in TS, line for line: the
compared light-record writes, each light's tile and slice range (`clusterSlice` takes a log, which stays in JS so the
slices are the same) and the stats. When the inputs are the same, nothing reaches WASM. Otherwise `bin` moves there:

- the cell centres moved into the replay frame (3,456 matrix-vector products);
- the binning loop with 119's cut (`nearest`, `reach`, `runStart`, `runEnd` over the per-slice column and row
  centres, copied in when the projection changes), the sphere and box tests per (light, cell), and the per-cell cap
  with the cached weakest slot;
- the headers and the compact index lists, compared as written: the texture's header range and the index slots the
  new lists take are copied in, the kernel writes only what differs and reports the changed spans, and those spans
  are copied back and uploaded.

With `lightCost` off the hook declines and 119's `buildLegacy` runs in TS. The `Math.max` calls map to wasm's
`f64x2.max`, which has the same NaN and signed-zero rules. `clusters.test.ts` checks that the texture data is identical
to the last bit, with the same stats (`visited` and `reused` included) and the same upload ranges. It covers
perspective and ortho views, 0–300 lights, caps of 2–32 (with dropped pairs), a repeated frame (lists reused), a turned
camera (binned again), a skewed projection (no cut), `rank`, `clear()`, `lightCost` off, and switching paths mid-run.

Before the merge the replica followed unit 65's build, and it found a TS cache bug: the cells were keyed in a
`Float32Array`, so the key never matched and all 3,456 cells were rebuilt on every call (0.27 ms per frame here). Unit
119 fixed that in TS (`cellProj` is a `Float64Array`), so the cell cache is no longer a gain of this unit.

## Measurements

### Micro-benchmark (`kernels.bench.test.ts`)

```sh
export PATH="/c/Program Files/nodejs:$PATH"
R6_122_BENCH=1 R6_REAL=1 R6_122_CACHE=<asset cache> R6_122_OUT=<file.json> \
  npx vitest run --project desktop-renderer apps/desktop/src/renderer/src/features/engine/wasm/kernels.bench.test.ts
```

The benchmark ran in Node 26 (V8, the same engine family as Electron's renderer) on the QEMU vCPU at 2.2 GHz, with
other workers loading the machine. Each round times every variant once, alternating the order. There are 4 warm-up
rounds, then 40 recorded ones (after 30 unrecorded passes for the JIT). The tables give µs per call, as ranges over
three runs made after merging unit 119 (so the cluster TS baseline is 119's build). p10 is the steadier figure.

**Locomotion blend, real data:** the game's animation library and a real operator's 96-bone body skeleton. The 75
blends come from `locoSamples` over 5 speeds × 5 directions × 3 crouch levels, with 1–6 clips each (mean 2.2).

| Variant                                                          | p10 (µs)  | p50 (µs)  |
| ---------------------------------------------------------------- | --------- | --------- |
| `sampleBlend`, TS                                                | 20.5–21.8 | 20.8–24.0 |
| `sampleBlend`, WASM as the app calls it (hook, writes, copy-out) | 5.8–6.8   | 5.9–7.3   |
| `blend_pose` kernel alone                                        | 4.2–4.8   | 4.3–5.2   |
| `locoPose` (whole locomotion pose), TS                           | 51.6–57.5 | 52.8–61.0 |
| `locoPose`, WASM blend                                           | 33.7–36.7 | 34.5–39.4 |

As the app calls it, the WASM blend is 3.2–3.6 times faster than the TS one (the kernel alone 4.6–4.9 times). Crossing
the boundary (writing the samples and copying 672 doubles out) costs 1.5–2 µs per call. The TS loses most of its time
to allocation: `locate` returns an array per key lookup, and `Math.hypot` with 4 arguments is a builtin call. A whole
locomotion pose gets 17–21 µs cheaper per player. On the synthetic workload (the 23-bone mock skeleton, 12 clips × 40
keys) the figures are TS 27.9–28.5 µs, WASM 8.5–8.6 µs and the kernel 4.9 µs. (Before the merge: the same within a
microsecond.)

**Light clusters, synthetic:** lights in a 50 × 50 × 9 m volume around a standing camera (80° FOV), with ranges of
3–12 m and a room-sized clip box on half of them. The 62-light case is sized after unit 65's Clubhouse frame (62
lights; 2,510 cells used, mean 6.18 per cell). Here it uses 2,262 cells with a mean of 3.6. The 256-light case is the
frame cap, which Villa and Outback reach (unit 65: 199–256 lights). A moving camera alternates between two views 1°
apart, so every build bins again; a still camera repeats the same inputs, so 119's build reuses the lists. p10 in µs:

| Lights / cap per cell | TS, moving (119) | WASM, moving | Saved   | Kernels alone | TS legacy, moving (unit 65) | TS, still | WASM, still |
| --------------------- | ---------------- | ------------ | ------- | ------------- | --------------------------- | --------- | ----------- |
| 62 / 16               | 374–376          | 280–288      | 87–93   | 214–224       | 834–843                     | 5.7–5.8   | 6.5–6.6     |
| 160 / 16              | 676–703          | 501–516      | 160–202 | 390–392       | 1243–1252                   | 11.4–11.5 | 12.3–12.4   |
| 256 / 16              | 1753–1775        | 1156–1221    | 554–607 | 1006–1032     | 2562–2613                   | 19.6–19.7 | 20.3–20.4   |
| 256 / 8 (more drops)  | 1905–1906        | 1297–1331    | 575–608 | 1171–1174     | 2789–2805                   | 11.3–11.8 | 18.6–19.0   |

With a moving camera the WASM build is 1.3–1.5 times faster than 119's TS build (the binning and packing alone,
1.4–1.6 times). On a still camera both run 119's reuse path in TS, and WASM adds a few microseconds of checks. Before
the merge, against unit 65's build, the same port saved 0.5 ms at 62 lights (778–811 → 274–291 µs), and 0.27 ms of
that was the cell cache; 119's TS build alone now takes 62 lights from 0.83 ms to 0.37 ms (2.2 times), more than the
port did. The kernels are also slower per visited cell than the arithmetic suggests (about 16 ns): the loop is
branchy, and each accepted pair writes a slot, a score and a count in three cache lines. SIMD barely helped: moving
the sphere and box tests to `f64x2` lanes cut the kernels by about 6 % (254 → 239 µs at 62 lights, before the merge).
The replica's TS around the kernels (the light records, the input key, the corner projections and the copies in and
out) costs 60–190 µs of its build.

**Per frame on this machine (16.6 ms budget):**

| Kernel                                         | Saving per frame                                                      | Share of budget |
| ---------------------------------------------- | --------------------------------------------------------------------- | --------------: |
| Pose blend, 10 posed players                   | about 0.2 ms (fewer players are posed while the pose cull skips them) |       about 1 % |
| Clusters, moving camera (62 → 256 lights)      | 0.09 → 0.6 ms                                                         |       0.5–3.6 % |
| Clusters, still camera (paused, a fixed angle) | 0                                                                     |               0 |

### Real round (spec 46)

**Not measured here.** Before the merge, the run was queued under the shared GPU lock (13 workers on one Quadro
P2200) and did not get the lock within 2 hours. After the merge the real-round A/B is left to the integrated master,
so this report rests on the micro-benchmarks. The command to take it:

```sh
export PATH="/c/Program Files/nodejs:$PATH"; source .cache/realenv.sh
export R6_SHOTS_ROUND=<Chalet R04 .rec> R6_SHOTS_CACHE=<asset cache>
cd apps/desktop && npx electron-vite build
export R6_46_PLAY=1 R6_46_VIEWS=fpv,follow3p R6_46_TIMES=60 R6_46_FRAMES=240 R6_46_BENCH=0 R6_46_TAG=u122
export R6_46_EXP='{"new":{"wasmKernels":true},"new2":{"wasmKernels":true},"old2":{}}'
npx playwright test 46-frame-cost.spec.ts -g "real round: per-pass" --retries=0
```

The base measurement is `old` (switch off), then `new`, `new2`, `old2`: drift-balanced. Compare the `chars` and
`lighting` sections' CPU (expected: about −0.2 ms and −0.1 to −0.6 ms while the camera moves, nothing for the
clusters while it is still) and the totals. In Electron the module did load (spec 46 `stress` with the switch:
`ready: true`, no console errors), but the stress scene has no lamps and no clip locomotion, so it does not exercise
the kernels.

## Verdict

| Kernel                      | Faster than TS                                        | Saved per frame here (of 16.6 ms)                      | Default |
| --------------------------- | ----------------------------------------------------- | ------------------------------------------------------ | ------- |
| Locomotion blend (`pose`)   | 3.2–3.6× as called (kernel alone 4.6–4.9×)            | about 0.2 ms at 10 posed players (about 1 %)           | off     |
| Light clusters (`clusters`) | 1.3–1.5× against 119's build, moving camera; 1× still | 0.09–0.6 ms moving (0.5–3.6 %), 0 still                | off     |
| (Before unit 119)           | 1.9–2.8× against unit 65's build, cell cache included | 0.5–1.3 ms, of which 0.27 ms was the cell-cache TS fix | n/a     |

- **Both switches stay off.** They are exact by construction (bit-identical output, so the image cannot change), and
  they are faster in the micro-benchmark, but by little: about 0.3–0.8 ms per frame with a moving camera. Each is a
  parallel copy of TypeScript that other units keep improving. Unit 119 changed the cluster build in this batch, and
  the Rust port had to follow it (this merge); the exactness tests caught the drift as intended. Every later change to
  `sampleBlend` or `LightClusters.buildFast` now needs the same change in Rust. Turn a switch on only if spec 46 on
  the integrated master shows a drop worth that upkeep.
- **Better TypeScript beat the port.** Unit 119's TS rewrite (reuse, the cut, the weakest-slot cache, the cell-key
  fix this unit found) made the cluster build 1.5–2.2 times faster with no Rust, and it cut the WASM gain at 62 lights
  from 0.5 ms to 0.09 ms. The pose blend is the same story waiting to happen: most of its TS time is allocation, which
  a TS rewrite could remove too.
- **Rust is not the lever for 60 fps on this machine.** Together the kernels save about 0.3–0.8 ms of a frame whose
  CPU p50 is 15–23 ms. About 14.5 ms of that is three.js draw submission (`scene`): per-draw JavaScript in
  `setProgram`, uniform refresh and uploads. WASM cannot reach it without a different renderer architecture
  (multi-draw or `BatchedMesh`, persistent uniform buffers, fewer program switches), which units 116 and 121 attack in
  TypeScript. The round-change freeze is not a compute kernel either (see below).

## Where else Rust could pay (estimates, not implemented)

- **Parser hot loop (N-API, main-process worker).** The research measured one walk of the entity channel at 104.8 ms
  per round as today's generator, and 16.1 ms as a tight TS loop. The cluster binning above is the same kind of code: a
  typed-array loop with no allocation. On that kind of code, compiled Rust ran about 2 times faster than V8. A Rust
  walk would therefore take about 8 ms against 16 ms for tuned TS, about 30 ms saved over the four walks of a round.
  That is once per round, in a worker, and cached. zstd is already native (libzstd). Parallel zstd per chunk needs no
  Rust: Node's zlib runs on the libuv thread pool, and each chunk is its own frame. **Verdict:** tune the TS (one shared
  walk, numeric ids) first. N-API adds a prebuilt `.node` per Electron ABI for a gain of tens of milliseconds per
  parse, off the frame path.
- **BC7 encoding of character textures (load time).** This is still the strongest native case. There is no BC7 encoder
  in the repo today; the 750 MB of RGBA comes from PNG. Encoders are SIMD-bound integer and float work, where
  compiled code beats JS by an order of magnitude (estimate). The work is one-time, at extraction, in a worker. These
  kernels show a no-dependency route that needs no prebuilt binaries: a Rust encoder built to WASM SIMD128 runs in the
  forge worker with the same committed-artifact and hash-check setup as here. Native N-API would add AVX2 (256-bit)
  and threads, at the cost of shipping a `.node` per Electron ABI. Gate it, as the research said, on the GPU memory
  saved (about 750 → 250 MB), not on time.
- **The round-change freeze (1.82 s in one frame).** It is not a compute kernel. The 1.82 s sits inside the systems'
  update calls of one engine tick. Unit 101 found that the time surfaces in whichever GL call waits first (a buffer
  or texture upload, a program link), as work the rebind queues in the GPU process. The rest is the systems' round
  setup, which is object-heavy code: `planRound` resolves events through `Map`s, string ids and closures, then
  geometry and three.js objects are rebuilt. A WASM port would pay to serialise those objects across the boundary,
  and work in the GPU process does not depend on the language that queued it. Even a setup 2 times faster would
  leave a freeze of about 0.9 s. The fix is to spread or defer the work (units 110 and 111: rebuild incrementally,
  queue fewer GL uploads in one frame, keep listeners from fanning out), not to speed up arithmetic. Rust does not
  help here.

## Switches

| `engine.experiment` key                              | Default | What                                                                                                                                                                         |
| ---------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wasmKernels: true \| false \| { pose?, clusters? }` | off     | `pose`: the locomotion blend on `blend_pose`; `clusters`: the light-cluster binning and packing of unit 119's build on WASM (with `lightCost` off, the TS legacy build runs) |

`engine.experiment` reports `wasmKernels: { pose, clusters, ready, heapBytes, error }`. `ready` turns true once the
module is loaded, a few milliseconds after the first switch-on. If WebAssembly is unavailable or the ABI does not
match, `error` says why, and both kernels stay on their TS paths.

## Tests

- `engine/wasm/pose.test.ts` (4): the switch and the hook; 600 random blends on 4 skeleton and clip sets (with 1-key
  and up to 70-key tracks), checked bit-exact; that the kernel ran every time rather than handing back to TS; the edge
  cases; the inputs it leaves to TS.
- `engine/wasm/clusters.test.ts` (6), against unit 119's build: 8 workloads of perspective and ortho views with 0–300
  lights and caps of 4–32, each built new, repeated (the lists reused) and from a turned camera (binned again), with
  the texture data bit-exact and the same stats and upload ranges, and the kernel run every time; a skewed projection
  (no cut); `clear()`, `lightCost` off (the hook declines) and switching paths mid-run; a light with a NaN box left out
  as the TS loops leave it; drops under a cap of 2; ranking by `rank`.
- `engine/wasm/kernels.test.ts` (3): the module is the build of the committed crate sources (SHA-256); it loads, the
  ABI matches, and the heap grows; a failed `memory.grow` drops the kernels (the hook returns false) instead of
  throwing out of the frame.
- `engine/wasm/kernels.bench.test.ts`: the benchmark (opt-in).
- E2e: spec 46 `stress` (mock) passes with `R6_46_EXP='{"wasm":{"wasmKernels":true}}'`. In Electron the module loads
  (`ready: true` from the second variant on), and the console shows no errors.
