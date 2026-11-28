# Unit 47 — lighting match

Unit 38's lighting estimated the sun, the lamp brightness and the look by eye. This unit replaces the
estimates with the game's own data wherever the forge has it, and measures the result against the map art.

What changed:

- **Environment.** The map's sun (direction, colour, strength), sky ambient, haze colour, tone curve and
  16³ grading LUT come from two settings resources that the GI manager names, decoded for every PvP map.
- **Lamps.** They are lit at one constant measured in the GI bakes, 1.0e-4 GI units per lux on every map,
  and their stored colours scale the power as they are.
- **Blue cast: a bug, now fixed.** Unit 38 normalised lamp colours to unit luminance, so saturated blue
  lamps came out 4–6× too strong. On Outback the rule-based lamp scale was a further 8.3× too high
  (8.26e-4 against the measured 1.0e-4).
- **Tone curve.** The map's Hable curve is decoded but stays off by default. The game's exposure model is
  not decoded, and with our anchor the curve halves contrast and saturation against the art. ACES stays.
- **Reflection probes: not found.** No cube textures are in the map forges.

Measured against the Outback map art, the shipped look ("data") improves on unit 38 ("legacy") in every
colour metric:

- saturation 0.56 against 0.38 (art 0.65);
- red chromaticity 0.58 against 0.49 (art 0.68);
- per-region colour error 11.7 against 22.9 levels;
- shadow registration 0.53 against 0.46.

The one regression is contrast: it overshoots the art by 0.26 stops, where unit 38 was within 0.01.

On Villa (a 4° dusk sun) the art could not be registered, so only indicative numbers are given (see
"Findings"). The data sun gives the dusk look of the art, but it over-saturates.

## What was built

### Forge: environment settings (`packages/forge/src/lighting/environment.ts`)

- `parseEnvLinks` / `pickEnvLink`: the GI manager entity's `u32 0x9B40740A, u64 post, u64 sky` links.
  Every PvP world has 3–6, and some name shared defaults (menu world, `datapc64.forge`). The pick: valid
  resource kinds, then settings in the world's own forge, then the entity with the most GI links, then
  the lowest uid. This fixes Plane, Tower, Favela and University, where a GI manager names the shared
  set.
- `parseSkySettings` (`0xC0B4A68F`):
  - sun compass azimuth / elevation, ground colour (@12) and top-of-atmosphere colour (@48);
  - the sky SH9 (component `0xAA44A2BA`, Unity packing);
  - the haze colour (component `0x3EDFDB99`, 8-bit sRGB pick);
  - unknown floats kept as `raw`.
- `parsePostSettings` (`0x06D0D040`): the tone operator and Hable A–F, W (component `0x2F050A23`), plus
  the grading spec (component `0xDD20F8A5`).
- `readGradingLut`: spec → TextureMap → 256×16 BGRA8 tier → RGBA bytes.
- `extractEnvironment` runs inside `extractLighting` (0.2–5.7 s per map). The LUT strip is appended to
  `lighting-gi.bin`, so maps without GI still get a bin when they have a LUT. Notes record which set was
  used.
- `LIGHTING_VERSION` 1 → 2, so cached scenes re-extract their lighting.
- Tests:
  - `environment.test.ts`: synthetic resources;
  - `lighting.real.test.ts` › "real map environment (unit 47)": the 7 corpus maps (`R6_REAL=1`),
    checking sun elevation / azimuth, the tone constants, LUT presence and a rising grey diagonal, and
    that the data sun is within 35° of unit 38's GI estimate.

### Contract (`packages/shared/src/contracts/lighting.ts`, additive)

- `MapLighting.environment?: MapEnvironment`, made of:
  - the entity and resource uids;
  - `sun?: MapSun`: azimuth, elevation, direction, colour, base colour, raw;
  - `skySH?`;
  - `haze? { color, raw }`;
  - `tone?: MapToneCurve`: type, Hable a–f, w, raw;
  - `lut?: MapColorLut`: uid, size 16, data view rgba8 256×16.
- The `MapLight.color` doc now states the convention: the colour scales the power as stored.

### Renderer

