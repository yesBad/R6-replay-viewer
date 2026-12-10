| 0.71 / 1.41 || 0.27 || 0.39 || 1.05 || −1.05 || −2.10 || 2.49 || 1.34 || 1.12 || 3.73 |# Map lighting in the forges (units 38, 47, 53, 57, 60, 62, 65)

What Siege X stores for map lighting, where it is, and how the viewer uses it. Findings come from the
real install (corpus maps: Outback, Villa, Clubhouse, Border, Oregon, Chalet, Kafe) and are checked by
`packages/forge/src/lighting/lighting.real.test.ts` (`R6_REAL=1`). Parsers:
`packages/forge/src/lighting/{lights,gi,sky,environment,extract}.ts`. Renderer: `apps/desktop/src/renderer/src/features/engine/lighting*.ts`
and `engine/post/`.

Summary:

| Data                                             | Status                                                                                 |
| ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Local lights (point, spot)                       | **decoded**: position, direction, colour, lumens, range, cone, source radius, clip box |
| Baked GI (DDGI probe volumes, blob `0xDA9D16FF`) | **decoded**: irradiance, visibility (distance), probe offsets / states, grid placement |
| Sun, sky ambient, haze colour                    | **decoded** (unit 47): sky-settings resource `0xC0B4A68F` named by the GI manager      |
| Tone curve, colour-grading LUT                   | **decoded** (unit 47): post-settings resource `0x06D0D040` (Hable curve, 16³ LUT)      |
| Sky panorama                                     | **decoded** (unit 53): the sky dome's BC6H texture, rotation and intensity             |
| Exposure / adaptation                            | **decoded** (unit 57) from the engine's shaders: compensation, EV range, times, key    |
| SDR display chain (tone curve, LUT encoding)     | **decoded** (unit 57): a fixed curve, not the map's Hable curve                        |
| Fog density                                      | raw floats kept; meaning not decoded                                                   |
| Material blend code                              | **found** (unit 53): material header byte 33; 4 and 10 are alpha-blended cards         |
| Reflection probes                                | **not found**; reflections come from the GI inside volumes and a sky env map outside   |

## Frames and conventions

All positions are in the replay frame (metres, Z up), the frame the world placements already use.
Entities (`0x3ADFCF6C`) carry a column-major 4×4 matrix at payload+4 (three.js element order:
`m[0..2]` local X, `m[4..6]` local Y, `m[8..10]` local Z, `m[12..14]` translation).

Inline components inside an entity payload start with a marker
`u16 seq, u16 0xFBF8, u32 0, u32 classId`; the component data starts at marker + 10.

## Local lights

Entities with the light component **`0x0D6DBCA9`**. Offsets are relative to the component data start:

| Offset          | Type | Meaning                                                                                                                   |
| --------------- | ---- | ------------------------------------------------------------------------------------------------------------------------- |
| +89             | u8   | type: 3 = point, 2 = spot                                                                                                 |
| +93             | u8   | mode 0..2 — `raw.mode`; mode-2 lamps are in the GI bake (unit 47), modes 0 / 1 are not                                    |
| +97, +101, +105 | f32  | colour, linear RGB (max component ≈ 1; warm whites dominate); scales the power as is (unit 47)                            |
| +109            | f32  | 0 / 1 flag (unknown) — `raw.flag`                                                                                         |
| +113            | f32  | **luminous power, lumens**: 120 / 240 / 450 / 800 / 1600 / 3000 bulb ratings; 4π·2ⁿ values for lights authored in candela |
| +123            | f32  | 25..354, a distance (fade / draw distance?) — `raw.fade`                                                                  |
| +256            | f32  | source (emitter) radius, m                                                                                                |
| +260            | f32  | attenuation range, m (median 5 m)                                                                                         |
| +264, +268      | f32  | spot inner / outer half-angles, rad                                                                                       |

- A spot points along the entity's local **+Y** (`m[4..6]`).
- The **last AABB component `0x6B2336E6`** after the light component is an artist **clip box**
  (entity-local; transformed to a world AABB). It bounds the room the light belongs to and stops light
  leaking through walls. Almost every realtime light has one (Outback 227/227, Villa 571/572).
- Lights above **20,000 lm** (typically 137,325 lm, about 70–90 per map) are room fills, marked
  `bakeOnly`: mode 1, flag 1, the default direction (0, 1, 0), cone half-angles 1 / 0.5, range 5 m, and a
  clip box that is the room (Clubhouse also has 603,149 / 71,153 / 25,736 lm ones). Their light is **not**
  in the bake (unit 47 finds no peak for them), and the realtime pool skips them. Unit 62 lights them into
  the relit probes (§ Room fills and the probe update's light loop).

| Map       | Realtime lights | Point / spot | Bake-only | GI volumes | Spacings (m) | Probes (active)   | GI data |
| --------- | --------------- | ------------ | --------- | ---------- | ------------ | ----------------- | ------- |
| Outback   | 227             | 208 / 19     | 69        | 10         | 1, 4         | 54,924 (48,289)   | 60 MB   |
| Villa     | 572             | 38 / 534     | 87        | 9          | 1, 4         | 103,772 (86,080)  | 114 MB  |
| Clubhouse | 484             | 68 / 416     | 80        | 13         | 0.35, 1, 4   | 61,614 (51,194)   | 68 MB   |
| Border    | 474             | 135 / 339    | 83        | 17         | 1, 4         | 65,066 (58,201)   | 71 MB   |
| Oregon    | 301             | 212 / 89     | 72        | 8          | 1, 4         | 38,462 (31,786)   | 42 MB   |
| Chalet    | 423             | 24 / 399     | 66        | 21         | 1, 4         | 131,302 (117,801) | 144 MB  |
| Kafe      | 540             | 149 / 391    | 63        | 8          | 1, 4         | 52,802 (45,809)   | 58 MB   |

Extraction takes 0.3–0.8 s per map (lights + GI + sky estimate), plus 1–2 s for the CPU probe summaries.

**Lamps are mostly not in the GI** (unit 38): interior probe irradiance is about 400× (8.6 stops)
below the open sky, even in rooms full of lamps. The game lights rooms with the realtime lights, so the
renderer draws the lamps directly.

**Lamps in the GI (unit 47).** Unit 38 found no irradiance peak at lamp positions; a controlled
measurement finds a small, consistent one for the **mode-2** lamps (`raw.mode` 2, about half of the
realtime lights) and none for modes 0 / 1 or the bake-only fills. Method (`docs/units/47-lighting-match.md`):
for every active fine-volume probe 0.75–3 m from a lamp, inside its clip box and spot cone, whose own
distance texel towards the lamp says it can see it, take E(towards the lamp) − E(away) over the lamp's
Φ·lum(colour)/(4π d²). Control: the same lamps moved by 3–4 m.

| Map        | Probes | Median k (GI units per lux) | Control (moved 3 m / 4 m) |
| ---------- | ------ | --------------------------- | ------------------------- |
| Outback    | 3,952  | 1.02e-4                     | −0.21e-4 / −0.01e-4       |
| Clubhouse  | 1,660  | 0.95e-4                     | −0.02e-4 / 0.30e-4        |
| Villa      | 1,785  | 1.01e-4                     | 0.20e-4 / 0.09e-4         |
| Bank       | 1,253  | 1.47e-4                     | 0.10e-4 / 0.12e-4         |
| Nighthaven | 6,133  | 0.56e-4                     | 0.00e-4 / 0.01e-4         |

- The same constant on every map: the engine converts lumens to GI units with one factor, about
  **1.0e-4 GI units per lux** (±40 %). The renderer uses it for every map (`LAMP_GI_PER_LUX`).
- With colours normalised to unit luminance instead (unit 38) the medians spread more (0.42–1.02e-4),
  and colours such as (0.119, 0.017, 0.028) at 1,019 lm or (0.11, 0.07, 0.06) at 1,042 lm only make
  sense if the engine multiplies the stored colour by the power as is. A saturated lamp therefore emits
  Φ·lum(colour): a 1,600 lm (0.006, 0.133, 1.0) blue lamp emits 270 lm, not 1,600 lm of blue.
- The bake signal falls off more slowly than 1/d² for bright lamps (k rises from 0.75–1.5 m to 1.5–3 m),
  so part of it is bounce light; the constant may be high by that share.

### Lamp selection: the game's clustered lists (unit 65)

The game's forward and deferred light loops (about 600 shaders of unit 57's DX12 bank) read clustered
lists:

- **Cell.** Each pixel maps to a screen tile and a logarithmic depth slice, packed into one cell index.
- **Cell header.** A 12-bit light count and a 20-bit offset into an index list, so up to 4,095 lights per
  cell.
- **Light record.** 80 bytes, each with up to three OBB clip volumes. Flag bits:
  - bit 3: clip test;
  - bit 25: intensity × 1 / exposure (the exposure-compensated lights);
  - bit 26: the area-light path.

No shader caps the number of lights per frame. The lists are built on the CPU or in a compute pass not
found in the bank. So whichever pass builds them, every light whose influence reaches a visible cell
is lit: **the game lights every lamp in view**.

The viewer's old pool kept the nearest / strongest 16. At unit 62's registered Clubhouse pose there are 62 frustum
candidates. The two stair-wall bulbs (spots 407193719254, 240 lm, and 407193719260, 201 lm) ranked 35th
and 36th by the pool's score. **The 16-light cap dropped them.** They are not range-, clip- or
cone-culled: both point up (0, 0, 1) with a 1 rad outer cone and are clipped to z ≥ 3.32, the stair wall's
upper part.

The viewer now draws every candidate through clustered lists (§ How the viewer renders it, Lamps). On
that frame:

- the stair wall's lamp share of the HDR goes from 0.1 % to 20–23 %;
- the region moves from +2.71 to +2.48 EV.

The rest of the gap is the GI (§ Unit 65 on the registered frame).

## Baked GI: DDGI probe volumes (blob `0xDA9D16FF`)

The layout is NVIDIA RTXGI's DDGI (irradiance + visibility probes on a regular grid).

**Manager → volumes.** A GI manager entity lists `u32 0x45D40DE0, u64 volumeEntity, u64 blob` for each
volume.

**Volume entity.** It has the volume component **`0xF385E96C`**. Inside it, the tag **`0xC624543E`** is
followed (+6) by the probe spacing (3 × f32). Bake parameters follow, relative to the tag:

| Offset from tag | Parameter (RTXGI meaning, best guess)                | Typical value                        |
| --------------- | ---------------------------------------------------- | ------------------------------------ |
| +27             | max ray distance (m; unit 70)                        | 20 … 50 (1 m), 100 (4 m), 5 (0.35 m) |
| +31             | normal bias (m)                                      | 0.025 … 0.16                         |
| +35             | view bias (m)                                        | 0.025 … 0.1                          |
| +39             | f32, 1 on all 81 volumes of six maps (unit 70)       | 1                                    |
| +44             | hysteresis                                           | 0.9                                  |
| +48 / +52       | f32, constant on every volume read (unit 70)         | 0.25 / 0.1                           |
| +56             | distance exponent                                    | 50                                   |
| +60             | irradiance gamma                                     | 5                                    |
| +68             | u32 0 … 18 with repeats (likely a priority; unit 70) | 0 on the 4 m exterior volumes        |
| +85 … +93       | f32 × 3, likely the blend fade distances (unit 70)   | 1 (1 m), 10 (4 m), 1.5 once          |
| +97 … +105      | f32 × 3, likely blend offsets (unit 70)              | 0; 0.1 or 0.8 on a few               |

Unit 70 read these on all volumes of Clubhouse, Kanal, Fortress, Villa, Outback and Calypso. The game's
GI resolve applies the two biases (§ Unit 70), and since unit 70 the viewer does too.

The entity's AABB (`0x6B2336E6`) is the grid extent in the entity's local frame:

- grid centre = M · AABB centre;
- probe (i, j, k) = centre + R · ((ijk − (n−1)/2 + offset) · spacing);
- the counts come from the blob.

Placement check: the floor heights seen by the coarse exterior volume and by the fine interior volumes
agree for 152 of 161 floor pairs (within 0.3 m).

**Blob** (in `*_bnk_gidata.forge`):

```
u32 kind (0xDA9D16FF), u32 s1, A[s1], u32 s2, B[s2], u32 s3, C[s3], trailer[48]
trailer: 6, 0xFFFFFFFF, 7, 2, 3, x, y, f32 nx, f32 ny, f32 nz, u32 8, u32 16
```

- **A — irradiance atlas**: BC6H UF16 blocks, 8×8 texels per probe including the 1-texel border (6×6
  interior). Each texel holds `stored = E^(1/gamma)`. Decode (RTXGI `DDGIGetVolumeIrradiance`): blend
  `pow(stored, gamma/2)`, square, then × 2π. **E = 2π · stored^gamma** per texel.
