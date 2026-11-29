# Unit 65 — lamps and emissive

Phase-4 unit (branch `t3/65-lamps-emissive`, base `phase4-lamps`). Problem: interiors display at about half
the game's level. Unit 62 registered the Clubhouse garage of `y10s2_hub_core_playgo.webm` (5.0 s) and found
four gaps there: a bulb pool missing on the stair wall, an emissive window card 3.6 EV dark, a fluorescent
tube 1.4 EV bright, and a ceiling 2.1 EV bright. Goals:

- light every lamp the game lights;
- emissive from the data;
- explain the ceiling GI;
- measure without making the exteriors worse.

What changed:

- **Every lamp in view is drawn** (clustered forward lighting).
  - The game's light loops read clustered lists with up to 4,095 lights per cell and no frame cap. The
    viewer's pool kept the 16 strongest.
  - The stair-wall bulbs (spots 407193719254 / 407193719260) ranked 35th / 36th of 62 candidates. **The
    16-light cap dropped them.**
  - The viewer now bins every frustum candidate (up to 256) into 16 × 9 × 24 clusters, capped per cell at
    the preset's count.
  - On the registered frame the lamps' share of the stair wall goes from 0.1 % to 22 %. The region moves
    from +2.71 to +2.49 EV.
- **Emissive from the data.**
  - The material header's emissive strength and a 0 / 1 weight are decoded and carried in the MapScene.
  - Intensity = strength × K, with one K ≈ 16.1 fitted on registered frames (±1.2 EV). Unit 37's guessed
    scale and its cap of 16 are gone.
  - The tube moves from −1.42 to −1.05 EV.
  - The game's emissive has an exposure-compensated term and a scene-referred term, and the header weight
    looks like the selector. But two weight-1 emitters fit different modes: the Clubhouse window card is
    scene-referred, the Calypso pool compensated. The scene-referred path therefore ships behind a research
    switch, off by default.
  - **The window card stays the outlier** (+3.73 EV; +0.69 with the switch). The likely cause is the
    per-instance emissive terms, which are not decoded.
- **The ceiling over the stairs is the bake.**
  - A CPU replica of the probe sample rules out the probe states, relocation, the normal / view bias and
    the visibility weights.
  - The two probes just under the slab store 4× the irradiance the game frame implies.
  - No data says how to correct it, so nothing changed there.
- **Exteriors hold.**
  - Outback art and Villa art: unchanged (0.000 EV).
  - Calypso art: −0.37 EV in frame mean, from low-strength emitters that K dims (see Before / after). It is
    not a fitting frame.
  - Calypso hub: +0.07 EV, 0.057 → 0.060 against the game's 0.060.
  - The exposure RMS stays at 0.11 EV.
- **Cost.** Draws are unchanged. The lighting CPU is +0.3–1.1 ms. GPU time is not worse in interleaved
  base / branch runs, and lower in all of them.

## What was built

### Clustered lamps

These are `engine/lightingClusters.ts` (new), `engine/lightingPool.ts` and `engine/lightingShader.ts`.
Unit 63 shares the last two.

- **The pool** (`LightPool.update`):
  - Every realtime light's influence box is its range sphere ∩ its clip box, widened by 0.3 m (`CLIP_FADE`).
    The pool tests it against the frustum.
  - Candidates are sorted by intensity / max(1, d²), × 4 when the camera is inside the range.
  - Up to `MAX_FRAME_LIGHTS` = 256 are written. A light new in view fades in over 0.25 s.
  - Records are view-space position / range, colour × intensity × scale × fade / source radius, direction /
    cos outer, and the clip box with cos inner. The influence box is written too.
- **The clusters** (`LightClusters.build`):
  - The grid is 16 × 9 screen tiles × 24 log-depth slices, 0.25–250 m.
  - Each light's 8 box corners give its tile / slice range.
  - Each cell in that range is tested twice. Its bounding sphere must meet the range sphere (view space) and
    the influence box (replay frame).
  - **Cap.** Each cell keeps at most the preset's light count (16 on high). A full list replaces its weakest
    entry by intensity / d² from the cell centre.
  - **Layout.** Compact headers (offset, count) and index lists (4 per texel).