- **Sun** (`lighting.ts` › `sunFromEnvironment`):
  - direction and colour as stored;
  - strength π · lum(colour) in GI units (see Findings);
  - sky up / down from the probes, else from the SH (`shIrradiance`);
  - maps with a black sun (Tower at night, the private casino) and maps without settings keep unit 38's
    `sunFromSky`.
- **Lamps** (`lightingPool.ts`, `lighting.ts`):
  - intensity Φ/4π · lum(colour), with the colour's hue uploaded at unit luminance;
  - scale `LAMP_GI_PER_LUX` = 1.0e-4 on every map with GI;
  - maps without GI keep unit 38's rule.
- **Haze**: fog colour = the map's haze hue (linear, unit luminance) × the horizon luminance. Density is
  still unit 38's.
- **Post look** (`post/look.ts`, `post/shaders.ts`, `post/PostPipeline.ts`):
  - the rig hands `{ hable, lut }` to the post chain through a per-renderer registry, so `Engine.ts`
    needs no change;
  - the LUT is applied to the display colour after the sRGB encode: 2 fetches in the composite;
  - the Hable path is in the composite (anchored: the metered key 0.2 lands where ACES puts it) but runs
    only with `engine.tune({ dataTone: 1 })`.
- **Look-dev switches** (`engine.tune`), each 1 = data (default) and 0 = unit 38's behaviour:
  `dataSun`, `lampData`, `dataHaze`, `dataLut`. Also `dataTone`: 0 by default, 1 = the map's curve.
- **Stats**:
  - `engine.lighting` › `lighting.environment { sun, tone, lut, haze, lamps }`;
  - `post { tone: 'hable' | 'aces', lut, toneScale }`.
- Tests: `lightingEnv.test.ts` (sun, SH, lamp colour convention, constant bounds), `post/look.test.ts`
  (curve normalisation, anchor, LUT lookup, registry). `lightingData.test.ts` was updated for the colour
  convention.

### E2E (`apps/desktop/e2e/47-lighting-match.spec.ts`, real data only)

- Per time × view, it renders each variant back to back in one session.
  - `data`: the shipped look.
  - `legacy`: everything at unit 38's estimates.
  - Extra variants come from `R6_47_VARIANTS`, as overrides of `data`.
  - Each screenshot waits until the eye adaptation has settled (< 2 % change over 0.7 s).
- With `R6_47_ART` + `R6_47_POSE`, it takes a top-down free-camera canvas shot (HUD hidden, fog off).
  Before the first variant it waits 20 s, so textures stream in and the meter settles.
  `R6_47_ART_CROP` < 1 compares only the art's central part.
- It registers the shot to the map art by brute force in the page: 8 rotations / mirrors × scale × shift,
  scored by NCC of log-luminance gradient magnitudes, coarse at 64 px then fine at 256 px.
- Metrics (in `compare.json`):
  - mean luminance, channel means, saturation, 32-bin luma histogram EMD, 3×3 regional stops / RGB;
  - exposure-free: contrast (std of log2 luminance), log-histogram shape EMD around each mean, linear
    chromaticity, and regional pattern (|region stops − global stops|).
- Console shader / link errors fail the test. `R6_47_BENCH=1` adds an interleaved
  `engine.bench` (3 × 120 frames per variant).

## Findings (numbers)

### The blue cast is a bug (fixed)

Outback R02 at t = 30.04 s (fpv, at the rolling shutter by the garage) and the t60 party room
(follow3p):

- **Two blue lamps.** 1,600 lm (0.006, 0.133, 1.0) at (55.0, 16.1, 38.9) and 450 lm (0.043, 0.212, 1.0)
  at (66.9, 10.8, 32.5). Unit 38's pool normalised colours to unit luminance, which boosted them
  1/lum = 5.9× and 4.7×.
- **The bake contradicts that normalisation.** Coloured lamps only fit the GI bake if the engine
  multiplies the stored colour by the power as is (see "Lamp scale").
- **The lamp scale was too high.** Unit 38's per-map rule (median interior probe / 16) gave Outback
  8.26e-4, against the measured 1.0e-4.