- **B — distance atlas**: RG16F, 16×16 per probe including the border. It stores half the mean ray
  distance and half the mean squared distance. ×2 gives metres and m² for Chebyshev visibility.
- **C — probe data**: RGBA16F per probe: xyz = relocation offset in spacing units, w = state
  (0 = active).
- **Atlas layout**: `layers ≥ nz` planes of nx × ny tiles; a single-plane volume stores 2, and only the
  first nz are probes. Tile (i, j, k) is at column i, row k·ny + j.
- **Octahedral mapping**: standard (+Z at the tile centre, −Z in the corners), u → x, v → y, row 0
  first.
- RGB order and axes were checked against the sky: up-facing texels of exterior probes are blue,
  down-facing ones take the ground colour.

Units are the bake's own linear units: open-sky irradiance looking up is about 0.03–0.08 (Outback
0.052). The values are relative; there is no absolute photometric scale.

### Probe rays and the missing sun (unit 60)

- **Ray length.** The distance atlas caps every texel at one value per volume: 2.598 m for the 1 m volumes
  and 10.39 m for the 4 m ones on every corpus map checked, i.e. 1.5 · √3 · spacing (RTXGI's
  `probeMaxRayDistance`). 30–80 % of a volume's texels sit at the cap; they are misses (sky).
- **Border texels.** The 1-texel octahedral border follows RTXGI's copy rule exactly (rows mirrored in x,
  columns in y, corners from the opposite corner), checked texel for texel on Outback.
- **The bake holds no sunlight.** On Outback (sun 50° up, π · lum(colour) = 0.443 in GI units against an
  open-sky E_up of 0.051, so the sun is 6.6× the sky on level ground), the low probes over open ground
  that the sun reaches (380) and those in shadow (3,749) have the same downward irradiance: medians
  0.0151 and 0.0171. Under the sun it would be about ρ · 0.34 ≈ 0.05 (red dirt, ρ ≈ 0.14), 3–4× the bake.
  The baker shaded its hits with the sky and the lamps (mode-2 lamps are in the probes, § Local lights)
  but not the sun.
- **The game's probe update** (`DDGIProbeUpdateCS`, s00281 in the DX12 bank) shades every probe ray: a
  miss takes the sky panorama; a hit takes `diffuse · N·L · sun colour` behind a shadow ray (no 1/π:
  the sun's irradiance is π · colour, the convention the viewer already used), plus the emissive, plus
  `min(albedo, 0.9)/π ·` the probes' own irradiance at the hit (further bounces, accumulated over frames).
  Whether a match runs it each frame is not known. The bake lacks the sun, so something must add it, and
  this shader is the one that would.

### Room fills and the probe update's light loop (unit 62)

- **The light loop.** `DDGIProbeUpdateCS` (s00281) shades a probe-ray hit with the clustered lights as
  well as the sun and the emissive. Two per-light flag bits change a light there:
  - bit 26 picks one of two evaluation paths. A clear bit is the other path, not a skip.
  - bit 25 multiplies the light's colour by `AutoExposureAnalysis[20]`, the inverse of the current
    exposure. Such a light adds a fixed exposed level, whatever the eye adaptation.

  The CPU sets the bits per light. The map data does not say which lights carry them.
- **The room fills are the candidate.** The bake-only lights (§ Local lights) are not in the bake, but a
  probe update that runs in the match would shade its rays with them. The viewer models one fill as the
  enclosure's direct irradiance Φ · colour / A (A = the clip box's surface area) × `LAMP_GI_PER_LUX`,
  compensated by the exposure at the map's minimum EV (× 2^s / E_min, game units → GI units). It is
  added to every probe-ray hit inside the box in the relight's Pass A (`lightingBounce.ts` `roomFills`),
  so it reaches only surfaces within a probe's ray length (2.6 m in the 1 m volumes).
- **Size.** The Clubhouse garage fill (603,149 lm, box 12.0 × 15.6 × 9.5 m) gives 0.067 GI units
  uncompensated, about the open sky's irradiance (0.05), and 4.3e-4 compensated (Clubhouse's E_min =
  401.9 GI units). Uncompensated, the registered garage meters EV 3.0 instead of 0.05, off the minimum
  EV the game frame sits at, and its regions spread from 1.43 to 1.75 EV (SD of log2 game / viewer).
  The viewer therefore takes the fills as compensated.
- **What the registered frame says** (`docs/units/62-interior-match.md`):
  - The compensated fills close 0.04 EV of the garage walls' 1.2 EV gap.
  - They leave the regions' spread at 1.45 EV (1.43 without).
  - By the shader they are a real missing term, but a small one. No gain is fitted.

### Interiors against a registered game frame (unit 62)

> The game frames of units 62–70 were decoded as limited range. § Contrast has the full-range values.

One hub-video frame is registered to a viewer pose: the Clubhouse garage of `y10s2_hub_core_playgo.webm`
at 5.0 s (12.9 px RMS tile residual at 2560 × 1440). Exposed values come from the inverse of the game's
SDR chain on both displays. In log2(game / viewer):

- **The exposure is not the gap.** Both frames sit at Clubhouse's minimum EV:
  - the viewer meters EV 0.05 against the minimum of 1;
  - the game's exposed log-mean, −5.06, is 0.95 EV under the in-range key level of −4.1.

  The whole-frame exposed log-means differ by 0.32 EV.
- **GI.** The GI-lit walls are +1.2 / +1.3 EV, and the ceiling above the stairs is −2.0 EV. The bake's
  frame-wide level is close, but its distribution is not (too much on that ceiling, too little on
  the walls). One GI scale cannot fit both.
- **Lamps.** The floor that the pool's lamps light (18.5 % of its HDR) is +1.1 EV, the same as the GI-only
  walls next to it. The lamp convention is not the low term. A bulb pool on the stair wall (+2.7 EV) is
  missing from the viewer.
- **Emissive.** The window card (`mat524`, forge intensity 2.0) is +3.3 EV (a lower bound, the game
  clips) and a fluorescent tube is −1.6 EV. One emissive scale cannot fit both.

### Unit 65 on the registered frame: lamps, emissive, the ceiling

The table uses unit 62's regions and method, in log2(game / viewer); files are in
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

The last column is the research switch `engine.tune({ emissiveScene: 1 })`, which is not shipped (below). The
last two columns come from spec 65 (`e2e65\ch-{cur,scene}.png`).

**Emissive.** Material header and shaders: docs/research/map3d.md § 9.7.

- **The term.** The game's emissive is (M.x / exposure + M.y) × instance terms × colour (unit 66 corrected the
  shader and the record; § Unit 66):
  - M.x is exposure-compensated: a fixed exposed value;
  - M.y is scene-referred: in game HDR units, × the exposure.

  A material carries a strength s and a 0 / 1 weight w (A0 − 53). The viewer takes M.x = K · s, plus the
  research switch above, which moves w = 1 materials to M.y.
- **The fit.** The method is `emis-clip.js` in the unit's scratchpad:
  - render with the emissive part scaled by m;
  - put it through the game's display chain;
  - find the m where the region's per-channel clipped area or mean display matches the game frame.

  Emitters were measured on two registered frames: the Clubhouse garage (unit 62) and the Calypso hub
  (unit 53's f05 pose). Each row gives log2 of K / K₀, with K₀ = 1024 / 24, as the term that fits it:

  | Emitter                      | w   | Fits as        | log2(K / K₀)                                                               |
  | ---------------------------- | --- | -------------- | -------------------------------------------------------------------------- |
  | garage tube (mat 110)        | 0   | compensated    | −2.55 (red mean display; never clipping in the game bounds it at ≤ −1.13)  |
  | garage sconce (mats 82 / 56) | 0   | compensated    | −0.25 (red clipped area)                                                   |
  | Calypso pool (mat 711 / 712) | 1   | compensated    | −1.42 ± 0.3 (luminance mean display over 1 / 3 / 6 px dilation; unclipped) |
  | garage window card `mat524`  | 1   | scene-referred | −1.32 ± 0.09 (red clipped area); compensated it would need about +6        |

  Shipped: one compensated K = K₀ · 2^−1.41 ≈ 16.1, the mean of the three compensated emitters. The error is
  ±1.2 EV, their spread.
- **The weight does not select the mode.**
  - The window and the pool both have w = 1. They also share the shader-flag byte that tells them apart from
    the w = 0 tube.
  - Scene-referred, the pool needs log2 m = −6.7. It would show 6.7 EV too bright and saturated, and the
    Calypso hub frame's mean would rise 0.59 EV (0.057 → 0.086, game 0.060).
  - So the shipped viewer keeps every map emissive compensated. The window card stays the outlier: its
    region is +3.73 EV (base 3.56; the game clips there), against +0.69 with the switch.
- **Colour.** Both w = 1 emitters are whiter in the game than their material colours:
  - the window: red and green clip about equally and blue does not, against an orange (1, 0.26, 0.015);
  - the pool: red fits 2.7 EV above green and blue.

  The tube is bluish in the game and white in the viewer.
- **The likely cause.** The per-instance terms are not decoded: instance data at +128, TEXCOORDEMISSIVE and
  TEXCOORDEMISSIVECOLOR. These multiply both terms and carry a colour. Objects on mat 22 (yellow, s 1.5)
  glow in the viewer and are dark in the game (−6 EV), so the instance terms also switch emitters off.
  Unit 66 corrected this: TEXCOORDEMISSIVE* are particle inputs, and the map-mesh instance terms are runtime
  state, not map data. The selector is w × A0 − 45 (§ Unit 66).

**Ceiling over the stairs (−2.1 EV, viewer too bright).** A CPU replica of the viewer's DDGI sample
(`gi-probe.js`) was run at the ceiling point (−61.10, 69.43, 4.10) with n = −Z.

- It samples volume 3, at 1 m spacing. Its probe layers sit at z 3.2 and 4.2–4.39.
- All 8 probes are active, and their relocation offsets are small.
- The probes above the slab get Chebyshev weights of 0–0.14 and no share.
- 96 % of the weight falls on two probes 0.9 m below the ceiling. Their stored E(−Z) is 5.7e-4 and 6.9e-4.
- With the data's normalBias / viewBias (0.1 / 0.1) instead of the viewer's bias, the result is 6.22e-4
  against 6.28e-4 (−0.01 EV).

So sampling, probe states, relocation, bias and visibility are ruled out. The stored irradiance of the
probes under the ceiling is what is 4× high. No data says how to correct it. Candidates:

- the game's per-frame probe update (§ Room fills and the probe update's light loop), which would replace
  the bake there;
- SSAO;
- the ceiling material.

### Unit 66: the per-instance emissive terms and the scene-referred selector

Shader decode and byte layout: docs/research/map3d.md § 9.7. In short, the map-mesh emissive (G-buffer
PSMain s03401) is (M.x · AE@20 + M.y) × I / 255 × E × C.rgb × colour. Here I is the instance record +128,
E the GPU-scene record +144.w, and C the packed RGB in +160.w. TEXCOORDEMISSIVE* belong to particles.

**I, E and C are not map data.** No component of the placed entities carries them: map3d.md § 9.7 lists the
checks. They are runtime state, written by the engine, so the viewer takes them as identity. Each emitter
is drawn with its own material strength, scene strength and colour.

**The selector.** The material header has four candidate fields for which term an emitter gets: the weight
w (A0 − 53), the scene factor a (A0 − 45), b41 and a12. On the four emitters fitted on registered frames:

| Emitter                    | s           | w   | a    | b41 | a12  | Fits as        |
| -------------------------- | ----------- | --- | ---- | --- | ---- | -------------- |
| garage tube (mat 110)      | 0.750       | 0   | 0.01 | 0   | 0.01 | compensated    |
| garage sconce (mat 82)     | 1.060       | 0   | 0.02 | 0   | 0.01 | compensated    |
| Calypso pool (mat 711/712) | 1.14 / 2.77 | 1   | 0    | 1   | 37.3 | compensated    |
| garage window (`mat524`)   | 0.0468      | 1   | 0.05 | 0   | 0.01 | scene-referred |

- w alone fails: the pool has w = 1.
- a alone fails: the tube (a = 0.01) scene-referred would be ×(0.01 · 21.3 · 158) ≈ 34, +5 EV, at the
  garage's exposure. The viewer already draws it 1.26 EV too bright.
- **w · a > 0** fits all four. So do "w = 1 and b41 = 0" and "w = 1 and a12 < 1". No other w · a > 0
  emitter sits on a registered frame. The hub's one, mat 848 (a 7 px strip), is misregistered by about 20 px.
- Shipped: w · a, because a is a continuous artist value (0.05, 0.1, 0.2 …) and the only candidate that can
  scale M.y. With it, the window's fitted constant falls on a power of two of the strength reference:
  log2(C_scene / (1024 / 24)) = −1.32 + log2(1 / 0.05) = +3.00 ± 0.09. That is weak support, not proof.
  The flags b41 and a12 remain alternatives until a second scene-referred emitter is registered.