- **One data texture.** Light records, headers and indices share an RGBA32F 2048 × 16 `DataTexture` with
  the GI volume table (rows 0–191). Only the changed rows are uploaded. `r6GiVol` is still declared, so the
  material sampler count is unchanged. `giFunctions(…, volFetch)` reads the table from the shared texture.
- **The shader loop** (`CLUSTER_LOOP`):
  - per fragment: the cell from `gl_FragCoord` and the view depth, then its list;
  - per light: the unit-38 / 47 lighting (range window, clip box, spot cone);
  - `R6_LIGHTS` is the per-cell bound of the loop.
- **Hooks.** `lighting.pool` lists the candidates (uid, type, lumens, colour, clip, score, picked).
  `lighting.clusters` gives the pool and cluster stats: lights, frameDropped, used cells, max / mean per
  cell, clusterDropped, upload texels and the binning time.

### Emissive from the data

- **Forge** (`material/layout.ts`, `material/material.ts`, `mapscene/materials.ts`):
  - `MaterialLayout.emissive.scene` is A0 − 53 (0…1).
  - The MapScene material keeps `emissiveStrength` (A0 − 49 as stored, uncapped) and `emissiveScene`.
  - Unit 37's `emissiveIntensity` stays for older readers.
  - Versions: `MAP_MATERIAL_VERSION` 3 → 4 and `MAPSCENE_BUILD_VERSION` 6 → 7. The first open of each map
    rebuilds its scene.
- **Viewer** (`map/materials.ts`, `map/shaderChunks.ts`, `lighting.ts`):
  - `emissiveIntensity` = `emissiveStrength` × `EMISSIVE_EXPOSED_PER_STRENGTH`, a registered-frame fit.
    Without a strength it falls back to unit 37's value.
  - The emissive chunk always applies `totalEmissiveRadiance *= mix(1, gain.x, r6EmissiveScene) * gain.y`.
    The lighting rig sets the shared `r6EmissiveGain` every frame: x is 1, or adapt · 2^−expoScale with
    `tune.emissiveScene` 1; y is `tune.emissive`.
  - Shader version `r6map-8`.
  - `LightingStats.emissiveGain` reports the gain.

### Spec 65 (`apps/desktop/e2e/65-lamps-emissive.spec.ts`)

Real data only: `R6_REAL=1 R6_65_ROUND=<Clubhouse R01> R6_65_CACHE=<cache copy>`. It renders at unit 62's
registered garage pose. Variants: shipped, `emissive: 0`, `lamps: 0`, `emissiveScene: 1` (± emissive).

It asserts:

- no shader errors;
- every frustum candidate drawn (more than 16), with no frame drop and no cell over the cap;
- the two stair-wall spots picked;
- the gain [1, 1] by default, and adapt · 2^−expoScale with the switch;
- the window's emissive share in both modes;
- the lamps' share on the stair wall.

It also profiles 120 frames with and without the lamps.

### Offline scripts (scratchpad, not committed)

- `regions.js`: unit 62's region table.
- `emis-clusters.js`, `emis-fit.js`, `emis-clip.js`: emissive clusters, energy ratios and the saturation-aware
  fit.
- `gi-probe.js`: the CPU replica of the DDGI sample.
- `mat-dump.ts`: material header floats and shader flags.
- `ba.js`: the before / after display means.

## What the game data says

### Lamp selection

From unit 57's DX12 bank (about 600 shaders read the same structures):

- **Cells.** A screen tile and a logarithmic depth slice per pixel.
- **Cell header.** 12-bit count, 20-bit offset into an index list.
- **Light record.** 80 bytes, with up to three OBB clip volumes. Flag bits: 3 = clip test,
  25 = × 1 / exposure, 26 = area light.

No shader caps lights per frame. The lists are built on the CPU or in a pass not in the bank. Whatever
builds them, every light whose influence reaches a visible cell is lit.