- **Result** (screenshots in "E2E evidence"):
  - the shutter is lit warm by the garage's own lamps;
  - the t30 fpv frame goes from channel means 32/48/61 (blue over red) to 84/72/27;
  - the party room keeps its coloured party lights (data), now in proportion.

### Lamp scale: 1.0e-4 GI units per lux, measured in the bakes

**Method** (research scripts, not shipped).

- **Which probes.** Every active fine-volume probe (spacing ≤ 1.5 m) that meets all of these:
  - 0.75–3 m from a realtime lamp;
  - inside the lamp's clip box and spot cone;
  - its own distance texel towards the lamp is at least the lamp distance minus 0.3 m (it sees the lamp).
- **The measurement.** For each such probe:
  - signal: GI irradiance towards the lamp minus away from it;
  - expected illuminance: Φ · lum(colour) / (4π d²);
  - k = signal ÷ expected illuminance.
- **Control.** The same with each lamp moved 3 m and 4 m.
- **Result.** Only the mode-2 lamps (`raw.mode` 2, about half) show a signal. Modes 0 / 1 and the
  20,000+ lm bake fills show none.

| Map        | Probes | Median k | Control 3 m / 4 m   | Unit 38 rule |
| ---------- | ------ | -------- | ------------------- | ------------ |
| Outback    | 3,952  | 1.02e-4  | −0.21e-4 / −0.01e-4 | 8.26e-4      |
| Clubhouse  | 1,660  | 0.95e-4  | −0.02e-4 / 0.30e-4  | —            |
| Villa      | 1,785  | 1.01e-4  | 0.20e-4 / 0.09e-4   | —            |
| Bank       | 1,253  | 1.47e-4  | 0.10e-4 / 0.12e-4   | —            |
| Nighthaven | 6,133  | 0.56e-4  | 0.00e-4 / 0.01e-4   | —            |

- **One constant fits all maps.** The engine converts lumens to GI units with a single factor, about
  1.0e-4 (±40 %). With unit-luminance colours the medians spread more (0.42–1.02e-4).
- **The stored colours scale the power as is.** Some lamps only make sense that way, for example
  (0.119, 0.017, 0.028) at 1,019 lm.
- **Part of the signal is bounce.** For bright lamps, k rises with distance (0.75–1.5 m against
  1.5–3 m), so the constant may be high by the bounce share.

### Sun from the sky settings

| Map       | Compass az / el (°) | Replay az: data / unit 38 | Colour (linear)       | LUT | Tone curve      |
| --------- | ------------------- | ------------------------- | --------------------- | --- | --------------- |
| Outback   | 37.1 / 50           | 52.9 / 81.9               | (0.170, 0.137, 0.098) | yes | shared flat     |
| Villa     | 30 / 4              | 60 / 55                   | (0.306, 0.106, 0.016) | yes | shared flat     |
| Clubhouse | 36 / 45             | 54 / 56.8                 | (0.262, 0.183, 0.084) | no  | Hable published |
| Border    | 70.6 / 4            | 19.4 / 20.5               | (0.805, 0.374, 0.069) | no  | shared flat     |
| Kafe      | 65 / 1.2            | 25 / 29                   | (0.259, 0.068, 0.000) | yes | Kafe variant    |
| Chalet    | 135 / 15            | −45 / −37.6               | (1.000, 0.334, 0.124) | yes | Hable published |
| Oregon    | 223.7 / 6.9         | −133.7 / −142.5           | (0.071, 0.031, 0.009) | yes | shared flat     |

- Tower stores elevation −20° with a black colour (night), and the private casino a black colour: both
  keep the estimate.