**Renderer.** The material's compensated term stays s · K, with K fitted (±1.2 EV, unit 65). Its
scene-referred term is s · w · a · C_scene × the exposure per game HDR unit (`emissiveSceneStrength`;
`engine.tune({ emissiveScene: 0 })` turns it off). 41 of 268 emissive materials on Clubhouse, Calypso and
Outback get it.

**Registered frames** (spec 62 batch, `%TEMP%\r6-e2e\66\{before,after}-ch`). The region table uses unit 62's
regions and method, log2(game / viewer) of exposed values, re-implemented in this unit's scratch scripts. It
reproduces unit 62's game-side display means exactly; unit 65's own copy read the window 0.3 EV higher.

| Region             | Before (= unit 65 shipped) | After       |
| ------------------ | -------------------------- | ----------- |
| window             | 3.42                       | 0.36        |
| wallL              | 1.12                       | 1.00        |
| brickMid           | 1.32                       | 1.32        |
| stairWall          | 2.44                       | 2.44        |
| ceilR              | −2.10                      | −2.10       |
| tube               | −1.26                      | −1.26       |
| floorFront         | 1.04                       | 1.04        |
| floorRight         | 0.29                       | 0.29        |
| frame              | 0.23                       | 0.14        |
| geometry mean / sd | 0.69 / 1.40                | 0.66 / 1.39 |

- The window's red clipped area: unit 65's method on this unit's HDR read-back (game chain, per-channel
  clipped fraction 0.136 in the game) needs +7.65 EV before and +0.25 EV after.
- Its green channel still needs +2.37 EV: the game's window is whiter than the orange material colour,
  with red and green clipping alike. The colour term C would do that, and it is not data.

Per emitter, over the before render's emissive pixels (picked material, exposed log2(game / viewer); the
game clips none of these except the window):

| Frame  | Material (uid)         | s      | w · a | Before | After |
| ------ | ---------------------- | ------ | ----- | ------ | ----- |
| garage | window 416095840409    | 0.0468 | 0.05  | +6.76  | +1.20 |
| garage | tube 22406798669       | 0.750  | 0     | −1.25  | −1.25 |
| garage | sconce 3768506460      | 1.060  | 0     | +1.51  | +1.51 |
| garage | mat 22, 412306359575   | 1.499  | 0     | −6.49  | −6.49 |
| hub    | pool 448466415907      | 2.774  | 0     | −1.06  | −1.06 |
| hub    | strips 423523736310    | 0.0937 | 0     | −2.74  | −2.90 |
| hub    | "CALYPSO" 417905836128 | 0.0234 | 0     | +1.92  | +1.92 |
| hub    | 412399509845           | 0.0937 | 0     | +0.26  | +0.26 |
| hub    | 430174125363           | 0.187  | 0     | −3.27  | −3.27 |
| hub    | 437554709345           | 0.0234 | 0     | −1.16  | −1.16 |
| hub    | mat 848, 434615746578  | 0.0117 | 0.01  | −2.19  | −5.96 |

- The compensated emitters spread from −3.3 to +1.9 EV around K. That is the per-instance runtime terms
  (and registration on thin strips), so K stays fitted.
- The pool's rim lines (part of 423523736310) are dark in the game frame: switched off at runtime.
- The mat-22 cubes are gameplay-device entities (component 0x832E0701, shared with the security cameras).
  They are untextured class-16 yellow cubes, and the game frame shows the floor where they stand. No static
  field says they are hidden.

### Unit 67: three registered interiors

Two more hub-video frames are registered (docs/units/67-reference-frames.md has the survey, poses and
errors). With unit 62's Clubhouse garage there are three interior reference frames, all in spec 67
(`67-reference-frames.spec.ts`):

| Frame              | Video, time                   | Reprojection (2560 × 1440)                                       |
| ------------------ | ----------------------------- | ---------------------------------------------------------------- |
| Clubhouse garage   | `y10s2_hub_core_playgo`, 5 s  | tile residual 12.9 px RMS (unit 62)                              |
| Kanal control room | `y10s4_hub_core_playgo`, 10 s | tile residual 9.2 px RMS (19 of 32 tiles); 9 hand points 11.8 px |
| Fortress hammam    | `y11s3_hub_core_playgo`, 10 s | tile residual 1.3 px RMS (26 of 32 tiles); 9 hand points 10.6 px |

The hub cameras stand behind geometry the hub scenes remove (Kanal: a wall 1.5 m ahead; Fortress: a column
and a pool wall), so the poses come with a near plane (`lighting.near` 2 m and 4.2 m).

**The selector gets no new evidence.** Every emitter on the new frames has w = 0, which all three candidate
rules draw compensated. The nearest w = 1 instances stand behind the hub cameras (Kanal 360728361524,
w 1 / a 0, 3.3 m; Fortress' vending machine 424915031929, w 1 / a 0.15, 2.3 m). w · a stays.

**K and C_scene.** Three compensated emitters are added to unit 66's eight (same measure: exposed
log2(game / viewer) over the picked emitter's pixels at the shipped K): Kanal's screens (+0.97, live UI
content in the game), Kanal's skyline backdrop (+0.80) and Fortress' ceiling lamps (−1.62). The 11 give
log2(K / K_shipped) = −0.53 ± 0.53 (standard error; spread 1.74 EV, frame means +0.13 / −1.04 / +0.89 /
−1.62). That is within the shipped ±1.2 EV, so K stays 16.1. Two Kanal materials are left out because the
game shows them dark (ceiling panels 446472196766 at −2.7 EV, floor monitors 82001411498 at −9.8 EV), like
unit 66's mat-22 cubes; with the panels in, −0.71 ± 0.52. C_scene keeps its one emitter (the garage window).

**The interior gap is frame-specific.** log2(game / viewer) of exposed values:

| Frame     | GI-lit walls and floors (mean, range) | Ceiling        | Whole frame | Exposure (viewer)       |
| --------- | ------------------------------------- | -------------- | ----------- | ----------------------- |
| Clubhouse | +0.91 (+0.29 … +1.32, 4 regions)      | −2.10          | +0.14       | at the minimum EV       |
| Kanal     | +0.66 (+0.07 … +1.30, 6 regions)      | +0.26          | +0.11       | at the minimum EV (0.5) |
| Fortress  | +0.93 (+0.33 … +1.29, 6 regions)      | +0.64 (sunlit) | +0.82       | at the minimum EV (2.0) |

- GI-lit surfaces are brighter in the game on all three frames, by about the same amount.
- But one GI term cannot close it. With `gi` × 1.5, the clamped Clubhouse and Kanal frames move 1 : 1
  (walls +0.40 and +0.09, whole frames −0.36 and −0.39, the garage ceiling −2.67). Fortress' exposure takes
  the gain up instead (walls +0.69, frame +0.61), so its gap is the frame-wide level, not the GI.
- More room fill (`fill` 3) moves the walls by 0.1–0.2 EV only.
- So no constant changes:
  - Fortress' hall is a level gap: the hub exposes it about 0.8 EV brighter than the viewer does at the
    data's minimum EV of 2 (its whole-frame exposed log-mean is −3.02 against −3.84);
  - the clamped frames differ in how the GI spreads over walls, floors and ceilings, not in level.
- Kanal's bright ceiling band (+4.2 EV) is specular: glossy ceiling panels reflect the windows in the game
  (§ Reflection probes), and the viewer draws them matte.

### Unit 70: the game's GI resolve, and where the interior gap is not

**The GI resolve** (compute s00265 … s00284, `CSMain` 8 × 8, checkerboard half resolution) is RTXGI's
`DDGIGetVolumeIrradiance` per pixel:

- volumes from a clustered list, front to back, blend weight with rotation and fade distances;
- lookup point **P + N · desc[52] − F · desc[56]**: the volume's normal and view bias (`DDGIVolumeDescGPUPacked`
  slots), F the camera's forward vector, N a second normal buffer (no normal bias where it is zero);
- wrap weight, Chebyshev³ (its floor a CPU constant; RTXGI 0.05), crush below 0.2, trilinear floor 0.001,
  `irr^(γ/2)` blend and square;
- × 2π, or 2π / 0.91 for format-0 volumes (a CPU flag; RTXGI's R10G10B10A2 compensation). The bake is BC6H;
- ÷ desc[124], a field the game adds. No volume-entity float varies across the 81 volumes read
  (§ Baked GI), so it is 1 or set on the CPU;
- below full coverage, a fallback octahedral probe blended by coverage, then a far-distance fade to a
  constant colour. Inside volumes neither applies: no ambient term.

The viewer's sampler matched it except for the bias (unit 38: 0.25 × spacing, split 0.2 normal / 0.8
view). It now uses each volume's own biases. On the three registered frames that moves the regions by
≤ 0.09 EV.

**The exposure on the hub frames.** All four hub frames (garage, Kanal, Fortress, Calypso) are held at their
map's minimum EV in the viewer (metered 0.19 / −0.69 / 1.80 / 1.58). Garage and Kanal show the viewer's
exposed log-mean within 0.13 EV of the game, about 1 … 1.5 EV under the in-range key level, so the exposure
is right there. Fortress' game frame is 1.1 EV _above_ its key level (−3.02 against −4.12), which no
metering gives under the decoded model; the hub scene's exposure or lighting differs from the map's.

**Contrast.** The game frames' exposed log2 luminance spreads 6.4 / 10.8 / 4.2 EV (p5 … p95) against the
viewer's 3.0 / 7.3 / 2.9, around matching medians on the garage and Kanal. Lit surfaces are brighter and
occluded ones darker in the game. It is not a display transform: the log slope differs per frame (2.3,
1.2, 1.4), and the videos are full-range VP8 (BT.601, codes 0 … 255). The candidates the shaders show are
screen-space and local reflections (§ Reflection probes), the AO (CPU strength and power) and the probe
contents after the game's run-time update. None of them is in the data.

> **Corrected (§ Contrast).** The game frames of units 62–70 were decoded as limited range, although the
> videos are full range: codes 16 … 235 were stretched to 0 … 255. Decoded full range, the three frames
> spread 4.3 / 6.0 / 3.4 EV (not 6.4 / 10.8 / 4.2), they are +0.9 / +1.3 / +1.0 EV brighter than the viewer
> over the whole frame (not +0.14 / +0.11 / +0.82), and the garage ceiling is −0.1 EV (not −2.1). The region
> tables of units 62, 65, 66, 67 and 70 above carry the old decode.

## Environment: sun, sky, haze, tone curve, grading (unit 47)

The GI manager entity of the world (the one carrying the `0x45D40DE0` volume links) names two settings
resources: `u32 0x9B40740A, u64 post settings, u64 sky settings`. Every PvP world holds 3–6 such links;
the others name shared defaults (`2757717776` / `2757717943` in the menu world, `2919996110` /
`2919996073` in `datapc64.forge`). The parser (`environment.ts`) keeps links whose resources have the
right kinds and prefers, in order: settings in the world's own forge, the entity with the most GI links,
the lowest entity uid. On Plane and Tower a GI manager names the shared set, hence the forge rule first;
Chalet has two local GI managers (the lower uid is the original map).

**Sky settings `0xC0B4A68F`** (1,004 B; a few maps 1 MB). Offsets from the payload start (the kind):

| Offset | Type   | Meaning                                                                                   |
| ------ | ------ | ----------------------------------------------------------------------------------------- |
| @4     | f32    | sun compass azimuth, degrees; replay-frame azimuth (0 = +X, CCW) = 90° − az               |
| @8     | f32    | sun elevation, degrees (Outback 50, Clubhouse 45, Villa 4, Border 4, Kafe 1.2, Tower −20) |
| @12    | f32 ×3 | sun colour at the ground, linear: reddened as the sun gets low (Villa (0.31, 0.11, 0.02)) |
| @24…32 | f32 ×3 | unknown (@28 0.05–0.9, @32 2⁻⁶-like)                                                      |
| @48    | f32 ×3 | sun colour above the atmosphere (same red as @12)                                         |
| @60…68 | f32 ×3 | 1, 90 (Bank 40), 5–45: unknown                                                            |

Components (`u16 seq, u16 0xFBF8, u32 0, u32 class`):

- `0xAA44A2BA` **sky ambient SH**: 27 f32 in Unity's packing (SHAr, SHAg, SHAb = L1 xyz + L0; SHBr/g/b;
  SHC.rgb), evaluating to irradiance / π, Z up. Outback's SH gives sky-up irradiance (0.028, 0.033,
  0.045), the probes (0.042, 0.052, 0.065): the same hue, 0.65× — the settings are in GI units.
- `0x3EDFDB99` **haze**: after 3 bytes, f32s; #29..31 are a colour picked in 8 bits (/255, sRGB):
  Outback (255, 209, 156) dust, Border (242, 211, 174), Clubhouse (199, 196, 193) grey. The other
  floats (20 / 200 / 0.25 / 0.5 …, 300 ×3, 400 ×3, 0.01, 0.02 …) look like distances and densities;
  their meaning is not decoded.
