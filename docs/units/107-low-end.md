# Unit 107: low-end devices

Graphics defaults chosen for the PC on the first start, a Low preset that keeps the game's look at a fraction of the
cost, a texture-memory saver for integrated and 2 GB GPUs, and the high-performance GPU on laptops with two. High and
Ultra are unchanged, and the reference machine (Quadro P2200) still gets High.

## What was built

### Hardware tier (`settings/hardwareTier.ts`, pure, unit-tested)

The renderer opens a throwaway WebGL2 context (`powerPreference: 'high-performance'`, the same as the engine's) and
reads:

- the unmasked renderer and vendor strings (`WEBGL_debug_renderer_info`; under ANGLE:
  `ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)`);
- `MAX_TEXTURE_SIZE`;
- `navigator.hardwareConcurrency` (logical cores) and `navigator.deviceMemory` (GB, which the browser caps at 8).

WebGL gives no VRAM figure, so video memory is inferred from the GPU class. The GPU sets the tier, and the other
limits can only lower it:

| Tier   | GPU                                                                                                                                                                                                                                   | Other limits that cap at it                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| low    | Intel HD / UHD / Iris (Xe); AMD "Radeon Graphics" APUs, Vega 1–11, Radeon 5xxM–7xxM, R2–R7 Graphics; NVIDIA GT, MX, GeForce 9xxM, Quadro P400–P620 / K / NVS, T400 / T600; Adreno, Mali; SwiftShader / Basic Render Driver / llvmpipe | ≤ 2 logical cores, ≤ 4 GB memory, `MAX_TEXTURE_SIZE` < 8192 px |
| medium | GTX 750–960, 1050 / 1050 Ti, 1630 / 1650 and the GTX mobile parts; Quadro P1000, T1000; RX 460 / 550 / 560 / 640 / 6300 / 6400 / 6500, R5 / R7, Radeon 520–640; Radeon 680M / 780M / 880M / 890M; Intel Arc integrated                | 3–4 logical cores                                              |
| high   | any other GPU, including Radeon 8050S / 8060S, Intel Arc A / B, and a GPU the strings do not name                                                                                                                                     |                                                                |

Low-VRAM devices (integrated, software, and the 2 GB cards: GTX 750–960, GTX 1050 non-Ti, RX 460 / 550, R5 / R7,
Radeon 5x0–6x0) below high also get **Reduced texture memory**. The reasons shown are the limits that set the tier
(for example "integrated GPU (Intel)", "4 CPU threads").

What each tier applies (`tierSettings`):

| Tier   | Render quality | Draw distance       | Reduced texture memory |
| ------ | -------------- | ------------------- | ---------------------- |
| low    | Low            | 400 m (default 600) | on for low-VRAM GPUs   |
| medium | Medium         | unchanged           | on for low-VRAM GPUs   |
| high   | High (default) | unchanged           | unchanged              |

### When it runs, and never overriding a choice (`settings/autoQuality.ts`)

`withAutoQuality` runs inside the settings store's init, before `loaded` is set, so the first round and map load at
the chosen preset (no reload, no half-applied load; `engine.map` reports `attaches` and the load's quality key, and
spec 107 checks one load at Low). A `settings:changed` that arrives meanwhile wins over the snapshot the init
started from. It runs:

- on the first start;
- when the GPU string differs from the one recorded (a new card or a laptop that switched GPUs);
- after **Restore defaults** in Settings › Graphics (`redetectQuality`);
- under `R6_E2E` / `R6_MOCK` only when `R6_HW_TIER` is set (then the tier is forced, reason "set by R6_HW_TIER").

The decision is stored in `settings.render.autoQuality` (`{ tier, gpu, at, reasons, applied }`, additive contract
fields) and logged once: `[settings] graphics for this PC: medium (…)`.

The settings file holds the full settings, so "the user chose" needs its own flag:

- Picking a different Render quality in Settings sets `render.qualityChosen: true` (clicking the selected one does
  not). From then on the detection never touches
  quality, draw distance or texture memory again; the note in Settings turns into "Recommended for this PC".
- Each field is only changed while it still holds the value the app put there (`autoQuality.applied`, or the
  default before any record). A draw distance or texture toggle the user moved stays as it is even when the quality
  is still the app's.
- Every decision writes all three `applied` keys (`settings:update` deep-merges, so a key left out would keep the
  previous decision's value). A field the user owns keeps its previous "ours" value in the record, so it stays
  theirs; switching GPUs back and forth re-applies each tier in full.
- A failed probe (no WebGL 2 context) changes nothing and is tried again by Restore defaults.
- An install from before this unit whose quality is not the default (High) is treated as an explicit choice.
- Restore defaults clears `qualityChosen`, `autoQuality` and `reducedTextures`, then detects again.

### Where it shows

- **Settings › Graphics › Render quality**: "Chosen for this PC: Medium · change any time" (or "Recommended for
  this PC: Medium" after an own pick); the reasons are in the hint panel and the tooltip
  (`data-testid="setting-auto-quality"`).
- **Settings › Graphics › Reduced texture memory**: a new toggle (`setting-render-reduced-textures`).
- **First run › Ready**: a "Graphics chosen for this PC" line with the preset and reasons (`firstrun-graphics`).

### The Low preset (`engine/quality.ts`)

Before this unit, Low drew straight to the canvas with ACES: no auto-exposure, no tone curve, no LUT, so it did not
look like the game. It now runs the HDR chain without its costly passes, and a few CPU savers:

| Setting                      | Low before | Low now                                     | Medium    | High      | Ultra         |
| ---------------------------- | ---------- | ------------------------------------------- | --------- | --------- | ------------- |
| Resolution (× device pixels) | 1          | 1                                           | 1         | up to 1.5 | up to 2       |
| Post chain (exposure, grade) | off (ACES) | on                                          | on        | on        | on            |
| MSAA                         | –          | 0, edge-AA pass instead                     | 4×        | 4×        | 4×            |
| SSAO                         | –          | off                                         | off       | 0.5       | 1             |
| Bloom                        | –          | off                                         | on        | on        | on            |
| Sun shadow map               | none       | 1024 px                                     | 2048 px   | 4096 px   | 4096 px       |
| Lights per surface           | 4          | 4                                           | 8         | 16        | 24            |
| GI (probe AO / visibility)   | 0.6 / on   | 0.6 / on                                    | 0.8 / on  | 1 / on    | 1 / on, finer |
| Map texture cap / anisotropy | 512 / 2×   | 512 / 2×                                    | 1024 / 4× | 2048 / 8× | none / 16×    |
| Character LOD (size scale)   | 1          | 0.6 (simpler models at ~1.7× shorter range) | 1         | 1         | 1             |
| Minimap redraw               | 33 ms      | 100 ms                                      | 33 ms     | 33 ms     | 33 ms         |
| Draw distance (tier default) | 600 m      | 400 m when the tier picked Low              | 600 m     | 600 m     | 600 m         |

Notes:

- **Edge AA** (`EDGE_AA_FRAG` in `post/shaders.ts`, `PostPipeline.aa`): a single full-screen pass in the spirit of
  FXAA, written here: luma of a 3×3 neighbourhood, edge orientation, a 6-step search along the edge (strides 1, 1, 2,
  2, 4, 4) and a blend across it plus a small sub-pixel term; flat areas exit early. The composite renders into an
  8-bit target and the AA pass writes the canvas. It runs only with MSAA off and at full render scale; when Target
  60 fps lowers the scale, the existing upscale + sharpen pass replaces it.
- **Shadows**: Low now has a sun shadow map (it had none). Without one the sun reaches interiors (faded only by
  the probes) and the sun bounce relight is off. The map is static (rendered on load and when the map changes, as
  at every preset), so it costs memory, not frame time.
- **GI visibility** stays on at Low (as before): without it the 1 m interior probes next to exterior walls leak sky
  light about 400× the interior level, which interior exposure turns white.
- **Target 60 fps** works at Low as at the other presets (dynamic resolution needs the post chain, which Low now
  has); it is still off by default (the user decided against turning it on unasked).

### Reduced texture memory (`engine/textureBudget.ts`, `mapLoader.ts`, `mapSystem.ts`)

`render.reducedTextures` uploads every map texture without its largest mip level (textures of 128 px or less keep
every level). Each level is a quarter of the one above, so the map's texture memory drops to about a quarter and the
BCn decode and upload work with it. The cached map scene is not rebuilt; only the upload changes. The skip is part of
the map's load key, so turning the toggle reloads the map. Character textures are unchanged.

### High-performance GPU on hybrid laptops (`main/index.ts`)

The renderer already asked for `powerPreference: 'high-performance'`, but on Windows Chromium picks one GPU for its
whole GPU process at start, so the hint alone does not select the dedicated GPU; the `force_high_performance_gpu`
switch makes it take the high-performance adapter. Main now sets it (no effect on a PC with one GPU);
`R6_GPU=default` leaves the choice to Windows, and `R6_SWGL=1` still wins.

## Measurements

**Conditions.** Reference machine: Quadro P2200 (5 GB), 76 logical cores, Windows 11. While this unit ran, 15
other workers ran real-data e2e on the same GPU: it was 56–100 % busy with 4.1–4.9 of 5 GB of video memory in use
before these runs started. That made absolute frame times meaningless:

- spec 46's first real-round run (Chalet R04, High) needed 722 s until ready and timed out at 30 min before its
  first view; the stress scene (mock) timed out at 15 min before its first pose;
- in the sessions that did finish, the same configuration measured twice in one session differed by up to 14 ms
  at GPU p10, and High's repeat view went from 67 to 167 ms.

What holds up is an A/B inside one session. One Low session (Chalet R04, 60 s, first person and overhead) switched
between Low as shipped and High's post chain (MSAA ×4, SSAO 0.5, bloom) without reloading, and back:

| Chalet R04, 60 s, GPU p10 (loaded machine) | First person | Overhead    |
| ------------------------------------------ | ------------ | ----------- |
| Low as shipped (two readings)              | 30–33 ms     | 19–33 ms    |
| Low + High's post chain                    | 67 ms        | 46 ms       |
| Low + High's post chain + 16 lights        | 56 ms        | 49 ms       |
| High, its own session                      | 67 ms        | (timed out) |

- High's post chain about doubles the GPU time of these views here; Low's post (meter, composite, edge pass) did
  not separate from the noise: without the edge pass 62 / 21 ms, the old direct path 45 / 24 ms.
- Frame intervals at p10 were 18 fps (first person) and 53 fps (overhead) at Low on the shared card, against
  13.5 fps in first person at High. CPU p10 / p50 at Low: 51 / 108 ms first person, 27 / 37 ms overhead; the CPU
  was as contended as the GPU, and Low does not change much CPU work (below).
- The frames (first person at Low, with High's post chain and on the old direct path; the overhead): Low and
  Low with High's post chain are hard to tell apart in first person, Low keeps High's exposure and grading (the
  interior stays as dark as at High), the old direct path is brighter and warmer.

Memory is measured as such (it does not depend on the load). The frame-cost estimates further down use unit 46's
per-feature costs on this card from a quieter time.

**Memory, Chalet R04** (spec 83: GL bytes the context allocated after the round is ready, attributed per
category; process private bytes from `app.getAppMetrics`; one session per preset):

| Chalet R04                   | High                               | Low                             | Low + Reduced texture memory + 400 m | Medium                             |
| ---------------------------- | ---------------------------------- | ------------------------------- | ------------------------------------ | ---------------------------------- |
| GL textures                  | 1,385 MB (map 613, characters 295) | 592 MB (map 233, characters 23) | 335 MB (map 60, characters 18)       | 1,038 MB (map 613, characters 141) |
| GL buffers / renderbuffers   | 459 / 74 MB                        | 373 / 13 MB                     | 367 / 13 MB                          | 394 / 79 MB                        |
| GPU process private          | 3,676 MB                           | 2,450 MB                        | 2,370 MB                             | 3,159 MB                           |
| Renderer process private     | 1,668 MB                           | 1,513 MB                        | 1,527 MB                             | 1,653 MB                           |
| JS heap                      | 151 MB                             | 127 MB                          | 119 MB                               | 138 MB                             |
| Ready after (machine loaded) | 137 s                              | 239 s                           | 99 s                                 | 233 s                              |

- Reduced texture memory cuts the map's textures to a quarter (233 → 60 MB) and the texture upload phase with
  them (61 s → 9 s in these sessions). Medium's map textures equal High's: the cache's texture tier tops out at
  1,024 px, below both caps.
- Low already capped map and character textures at 512 px; at the snapshot fewer character textures were
  resident (42 against 328), as the LOD scale keeps more operators on their lower levels. Renderbuffers shrink
  with MSAA off. Draw calls in the follow view: 1,112 against 1,268.
- Load times are only what this machine gave: a second High run took 722 s.

**Memory, Clubhouse R03** (same measurement; the three sessions ran back to back once the machine was quieter, so
their load times compare better):

| Clubhouse R03                | High                               | Low                             | Low + Reduced texture memory + 400 m |
| ---------------------------- | ---------------------------------- | ------------------------------- | ------------------------------------ |
| GL textures                  | 1,185 MB (map 696, characters 181) | 449 MB (map 258, characters 22) | 257 MB (map 66, characters 22)       |
| GL buffers / renderbuffers   | 666 / 74 MB                        | 611 / 13 MB                     | 611 / 13 MB                          |
| GPU process private          | 4,033 MB                           | 3,218 MB                        | 2,693 MB                             |
| Renderer process private     | 1,756 MB                           | 1,633 MB                        | 1,669 MB                             |
| JS heap                      | 159 MB                             | 141 MB                          | 135 MB                               |
| Ready after (texture upload) | 247 s (110 s)                      | 89 s (13 s)                     | 75 s (7.5 s)                         |

**Frame cost, estimated.** Unit 46 measured on this card (Chalet, first person at 60 s, 1600 × 900, GPU p10
about 17 ms at High): MSAA ×4 4.8 ms, SSAO 0.8 ms, bloom 0.2 ms, all local lights 1.2 ms, minimap 0.1 ms; the
shadow map is static (no per-frame cost). Low drops MSAA, SSAO and bloom and keeps 4 instead of 16 lights, and
adds one full-screen edge pass (5 texture reads on flat pixels, up to 23 on edges; not timed here). That
puts Low at about 10–11 ms GPU for this view on the P2200, about a third less than High; on a 1.5× high-DPI
screen High also renders 2.25× the pixels. The CPU side changes little (fewer character draws, the 10 Hz
minimap): unit 46 measured 13–25 ms CPU p50 on Chalet and 22–49 ms on Clubhouse, and in CPU-bound views Low is
not faster. Compared with the old Low, the new one adds the meter, composite and edge passes and the static
shadow map; in exchange it has the game's exposure, tone curve and grade.

**Integrated GPUs, estimated (not tested: this machine has no iGPU).** Scaling the GPU-bound part by
throughput against the P2200 (3.8 TFLOPS, 200 GB/s): Iris Xe 96 EU (about 2.2 TFLOPS, 68 GB/s shared) ×2.5–3,
Radeon 780M (about 120 GB/s shared) ×1.3–1.8, UHD 620 (0.4 TFLOPS, 38 GB/s) ×7–8. For Chalet first person at
1600 × 900 on Low (10–11 ms here), assuming about a third of the frame scales with pixels on these bandwidth-bound
chips:

| Device class | Low      | Low + Target 60 fps (2/3 scale)                 | High     |
| ------------ | -------- | ----------------------------------------------- | -------- |
| Radeon 780M  | 14–20 ms | 12–16 ms (the per-triangle part does not scale) | 22–30 ms |
| Iris Xe      | 25–33 ms | 18–24 ms                                        | 43–51 ms |
| UHD 620      | 70–90 ms | 50–65 ms: not usable for playback at this size  | > 120 ms |

Memory on those devices comes out of system RAM: Low with Reduced texture memory needs 335 MB of textures on
Chalet (257 MB on Clubhouse) against 1.2–1.4 GB at High.

**High is unchanged.** Spec 83's fixed pose (Chalet R04 paused at 60 s, first person on player 0, 1600 × 900,
canvas only) at High on master and on this branch: mean difference 0.000, max 0, byte-identical (each run's repeat
shot: 0.000–0.001). High on this branch allocates 1,385 MB of GL textures, 459 MB of buffers and 74 MB of
renderbuffers, as in the first High run. Spec 86 could not serve as the A/B on this machine: it takes its views
from the replay's timing, and under the load two runs of the same build landed on different poses (mean
difference 14). At High the code differs only in assignments of the values it already had (character LOD scale 1,
minimap 33 ms), a mip skip of 0 (the texture itself is returned), the edge-pass target that is only allocated
without MSAA, and `force_high_performance_gpu` (no effect with one GPU).

## Tests

- Unit (Vitest):
  - `settings/hardwareTier.test.ts` (7): GPU names out of ANGLE strings; about 35 renderer strings (Intel
    UHD / Iris Xe / Arc, Radeon APUs 680M–8060S and Vega, RX entry and mid cards, GT / MX / GTX / RTX, Quadro
    P620–P2200, SwiftShader, Basic Render Driver); the reference machine stays High with no reasons; caps by
    threads, memory and texture size; the reasons are the limits that set the tier; what each tier applies.
  - `settings/autoQuality.test.ts` (12): first run on an iGPU; the reference machine only records; never
    overriding an own pick or a pre-107 non-default quality; user-owned draw distance and textures; a new GPU
    re-runs, and switching back and forth re-applies each tier in full; a hand-edited quality counts as chosen;
    forced tiers (`R6_HW_TIER`) are the same on any GPU; no WebGL 2; record validation; the Settings note.
  - `engine/quality.test.ts` (4): High and Ultra tables exactly as before; Low's contents; presets ordered by
    cost. `engine/textureBudget.test.ts` (4): mip skip limits. `characters/lod.test.ts`: the LOD scale.
    `main/launch.test.ts`: `R6_HW_TIER`.
  - Gates: typecheck, lint, `R6_WORKER=1 bun run test`: 235 files, 2,391 tests passed (180 skipped, real-data).
- e2e (mock):
  - `107-low-end.spec.ts` (new, 2 tests): `R6_HW_TIER=low` gives Low, 400 m and reduced textures before the
    round loads; the map loads once, with the Low quality key (`engine.map`: `attaches` 1, `512|2|0.6|1`); the
    post chain runs without MSAA, SSAO and bloom and with the edge pass; shadows on; the canvas is not blank; the
    round plays; Target 60 fps steps the scale down (edge pass off) and back (on). The first run's Ready step names
    the preset.
  - `20-design-system.spec.ts` (new test): the note, an own pick turning it into "Recommended", the Reduced
    texture memory toggle persisting, Restore defaults detecting again.
  - Both: 6 passed (3.2 min).
  - `24-engine` back to back with master: the same 3 of 4 pass on both; the stress scene's 60 fps check fails on
    both (aerialOrbit below 58 fps on the shared GPU).
- Screenshots looked at (all under `%TEMP%`, none committed): the mock Low views (first person, playing, at
  the reduced render scale), the first run's Ready step, Settings › Graphics with the note; on Chalet R04 the High
  frame from spec 83 and spec 46's Low frames (first person at Low, with High's post chain, on the old direct path;
  the overhead). Reduced texture memory on a real round is checked by load and memory (spec 83), not by a
  screenshot: under the load spec 83's canvas screenshots timed out.

## Defaults and switches

- Detection on by default; `R6_HW_TIER=low|medium|high` forces a tier (and is the only way it runs under e2e/mock).
- `render.reducedTextures` (default off; on when the tier picks it), `render.qualityChosen`, `render.autoQuality`:
  new optional settings fields.
- `R6_GPU=default`: no `force_high_performance_gpu`.
- Experiment: `engine.experiment({ post: { fxaa: false } })` turns the edge-AA pass off at Low.
- High and Ultra presets are unchanged (asserted by `engine/quality.test.ts`).

## Known gaps

- No micro-benchmark: the tier comes from the GPU name and the caps. An unlisted GPU gets High, and a weak
  desktop card not in the lists too. Target 60 fps is the safety net for those.
- Not tested on a real integrated GPU: this machine has one Quadro P2200. The iGPU numbers above are estimates.
- `navigator.deviceMemory` reports at most 8 GB, so only a 4 GB machine is recognised by memory.
- The canvas is created with `antialias: true`, so at Low the final pass still writes into a multisampled default
  framebuffer that nothing needs. Dropping it means recreating the renderer per preset (the `Engine` constructor is
  outside this unit); on an iGPU this costs about one extra full-screen resolve per frame.
- The forge texture tier (**Texture quality**, what is extracted into the cache) is separate and not chosen per
  tier; Reduced texture memory only changes what is uploaded.
- Every preset now needs renderable half-float targets (`EXT_color_buffer_float`), as Medium to Ultra already did.
  WebGL 2 on D3D11 ANGLE always has them, but there is no fallback without them, and a software renderer
  (`R6_SWGL=1`, Basic Render Driver) runs the full post chain at Low, a few full-screen passes more than the old
  direct path. `engine.experiment({ post: { enabled: false } })` still draws the old way.
- The probe creates and drops one WebGL 2 context while the settings load, on every start (the GPU string is
  compared with the record). It runs before the library's names setting resolves; the GPU process is starting
  for the 3D view anyway, but the wait was not measured on its own.