At the registered pose the old pool ranked 62 candidates and kept 16. The two stair-wall spots (240 lm and
201 lm) ranked 35th and 36th. Neither range, clip box nor cone removes them: both point up (0, 0, 1) with a
1 rad cone and are clipped to z ≥ 3.32. **The cap dropped them.** With the clusters both are drawn (pool
ranks 24 / 25).

The stair wall stays +2.49 EV. A bake-only room fill (137,325 lm, range 5 m) has a clip box that reaches
that wall; unit 62's relit probes carry it.

The spot lumens are 4π · 2ⁿ values, i.e. the editor converted candela with 4π. That supports I = Φ / 4π for
spots too, so nothing changed there.

### Emissive

- **The game's term.** G-buffer PSMain s00985 computes (M.x / exposure + M.y) × instance data @ +128 ×
  TEXCOORDEMISSIVE × colour² × map². M is the float4 at +80 of the 464-byte material record. The splash
  s00674 has an exposure-compensated branch on a material flag.
- **The header** (docs/research/map3d.md § 9.7):
  - A0 − 49 is the strength, in steps of 6 · 2ⁿ / 1024;
  - A0 − 53 is a weight, 0 or 1 (once 0.6).
- **The fit.** docs/research/lighting.md § Unit 65 on the registered frame. For each emitter, the emissive
  part is scaled by m, put through the game's display chain, and matched to the game frame on the
  per-channel clipped area or mean display. Doing this on clipped regions is what makes a fit possible.

  | Emitter                    | w   | Fits as        | log2(K / (1024 / 24))   |
  | -------------------------- | --- | -------------- | ----------------------- |
  | Clubhouse tube (mat 110)   | 0   | compensated    | −2.55                   |
  | Clubhouse sconce (82 / 56) | 0   | compensated    | −0.25                   |
  | Calypso pool (711 / 712)   | 1   | compensated    | −1.42 ± 0.3             |
  | Clubhouse window `mat524`  | 1   | scene-referred | −1.32 ± 0.09 (red clip) |

  K = (1024 / 24) · 2^−1.41 ≈ 16.1, the mean of the three compensated emitters, ±1.2 EV (their spread).
- **The weight is not the selector.**
  - The window and the pool both have w = 1 and the same shader-flag byte.
  - Scene-referred, the pool is 6.7 EV too bright, and the Calypso hub frame's mean goes 0.057 → 0.086
    (game 0.060).
  - So the shipped viewer is compensated throughout. The scene-referred term is `tune.emissiveScene`
    (research).
- **Colour.** The game's window is near-white over an orange material colour, the pool paler than its teal,
  and the tube bluish over white.
- **Off in the game.** Objects on mat 22 glow in the viewer and are dark in the game (−6 EV).
- **The likely cause** of all three gaps above: the per-instance emissive intensity and colour
  (TEXCOORDEMISSIVE, TEXCOORDEMISSIVECOLOR, instance data @ +128). The viewer does not decode them.

### The ceiling over the stairs

A CPU replica of the viewer's DDGI sample (`gi-probe.js`) was run at the ceiling point (−61.10, 69.43,
4.10) with n = −Z.

- It samples volume 3 (1 m spacing), with probe layers at z 3.2 and 4.2–4.39.
- All 8 probes are active, and their relocation offsets are small.
- The probes above the slab get Chebyshev weights of 0–0.14 and no share.
- 96 % of the weight is on two probes 0.9 m below the ceiling, whose stored E(−Z) is 5.7e-4 / 6.9e-4.
- With the volume's own normalBias / viewBias (0.1 / 0.1) instead of the viewer's bias: 6.22e-4 against
  6.28e-4 (−0.01 EV).

So the sampling, probe states, relocation, bias and visibility are not the cause. The bake's irradiance
under that ceiling is 4× what the game frame implies. The game's per-frame probe update or SSAO may carry
the difference. No data says by how much, so nothing changed.

## Registered frame: region table

These are unit 62's regions and method, in log2(game / viewer) of exposed values. Files:
`%TEMP%\r6-e2e\65\reg-*.json`.