- `0x811E60C1` volumetric fog (64×64×32 froxels …), `0x0D6DBCA9` (not the local-light layout).
- `0x49C8DC5F` **sky dome** (unit 53): u64 at +8 = the dome material. Material f32 @162 = compass
  azimuth of the panorama's centre column, f32 @166 = radiance multiplier, u64 @142 = TextureMapSpec →
  TextureMap → a BC6H texture (Outback's `447053687717`, 4096×2048). The texture holds the upper
  hemisphere (row 0 = horizon, last row = zenith, rows 0–1 black on every map), lat-long on the shared
  sphere mesh. Every map's panorama has its sun disc at `u` = 0.5, and @162 matches the data sun's
  azimuth within ~4° on 6 of 8 maps. Texel × @166 is in GI units: the panorama's upward irradiance ×
  intensity is 0.5–4.8× the sky SH (median 1.8×) over 7 maps, across a 400× range of intensities
  (Oregon 0.0005 … Border 0.2). The material's f32 @170 / @174 are kept raw.

Per-map sun (azimuth in the replay frame vs the unit-38 GI estimate): Border 19.4° / 20.5°, Kafe 25 / 29,
Villa 60 / 55, Clubhouse 54 / 56.8, Oregon −133.7 / −142.5, Chalet −45 / −37.6; Outback 52.9 / 81.9
(the GI estimate was 29° off). The colour @12 is read in the SH's convention (Unity's light colour:
irradiance / π, the reading under which the SH matches the probes), so the sun's irradiance at normal
incidence is π · colour in GI units: Outback (0.17, 0.137, 0.098) → 0.443 (unit-38 estimate 0.261), sun :
sky ≈ 6.8 : 1 on the ground. Against the map art, π reads closer than 1 on every exposure-free metric
except contrast, which it overshoots by about as much as 1 undershoots (docs/units/47-lighting-match.md).

**Post settings `0x06D0D040`** (2,648 B):

- `0x2F050A23` **tone curve**: u8, u32 operator, then f32 500, 1, **A B C D E F**, **W** = 100, …
  Operator 6 on every PvP map is the Hable / Uncharted 2 curve f(x) = (x(Ax + CB) + DE) / (x(Ax + B) + DF)
  − E/F, output f(x)/f(W): Clubhouse, Chalet and Viperstrike carry Hable's published constants (0.22,
  0.3, 0.1, 0.2, 0.01, 0.3), Kafe a variant (D 0.1, F 0.15), and most maps (Outback, Oregon, Villa,
  Border, Bank, Consulate, Nighthaven …) share a much flatter curve (0.002, 0.075, 0.25, 0.02, 0.175,
  5). Kanal, Morocco and the stadiums use (0.1, 0.2, 0.1, 0.01, 0.05, 1); operators 4 (defaults) and 3
  (one stadium) are not decoded. The rest of the component is the adaptation, not decoded: f32 1 / 1.25,
  0 / 0.11, 0.05–0.5, 1, 0, 0.18, 0.18, 1, 0.99, u8 1, then 33 f32 that are zero on most maps and a
  bump on others (House, Oregon, Australia, Temple, Theme Park: 0.15 0.6 0.6 1.2 1.2 0.8 0.6 0.6 0.15 at
  bins 12–20; Border negative, −0.25 … −1; Nighthaven 0.5 … 2): an exposure compensation per metered
  EV bin, by the look of it. Then 3 f32 (1 4 13, Bank 1.5 5.5 13.5, Kanal 0.5 1 0), 0, 0, 0.75. Without
  the game's meter in absolute units these cannot be turned into an exposure.
- `0xDD20F8A5` **grading**: `u32 0x3B9A54D9`, 8 bytes, u64 TextureMapSpec → TextureMap (first tier uid at
  +105) → a 256×16 BGRA8 texture (format 0): a **16³ LUT**, texel (r + 16·g, b) = graded colour of
  (r, g, b)/15, applied to display (sRGB) colour; the grey diagonal is an identity ramp. Outback: mean
  |Δ| 6.3/255 (warm shadows, cool highlights), Villa 9.5, Kafe 9.3, Nighthaven 10.9, Oregon 21.7 (lifted,
  faded), Chalet 25.1. Clubhouse, Border, Bank and Consulate have none.
- Other components: lens flares, bloom-like parameters (`0x1B7CA120`: Outback 3, 1, 0.5, 0.05, 2, 4.5) and
  a 128×128×32 volume (`0x3D4101A6`): not decoded.

**Not found**: fog density in usable form. The exposure tail is decoded by unit 57 from the engine's
shaders (§ The game's display chain and auto-exposure).

**Material blend code** (unit 53): material header byte 33. 0 on ordinary materials; 4 on
alpha-blended cards (hill and fog strips around the maps, glow cards, decals, one glass); 1 on glass; 6
on Calypso's gradient light cards (they look additive); 10 on a glow card. The material's own alpha mode
left the code-4 hill cards opaque: on Villa they rendered as white slabs that cast shadows across the
map. The map materials blend codes 4 and 10 (`BLENDED_CODES`, `mapscene/materials.ts`); code 6 stays
opaque, since the scene contract has no additive mode.

The unit-38 estimate (`sky.ts`, `MapSkyEstimate`) stays for the sky irradiance and as the fallback:
azimuth from the brightest low sky of the coarsest volume's top probe layer, asymmetry (brightest /
darkest horizon direction), sky up / down; `sunFromSky` turns it into a sun when a map has no settings.

## The game's display chain and auto-exposure (unit 57)

Source: the engine's shader bank `<game>\ekshaderspcdx12compress.bin` (read-only). It holds 816 chunks,
each with a 12-byte header (u32 compressed size, u32 0x40000, u32 hash) and a zstd frame. Decompressed,
that is 213.8 MB with 7,869 DXIL containers. Reflection is stripped, but struct names survive
(`AutoExposure`, `ColorCorrections`, `ColorLUTGenerationProvider`, `FinalPostEffect`), and so do the
source names (`ekautoexposureutils.hlsl`, `ekcolorcorrections.fx`, `ekcolorlut.fx`, `ekhdrtonemap.fx`,
`eklocalexposure.fx`). Disassembled with the Windows SDK's `dxc -dumpbin`. Shader numbers below are
container indices in bank order.

### Auto-exposure

- **Histogram** (CS 16×16): Y = dot(rgb, (0.2126, 0.7152, 0.0722)) of the HDR frame.
  - Bin = saturate((log2(5464 · Y) + 10) / 31) · 1023: 1,024 bins over EV100 −10 … 21. Each thread
    averages the bin index over a 4×4 pixel block.
  - Optional weight: a texture's alpha × 255 when the constant `reg34.w` ≠ 0.
  - 5464 = 683 lm/W × 100 / 12.5, so EV = log2(5464 · Y) is EV100 of a radiometric HDR buffer.
- **Adaptation** (CS 1×1, constant buffer `AutoExposure`, 564 bytes):
  - L = exp2(mean log2 Y) from a 1×1 texture (x / y); EV = log2(5464 · L).
  - c = lerp(curve[floor(EV) + 10], curve[ceil(EV) + 10], frac(EV)), with EV held to [−10, 21]. The curve
    is 32 entries in `reg2 … reg33.x`.
  - EV' = clamp(EV + c, `reg1.y`, `reg1.z`): positive compensation darkens.
  - log2 exposure = log2(`reg1.x` / (2^EV' / 5464)). `reg1.x` is the key; its value is set on the CPU and
    is not visible in the shaders.
  - A damped spring on log2 exposure: T = `reg34.x` when the exposure falls, `reg34.y` when it rises, dt
    = `reg34.z`. With ω² = 36 / T² and damping 11.7 / T:
    v += dt · (ω²(target − x) − (ω²dt + c)v) / (1 + c·dt + ω²dt²), then x += v · dt. T ≤ 0 snaps to the
    target.
  - Output buffer: target, log2 exposure, velocity, previous, 1 / exposure.
- **Variants**: manual EV from `reg1.w` (s00385); a debug pass at the constant EV 9.94 = log2(0.18 · 5464)
  (s00446). The sky dome multiplies its radiance by (a / exposure + b), which gives it an
  exposure-independent part.
- **The data**: the tone component's tail is this constant buffer's content. From the component's data
  start t (u8 flag, u32 operator, 18 f32):
  - t + 77: u8 1;
  - f32 lead (0 on every PvP map; plane −1, a stadium −2);
  - 32 × f32 compensation (EV −10 … 21);
  - f32 **min EV**, f32 **max EV**, f32 (unknown: 5, 13, 14, 10, 0…; maybe the manual EV, `reg1.w`);
  - f32 × 2 **adaptation times** (s; 0 0 on Outback and Villa, 0.5 0.5 on Calypso and the defaults);
  - f32 **key** (0.75 on 21 of the 28 settings read; 0.6 on Villa, Kanal, Lair, Close Quarter and two
    stadiums; 1 on Calypso only).

  The 32 entries line up with the cbuffer once the lead float is set aside. On the plane and a stadium
  the lead differs from the curve that follows (−1 then 4, −2 then 0). The order of the two times
  follows the cbuffer (falling, rising); on Lair it reads 0 then 0.2 (brightening instantly, darkening
  over 0.2 s).

  The last float is read as the key (`reg1.x`) by elimination and by one check. Of the cbuffer fields
  the four exposure shaders read, the key is the only one the block does not otherwise fill: `reg0.yz`
  is the histogram size, `reg0.xw` and `reg35.x` are never read, and the rest map to the range,
  curve and times. The check: the two game frames that sit inside their map's EV range (fully adapted,
  so only the key sets their level) need keys 0.75 EV apart in the viewer, and log2(1 / 0.6) = 0.74
  (§ Fit). The absolute factor is not in the data.

| Map       | Range (EV) | Compensation (EV: value)                                                 | Times   | Key  |
| --------- | ---------- | ------------------------------------------------------------------------ | ------- | ---- |
| Outback   | 1 … 4      | +0.15 at 1, +0.6 at 2–3, +1.2 at 4–5, +0.8 at 6, +0.6 at 7–8, +0.15 at 9 | 0, 0    | 0.75 |
| Clubhouse | 1 … 4      | similar bump, +1.2 at 4–6                                                | 0, 0    | 0.75 |
| Villa     | 1 … 5      | none                                                                     | 0, 0    | 0.6  |
| Calypso   | 1.9 … 6    | none                                                                     | 0.5 0.5 | 1    |
| Border    | 1.5 … 5.5  | −0.25 … −1 at EV 2 … 12                                                  | 0, 0    | 0.75 |
| Kafe      | 1 … 4.75   | +0.3 … +1.2 at EV 0 … 6                                                  | 0, 0    | 0.75 |
| Fortress  | 2 … 6.5    | none                                                                     | 0, 0    | 0.75 |

Not in the data: the key's absolute factor and the scale between our GI units and the game's HDR units.
Both are fitted (below). The range is narrow, 3 to 4.5 EV on every PvP map: the game adapts fully only
within that window and holds the exposure outside it. Inside the range only the key sets the level
(E · L = key / 2^c); outside it only scale + key does. A scene below min EV gets 2^(max − min) times the
exposure of one above max EV (8× on Outback), so how bright an interior looks next to the exterior
depends only on the map's range and on the rendered radiance ratio.

### SDR display chain

`ColorCorrections` (49 variants; the SDR ones share one curve):

1. x = HDR × exp2(log2 exposure);
2. bloom, in HDR (unit 60, s02320 lines 255–330): with B = the bloom texture (rgba),
   x = max(x · (1 − cb7.y · B.a · saturate(cb7.x · x)^cb7.w) + B.rgb, x); then lens dirt
   x += pow(dirt, 2.2) · cb10.x · min(max(B.rgb, 0), cb10.y). The strengths are CPU-side constants;
3. t = saturate(x / (0.977096 x + 1.465643)) per channel (constants in the code; t = 1 at x = 64);
4. u = t^(1 / 2.2);
5. vignette (× on u), dither, and film grain added to u: one grain texture sampled at two UVs (lines
   429–433; the vertex shader s02059 transposes the second, at half scale, with a per-frame offset);
6. a 16³ LUT sampled at u (scale / offset in the constants).

Unit 57 read the post-curve additive term as the bloom; it is the grain. The bloom texture comes from
`BloomFilter` (s00322, s01888: a 15-tap Gaussian). The viewer's composite adds its bloom at
the same point (after the exposure, before the curve), so the order already matches.

**Bloom bright pass and composite** (unit 132). The bloom source is s00301 (`MaskColors` cbuffer, a 16 × 16
compute shader): per channel, with x the exposed HDR colour (× exp2 of the log exposure, as in step 1),

    w = sqrt(saturate(10 · min(1 − |2u − 1|, 1 − |2v − 1|))) · reg2.y · saturate(reg2.x · x)^reg2.w
        + saturate(mask.r)        (mask: a 4-tap sample of a mask texture)
    out.rgb = x · w,  out.a = the edge fade

There is **no threshold**: every pixel gives away a share of itself that grows with its exposed value up to
1 / reg2.x, and the edge fade keeps the screen border out. `BloomFilter` (s00302–s00318, s00322–s00339,
s01888 …) is a separable 15-tap Gaussian whose offsets and weights are CPU constants (15 + 15 vec4 and a size
at reg 30). The composite's w(x) in step 2 has the same form as the bright pass (cb7.x, cb7.w ↔ reg2.x,
reg2.w), so the composite first removes what the pixel gave to the blur and then adds the blur back: a flat
bright area keeps its level, light only moves from bright pixels to their surroundings, and the max() never
darkens. The constants k (reg2.x / cb7.x), I (reg2.y / cb7.y) and p (reg2.w / cb7.w) are set by the CPU.