- Unit 38's GI-sky azimuth was within 9° on 6 maps; it was 29° off on Outback.
- **Strength.**
  - The colour sits beside the sky SH. The SH evaluates to irradiance / π (Unity's convention): × π, it
    is 0.65× the probes' sky (same hue).
  - Reading the colour in the same convention gives E_sun = π · lum(colour): Outback 0.443, against
    unit 38's 0.261 and 0.141 at × 1. On the ground that is a sun : sky ratio of 6.8 : 1 (2.2 : 1 at × 1).
  - Against the art (Outback, exposure-free metrics, same session), × π beats × 1 on:
    - histogram shape EMD 0.141 against 0.252;
    - red chroma 0.566 against 0.550 (art 0.68);
    - saturation 0.536 against 0.502;
    - registration 0.532 against 0.511.
  - × π overshoots contrast by +0.18 stops, where × 1 undershoots by −0.10.

### Tone curve: decoded, off by default

- **Operators.** Operator 6 (every PvP map) is Hable's rational curve with the map's A–F and W = 100:
  - Clubhouse, Chalet and Viperstrike carry Hable's published constants;
  - Kafe carries a variant;
  - most maps share a much flatter set, (0.002, 0.075, 0.25, 0.02, 0.175, 5).
- **What is missing.** The game's exposure model is the rest of the component: a key of 0.18, a 33-bin
  per-EV compensation array and an EV range. It is not decoded, because it needs the game's meter in
  absolute units.
- **Our anchor.** We anchor the curve so the metered key lands where ACES puts it (Outback scale 13.8).
  The shared flat curve then has a log-log slope of 0.51 at the key, against 1.19 for ACES. 3.3 stops
  under the key it is 2.8 stops brighter than ACES.
- **Against the art.**

| Outback, vs art      | Contrast (Δ std log2 L) | Shape EMD | Saturation (art 0.65) | Red chroma (art 0.68) |
| -------------------- | ----------------------- | --------- | --------------------- | --------------------- |
| shipped (ACES + LUT) | +0.26                   | 0.165     | 0.56                  | 0.58                  |
| map curve + LUT      | −0.51                   | 0.353     | 0.32                  | 0.46                  |
| unit 38              | +0.01                   | 0.191     | 0.38                  | 0.49                  |

The screenshots agree: the map curve gives a milky, flat frame (`*-hable.png`). Using it would need
the exposure model; until then ACES stays and the curve is one switch away.

- **Grading LUT.** The LUT is pure display-space data, so it applies without the exposure model.
  - Outback mean |Δ| 6.3 / 255: warm shadows, cool highlights.
  - Against the art (ablation, same session): saturation 0.502 against 0.450 without it, and regional
    colour error 14.1 against 17.1 levels.

### Art comparison

Pose: top-down free camera, fov 40°, t = 5 s, fog off. Regions are the 3×3 grid of the registered art.

**Outback** (`outback-final`, art `ui/mapart/441825219764.png`, coverage 99 %):

| Metric                               | Art                | Shipped            | Map curve          | Unit 38            |
| ------------------------------------ | ------------------ | ------------------ | ------------------ | ------------------ |
| Registration score (gradient NCC)    | —                  | 0.532              | 0.540              | 0.464              |
| Mean luminance (linear)              | 0.167              | 0.199              | 0.203              | 0.192              |
| Channel means (sRGB)                 | 156 / 93 / 53      | 152 / 107 / 67     | 140 / 119 / 96     | 141 / 109 / 89     |
| Saturation                           | 0.653              | 0.562              | 0.317              | 0.376              |
| Luma histogram EMD (bins)            | —                  | 1.29               | 2.27               | 1.37               |
| Regional colour error (mean, levels) | —                  | 11.7               | 28.7               | 22.9               |
| Contrast (std log2 L)                | 1.03               | 1.29               | 0.51               | 1.04               |
| Shape EMD (stops)                    | —                  | 0.165              | 0.353              | 0.191              |
| Linear chromaticity r / g / b        | 0.68 / 0.23 / 0.09 | 0.58 / 0.29 / 0.13 | 0.46 / 0.33 / 0.21 | 0.49 / 0.30 / 0.21 |
| Regional pattern (stops)             | —                  | 0.135              | 0.151              | 0.148              |

The art is far more saturated than any render: its earth is near-pure orange. The render's outer
terrain outside the playable area is grey, with placeholder meshes (left third of `compare-*.png`),
and that caps every colour metric. It is a geometry / material gap, not a lighting one.

**Villa** (`villa-final`, `villa-core`, art `ui/mapart/409325881472.png`) has a different light: the
data sun stands 4° above the horizon in deep orange (0.306, 0.106, 0.016), where unit 38 estimated 18°
and a weak sun (0.04). The art is a dusk image with long tree shadows and a dark ground (mean
luminance 0.05).

- **Registration failed.** Scores were 0.15–0.19 on the full art and 0.03–0.12 on its central 60 %
  (`R6_47_ART_CROP=0.6`, eye 220 m), with orientations differing between variants. The art blanks the
  villa's footprint with a flat blob, and the render's terrain outside the core is broken. With the 4°
  sun, that terrain lies outside the core-fitted shadow map, so it is lit unshadowed at a grazing angle
  in bright streaks (`villa-final\pose-data.png`; unit 38's 18° sun shows less of it).
- **The registered metrics are not valid.** Whole-frame statistics of the core view are indicative only:

| Villa core view (unregistered) | Art         | Shipped     | Map curve   | Unit 38 sun only | Unit 38     |
| ------------------------------ | ----------- | ----------- | ----------- | ---------------- | ----------- |
| Mean luminance                 | 0.074       | 0.165       | 0.164       | 0.217            | 0.224       |
| Saturation                     | 0.585       | 0.815       | 0.579       | 0.545            | 0.608       |
| Contrast (std log2 L)          | 1.63        | 1.96        | 0.94        | 2.30             | 2.35        |
| Shape EMD (stops)              | —           | 0.30        | 0.58        | 0.58             | 0.59        |
| Linear chromaticity r / g / b  | .59/.28/.13 | .68/.25/.07 | .59/.30/.11 | .58/.27/.16      | .62/.25/.13 |

- **What the numbers say.**
  - The data sun brings the contrast and histogram shape closest to the art, but over-saturates (0.82
    against 0.59): the stored sun colour is very red.
  - Every render is 1.2–1.6 stops brighter than the dusk art, because our adaptation lifts a low-sun
    exterior. That is the exposure-model gap again.
- **What the screenshots show.** The overhead view (`t60-overhead-data.png` against `-legacy.png`) has
  the art's dusk character: long shadows across the courtyards and a dark ground, where unit 38 shows a
  warm afternoon.

### Interiors

Shots are taken once the eye adaptation has settled (`settle` in the spec: < 2 % change over 0.7 s). An
earlier run used a fixed 2.5 s wait, and its first variant after each seek was still adapting (Villa
t90 follow3p: adapt 959 against 1,728 once settled). Its interior numbers are not used.

- **The meter.** With the measured lamp constant, Outback's metered interior scene luminance drops
  1.2–1.6 stops (t30 follow3p: meter 1.6e-4 against 4.7e-4). Unit 38's partial adaptation passes
  18 % of that to the screen, 0.2–0.3 stops: EV = EV_ext + 0.82 · (EV_scene − EV_ext).
- **The frame.** On screen the change runs from 1.1 stops darker to 0.7 stops brighter. The boosted
  coloured lamps and the over-bright hot spots are gone, and the stronger data sun raises the exterior
  level the adaptation leans towards.

| Outback 3D view (no HUD) | Shipped: lum / sat / RGB   | Unit 38: lum / sat / RGB   | Δ stops |
| ------------------------ | -------------------------- | -------------------------- | ------- |
| t30.04 fpv               | 0.081 / 0.71 / 84·72·27    | 0.051 / 0.64 / 32·48·61    | +0.67   |
| t30.04 follow3p          | 0.050 / 0.84 / 69·50·12    | 0.068 / 0.60 / 45·53·53    | −0.44   |
| t60 follow3p             | 0.055 / 0.56 / 64·45·49    | 0.121 / 0.55 / 61·68·81    | −1.14   |
| t60 fpv                  | 0.063 / 0.63 / 80·44·45    | 0.111 / 0.66 / 63·60·72    | −0.82   |
| t90 follow3p             | 0.069 / 0.81 / 85·47·19    | 0.128 / 0.60 / 94·67·41    | −0.89   |
| t90 fpv                  | 0.091 / 0.88 / 99·47·17    | 0.121 / 0.81 / 106·57·31   | −0.41   |
| t30.04 overhead          | 0.273 / 0.31 / 141·123·104 | 0.252 / 0.23 / 137·121·108 | +0.12   |
| t60 overhead             | 0.254 / 0.37 / 137·116·95  | 0.238 / 0.27 / 135·116·101 | +0.09   |
| t90 overhead             | 0.233 / 0.42 / 133·108·87  | 0.220 / 0.33 / 129·108·93  | +0.08   |

The blue cast shows in the unit 38 column: blue over red at t30.04 (32·48·61) and in the party room
at t60 (61·68·81). The adaptation constant 0.82 was tuned by eye together with lamps 8× too bright,
and no data says how far the game adapts (see "Known gaps").

Villa's lamp scale barely changes (unit 38's rule gave 8.4e-5), and its lamps are warm whites. There the
interiors are a uniform 0.2–0.25 stops darker and a little less red than unit 38's, from the stronger
exterior level the adaptation leans towards. The overhead views keep their brightness and lose some
saturation (`villa-settled`).

| Villa 3D view (no HUD) | Shipped: lum / sat / RGB | Unit 38: lum / sat / RGB | Δ stops |
| ---------------------- | ------------------------ | ------------------------ | ------- |
| t30.04 follow3p        | 0.139 / 0.78 / 133·74·34 | 0.164 / 0.85 / 149·77·27 | −0.24   |
| t30.04 fpv             | 0.123 / 0.80 / 128·62·31 | 0.148 / 0.87 / 145·64·24 | −0.27   |
| t60 follow3p           | 0.104 / 0.81 / 123·62·27 | 0.126 / 0.89 / 141·65·20 | −0.28   |
| t60 fpv                | 0.115 / 0.77 / 129·68·33 | 0.137 / 0.85 / 146·71·27 | −0.25   |
| t90 follow3p           | 0.167 / 0.82 / 148·77·30 | 0.194 / 0.90 / 165·79·20 | −0.22   |
| t90 fpv                | 0.166 / 0.84 / 146·75·25 | 0.197 / 0.92 / 165·79·16 | −0.25   |
| t30.04 overhead        | 0.106 / 0.38 / 87·69·57  | 0.104 / 0.45 / 93·68·55  | +0.03   |
| t60 overhead           | 0.128 / 0.38 / 96·76·64  | 0.127 / 0.45 / 104·75·62 | +0.01   |
| t90 overhead           | 0.160 / 0.37 / 108·86·73 | 0.158 / 0.44 / 117·85·71 | +0.02   |

### Reflection probes: not found

- **Textures.** None of the 304 TextureMap headers in Outback's forge has depth or face count above 1,
  so there are no cube textures.
- **HDR textures.** There are 4: the 4096×2048 sky panorama `447053687717` and 3 others, none named by
  the GI manager, a volume or a room entity.
- **Settings.** Neither settings resource names a reflection texture.
- **Fallback.** Reflections stay as unit 38 built them: GI along the reflection vector, and PMREM sky
  outside.

### Frame cost

**What changes per frame.**

- **GPU.** The composite shader gains two uniform branches, and, on a map with a LUT, 2 texture fetches
  per pixel in the full-screen post pass. No map-material shader changes: no new samplers (the material
  budget stays at 9 of 16).
- **CPU.** A few uniform sets per frame (`applyLook`). Loading adds the environment parse (0.2–5.7 s per
  map at extraction, cached) and one 16 KiB LUT upload.

**The machine was loaded throughout.** The game itself (`RainbowSix.exe`, 3.3 GB, running since 19:32)
shared the GPU, another unit's Electron e2e was running, and CPU load was 73–74 %. Every frame rate
below is far under unit 46's idle-machine numbers. The comparisons are interleaved, and draw and
triangle counts are the stable signal.

**Real Outback** (R02, 1600×900, high): `engine.bench`, 3 interleaved reps × 120 frames per variant
(`outback-settled\evidence.json`).

| Variant          | Synced ms / frame (3 reps) | Mean | Draw calls | Triangles |
| ---------------- | -------------------------- | ---- | ---------- | --------- |
| shipped (data)   | 43.7 / 35.2 / 44.9         | 41.3 | 1,033      | 4,117,714 |
| map curve        | 39.4 / 37.0 / 48.6         | 41.7 | 1,033      | 4,117,714 |
| unit 38 (legacy) | 36.5 / 41.1 / 50.1         | 42.6 | 1,033      | 4,117,714 |

**Stress scene** (`24-engine.spec.ts`, mock map, high): phase4-close build against this branch, run
base, mine, base, mine (`%TEMP%\r6-e2e\47\ab\`).

| Build      | Aerial fps / ms | Street fps / ms | Inside fps / ms | Draws (aerial / street / inside) |
| ---------- | --------------- | --------------- | --------------- | -------------------------------- |
| base run 1 | 16.9 / 53.3     | 18.9 / 39.0     | 21.1 / 41.7     | 1,217 / 1,271 / 881              |
| mine run 1 | 15.5 / 35.1     | 23.7 / 32.7     | 23.6 / 28.1     | 1,217 / 1,271 / 879              |
| base run 2 | 15.9 / 41.7     | 18.8 / 34.4     | 19.7 / 35.2     | 1,212 / 1,271 / 879              |
| mine run 2 | 15.7 / 39.4     | 21.0 / 30.5     | 27.1 / 29.5     | 1,214 / 1,271 / 879              |

**The gates.**

- **`24-engine.spec.ts`.** The mock MapScene and context-loss tests pass. "Stress scene holds 60 fps"
  **fails** its unchanged 58 fps threshold in all four runs, the phase4-close base included. That is
  the loaded machine, not this change: mine is no slower than the base. It needs a rerun on an idle
  machine; unit 46 measured 66–92 fps there.
- **`46-frame-cost.spec.ts`** passes (13.6 / 22.3 / 21.3 fps under the same load).

## E2E evidence

All outputs are under `%TEMP%\r6-e2e\47\` (screenshots show player names: never committed). The asset
cache is a copy, `%TEMP%\r6-e2e\47\assets`.

- **Outback**, `shots\outback-settled\` (the evidence set): round
  `Match-2026-11-26_20-04-49-3440-R02.rec`, art pose eye (42, 15.5, 380) → (42, 15, 30).
  `shots\outback-final\` is the same with fixed 2.5 s waits: its art comparison is identical, but its
  interior shots were not settled.
  - `t{30.04,60,90}-{follow3p,fpv,overhead}-{data,hable,legacy}.png`: 27 screenshots. `data` is the
    shipped look and `legacy` is the "before".
  - `pose-*.png`, `compare-*.png` (art | registered render), `compare.json`, and `evidence.json` (lighting
    and post stats per shot, bench, shader errors: none).
  - `console.txt`: font warnings only.
- **Outback ablations**, `shots\outback-ablate2\`: data, aces, acesNolut, acesSunPi, acesU38sun,
  acesNoHaze, data2 (a repeat) and legacy, taken before the shipped defaults changed. `data` there was
  the map curve with the sun at × 1.
- **Outback first run**, `shots\outback-v1\`: the map curve on, sun × 1.
- **Villa**: round `Match-2026-11-26_21-21-48-3440-R01.rec`.
  - `shots\villa-settled\` (the evidence set): 27 screenshots, plus the core art comparison (crop 0.6,
    eye (75, −12.5, 220) → (75, −13, 15)).
  - `shots\villa-final\`: the full-art pose (eye 330 m) and unsettled shots.
  - `shots\villa-core\`: the core comparison with a `u38sun` variant (unit 38's sun, the rest data).
- **The phase-4 "before" set** is in `%TEMP%\r6-e2e\phase4\final\`. The `legacy` variant re-renders the
  same unit-38 look in the same session as `data`, which makes the fairer before / after.
- **Real-data forge test**: `R6_REAL=1 R6_FORGE_INDEX=<index> npx vitest run
  src/lighting/lighting.real.test.ts -t "unit 47"` in `packages/forge`, 7 / 7 maps passed.

Reproduce (from `apps/desktop`, after `npx electron-vite build`):

```
R6_REAL=1 R6_47_ROUND=<.rec> R6_47_CACHE=<cache copy> R6_47_OUT=<dir> \
R6_47_ART=<cache copy>/ui/mapart/<worldId>.png R6_47_POSE='{"eye":[x,y,z],"target":[x,y,z],"fovDeg":40,"t":5}' \
[R6_47_VARIANTS='{"data":{},"hable":{"dataTone":1}}'] [R6_47_BENCH=1] \
npx playwright test 47-lighting-match.spec.ts --retries 0
```

## Contract changes

- Additive. `MapLighting.environment?`, plus the new types `MapEnvironment`, `MapSun`, `MapToneCurve`
  and `MapColorLut` in `packages/shared/src/contracts/lighting.ts`.
- Doc-only: the convention notes on `MapLight.color` and `MapSkyEstimate`.
- `LIGHTING_VERSION` 1 → 2 (extracted files changed). `FORGE_SOURCE_VERSION` folds it in, so every
  cached map scene rebuilds on its first load after the merge (Villa's cold build here took about 2 min
  of the 4.5 min run). The renderer's `SUPPORTED_LIGHTING_VERSION` is 2 and still reads v1 files (no
  environment: unit 38's estimates).

## Integration needs

- None outside the owned paths. `Engine.ts` is untouched: the post look goes through a per-renderer
  registry (`post/look.ts`).
- **Sampler budget unchanged.** The LUT is sampled only in the post composite, not in any map material,
  so `MATERIAL_SAMPLER_BUDGET` (map materials: 9) stays.
- **Shared research doc.** `docs/research/lighting.md` now covers the environment, the lamp calibration,
  reflection probes (not found) and the renderer changes.

## Known gaps

- **Exposure model not decoded.**
  - The tone component's tail is the game's adaptation: key 0.18, a 33-bin per-EV compensation array and
    an EV range. It cannot be turned into an exposure without the game's meter in absolute units.
  - The exposure is still unit 38's: partial adaptation 0.82, key 0.2, eye-tuned.
  - That is why the map tone curve is off: anchored our way it is too flat.
- **Interior brightness.** The measured lamp constant is in, but the adaptation it was balanced
  against is still the eye-tuned one. Outback interiors move from 1.1 stops darker to 0.7 stops brighter
  than unit 38's (mostly darker where unit 38's lamps were 8× too bright). The viewmodel in dim rooms
  (lower priority in the brief) is not addressed. Raising the adaptation would be another eye tune: it
  needs a game reference frame (hub video) to set.
- **Villa: low-sun artefacts and no registration.**
  - With the data sun at 4°, terrain outside the core-fitted shadow map is lit unshadowed at a grazing
    angle, in bright streaks.
  - The over-saturation (0.82 against the art's 0.59) comes from the stored deep-orange sun colour.
  - The Villa art did not register, so its numbers are whole-frame only.
- **Stress gate unproven on an idle machine.** `24-engine` "holds 60 fps" failed under load for the base
  and this branch alike (see "Frame cost"). It needs a rerun when the game is not running.
- **Sun strength convention.** π · lum(colour) is an inference: the SH is read the same way, and it
  measures closer to the art. The raw fields @24–32 and @60–68 of the sky settings are not decoded.
  Contrast against the art overshoots by 0.26 stops.
- **Lamp constant uncertainty.** 1.0e-4 ± 40 %, and it may include a bounce share (k grows with
  distance).
- **Tone operators other than 6** (4: shared defaults on some maps, 3: one stadium) are ignored. Those
  maps use ACES, which is the default anyway.
- **Fog.** Density and height falloff are still unit 38's guess; only the haze hue is data. The other
  haze floats (distances, densities) are not decoded.
- **Sky panorama unused.** The sky dome texture (BC6H 4096×2048) is found but not used: the analytic sky
  stays.
- **No reflection probes** in the data (see above).
- **No local-light shadows.** Lamps still cast none (lower priority in the brief; not attempted).
- **Low preset.** With no post chain, the low preset gets neither the LUT nor the map curve. Its
  unmetered exposure estimate weights the lamps by `LAMP_EST_K` 0.33, fitted with unit 38's lamp scale,
  and needs a refit against the meter with the new constant.
- **The art is not a game frame.** The map art is a processed top-down image, far more saturated than
  any render, and the render's outer terrain is grey. The comparison ranks variants; it does not show
  "identical".
