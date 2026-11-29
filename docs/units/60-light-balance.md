# Unit 60 — light balance

Phase-4 unit (branch `t3/60-light-balance`, base `phase4-light3`). Goals: the sun / sky / GI / lamp balance
from data, Outback's beige terrain, bloom order, the first-person world SSAO, and before / after evidence on
Outback and Villa.

What changed:

- **The GI bake holds no sunlight; the viewer now adds it the way the game's probe update does.** Low
  probes over sunlit and shadowed open ground see the same ground irradiance (medians 0.0151 / 0.0171),
  where the sun (6.6× the sky on level ground) should make the sunlit ones 3–4× brighter. The game's
  `DDGIProbeUpdateCS` shades every probe ray hit with the sun behind a shadow ray. The new
  `lightingBounce.ts` does the same on the GPU once per map / sun change and swaps the relit atlas in
  (`engine.tune({ sunBounce })`, default 3; 0 = the bake as stored).
- **Outback's beige terrain: the layer blend was the wrong formula.** The game's layered shaders compute
  the layer weight with a closed formula (decoded from the DX12 bank); unit 37's estimate had the bias
  sign reversed and a different curve. Main ground material 332 goes from 0.78 to 0.49 layer-B (khaki)
  weight (the map art implies 0.43); the earth around the compound is red now.
- **Bloom already runs where the game runs it.** The game adds its bloom in HDR, after the exposure and
  before the curve, as the viewer does. The post-curve additive term unit 57 read as bloom is film grain.
  No code change; `docs/research/lighting.md` is corrected.
- **First-person world SSAO.** The viewmodel's mid-frame depth clear wiped the world's depth, so fpv had
  no world AO and the arms / weapon were occluded with the world's projection. The post chain now keeps
  the world's depth just before the clear (one depth blit) and runs the SSAO over two layers, the
  viewmodel with its own projection and radius.
- **Exposure constants refitted** to log2 s = 1.35, key factor log2 = −3.70 (unit 57: 1.5 / −3.94). The
  terrain and bounce changes moved the three fitting frames. The new constants give 0.11 EV RMS on them;
  unit 57's give 0.16 on the same renders.

## What was built

### Sun bounce (`engine/lightingBounce.ts` new, `lighting.ts`, `lightingShader.ts`, `lightingData.ts`)