The post settings' `0x1B7CA120` component (45 B: u8 1, u8 1, six f32, two zero f32, u32 `0xA79412B6`, u8 1) is
the only bloom-shaped data found:

| Map       | six f32                   |
| --------- | ------------------------- |
| Fortress  | 8, 1, 1, 0.05, 0.3, 2     |
| Clubhouse | 0, 1, 0, 0.002, 1.5, 1.75 |
| Chalet    | 1, 1, 1, 0.001, 1, 1.5    |
| Villa     | 1, 1, 1, 0.025, 1, 1.75   |
| Calypso   | 3, 1, 0.5, 0.01, 2, 4.5   |
| Kanal     | 15, 1, 0.5, 0.001, 0.3, 2 |
| Outback   | 3, 1, 0.5, 0.05, 2, 4.5   |

They read like two (k, I, p) triples or a lens-flare / dirt set; which value feeds which register is not in
the shaders, so the viewer does not use them.

**Grading LUT generation.** `ColorLUTGeneration` (s00397, s00433, s00464; cbuffer {float, 5 × vec4, [4 × vec4]})
computes LUT = saturate(M · (id + s · (lerp(stripA, stripB, t) − id))): M = rows at regs 6–8, s = reg1.w,
t = reg0.x, all CPU constants. In the grading component (`0xDD20F8A5`) the u32 after the selector
`0x3B9A54D9` is 2 on maps with a LUT and 0 without. The main menu's world LUT is the identity. No white-balance
or colour-temperature component was found in the post settings: apart from the LUT, the game's frames are not
re-balanced after the lighting. The LUTs grade differently per map: Fortress warms and lifts (grey diagonal
102 → 132 / 125 / 120 of 255, mean shift +37 / +21 / +17), Chalet lifts and cools towards purple (3 / 3 / 11 at
black, 125 / 122 / 131 at mid grey), Outback warms the shadows and cools the highlights, Villa is close to the
identity; Clubhouse, Calypso and Kanal have none.

**Colour of the frames** (unit 132, the four registered hub frames of § Level, grey-world CCT of the mean
display-linear colour, McCamy; chroma = mean (max − min) of the 8-bit channels / 255). See
docs/units/132-bloom-grade.md for the viewer's numbers before and after.

| Frame            | game CCT | game chroma | viewer (unit 131) CCT | chroma |
| ---------------- | -------- | ----------- | --------------------- | ------ |
| Clubhouse garage | 5411 K   | 0.048       | 4215 K                | 0.092  |
| Kanal            | 7030 K   | 0.042       | 4860 K                | 0.063  |
| Fortress         | 4138 K   | 0.15        | 4159 K                | 0.16   |
| Calypso          | 5993 K   | 0.079       | 5707 K                | 0.136  |

The warm cast is not from any one light: turning off the lamps, the room fills, the emissive, the sun or the sun
bounce one at a time moves the garage and Kanal CCT by at most about 8 mired. It is in the GI × albedo, i.e. the
baked probes' warm lamp light on the beige / brown albedos, which the game's frames show as near-neutral grey.

The HDR-output variants run Uchimura's GT curve instead, with the peak (`× 0.01`) and five shape
constants. The tone component's 500 is likely that peak in nits.

The 16³ LUT comes from `ColorLUTGenerationProvider` compute shaders. Each samples the map's 256×16 strip
at the identity (r + 16·g, b), blends a second strip (transitions), lerps with the identity by a
strength, and applies a 3×3 matrix. A third variant builds a procedural grade (levels, gamma, shadow and
highlight terms). `FinalPostEffect` then applies the user's brightness: black level, scale, and a
luminance power with hue kept.

**The map's Hable curve (A–F, W) is used by none of these shaders.** It is probably left over from the
pre-Siege X renderer. The viewer's unit 53 look ran it, and with its long shoulder (W = 100, slope ~0.55 at
Outback's exposure) it compressed the channel ratios: that is a cause of Outback's low saturation.

### Fit of the two unknown constants

On unit 53's HDR read-backs and registered game frames, through an offline copy of the game chain (it
reproduces unit 53's Hable fits within 0.15 EV and 0.01 saturation):

| Frame           | log2 L (meter) | log2 E fit (game chain) | Hable chain fit | Saturation: game / game chain / Hable chain |
| --------------- | -------------- | ----------------------- | --------------- | ------------------------------------------- |
| Calypso hub f05 | −12.42         | 8.02                    | 10.15           | 0.30 / 0.35 / 0.37                          |
| Calypso art     | −14.14         | 9.32                    | 11.43           | 0.39 / 0.16 / 0.18                          |
| Outback art     | −6.96          | 5.18                    | 7.49            | 0.66 / 0.43 / 0.36                          |
| Villa art       | −12.11         | 7.15                    | 9.57            | 0.51 / 0.41 / 0.44                          |

Offline, with one key for every map, the decoded model fits log2 s (game units per GI unit) = 2.46 and
log2 key = −4.68 (0.75 EV RMS), with ±1 EV residuals on the two map-art frames; without the Calypso art,
1.90 / −4.83 (0.32 EV RMS). A free law log2 E = 1.24 − 0.541 log2 L fits the four frames at 0.40 EV RMS;
the viewer keeps it for maps without exposure data.

**In the viewer, with the map's key.** The workbench renders each frame at its pose with the shipped
meter (centre-weighted, so its L differs from the offline meter by up to 0.7 EV). Two frames sit inside
their map's range and fix the key alone: Villa art (EV 2.1 in 1 … 5) and the Calypso hub (EV 1.7 … 2.8,
at the edge of 1.9 … 6). With one global key they need keys about 0.75 EV apart, and the maps' key values
give log2(1 / 0.6) = 0.74. With the map's key the two agree on one factor, log2 = −3.94. Outback art is
held at max EV and fixes scale + key: log2 s = 1.3 … 1.5. The Calypso art is left out: its rendered
mean barely follows the exposure (log-slope 0.3 against 0.8 on the others), so it does not constrain
it. Shipped: log2 s = 1.5, key factor 2^−3.94 (mean-luminance error 0.13 EV RMS on the three frames).

| Frame (mean linear L) | Game  | Unit 57 (s 1.5) | s 1.3 | s 1.7 | Unit 53 | EMD: 57 / 53 |
| --------------------- | ----- | --------------- | ----- | ----- | ------- | ------------ |
| Villa art             | 0.063 | 0.063           | 0.063 | 0.063 | 0.082   | 0.88 / 1.02  |
| Calypso hub           | 0.060 | 0.054           | 0.049 | 0.059 | 0.054   | 0.51 / 0.72  |
| Outback art           | 0.175 | 0.195           | 0.174 | 0.219 | 0.165   | 1.67 / 1.56  |
| Calypso art (not fit) | 0.054 | 0.038           | 0.036 | 0.039 | 0.032   | 1.36 / 1.19  |