| Region             | Base        | Clustered lamps | Shipped (lamps + K) | Scene-referred switch |
| ------------------ | ----------- | --------------- | ------------------- | --------------------- |
| window             | 3.56        | 3.56            | 3.73                | 0.69                  |
| wallL              | 1.12        | 1.12            | 1.12                | 1.01                  |
| brickMid           | 1.34        | 1.34            | 1.34                | 1.34                  |
| stairWall          | 2.71        | 2.49            | 2.49                | 2.49                  |
| ceilR              | −2.10       | −2.10           | −2.10               | −2.10                 |
| tube               | −1.42       | −1.42           | −1.05               | −1.05                 |
| floorFront         | 1.05        | 1.05            | 1.05                | 1.05                  |
| floorRight         | 0.39        | 0.39            | 0.39                | 0.39                  |
| frame              | 0.27        | 0.27            | 0.27                | 0.19                  |
| geometry mean / sd | 0.75 / 1.45 | 0.71 / 1.41     | 0.71 / 1.41         | 0.70 / 1.40           |

- **Lamps.** The stair wall closes 0.22 EV. Its bulbs now hold 22 % of its HDR (spec 65:
  `stairWallLampShare` 0.224).
- **Emissive.** The tube closes 0.37 EV. The window region is 0.17 EV further off: K lowers its
  compensated intensity from 2.0 to 0.75. The switch would close it to +0.69.
- **Unchanged.** The walls, floors and the ceiling are GI and do not move.
- **Spread.** The regions' mean / spread goes from 0.75 / 1.45 to 0.71 / 1.41 EV.

## Before / after: interiors and exteriors