1. **RSM.** The map is rendered from the sun's (fitted) shadow camera into a 2048² half-float target with
   depth. Every hooked material writes diffuse colour × N·L and N·L (`r6RsmMode`, a branch before three's
   `lights_fragment_begin`, so the map chunks' albedo, tints, layers and vertex colour are all in). Only
   shadow-casting, opaque, hooked map meshes are drawn; everything else is hidden by material (no light-
   count or clipping-plane change, so no recompiles). Its 1×1 mip gives the sunlit mean albedo.
2. **Pass A** (one fragment per distance-atlas texel = probe ray): hit = probe + direction × mean
   distance. Texels at the volume's ray length are misses (sky, already in the bake). A hit gets
   radiance ρ·N·L · E_sun / π when the RSM sees it (bilinear depth test, tolerance 0.15 m + 0.1 m per
   metre of ray) and its RSM surface faces the probe. The second test uses a normal rebuilt from the
   RSM depth, taking the smaller one-sided step per axis. Without it, sun leaks through roofs thinner
   than the tolerance onto the ceilings under them (§ Findings). From
   the second bounce on, every hit also gets min(ρ, 0.9)/π × the sun-bounce irradiance there (relit minus
   bake, sampled like the materials do, normal towards the probe), the game's recursion.
3. **Pass B** (one fragment per irradiance texel): E = bake + Σ L · max(0, n·ω) dω over the probe's rays
   (octahedral texel solid angles, normalised to 4π), the RTXGI border rule for the 1-texel border, written
   at gamma 2 into an R11G11B10F atlas with the bake's layout; a copy of the volume table carries gamma 2.
   The materials sample it like the bake.
4. Passes run in slices of tile rows (scratch ≤ 4 M texels); bounces iterate in place (Gauss–Seidel).
   The relight runs in the frame the map system renders the static shadow map (every instance visible),
   after a GI load, a sun / shadow / quality change or a tune. Without the sun shadow, the post chain, a
   sun above the horizon or on failure the bake goes back in.
5. **Probe ray length** (`maxRayDistance`, volume table row 5 z): the largest mean distance the distance
   atlas stores, 1.5 · √3 · spacing on every corpus map (2.598 m / 10.39 m); the fallback is that law.
6. `lightingShader.ts`: the DDGI sampling is a template (`giFunctions`) so the bounce compiles a second
   copy over the relit atlas; `GI_COMMON` holds the shared uniforms and helpers.

Cost (Outback, high): 30–50 ms of CPU submission once per relight, 4 slices, 28 draws per bounce
(84 for 3), 2,217 meshes in the RSM (0.172 m texels). GPU memory: the relit atlas is 2256 × 6720
R11G11B10F = 61 MB (the BC6H bake stays resident: 15 MB); the RSM (2048² RGBA16F + 32-bit depth, mips)
and the scratch target (≤ 32 MB) are freed after the run.

### Terrain layer blend (`engine/map/shaderChunks.ts`)

LAYER_CHUNK now computes the game's weight (`docs/research/map3d.md` § 9.6):
w_A = saturate((bias + a + (h_A − h_B − 1)/2)·(scale + 1) + a), layer-B weight = 1 − w_A, a = vertex
alpha. `R6_SHADER_VERSION` r6map-6 → r6map-7 (program cache key only; no asset cache change).

### First-person SSAO (`post/PostPipeline.ts`, `post/shaders.ts`, `characters/viewmodel.ts`)

- `keepWorldDepth(renderer, vmProj)` (exported by the post chain) is called by the viewmodel's clear hook
  just before `clearDepth()`: inside the chain's scene pass it blits the depth (the multisampled
  framebuffer's with MSAA) into a single-sample depth texture of the same format and records the
  projection the viewmodel is drawn with (unit 58's own near / far).
- SSAO and blur read two layers: a pixel the viewmodel covers (its depth < 1 in the frame's own depth)
  is shaded against the viewmodel's depth with the viewmodel's projection and radius (`aoRadiusVm`,
  0.08 m, a rendering choice); every other pixel against the kept world depth with the camera's. The
  blur linearises either layer from its projection. Outside first person nothing changes (one uniform
  branch).
- Cost: one full-resolution depth blit per first-person frame and a w × h R8 + 24-bit depth target
  (7.2 MB at 1600 × 900), only with SSAO on (high, ultra).

## Findings (numbers)

### The bake has no sun

- Low probes over open ground, from the CPU reader on Outback: sunlit ones (the sun's shadow map sees the
  ground under them) and shadowed ones have the same downward irradiance, medians 0.0151 and 0.0171.
- The rig's sun is 0.443 (luminance of π · colour) at 50° elevation, so 0.339 on level ground. The sky
  gives the same probes 0.051 upward, so the sun is 6.6× the sky. Any sunlit ground under a probe should
  make its downward irradiance several times the shadowed value.
- The game's probe update `DDGIProbeUpdateCS` (s00281 in the DX12 bank) shades each ray hit with the
  sun behind a shadow ray. So the sun is added at run time, and the viewer now does the same.

### Relit probes (Outback R02, `lighting.bounceProbe` readback)

The readback uses the same nearest-texel lookup as the CPU reader. Values are luminance of irradiance;
Δ is (relit − bake) / horizontal sun (0.339). The last column is the first build, without the front-face
test.

| Probe (vol i j k) | Where             | Dir  | Bake    | 1 bounce        | 3 bounces        | Δ (3)  | 3 bounces, no front test |
| ----------------- | ----------------- | ---- | ------- | --------------- | ---------------- | ------ | ------------------------ |
| 0 34 9 2          | open ground       | down | 0.0130  | 0.0519 (× 3.99) | 0.0529 (× 4.07)  | 0.118  | 0.0532 (× 4.10)          |
|                   |                   | up   | 0.0413  | 0.0411          | 0.0411           | −0.001 | 0.0411                   |
| 1 5 16 11         | open ground       | down | 0.0321  | 0.0821 (× 2.56) | 0.0828 (× 2.58)  | 0.150  | 0.0856 (× 2.66)          |
|                   |                   | up   | 0.0438  | 0.0434          | 0.0434           | −0.001 | 0.0434                   |
| 0 32 55 2         | under an overhang | down | 5.64e-3 | 0.0140 (× 2.49) | 0.0142 (× 2.52)  | 0.025  | 0.0146 (× 2.59)          |
|                   |                   | up   | 0.0335  | 0.0329          | 0.0339 (× 1.01)  | 0.001  | 0.0408 (× 1.22)          |
| 0 4 14 3          | interior          | up   | 1.79e-3 | 1.75e-3         | 1.76e-3 (× 0.99) | 0.000  | 5.18e-3 (× 2.90)         |
| 1 29 8 9          | interior          | up   | 1.76e-4 | 1.72e-4         | 2.31e-4 (× 1.32) | 0.000  | 4.54e-3 (× 25.8)         |
| 4 1 5 2           | interior          | up   | 3.51e-4 | 3.49e-4         | 3.89e-4 (× 1.11) | 0.000  | 0.0111 (× 31.7)          |
| 5 other interiors | enclosed          | all  |         | × 0.98 – 1.00   | × 0.98 – 1.00    | 0.000  | × 0.98 – 1.00            |

- **Open ground.** The other two open-ground probes gain × 2.29 and × 2.56 downward. The horizontal
  directions gain × 1.1 – 2.7. Sky directions stay within 1 % of the bake (R11G11B10F rounding).
- **Front-face test.** The first build gave probes under roofs up to × 32 upward light. Their upward
  rays end on a ceiling inside the ray length. The RSM sees the sunlit roof top above it, and the roof
  is thinner than the depth tolerance (0.15 m + 0.1 m per metre of ray), so the sun leaked through. In
  the game the hit is on the ceiling's underside, and its shadow ray meets the roof, so it gets no sun.
- **The fix.** Pass A now rebuilds the RSM surface's normal from its depth (per axis the smaller
  one-sided step) and gives no sun to a hit the ray reaches from behind. The leaks are gone. The
  open-ground values are unchanged at 1 bounce and drop up to 3 % at 3 bounces, because the leaked light
  no longer bounces on.
- **Later bounces.** What remains indoors after 3 bounces (× 1.1 – 1.3 upward) is sunlit floor near
  openings, bounced again.

### Frame levels

The bounce brightens shaded surfaces that face sunlit ground: undersides, walls in shadow, the ground
in a building's shadow. Frame means barely move.

- **Bounce alone** (wb2): the Outback art HDR mean goes 0.009215 (bake) → 0.009257 (1 bounce) →
  0.009260 (3 bounces).
- **Base → shipped build, HDR meter** (terrain + bounce with the front-face test; wb6 / wb7 against
  ba-*-base):
  - Outback: art −6.8 % (redder ground), fpv-32 +0.2 %, fpv-72 −2.1 %, fpv-132 −1.5 %,
    follow3p-52 −2.3 %.
  - Villa: art −4.9 %, fpv-60 −5.0 %, fpv-100 −7.6 %, follow3p-40 −0.1 %.
- **The first build's leak.** It put fpv-72 at +8.5 %, all of it the roof leak: in
  `sheets\front-ob-fpv-72.png` the underside of the corrugated roof is lit.

Unit 53's reference frames, as display mean L / colour EMD (s = saturation; the game's value in the
first column):

| Frame                                 | Base (unit 57)        | Terrain only          | + sun bounce          | Shipped               |
| ------------------------------------- | --------------------- | --------------------- | --------------------- | --------------------- |
| Outback art (0.175, saturation 0.655) | 0.195 / 1.67, s 0.411 | 0.183 / 1.49, s 0.476 | 0.184 / 1.51, s 0.479 | 0.193 / 1.63, s 0.472 |
| Villa art (0.063, saturation 0.509)   | 0.063 / 0.90, s 0.422 | 0.053 / 0.90, s 0.424 | 0.056 / 0.56, s 0.467 | 0.062 / 0.58, s 0.451 |
| Calypso hub (0.060)                   | 0.054 / 0.51          | 0.052 / 0.54          | 0.052 / 0.54          | 0.055 / 0.50          |
| Calypso art (0.054, not fitted)       | 0.038 / 1.36          | –                     | 0.037 / 1.43          | 0.038 / 1.35          |

- The "Terrain only" and "+ sun bounce" columns use unit 57's constants and the first bounce build.
  "Shipped" is the final build at 1.35 / −3.70: Outback +0.14 EV, hub −0.13 EV, Villa −0.02 EV, so
  0.11 EV RMS.
- The terrain change lowers Outback and Villa (redder ground, darker gravel).
- The bounce lifts Villa's shaded courtyard walls, and Villa's colour distance drops from 0.90 to 0.58.

### Exposure refit

`docs/research/lighting.md` § Refit (unit 60) has the sweep. In the viewer's model the frames split:

- Villa art is inside its EV range, so only the key acts on it. The key that hits its level is −3.70.
- Outback art sits at its max EV and the Calypso hub at its min. Only scale + key acts on them, and they
  pull in opposite directions: s + key = −2.35 puts Outback +0.14 EV and the hub −0.13 EV.
- That sum gives log2 s = 1.35. It is still a fit to three frames, not game data. The lamp constant
  points to 3.9 if the game's HDR unit is W/m²/sr (lighting.md § Fit).

### Interiors against the hub videos

Display mean L, base → branch, at the shipped constants. The hub-video interiors sit at 0.04 – 0.10.
Outback fpv-32 / 72 / 132, follow3p-52 and Villa fpv-60 / 100, follow3p-40 come from the final build
(wb6 / wb7). The rest come from the first bounce build, before the front-face test.

| Outback R02                | Villa R01                 |
| -------------------------- | ------------------------- |
| fpv-32 0.031 → 0.030       | ground 0.029 → 0.031      |
| fpv-72 0.031 → 0.030       | fpv-20 0.013 → 0.013      |
| fpv-132 0.026 → 0.025 (AO) | fpv-60 0.011 → 0.011      |
| follow3p-52 0.015 → 0.016  | fpv-100 0.019 → 0.018     |
| follow3p-12 0.027 → 0.028  | follow3p-40 0.013 → 0.014 |
| overhead-60 0.154 → 0.146  | follow3p-80 0.015 → 0.015 |
|                            | overhead-60 0.054 → 0.055 |

- Interiors stay below the hub videos. The sun bounce does not change enclosed probes. No hub-video
  interior frame is matched to a viewer pose, so the gap cannot be split between the GI, the lamps and
  the exposure.
- The GI was low outdoors, near sunlit ground, and the sun bounce fixes that. No data shows the bake or
  the lamps low indoors, so neither is scaled.

### Terrain (Outback)

- Main ground material 332: mean layer-B weight 0.78 → 0.49 (the map art implies 0.43). Colour RMS
  against the art: 0.052 → 0.008.
- Material 557 (east of the building) stays beige: its art barely follows the blend under any formula
  tried. The parking-lot concrete gets red edges where its vertex alpha opens layer B.
- On Villa the decoded blend shows brick under the plaster on the fpv-60 wall and darkens the pale dirt
  path. There is no Villa game frame of those spots.

### Bloom

The game's display chain s02320 runs in this order:

1. x · exposure.
2. Bloom in HDR: x = max(x · (1 − cb7.y · B.a · sat(cb7.x · x)^cb7.w) + B.rgb, x).
3. Lens dirt: pow(T3, 2.2) · cb10.x · min(max(B, 0), cb10.y).
4. The curve x / (0.977 x + 1.466), then ^(1/2.2).
5. Vignette, dither and film grain (lines 429–433, VS s02059).
6. The LUT.

BloomFilter (s00322 / s01888) is a 15-tap Gaussian. The viewer's order already matches. The strengths
(cb7, cb10) are constant buffers the CPU fills and are not in the bank, so unit 57's values stay.

### First-person SSAO

- On fpv-72 (wb3 `ao` / `noao`) the world's room corners and floor edges get AO again.
- The arms and weapon show contact shading with their own radius, without dark halos at the depth step
  to the world.
- The two-layer blur does not bleed between the layers.

## E2E evidence

All runs use the copied asset cache `%TEMP%\r6-e2e\60\assets` and the `phase4-light3` base build in
`%TEMP%\r6-e2e\60\base` (git archive + junctioned `node_modules`). I read every screenshot listed.

- **Before / after** (spec 53 workbench; Outback R02 and Villa R01; fpv, follow3p, overhead, art poses):
  - `%TEMP%\r6-e2e\60\ba-{ob,villa}-{base,mine}\*.png` (+ `evidence.json`, HDR meters);
  - side-by-side sheets in `%TEMP%\r6-e2e\60\sheets\ba-*.png`.
  - Game frames: unit 53's frames and the hub-video interiors.
- **Sun bounce:**
  - `wb2\` (bake / 1 / 3 bounces on the Outback frames);
  - `wb3\probes.json` (relit probe tiles) and `probecmp.txt` (the table above);
  - `sheets\f12-cmp.png` (follow3p-12, bake vs 3 bounces).
- **Exposure sweep:** `wb5\` (Outback art, Villa art and Calypso hub per constant pair).
- **Terrain:**
  - `%TEMP%\r6-e2e\60\terrain\` (the blend fits, `cmp-art-current-centred-game.png`);
  - `sheets\obart-terrain.png`, `sheets\villa-cmp.png`.
- **FP SSAO:** `wb3\ob-fpv-{72,132}-{ao,noao,aob3}.png`; crops in `sheets\fpv72-ao*.png` and `fpv132-ao.png`.
- **Front-face check:** `wb6\` (Outback probes, art, interiors) and `wb7\` (Villa, Calypso).

### Frame cost (24, 27, 46; interleaved base / branch, unchanged thresholds)

All four runs passed: 24 and 46 in each, 27 in base1 and mine1. Spec 24 stress, as fpsAvg / synced
ms per frame / draws / Mtris:

| Scene       | base1                   | mine1                   | base2                   | mine2                   |
| ----------- | ----------------------- | ----------------------- | ----------------------- | ----------------------- |
| aerialOrbit | 69 / 12.0 / 1219 / 9.90 | 70 / 12.2 / 1218 / 9.89 | 70 / 12.6 / 1218 / 9.90 | 67 / 12.0 / 1219 / 9.90 |
| street      | 72 / 11.6 / 1271 / 9.96 | 74 / 11.8 / 1273 / 9.96 | 70 / 15.9 / 1271 / 9.96 | 74 / 11.6 / 1271 / 9.96 |
| inside      | 95 / 9.6 / 881 / 9.47   | 96 / 9.4 / 881 / 9.47   | 91 / 9.2 / 879 / 9.47   | 98 / 9.3 / 879 / 9.47   |

Spec 46 stress profile, as fpsAvg / mean CPU ms:

| Scene       | base1       | mine1       | base2       | mine2       |
| ----------- | ----------- | ----------- | ----------- | ----------- |
| aerialOrbit | 60.6 / 16.0 | 66.0 / 14.7 | 64.7 / 14.9 | 68.7 / 14.0 |
| street      | 66.0 / 14.7 | 70.5 / 13.7 | 70.9 / 13.5 | 74.6 / 12.9 |
| inside      | 83.8 / 11.5 | 93.4 / 10.3 | 91.1 / 10.6 | 96.5 / 10.0 |

- Mock frame draws / triangles are equal within each pair: 80 / 173,630, then 78 / 173,626.
- The stress scene has no GI volumes and no viewmodel. Neither the bounce (once per relight) nor the
  first-person depth blit runs there.
- The branch is within the machine's noise of the base, and the fps lead is load drift: each later run
  is faster.
- These runs predate the front-face test, a change to the once-per-relight pass A only.

Logs and evidence: `%TEMP%\r6-e2e\60\fc\{base1,mine1,base2,mine2}{.log,-24.json,-46.json}`.

## Contract changes

None. `PostStats.vmAo` and `LightingStats.bounce` (renderer-side stats) are new optional fields;
`LightingTune.sunBounce` and the post tune key `aoRadiusVm` are new look-dev switches.

## Integration needs

- `characters/viewmodel.ts` (owned) now imports `keepWorldDepth` from `engine/post/PostPipeline.ts`. No
  edit outside the unit's paths.
- `e2e/53-lighting-reference.spec.ts`: commands take `shotCalls` (test hooks called after each variant);
  new test hook `lighting.bounceProbe(vol, i, j, k)` (a probe's relit 8 × 8 irradiance tile).

## Known gaps

- **Terrain:**
  - Outback 557 is still beige.
  - The blend's bias and scale slots (det2 + 29, + 33) are inferred from the shader's parameter names and
    the map art, not decoded.
  - Heights are taken from role-5 maps where a layer has one (Outback 233's layer B); the shader family
    samples albedo alphas.
  - The red edges on the parking-lot concrete and Villa's brick and path changes have no game frame.
  - 333 and 191 probably use another shader.
- **Interiors** stay 2–4× below the hub-video interiors. There is no matched interior game frame.
- **Exposure:** the constants are a three-frame fit. Outback art and the Calypso hub disagree on
  scale + key by ± 0.14 EV. The map art may not run the in-game chain.
- **Bloom:** the strength constants are CPU-side and not in the shader bank.
- **Sun bounce:**
  - The hit point comes from the texel's mean distance, so the depth test has a tolerance. The
    front-face test uses a normal rebuilt from the RSM depth, so thin parts at RSM resolution (fences,
    rails) are approximate.
  - The game's hit shading has a specular term, which is left out. Later bounces take the hit normal as
    facing the probe.
  - R11G11B10F rounds by −1 to −2 %.
  - The relit atlas costs 61 MB on Outback and 109 MB on Villa, beside the BC6H bake. It also runs on
    medium wherever the sun shadow and post chain are on.
  - The bank has the shader, but whether the game runs its probe update during a match is unknown. The
    missing sun in the bake is the reason to assume it does.
- **SSAO:** the viewmodel radius of 0.08 m is a rendering choice.