**Refit (unit 60).** The decoded terrain blend and the sun bounce change the frames: the Outback art
mean drops (0.195 → 0.184 at unit 57's constants: redder ground), and Villa's darker gravel plus its
bounce light leave it at 0.056. In the viewer the frames separate cleanly. Villa art is inside its
range, so it sees only the key. Outback art (max EV) and the Calypso hub (min EV, metered 1.5–1.7 under
1.9) see only scale + key, in opposite directions. Sweep (sun bounce 3, fog 0; mean linear L):

| log2 s + key | key   | Outback art (0.175) | Calypso hub (0.060) | Villa art (0.063) |
| ------------ | ----- | ------------------- | ------------------- | ----------------- |
| −2.47        | −3.77 | 0.181               | 0.052               | 0.061             |
| −2.44        | −3.94 | 0.184               | 0.052               | 0.056             |
| −2.37        | −3.77 | 0.191               | 0.054               | 0.061             |
| −2.37        | −3.67 | 0.191               | 0.054               | 0.064             |
| −2.34        | −3.84 | 0.195               | 0.055               | 0.059             |
| −2.27        | −3.77 | 0.203               | 0.057               | 0.061             |

Villa fixes the key at −3.70. Outback and the hub balance at a sum of −2.35 (+0.14 / −0.13 EV), so log2 s =
1.35. Shipped: 1.35 / −3.70, 0.11 EV RMS on the three frames (unit 57's 1.5 / −3.94 on the same renders:
0.16). The Outback-vs-hub split is unit 57's open question: the map art may not run the in-game chain.
The sweep ran before the bounce's front-face test (§ How the viewer renders it). With that test, the
shipped constants give Outback 0.193, hub 0.055 and Villa 0.062, still 0.11 EV RMS.

The lamp constant gives log2 s ≈ 3.9 if the game's HDR unit is W/m²/sr; the fit puts it 2.4 EV lower.
Either the HDR unit differs, or our GI radiance is low by that factor; the key factor absorbs the
rest. The absolute key shows the same gap: inside the range the exposed log-average is the key, 0.75 on
Outback, where our chain needs 2^−4.36 = 0.049. A log-average of 0.75 would be far brighter than any game
frame, so the CPU or the HDR buffer carries a further factor of about 1/16 that the shaders do not show.

**Interior frames in engine.** The hub videos (`videos\ui\*_hub_core_playgo.webm`, 2560×1440, Siege X)
include interiors:

- Clubhouse garage (y10s2): mean linear luminance 0.048, saturation 0.25;
- a control room (y10s4): 0.044;
- Fortress' hall with sun shafts (y11s3): 0.099, saturation 0.47;
- Calypso's night courtyard (y11s2): 0.065.

They are not registered to a pose, so they bound the interior display level (0.04–0.10) but do not give
a fitted exposure. Outback's interiors meter below its min EV (1) in the viewer and are held there; they
display at 0.015–0.031 (unit 53: 0.021–0.036). Under the decoded model an interior below min EV gets
2^(max − min) = 8× the exposure of a sunlit view on Outback, so if the game's interiors are brighter
than ours, our interior radiance (relative to the exterior) is what is low, not the exposure. Unit 62
registered the garage frame (§ Interiors against a registered game frame). The exposure is clamped in both,
and the radiance gap is in how the light is distributed, not in its scale.

## Reflection probes

**What the game does (unit 70, deferred resolve s00443 / s00459 / s00504 / s00566 / s00584 / s00599).**
Specular = (SSLR · envBRDF · w + (1 − w) · envBRDF · probes) · specular occlusion:

- **SSLR** (`SSLR` 4,616 B, `SSLRMultiBlurProvider`, `SSLRDownscaleProvider`): a blurred screen-space
  reflection buffer at LOD 7 − 0.37 · log2(2 / max(0.02, g)⁴ − 2). Its weight is the reflectance fade × a
  per-material enable bit (G-buffer alpha bit 32) × the alpha × a cbuffer strength × a near fade. It returns
  to scene units through the auto-exposure buffer.
- **Local probes**: clustered items (80-byte list entries, 192-byte records with three oriented influence
  boxes and fades, plus matrices). Each is a box-projected cube in a cube array (t52) at a roughness mip,
  accumulated front to back. The remaining weight goes to **slice 1, a global probe**.
- All of them are sampled along **R = reflect(view, N) at every roughness**, with the mip by roughness.
- envBRDF = (F0 · A + B) · sat(mean(F0) · 50) from a DFG LUT at (N·V, sat(1.035 − 1.15 g)). Specular
  occlusion = sat(sat(AO + N·V)^sat(1.035 − 1.15 g) − 1 + AO).

**Not in the data.** Unit 47 searched first: In Outback's forge, none of the 304 TextureMap headers (`0x07CA0C90`)
has a depth or face count above 1: no cube or cube-array texture. Byte 10 of the header is a usage
category. The HDR (BC6H) textures are the sky panorama `447053687717` (4096×2048) and 3 others, none
referenced from the GI manager, the volume entities, or a per-room entity. The settings resources (sky,
post) name no reflection texture. The game probably builds its specular captures at run time, or takes them
from the DDGI volumes plus screen-space reflections, but that is a guess. Unit 70 scanned the entities of
Kanal and Clubhouse (13,144 / 13,833; 106 / 107 inline component classes). No component has the three-box
/ fade layout next to a texture reference. The few-instance, mesh-less classes (0x47BEA731, 0x87DC064A,
0x1A63E3FE, 0x98B697F7, 0xC3B45850) hold identity matrices, flags or spline points. The captures are
most likely made at run time. Reflections in the viewer still come from:

- the GI irradiance along the reflection vector inside probe volumes, below roughness 0.6 (unit 38; the
  normal above it). The game looks up along R at every roughness; `engine.tune({ specRough: 1.01 })` does
  that too, but moved the registered frames by 0.05 EV at most for an extra fetch per probe, so unit 70
  kept 0.6 (a judgement);
- a prefiltered analytic sky (PMREM) outside them.

## Look parity (2026-12, spec 86)

Shader bank re-read on the downloaded Y11S3.3 build (`ekshaderspcdx12compress.bin`: 815 zstd chunks, 7,850 DXIL
containers in this extraction, disassembled with `dxc -dumpbin`; the indices match unit 70's, e.g. s00443).

**"Local exposure" is a meter mask, not a tone operator.** The bank names `providers/localexposureshaderparams.hlsl`
and a `ConcatenatedLocalExposureRenderPass` (2,368-byte cbuffer), used by seven shaders: two vertex shaders and
five pixel shaders that draw geometry into a small target (s00055 / s00082 write a constant-ish value and
alpha 1). No compute or full-screen pass applies a local exposure to colour, and the SDR chain (§ SDR display
chain) has none. The histogram pass (compute s00477) takes a weight from a texture's alpha × 255 when
`AutoExposure` reg34.w ≠ 0, else 1 per pixel; the mask is most likely that texture. Whether the game runs
with it on is CPU state.

**The game's meter vs the viewer's.** With the mask off, every pixel weighs 1 and its luminance is clamped to
EV100 −10 … 21 in game units (the bin range). The viewer's meter (unit 38) is centre-weighted, with the top
of the frame at half weight. Look switch `meter` (`lightingLook.ts`) runs the game's form; on spec 86's views
it moves the metered EV by −0.02 … +1.45 and, inside a map's range, the display level by 0 … −0.42 EV
(Chalet's bright snow and sky count fully). The exposure key (`GAME_EXPO_KEY_LOG2`, unit 60) was fitted on
Villa's map art with the centre-weighted meter, so the switch ships **off** until the key is refitted
through the unit 57 / 60 workbench.

**The world's deferred resolve** (pixel shaders s02414 … s025xx; s02505 GI-atlas + SSAO, s02551 DDGI; s00485 …
s00565 are the skin / SSS variants and s00443 / s00459 / s00504 / s00566 the reflection passes):

- Sum: (clustered diffuse + clustered specular (clamped) + GI · diffuse colour) × AO_a + sun diffuse ×
  AO_b + clamp(sun specular × AO_a, 0, 16384), then height fog. AO_a = lerp(1, ssao^p, `SSAOProvider[4].x`),
  AO_b = lerp(1, ssao^p, `[4].y`), p = `[4].z` (a depth-blended `[4].w` on flagged pixels, likely the
  viewmodel). The strengths are CPU constants. So the SSAO darkens nearly all light, as the viewer's composite
  does (`mix(1, ao, 0.55)` on the whole HDR frame); AO on the indirect light only is **not** the game's rule,
  and the viewer keeps it. World surfaces have no material AO (the `min(SSAO, material AO)` is skin only).
- Diffuse colour = albedo − albedo · metal, with **no Fresnel or multiple-scattering energy factor** on
  either the direct or the indirect diffuse. The DDGI variant multiplies the irradiance by 1/π (s02551
  L3565–3567), as the viewer's Lambert term does; with `EKDeferredResolve[9].x` ≠ 0 the GI takes the AO
  a second time. three's physical model takes (1 − F_Schlick) off the direct diffuse and (1 − single − multiple
  scattering) off the indirect diffuse. Look switch `diffuseEnergy` (**on**) drops both
  (`lightingShader.ts` `physicalParsChunk`, three's chunk with the two lines behind `r6DiffuseLoss`).
- Sun and lamp specular are normalised Blinn-Phong, (n + 2) / 8 · N·H^n · F0 with n = 2 / α⁴ − 2, with no
  Fresnel or visibility term (three: GGX, Smith, Schlick). Look switch `gameSpecular` (unit 132) draws it
  that way, with three's 1 / π convention ((n + 2) / 8π, as the viewer's Lambert term has 1 / π): the peak
  is within about 0.8–1.3× of GGX, but at grazing angles (a low sun on a wet-looking floor or a window
  frame) there is no Schlick rise towards 1.
- The reflection passes add (SSLR · w + (1 − w) · probes) × envBRDF × specular occlusion to the lit target
  (unit 70); s00443 / s00459 run with AO = 1, s00504 / s00566 with AO_a. A G-buffer flag (bit 64) enables
  the SSAO per material, bit 32 the SSLR.

**Against Ubisoft's map screenshots** (official map pages, 2026-12-08; marketing stills, not registered to a
pose, URLs in `86-look-parity.spec.ts` `REFS`): spec 86 takes 3 interior and 1 exterior player-eye views per
map from the replays (Chalet R04, Clubhouse R02, Outback R02; a ray straight up hitting within 12 m = interior)
and measures the display-linear mean and percentiles and the exposed log2 mean and p5 … p95 spread (inverse of
the game's SDR chain). Shipped look:

| Interior                      | Mean (display-linear)        | Exposed log2 mean         | Spread p5 … p95 (EV)   |
| ----------------------------- | ---------------------------- | ------------------------- | ---------------------- |
| Chalet hall, Ubisoft          | 0.047                        | −5.12                     | 6.9                    |
| Clubhouse bar, Ubisoft        | 0.042                        | −5.64                     | 6.7                    |
| Kafe / Border / Bank, Ubisoft | 0.10 / 0.19 / 0.15           | −3.8 / −2.3 / −2.6        | 7.6 / 6.6 / 6.2        |
| Viewer, 9 interior views      | 0.011 … 0.086 (median 0.032) | −3.6 … −6.9 (median −4.9) | 1.4 … 4.8 (median 2.8) |

- **Level.** The median viewer interior matches the published Chalet and Clubhouse interiors (exposed log-mean
  −4.9 against −5.1 / −5.6; mean linear 0.03 against 0.04–0.05). Two of the nine are darker: Chalet's
  snowmobile garage (a bomb site; −6.9, 1.8 EV under the Chalet still) and a Clubhouse ground-floor room (−6.6,
  1.0 EV under the bar). Both meter 1.4–2.1 EV under their map's minimum EV and are held there, so in the game
  too only their radiance, not the exposure, could make them brighter (§ The game's display chain).
- **Contrast is the gap.** The published interiors spread 6.7–6.9 EV; the viewer's interiors 1.4–4.8 EV, the
  higher values only where a window is in view. Their highlights (lamp pools, glossy reflections, emissive
  signs) are brighter and their shadows darker, as unit 70 found on the registered hub frames (6.4 / 10.8 /
  4.2 EV against 3.0 / 7.3 / 2.9). No light, GI or exposure scale closes a contrast gap, so none was changed.
  The candidates stay the screen-space and local reflections, the SSAO strengths and power (CPU constants)
  and the probe contents the game builds at run time. **Revised in § Contrast**: the low viewer spreads came
  from an aim indicator covering the free camera's view, and the hub-frame spreads from a limited-range
  decode; neither gap holds on clean, correctly decoded frames.
- **Exteriors** sit 2–3 EV under the published aerial art (Chalet −4.2 against −2.3; Clubhouse −4.3 against
  −0.6; Outback −1.8 against 0.0). Exteriors inside Chalet's wide range (−0.5 … 8 EV) display at the key's
  level. Marketing stills need not run the in-game exposure (unit 57), so the key is not refitted on them.
- **What the switches move** (spec 86, before → after): `diffuseEnergy` −0.10 … +0.09 EV exposed log-mean,
  mean linear −5.8 … +4.3 % (lit interiors +0.03 … +0.09 EV; inside a map's EV range the exposure takes most
  of it back). `meter` (off) moves the metered EV by −0.02 … +1.45 and the display by 0 … −0.42 EV, only where
  the view sits inside the map's range (Chalet's snow, a Clubhouse room with a window).

## Contrast (2026-12, spec 86 and the registered hub frames)

The question was where the interiors lose their contrast (§ Look parity: 1.4–4.8 EV against the published
6.7–6.9). Both instruments that showed the gap were measuring something else.

**Spec 86's views were covered by an aim indicator.** The free camera stands 0.9 m ahead of the followed
player's eye, on the player's aim ray, inside the aim indicator. That draws a translucent team-coloured veil
over the whole frame, with a dark disc at its end (Clubhouse `int2`, Outback `int2`, Chalet `int2` / `int3`
of the earlier runs). A veil adds a constant, which squeezes the log spread: Outback `int2` read 0.8 EV,
Clubhouse `int2` 1.35 EV. Spec 86 now renders clean frames by default (aim indicators, x-ray outlines and
name tags off, neutral labels; `R6_86_CLEAN=0` restores them). On the same rounds, shipped look:

| View (clean, 960 × 540) | Exposed log-mean | Spread p5 … p95 (EV) | Note                            |
| ----------------------- | ---------------- | -------------------- | ------------------------------- |
| Chalet int1             | −6.55            | 2.79                 | basement store                  |
| Chalet int2             | −3.89            | 7.34                 | outdoors under a tree (ray hit) |
| Chalet int3             | −6.95            | 2.74                 |                                 |
| Clubhouse int1          | −5.31            | 3.48                 | corridor                        |
| Clubhouse int2          | −3.69            | 6.61                 | window in view                  |
| Clubhouse int3          | −5.23            | 2.45                 |                                 |
| Outback int1            | −5.14            | 3.83                 |                                 |
| Outback int2            | −6.42            | 3.25                 |                                 |
| Outback int3            | −4.43            | 6.49                 | opening in view                 |
| Chalet ext1             | −4.23            | 8.36                 | published exterior still: 8.40  |
| Clubhouse ext1          | −4.86            | 4.42                 | published exterior still: 6.68  |

The views differ from the earlier runs: the replay picks are timing-dependent. Medians: −5.23 and 3.5 EV.
Views with an opening reach 6.5–7.3 EV, and Chalet's exterior matches its still. Closed rooms stay at
2.5–3.8 EV against the stills' 6.7–6.9. The stills are lit showpiece halls, and they are not registered
to a pose. Chalet's exposure on its `int2` view lands in one of two states, 3.5 EV apart, from shot to
shot. Spec 86's settle test can stop while the spring is still moving. So views at the edge of Chalet's
wide EV range are noise.

**The registered hub frames were decoded as limited range.** WebCodecs reports the hub videos as
`fullRange: true, matrix: bt470bg` (NV12, 2560 × 1440). The luma codes run from 2 (Kanal) to 246 (garage),
with smooth tails and no pile-up at 16 or 235. Units 62–70 decoded them as limited range (codes 16 … 235 →
0 … 255). That stretch reproduces their numbers to within 0.05–0.25 EV: garage frame +0.14, wallL 1.02,
brickMid 1.31, ceilR −1.85, Kanal frame +0.11, spreads 6.4 / 10.3 / 4.2. Specs 67 and 70 now decode a
missing frame themselves from the install's video: the raw planes go through the full-range BT.601 matrix
(`e2e/hubFrame.ts`). Full range, at the registered poses (1600 × 900 render, exposed values at 640 × 360):

| Frame     | Spread game (full range) | Spread game (old decode) | Spread viewer | log2(game / viewer), frame | Block slope |
| --------- | ------------------------ | ------------------------ | ------------- | -------------------------- | ----------- |
| Clubhouse | 4.31                     | 6.38                     | 3.05          | +0.92                      | −0.24       |
| Kanal     | 5.98                     | 10.26                    | 7.37          | +1.25                      | −0.66       |
| Fortress  | 3.40                     | 4.19                     | 3.07          | +0.96                      | −0.51       |

The block slope is the regression of log2(game / viewer) on log2(viewer) over 4 × 4-pixel blocks
(blocks with either side below 1e-3 or above 30 exposed are left out). It is negative on every frame: across
the frame the game is flatter than the viewer, not steeper. The garage's 1.3 EV of extra spread is detail
finer than a block. Kanal's viewer spreads 1.4 EV more than the game.

Region table at full range, log2(game / viewer) of exposed values (shipped look; unit 62 / 67 regions):

| Frame     | Regions                                                                                                                          |
| --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Clubhouse | window −0.39, wallL 1.57, brickMid 1.63, stairWall 2.56, ceilR −0.12, tube −1.02, floorFront 1.41, floorRight 1.03               |
| Kanal     | ceilLights 4.20, ceiling 1.58, screens 2.83, windows 0.41, deskFront 1.85, partition 1.39, floorMid 0.54, wallL 1.54, wallR 1.79 |
| Fortress  | wallL 0.65, wallC 1.28, wallR 1.14, ceilL 0.74, dome 1.23, fountain 2.06, floorL 0.46, floorR 0.95, stairs 0.70                  |

- **The in-game gap is level, not contrast.** Every frame is about 1 EV brighter in the game, and almost
  every region is too. Units 62 and 67 found the garage and Kanal exposures right, and that no longer
  holds. Both sit at their map's minimum EV in the viewer, so the gap is in the clamped exposure or in the
  radiance. The published stills disagree: the clean median interior (−5.2) sits at the Chalet / Clubhouse
  stills (−5.1 / −5.6). Hub scenes can be lit and exposed differently from the maps (unit 70, Fortress).
  So no exposure constant was refitted here; that is the next unit's question. **Answered in § Level**: it is
  the exposure key (look switch `hubKey`, +0.93 EV).
- **The garage ceiling is not 4× too bright** (unit 65): it is −0.12 EV at full range. Its "−2.1" came
  from the stretched darks.

**Where the candidates leave the image.** Each candidate was measured in two ways:

- spec 86 A/B on the clean views (`R6_86_EXP` entries; an entry's `tune` now goes to `engine.tune`), as Δ spread against the shipped
  look over the 8 interior views (Chalet's `int2` left out);
- the residual SD, log2(game / viewer) over 4 × 4 blocks, on the three registered frames (shipped: 1.139 /
  1.937 / 0.969).

| Candidate                               | Spec 86 interior spread (Δ EV)                | Registered residual SD |
| --------------------------------------- | --------------------------------------------- | ---------------------- |
| SSAO strength 1 (`ao: 1`, shipped 0.55) | −0.02 … +0.22 (one +6.0 outlier, a transient) | AO fit below           |
| No SSAO (`ao: 0`)                       | −0.18 … +0.08                                 | —                      |
| Lamps ×4                                | −0.24 … +0.60                                 | —                      |
| No lamps                                | −0.28 … +0.15                                 | 1.183 / 1.945 / 0.955  |
| R at every roughness (`specRough` 1.01) | −0.16 … +0.07                                 | 1.130 / 1.941 / 0.965  |
| No fog                                  | −0.02 … +0.10                                 | 1.144 / 1.950 / 0.991  |
| No bloom                                | −0.09 … 0                                     | 1.122 / 1.939 / 0.944  |
| No emissive                             | 0 … −0.01                                     | —                      |
| No sky env map (`env: false`)           | 0                                             | —                      |

- **SSAO.** The game composes AO as lerp(1, ssao^p, s), with s = `SSAOProvider[4].x` / `.y` and
  p = `[4].z` / `.w` (§ Look parity). The 164 shaders that bind `SSAOProvider` are all resolve pixel
  shaders, reading rows 3–5 (uv scale, s / p, a depth blend of p). No shader in the bank reads its 16-entry
  kernel, so the AO generator's own pass is not identifiable there, and s and p stay CPU constants. The
  post-settings resource (`0x06D0D040`, 2,648 B) holds about 30 unnamed components, most of them identical
  on 7 maps; none can be tied to s or p (CRC-32 / FNV-1a of about 50 class-name guesses match no class id).
  Fitting the viewer's own AO term (from `ao: 0` / `ao: 1` renders: the meter reads the HDR before the AO,
  so exposure is equal) against the residual gives:
  - garage: s 0.55, p 4 (residual SD 1.139 → 1.122);
  - Kanal: s 1, p 0.75 (1.937 → 1.936);
  - Fortress: s 0.1, p 0.5 (0.969 → 0.966).

  Occluded blocks come out darker in the game on the garage, brighter on Fortress, and mixed on Kanal. The
  data fits no strength or power, so the shipped 0.55 / 1 stays. The composite now takes the game's form,
  lerp(1, ao^p, s), with `engine.tune({ aoPower })` (1 = as before) for a later fit.
- **Specular.** R at every roughness changes the frames by at most 0.01 in residual SD (unit 70: ≤ 0.05 EV
  per region). Kanal's glossy ceiling panels (+4.2 EV ceilLights, +1.6 ceiling) remain the one large
  specular region. They need the game's SSLR / run-time probe captures (§ Reflection probes), and neither
  is in the data.
- **Shadows and leaks.** Without the sky env map the interiors do not move, and without fog they move
  ≤ 0.10 EV. The ambient floor is zero outside the overhead views. Neither sky leak nor fog flattens the
  interiors.
- **Lamp pools.** ×4 lamps widens lamp-lit rooms by up to 0.6 EV but leaves them brighter than they should
  be. The registered frames do not ask for it: without lamps the residual SD falls on Fortress and rises on
  the garage and Kanal.

**What changed.** No look switch was added or turned on: no candidate moves the registered frames, and the
spec 86 gap that remains is against unregistered marketing stills. Measurement fixes:

- spec 86: clean frames by default, `tune` in `R6_86_EXP` entries, and `R6_86_PICK=1` (the object at each
  view's corner);
- specs 67 / 70: full-range hub frames, via `e2e/hubFrame.ts`;
- the post chain: `aoPower` (research).

## Level (2026-12, the registered hub frames and spec 86)

The question: decoded full range, the registered hub frames are 0.5–1.25 EV brighter than the viewer over the
whole frame (§ Contrast). The published interior stills are not brighter, and the exteriors sit 2–3 EV under
the published aerial art (§ Look parity). Is the gap in the exposure, the tone curve, the radiance, or the
hub video?

**A fourth registered frame.** Unit 53's Calypso hub frame (`y11s2_hub_core_playgo.webm`, 5 s) is registered
in spec 67 as `calypso-court`:

- eye (49.45, −8.86, 32.66), fov 44.4°;
- engine yaw 67.7°: unit 53's 157.7° is measured from +X, and a yaw sweep in its workbench placed it.

Its regions leave out a signpost at x 480 … 560, a hub prop that is not in the map; `frameL` is the frame
without it. The other hub videos give no further interior: the y10s3 and y11s1 hub scenes were not located
in a map. The intro videos are cinematics, the tutorial video plays on a non-PvP map, and the invitational
broadcast is pre-Siege X.

**How the candidates separate.** Under the decoded model (§ Auto-exposure), a clamped exposure depends on
scale + key, and an in-range one on the key alone. A radiance scale (every light and the GI × 2) is the
scale's twin: it also moves the meter. Spec 67 renders tune variants on identical poses (`R6_67_EXP`).
log2(game / viewer), whole frame:

| Frame    | Metered / min EV | Shipped (unit 60) | Key +1 EV (`expoKey` −2.70) | Scale +1 EV (`expoScale` 2.35) |
| -------- | ---------------- | ----------------- | --------------------------- | ------------------------------ |
| Garage   | 0.25 / 1         | +0.92             | −0.02                       | +0.45                          |
| Kanal    | −0.54 / 0.5      | +1.25             | +0.37                       | +0.31                          |
| Fortress | 1.91 / 2         | +0.96             | −0.14                       | +0.86 (metered 2.91: in range) |
| Calypso  | 1.66 / 1.9       | +0.49             | −0.48                       | +0.23 (metered 2.64: in range) |

- **Not the radiance.** One step of scale lifts the meter of Fortress and Calypso into their range, and the
  key then takes the level back: Fortress gains 0.10 EV. No light, GI or unit scale brightens a frame that
  meters near its minimum EV by more than the step to that minimum. Fortress needs 0.96.
- **Not a display transform.** Quantile-quantile offsets, game minus viewer, p5 … p95 of the exposed log2
  luminance:
  - garage 0.40 → 1.54;
  - Kanal 1.79 → 0.35;
  - Fortress 0.85 → 1.23;
  - Calypso 0.67 → 0.10.

  They are not ordered by level the same way on any two frames, so no gamma, power or black offset fits.
  Means: 0.92 / 1.24 / 0.96 / 0.60.
- **A trap.** Block regressions of log2(game) on log2(viewer) favour a flattening power (§ Contrast's block
  slope). That is regression dilution: misregistration puts noise into the regressor, which biases the slope
  towards zero. A brightness-stage fit on blocks looked good, and the quantile comparison refuted it.
- **The brightness stage.** The final post pass (s02188) computes c' = max(c − k, 0) · s, then
  c' · Y'^(p − 1) with BT.601 luma, then saturates. Its k, s and p are the player's brightness setting, a
  CPU constant. RainbowSix.exe is packed (no readable strings), so the defaults are not in the data, and
  quantile-fitted (k, s, p) differ per frame.
- **Not the decode.** Limited range raises the residual SD on every frame (§ Contrast).
- **Not the menu world's settings.**
  - The menu world (`datapc64_r6_menuworld_playgo.forge`) names its own post settings: EV 3 … 4 with a LUT,
    10 … 10.25, 15 … 18, and one with no exposure block.
  - Like every map, it also names the shared defaults (EV 0 … 5, key 0.75).
  - Each hub frame sits at its own map's minimum-EV level (min EV 1 / 0.5 / 2 / 1.9). A single fixed
    exposure would scatter the needed log2 E by −1.5 … 0 across the four.
- **The key is.** One key offset brings all four within −0.5 … +0.4 EV (the rest is the frames' own
  structure, § Contrast). The quantile mean of the four is 0.93 EV.
- **A lead, not shipped: the per-map key.** Kanal's key is 0.6 and Calypso's 1 (the others 0.75). Corrected
  by log2(key / 0.75), the gaps become 0.92 / 0.92 / 0.96 / 1.01. The hub frames read as if every map ran
  key 0.75. That rests on four frames and two maps whose key is not 0.75. If it holds, the exposure block's
  last float is not the key the game applies, or the hub scenes override it.

**What changed.** Look switch `hubKey` (**on**; `lightingLook.ts` `HUB_KEY_EV` = 0.93, the mean above). It adds
0.93 EV to the key factor: 2^(−3.70 + 0.93) instead of unit 60's 2^−3.70 (`engine.tune({ expoKey })` still
sets the base). The room fills' reference exposure follows the key in use, so a fill keeps its exposed
level (§ Room fills). Switching the key relights the probes.

- Clamped frames brighten by 0.93 EV, and frames inside their map's range by the same amount.
- **Casualty: unit 60's fit.** Villa's map art (in range, key only) is now exposed 0.93 EV brighter than
  the fit; Outback's art (held at max EV) by the same amount. Unit 57 / 60 left open whether the map art
  runs the in-game chain. The hub frames are in-engine captures at a pose, so they outrank it here.

**Before → after on the final build.** Specs 67, 70 and 86 render `key60` (`look: { hubKey: false }`, unit 60's
key) beside the shipped look on identical poses. Spec 67, log2(game / viewer) of exposed values (640 × 360):

| Frame    | Whole frame                            | Regions, after                                                                                                                     |
| -------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Garage   | +0.92 → +0.05                          | window −0.98, wallL 0.68, brickMid 0.70, stairWall 1.67, ceilR −1.01, tube −1.28, floorFront 0.49, floorRight 0.17                 |
| Kanal    | +1.25 → +0.44                          | ceilLights 3.35, ceiling 0.77, screens 2.22, windows −0.50, deskFront 0.95, partition 0.49, floorMid −0.39, wallL 0.72, wallR 0.93 |
| Fortress | +0.96 → −0.06                          | wallL −0.39, wallC 0.22, wallR 0.08, ceilL −0.28, dome 0.18, fountain 1.07, floorL −0.59, floorR −0.09, stairs −0.25               |
| Calypso  | +0.49 → −0.41 (no sign: +0.58 → −0.30) | facade −0.26, wallL −0.55, wallR 0.73, medallion 1.81, stairsL −0.19, floorL −0.57, floorR −0.65, pool −1.72, sky −2.60            |

The `key60` columns reproduce the pre-change runs to 0.01 EV. What remains is each frame's own structure (§
Contrast): Kanal's glossy ceiling and screens, the garage's stair wall, and Calypso's pool and night sky,
which the viewer draws brighter than the hub does. Spec 70's `cur` and `legacy` match spec 67 (≤ 0.1 EV per
region). One variant per run can land in a different state: Kanal's `specR` read +0.46 EV over `cur` on the
final build, and on the base commit the garage's `legacy` read +1.12, with the same metered EV both times.
Each is a uniform shift of the whole frame, so it is a capture transient after a tune switch, not the
setting. It predates this change.