Display mean L is sRGB-linear luminance over the whole canvas. Base is `phase4-lamps`, built from
`git archive` in `%TEMP%\r6-e2e\65\base` with its own copy of the cache. The branch is the shipped
settings. Runs are spec 62's batch mode with unit 62's reference files (`%TEMP%\r6-e2e\65\refs\`).

| Frame               | Base   | Branch | Δ EV   | Lamps drawn / in view | Game (unit 60) |
| ------------------- | ------ | ------ | ------ | --------------------- | -------------- |
| Outback art         | 0.1871 | 0.1871 | −0.000 | 16 → 227 / 227        | 0.175          |
| Outback fpv-32      | 0.0307 | 0.0307 | +0.000 | 16 → 81 / 81          |                |
| Outback fpv-72      | 0.0308 | 0.0308 | +0.002 | 16 → 39 / 39          |                |
| Outback fpv-132     | 0.0260 | 0.0242 | −0.109 | 16 → 18 / 18          |                |
| Outback follow3p-12 | 0.0291 | 0.0291 | +0.003 | 16 → 174 / 174        |                |
| Outback follow3p-52 | 0.0162 | 0.0162 | +0.006 | 16 → 82 / 82          |                |
| Villa art           | 0.0488 | 0.0488 | +0.000 | 16 → 256 / 568        | 0.063          |
| Villa fpv-20        | 0.0137 | 0.0135 | −0.015 | 16 → 256 / 563        |                |
| Villa fpv-60        | 0.0118 | 0.0121 | +0.038 | 16 → 256 / 309        |                |
| Villa fpv-100       | 0.0190 | 0.0190 | −0.004 | 16 → 256 / 331        |                |
| Villa follow3p-40   | 0.0144 | 0.0144 | +0.002 | 16 → 199 / 199        |                |
| Villa follow3p-80   | 0.0169 | 0.0167 | −0.014 | 16 → 249 / 249        |                |
| Calypso hub         | 0.0574 | 0.0604 | +0.072 | 16 → 256 / 449        | 0.060          |
| Calypso art         | 0.0411 | 0.0319 | −0.365 | 16 → 256 / 465        | 0.054          |

- **Lamps.** Drawing every lamp in view moves the interiors by −0.015 to +0.04 EV. At these poses the old 16
  were already the ones that mattered. The garage is the exception, where the dropped bulbs were in view.
- **Outback fpv-132 (−0.11 EV).** Low-strength emitters (strength 0.047: 2.0 → 0.75) dim. The vending
  machine stays readable (`crop-ob-fpv132.png`: base | branch | the scene-referred switch, which saturates
  it).
- **Exposure RMS.** Unit 60's three fitting frames sit at Outback art +0.14, Calypso hub −0.13 and Villa art
  −0.02 EV, an RMS of 0.11. Outback and Villa do not move here and the hub moves +0.07 EV towards the game,
  so the RMS goes to about 0.09 EV.
- **Calypso art (−0.37 EV in frame mean).** This is not a fitting frame, and the map art is a pre-rendered
  overview, not an in-engine frame. The drop comes from compensated emitters with strength below 0.375,
  which K dims.
  - 36 % of it is three cells over the large roof panels. These are white in the viewer and dark in the
    map art at the same place (the art is rotated 180°).
  - Most of the rest is the backdrop street at the bottom of the canvas, which the art does not frame the
    same way.

  So the frame mean moves away from the art's 0.054 while the region that changed moves towards it. No
  registered Calypso art comparison exists to settle it (spec 47's art registration needs a Calypso round).
- **Scene-referred switch.** On the same frames it saturates emitters: the Calypso pool and a screen, with
  the hub at +0.59 EV (0.057 → 0.086), and Outback fpv-132's vending machine at +0.85 EV. Hence off.

## Frame cost

Spec 46 (`engine.profile` over real rAF frames, plus `engine.bench`) ran on the Clubhouse round at the
replay views (30.04 / 60 / 90 s × fpv / follow3p / overhead) and on the synthetic stress scene. Runs were
interleaved: base, branch, base, branch (`%TEMP%\r6-e2e\46\u65-{base,mine}{1,2}-{real,stress}.json`).
Values are the mean of the two runs per side.

| View                      | Draws base / branch | GPU p50 ms  | Scene GPU ms  | Lighting CPU ms | Bench ms / frame | Runs  |
| ------------------------- | ------------------- | ----------- | ------------- | --------------- | ---------------- | ----- |
| Clubhouse t30.04-fpv      | 1815 / 1817         | 45.9 / 41.4 | 24.63 / 21.00 | 0.38 / 1.35     | 66.0 / 27.1      | 2 + 2 |
| Clubhouse t30.04-follow3p | 1936 / 1936         | 44.5 / 36.7 | 26.46 / 18.27 | 0.28 / 1.15     | 31.4 / 30.3      | 2 + 2 |
| Clubhouse t30.04-overhead | 3136 / 3138         | 30.7 / 21.7 | 29.48 / 21.27 | 0.31 / 0.65     | 41.9 / 29.2      | 2 + 2 |
| Clubhouse t60-fpv         | 1730 / 1731         | 61.9 / 44.0 | 29.43 / 19.91 | 0.40 / 1.47     | 42.1 / 29.3      | 2 + 2 |
| Clubhouse t60-follow3p    | 1918 / 1919         | 76.1 / 45.5 | 47.95 / 18.90 | 0.77 / 1.35     | 42.7 / 33.8      | 2 + 2 |
| Clubhouse t60-overhead    | 3464 / 3465         | 36.6 / 26.5 | 38.92 / 25.73 | 0.37 / 0.68     | 45.6 / 34.6      | 2 + 2 |
| Clubhouse t90-fpv         | 1777 / 1777         | 63.7 / 42.3 | 29.82 / 20.55 | 0.35 / 1.37     | 42.4 / 31.1      | 2 + 2 |
| Clubhouse t90-follow3p    | 1876 / 1876         | 55.4 / 48.3 | 24.32 / 20.16 | 0.22 / 1.29     | 44.1 / 35.7      | 2 + 2 |
| Clubhouse t90-overhead    | 3466 / 3470         | 39.3 / 25.5 | 39.47 / 24.98 | 0.42 / 0.64     | 46.9 / 31.5      | 2 + 2 |
| stress aerialOrbit        | 1219 / 1221         | 16.0 / 10.8 | 16.07 / 10.14 | 0.04 / 0.03     | 45.0 / 13.3      | 2 + 2 |
| stress street             | 1272 / 1272         | 42.0 / 10.3 | 32.36 / 12.29 | 0.08 / 0.03     | 18.4 / 14.7      | 2 + 2 |
| stress inside             | 880 / 879           | 10.5 / 7.8  | 10.03 / 7.53  | 0.01 / 0.01     | 12.3 / 9.5       | 2 + 2 |

- **Draws.** Unchanged (±4).
- **CPU.** The lighting update (pool, binning, upload) costs 0.3–1.1 ms more on the branch: 0.65–1.47 ms
  against 0.2–0.8 ms.
- **GPU.** GPU and frame times are lower on the branch in every view of both pairs, including the stress
  scene. The fragment loop now walks about 5–6 lights per used cell instead of up to 16 per fragment.
  Other units load this machine (±40 % swings), so this reads as "not worse", not as a measured speedup.
- **Spec 65, at the registered garage pose, 120 frames.**

  | Lamps  | GPU      | CPU      | Interval |
  | ------ | -------- | -------- | -------- |
  | 62 on  | 15.94 ms | 21.88 ms | 22.60 ms |
  | 62 off | 15.67 ms | 21.26 ms | 22.13 ms |

  The same 883 draws in both. Binning takes 0.5 ms for 62 lights in 2,510 used cells.
- **Lights drawn per frame** (Before / after table): 18–227 on Outback, 199–256 on Villa and the Calypso
  frames (the old pool drew 16). The Calypso hub has 449 in view, so 193 lights miss the 256 frame cap and
  682 (light, cell) pairs miss the per-cell cap of 16.

## E2E evidence

All runs use the copied cache `%TEMP%\r6-e2e\65\assets` (base: `assets-base`) and `--retries=0`. Paths are
under `%TEMP%\r6-e2e\65\`.

I looked at every sheet and crop listed here. The other renders were read as numbers.

- **Spec 65** passed in 2.0 min (Clubhouse R01). Output in `e2e65\`:
  - `ch-{cur,emis0,lamps0,scene,scene0}.png` and their `.hdr.json`;
  - `pool.json` (62 candidates, scores, picked);
  - `evidence.json`: gain [1, 1] and scene 157.66; window share 0.117 / 0.954 (scene); stair-wall lamp share
    0.224; clusters 62 lights, 2,510 cells, mean 6.18, 1 dropped pair; the profile.
- **Spec 62 batches** (base and branch; the same command files as unit 62, with variants reduced to the
  shipped look) all passed:
  - Outback R02: `ob-base`, `ob-mine` (first build, with the scene-referred term on), `ob-mine2` (final);
  - Villa R01 with the Calypso hub and art: `villa-base`, `villa-mine`, `villa-mine2`;
  - `calhub` (Calypso hub at 640 × 360 with `emissive: 0` and `lamps: 0`, used for the pool fit);
  - the Clubhouse workbench runs: `wb1` (base, "before"), `wb2` / `wb3` (clusters), `wb4` / `wb5` (emissive).
- **Sheets I read:**
  - `crop-emis.png`: game | first emissive build | base, at the garage window and tube;
  - `sheet-calhub.png` (base / scene-referred) and `sheet-calhub-game.png` (game f05 / scene-referred): the
    pool;
  - `crop-ob-fpv132.png`: base | shipped | scene-referred, the vending machine;
  - `sheet-calart.png`: map art, base, shipped;
  - `sheet-e2e4753.png`: spec 47 t60 fpv / follow3p (the party room) and spec 53 fpv-72;
  - `crop-stair.png` and `sheet-wb2.png`: the stair wall before and after the clusters.
- **Spec 47** passed in 2.3 min: Outback R02, 18 shots (follow3p / fpv / overhead × 30.04 / 60 / 90 s ×
  data / legacy) in `e2e47`, no shader errors.
- **Spec 53** passed in 1.4 min: Outback R02 with refs `refs\s53.json` (Outback art, fpv-72) in
  `e2e53`, no shader errors.
- **Spec 57.** There is no `e2e/57-*` spec in the tree.
- **Spec 46 (frame cost)**, base / branch interleaved twice on Clubhouse R01. All four runs passed (2 passed,
  1 skipped each): `fc-{base,mine}{1,2}.log`, data in `%TEMP%\r6-e2e\46\u65-*`.
- **Spec 24 (stress)**, base / branch interleaved twice:
  - base run 1 failed the 60-fps gate in `aerialOrbit` (54.4 fps);
  - branch run 1 and base run 2 passed;
  - branch run 2 failed it in `street` (49.2 fps), with `inside` at 18.2 fps against 89.5 fps in branch
    run 1.

  That is the known load swing of this machine, one failure per side. Draws and triangles match between the
  sides in all three stress views (`s24-{base,mine}{1,2}.json`).

  The small mock scene draws 80 calls (173,630 tris) on the branch against 78 (173,626) on base, in every
  run. Its map, cull and material stats are identical, and the fixture's emissive sign has no strength
  field. The 2 extra draws are not explained. The real and stress views do not show them (±4, mixed sign).
- **Spec 27 (tactical)** passed in all four runs (`s27-*.log`).
- **Gates:**
  - `bun run typecheck`;
  - `bun run lint` (3 pre-existing warnings, in `data/index.ts` / `Viewport3D.tsx`);
  - `R6_WORKER=1 bun run test`;
  - `bun run check-owned 65 --base phase4-lamps`.

## Contract changes (additive)

- `packages/shared/src/contracts/mapscene.ts`, `MapMaterial`:
  - `emissiveStrength?: number`: the strength as stored (A0 − 49, uncapped);
  - `emissiveScene?: number`: the A0 − 53 weight (0…1).
- `LightingStats.emissiveGain` (renderer-internal stats).
- `LightingTune.emissive` and `emissiveScene` (`engine.tune`; research).
- Cache versions: `MAP_MATERIAL_VERSION` 4 and `MAPSCENE_BUILD_VERSION` 7, so every map's scene rebuilds
  once. Shader version `r6map-8`.

## Integration needs

- **Unit 63 (fx-light-occlusion)** shares `lightingPool.ts` and `lightingShader.ts`.
  - The per-light uniform arrays (`r6LightPos`, `r6LightColor`, `r6LightDir`, `r6LightMin`, `r6LightMax`)
    are gone.
  - Light data now lives in the `r6LightTex` cluster texture (`CLUSTER_LAYOUT`): 5 texels per light from
    `lightBase`, and the shader loop is `CLUSTER_LOOP`. An occlusion term per light belongs in that loop,
    or as a sixth record texel; widen `LIGHT_TEXELS` then.
  - `giFunctions()` takes an optional 4th argument (the volume-table fetch). Existing calls keep the old
    behaviour.
  - The shader cache key is `r6lit-3`.
- **Re-extraction.** None is needed. The scene rebuild reads the material headers again.

## Known gaps

- **Per-instance emissive.** The emissive intensity and colour of each instance (instance data @ +128,
  TEXCOORDEMISSIVE, TEXCOORDEMISSIVECOLOR) are not decoded. They explain:
  - the ±1.2 EV spread of K;
  - the white game window over an orange material and the pale pool over teal;
  - mat-22 objects that are off in the game;
  - probably which w = 1 materials the game shows scene-referred.

  Until they are decoded, the window card stays +3.73 EV dark and the scene-referred path stays a research
  switch.
- **The ceiling over the stairs** (−2.1 EV) and the GI-lit walls (+1.0 to +1.3 EV) are the bake's
  distribution. They are not fixed.
- **Light lists.** The game builds its lists outside the bank. The viewer's cap per cell (16 on high) can
  drop lights in crowded cells:
  - the garage: 1 (light, cell) pair;
  - the Calypso hub: 682 pairs.

  Beyond 256 lights in view, the weakest are not drawn (Calypso hub: 449 candidates).
- **Outback vending machines and other w = 1 emitters.** With the switch on, these saturate in min-EV
  interiors. No game frame of them exists to check either mode.