Spec 86 (exposed log2 mean of the clean views, 960 × 540; switch off → on):

| View           | Metered / adapted EV | Off   | On    | Δ     |
| -------------- | -------------------- | ----- | ----- | ----- |
| Chalet int2    | −2.84 / −0.5         | −7.07 | −6.12 | +0.96 |
| Chalet int3    | −2.08 / −0.5         | −6.27 | −5.23 | +1.05 |
| Clubhouse int1 | −0.04 / 1            | −5.36 | −4.44 | +0.93 |
| Clubhouse int2 | −0.53 / 1            | −5.83 | −4.90 | +0.93 |
| Clubhouse int3 | 5.1 / 4              | −3.69 | −2.74 | +0.95 |
| Outback int1   | 0.5 / 1              | −5.15 | −4.20 | +0.95 |
| Outback int2   | −0.92 / 1            | −6.48 | −5.51 | +0.97 |
| Outback int3   | 4.27 / 4             | −4.43 | −3.43 | +1.00 |
| Chalet ext1    | 4.9 / 4.9            | −4.23 | −3.16 | +1.07 |
| Clubhouse ext1 | 2.8 / 3.4            | −4.86 | −3.93 | +0.93 |
| Outback ext1   | 6.43 / 4             | −1.98 | −0.93 | +1.05 |

Chalet's view under a tree (metered 4.08, inside its range; § Contrast) is left out. In the full run its
"on" shot caught the dark one of its two states (−6.44 against −3.89 off). A Chalet-only re-run gave
−3.89 → −2.79 (+1.10) on the same view, and +0.96 … +1.09 on the others.

- **Interiors.** The median of the eight moves from −5.60 to −4.67 (range −6.12 … −2.74). The published
  stills: Chalet −5.12, Clubhouse −5.64, Kafe −3.8, Border −2.3, Bank −2.6. The viewer now sits inside their
  spread, above the two showpiece halls of these maps and below the three lit ones. The stills are
  unregistered marketing frames, so they bound the level; they do not fit it.
- **Exteriors** close about 1 EV of their 2–3 EV gap to the aerial art: Chalet −3.16 against −2.33,
  Clubhouse −3.93 against −0.57, Outback −0.93 against 0.04. Marketing art need not run the in-game chain
  (unit 57), so the rest is not chased.
- **Spread** changes by 0.45 EV at most (the tone curve's toe and shoulder).

## How the viewer renders it (units 38, 47, 53, 57, 60, 62, 65)

- **Cache**: the MapScene build writes `lighting.json` (lights, volumes, sky estimate, environment) and
  `lighting-gi.bin` (atlases + per-probe summaries, then the 16 KiB LUT strip) next to the scene
  (`LIGHTING_VERSION` 3), and the sky panorama's BC6H blocks in `lighting-sky.bin` (unit 53). The
  manifest gets `lighting: MapLightingRef` (`packages/shared/src/contracts/lighting.ts`).
- **GPU**:
  - the irradiance atlases stay BC6H (`EXT_texture_compression_bptc`, uploaded as-is);
  - the distance atlases are resampled from 16² to 8² per probe on low, medium and high (native 16² on
    ultra). Every preset keeps the visibility test: without it the exterior probes leak sky light
    through walls;
  - all volumes are packed into one atlas set and sampled per fragment with the RTXGI weights, at each
    volume's own normal and view bias (unit 70; `engine.tune({ giBias: 0 })` restores unit 38's fixed one);
  - reflections read the probes along R below roughness 0.6 and along N above it (unit 38; since unit 70
    the cutoff is the `specRough` tune key, above 1 = R everywhere as in the game);
  - the shader patch goes in after three's `lights_fragment_maps` (`lightingShader.ts`).
- **Sun and sky** (unit 47): the map's sun when its sky settings have one (direction, colour, π · lum(colour)
  in GI units), else the unit-38 estimate from the GI sky (`sunFromSky`); Tower (night) and the private
  casino store a black sun and keep the estimate. Sky up / down irradiance: the probes, else the SH.
  Since unit 53 a black sun with a valid direction is data (Calypso: the sun sits on the horizon).
- **Visible sky and environment map** (unit 53): the map's panorama, turned to its stored azimuth and
  scaled by its intensity, is the sky dome and the source of the outdoor env / reflection map (PMREM);
  below the horizon the dome fades to the ground colour. Maps without one keep the analytic dome
  (`engine.tune({ dataSky: 0 })` forces it).
- **Sun shadow coverage** (unit 53): the static shadow map covers the map core plus a margin of
  12 m / tan(elevation) − 20 m (0–200 m), so the long shadows of a low sun land: Villa (4°) 152 m,
  texel 0.08 → 0.18 m at 2048²; Outback (50°) none. `engine.tune({ shadowReach })` overrides it.
- **Lamps** (unit 65: clustered forward, `lightingPool.ts` + `lightingClusters.ts`):
  - **Per frame.** Every realtime light whose influence box (the range sphere ∩ the clip box widened by
    0.3 m) meets the view frustum is drawn, up to 256 (`MAX_FRAME_LIGHTS`), strongest first by intensity
    / d². Newly visible lights fade in over 0.25 s.
  - **Cells.** 16 × 9 screen tiles × 24 log-depth slices (0.25–250 m). A light is listed in a cell when the
    cell's bounding sphere meets its range sphere (view space) and its influence box (replay frame).
  - **Per-cell cap.** The quality preset's light count (16 on high). A full list replaces its weakest
    entry by intensity / d² from the cell centre.
  - **Upload.** The records, headers and index lists share one RGBA32F 2048 × 16 data texture with the
    GI volume table, so materials add no sampler. Only the changed rows are uploaded.
  - **Cost.** At the Clubhouse garage pose: 62 lights, 2,510 used cells, a mean of 6.2 lights per used cell,
    1 (light, cell) pair over the cap, and 1.6 ms of CPU binning.
  - **Hooks.** `lighting.pool` lists the candidates (uid, score, picked); `lighting.clusters` gives the
    stats.
  - Intensity I = Φ/4π · lum(colour) for points and spots (Frostbite convention, colour as stored:
    unit 38 normalised colours to unit luminance, which made saturated blue lamps 4–6× too strong),
    × lamp scale.
  - Range window `(1 − (d/r)⁴)²`, clip box, spot smoothstep.
  - Near-field clamp at 0.3 m.
- **Emissive** (unit 65, `map/materials.ts`, `map/shaderChunks.ts`):
  - intensity = strength × K, K ≈ 16.5 exposed units per strength (§ Unit 65 on the registered frame);
  - scene-referred materials (w = 1) are × the exposure per game HDR unit (adapt · 2^−expoScale, the
    shared `r6EmissiveGain` uniform);
  - `engine.tune({ emissive })` scales every map emissive (research only).
- **Lamp scale** (GI units per lux): `LAMP_GI_PER_LUX` = 1.0e-4 on every map with GI, measured from the
  mode-2 lamps baked into the probes (§ Local lights). Without GI: unit 38's per-map rule.
- **Exposure**: the post chain meters the HDR frame (centre-weighted log average, async read-back,
  current for 8 chain frames). The result is folded into the light intensities, so unlit markers and
  outlines are not exposed. Models:
  - **data model** (unit 57, default where the map has exposure data and the post chain runs): the
    game's auto-exposure (§ The game's display chain and auto-exposure) with the map's compensation,
    EV range, adaptation times and key. The scale (log2 s = 1.35) and the key factor (log2 = −3.70; unit 60) are
    fitted (`engine.tune` `expoScale`, `expoKey`). Look switch `hubKey` (on) adds 0.93 EV to the key factor,
    fitted on the registered hub frames (§ Level). `dataExpo: 0` uses the law below on every map.
  - **law** (unit 57, maps without exposure data): log2 E = 1.24 − 0.541 · log2 L, unit 53's form refitted
    through the game's display chain.
  - **unit 53** (`dataTone: 2`, for A/B):
    E = 2^A · L^−α on the metered scene luminance L (GI units), A = 3.81, α = 0.521, then the map's
    curve unscaled. One global fit to 4 game frames on 3 maps (Calypso hub gameplay, Calypso / Outback /
    Villa map art), 0.36 EV RMS; Calypso alone would give α ≈ 0.77
    (docs/units/53-lighting-reference.md). No interior game frame is among them.
  - **key model** (units 38 / 47; low preset, maps without a curve, `dataTone: 0`):
    EV = EV_ext + 0.82 · (EV_scene − EV_ext), key 0.2, eye-tuned; ACES + grade.
  - Without the post chain (low) the scene level is estimated from the probes plus the lamps around the
    camera. The lamp weight was refitted at the unit-47 lamp scale: 0.02 (was 0.33), 0.81 EV RMS
    over 56 player-camera frames of Outback and Villa. It is near zero because the bakes already hold
    the lamps' light.
  - Overhead / orthographic views use the exterior level (× `orthoKey`) plus an ambient floor (30 % of
    the open-air irradiance) so floors under the clipped storeys stay readable. Under the game exposure
    they take the law, not the map's auto-exposure: they are not a game camera, and the map's range
    would hold their exterior level at max EV (Outback overhead 0.38 mean L against unit 53's 0.17).
- **Haze**: fog colour = the map's haze hue (sRGB pick → linear, unit luminance) × the horizon luminance;
  density is still unit 38's guess.
- **Tone curve**: the game's display chain (unit 57, default): x / (0.977096 x + 1.465643) per channel,
  encoded with 1 / 2.2, vignette, then the map's LUT in that encoding. `dataTone: 2` keeps unit 53's
  look: the map's Hable curve (operator 6); ACES (Hill
  fit, same pre-scale as three) with a mild grade on maps without one, on low and with
  `dataTone: 0`. Vignette, bloom, SSAO either way. Unit 47 kept the curve off because, anchored at the
  ACES key, the flat PvP curve halved contrast. With the fitted exposure the curve sits where the game
  puts it: the histogram distance to the game frames drops from 6–10 to about 1 on Calypso and Villa
  (Outback 1.3 → 1.5, less saturated than its map art).
- **Grading**: the map's 16³ LUT is applied to the display colour after the sRGB encode (2 texture
  fetches, post pass only, so the material sampler budget is unchanged); maps without one skip it. The
  low preset (no post chain) has neither.
- **Sun bounce** (unit 60, `lightingBounce.ts`): once per map / sun change the probes are relit with the
  sun the way `DDGIProbeUpdateCS` does it (§ Probe rays and the missing sun): a reflective shadow map from
  the sun's shadow camera (diffuse · N·L through the materials' own shading), the radiance of every probe
  ray's hit (its mean distance; texels at the ray length are sky), a cosine gather into an R11G11B10F
  atlas with the bake's layout, plus the bake; 3 bounces by default (`engine.tune({ sunBounce })`, 0 =
  the bake). A hit gets sun only when the RSM sees it and the RSM surface faces the probe. The normal
  comes from the RSM depth. Without that test, sun leaks through roofs thinner than the depth tolerance
  onto the ceilings below: up to 32× on Outback's interior probes, and a lit corrugated roof underside
  in fpv. Not on presets without the sun shadow or the post chain. On Outback the open-ground probes'
  downward irradiance rises 2.3–4× (0.12–0.15 × the horizontal sun on the most open ones, about the red
  dirt's albedo). Sky directions and enclosed probes stay within 1–2 % of the bake. After 3 bounces,
  probes under roofs near openings gain 1.1–1.3× upward.
- **Room fills** (unit 62, `lightingBounce.ts` `roomFills`): the relight's Pass A adds each bake-only
  light's Φ · colour / A (A = its clip box's surface) × `LAMP_GI_PER_LUX` × 2^s / E_min to the probe-ray hits
  in its box (§ Room fills and the probe update's light loop); `engine.tune({ fill })` is a gain on it
  (`FILL_GAIN` 1, the prediction). Only where the sun bounce runs.
- **SSAO in first person** (unit 60): the viewmodel clears the depth buffer mid-frame; the chain keeps
  the world's depth just before that clear and runs the SSAO over two layers, the arms and weapon with
  their own projection and a 0.08 m radius, the world with the camera's.
- **SSAO composite**: the HDR frame × lerp(1, ao^p, 0.55), the game's world-resolve form with p = 1
  (`engine.tune({ ao, aoPower })`; the game's strength and power are CPU constants, § Contrast).
- **Look switches** (spec 86, `lightingLook.ts`, `engine.experiment({ look })`): `diffuseEnergy` (on) draws the
  diffuse without three's Fresnel / multiple-scattering loss, as the game's world resolve does; `meter` (off
  until the key is refitted) meters every pixel the same within the game's EV100 −10 … 21 (§ Look parity);
  `hubKey` (on) raises the exposure key factor by 0.93 EV to the registered hub frames' level (§ Level).
  Unit 132 adds `gameBloom` (the game's bright pass and energy-moving composite, § SDR display chain),
  `whiteBalance` (a Bradford white balance before the curve) and `gameSpecular` (the game's normalised
  Blinn-Phong direct specular without Fresnel); defaults and numbers in docs/units/132-bloom-grade.md.
