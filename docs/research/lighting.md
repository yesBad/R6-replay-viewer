# Map lighting in the forges (units 38, 47, 53)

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
| Exposure / adaptation                            | not decoded; a global model fitted to game frames stands in (unit 53)                  |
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
- Lights above **20,000 lm** (typically 137,325 lm, about 70–90 per map) are GI-bake helpers (window and
  sky fills): their light is already in the probes and they are marked `bakeOnly`.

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

## Baked GI: DDGI probe volumes (blob `0xDA9D16FF`)

The layout is NVIDIA RTXGI's DDGI (irradiance + visibility probes on a regular grid).

**Manager → volumes.** A GI manager entity lists `u32 0x45D40DE0, u64 volumeEntity, u64 blob` for each
volume.

**Volume entity.** It has the volume component **`0xF385E96C`**. Inside it, the tag **`0xC624543E`** is
followed (+6) by the probe spacing (3 × f32). Bake parameters follow, relative to the tag:

| Offset from tag | Parameter (RTXGI meaning, best guess) | Typical value |
| --------------- | ------------------------------------- | ------------- |
| +31             | normal bias                           | 0.025         |
| +35             | view bias                             | —             |
| +44             | hysteresis                            | 0.9           |
| +56             | distance exponent                     | 50            |
| +60             | irradiance gamma                      | 5             |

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

**Not found**: the game's exposure model (how the meter maps to the curve) and fog density in usable
form. Unit 53 fits a global exposure law to game frames instead (§ How the viewer renders it). The
33-float tail is still undecoded: with the frames available (3 maps, one with a non-zero bump) a
per-EV compensation cannot be separated from the slope of the law.

**Material blend code** (unit 53): material header byte 33. 0 on ordinary materials; 4 on
alpha-blended cards (hill and fog strips around the maps, glow cards, decals, one glass); 1 on glass; 6
on Calypso's gradient light cards (they look additive); 10 on a glow card. The material's own alpha mode
left the code-4 hill cards opaque: on Villa they rendered as white slabs that cast shadows across the
map. The map materials blend codes 4 and 10 (`BLENDED_CODES`, `mapscene/materials.ts`); code 6 stays
opaque, since the scene contract has no additive mode.

The unit-38 estimate (`sky.ts`, `MapSkyEstimate`) stays for the sky irradiance and as the fallback:
azimuth from the brightest low sky of the coarsest volume's top probe layer, asymmetry (brightest /
darkest horizon direction), sky up / down; `sunFromSky` turns it into a sun when a map has no settings.

## Reflection probes

Searched for and not found (unit 47). In Outback's forge, none of the 304 TextureMap headers (`0x07CA0C90`)
has a depth or face count above 1: no cube or cube-array texture. Byte 10 of the header is a usage
category. The HDR (BC6H) textures are the sky panorama `447053687717` (4096×2048) and 3 others, none
referenced from the GI manager, the volume entities, or a per-room entity. The settings resources (sky,
post) name no reflection texture. The game probably builds its specular captures at run time, or takes them
from the DDGI volumes plus screen-space reflections, but that is a guess. Reflections in the viewer still
come from:

- the GI irradiance along the reflection vector inside probe volumes;
- a prefiltered analytic sky (PMREM) outside them.

## How the viewer renders it (units 38, 47, 53)

- **Cache**: the MapScene build writes `lighting.json` (lights, volumes, sky estimate, environment) and
  `lighting-gi.bin` (atlases + per-probe summaries, then the 16 KiB LUT strip) next to the scene
  (`LIGHTING_VERSION` 3), and the sky panorama's BC6H blocks in `lighting-sky.bin` (unit 53). The
  manifest gets `lighting: MapLightingRef` (`packages/shared/src/contracts/lighting.ts`).
- **GPU**:
  - the irradiance atlases stay BC6H (`EXT_texture_compression_bptc`, uploaded as-is);
  - the distance atlases are resampled from 16² to 8² per probe on low, medium and high (native 16² on
    ultra). Every preset keeps the visibility test: without it the exterior probes leak sky light
    through walls;
  - all volumes are packed into one atlas set and sampled per fragment with the RTXGI weights;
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
- **Lamps**: the nearest / strongest N per frame (`lightingPool.ts`).
  - Intensity I = Φ/4π · lum(colour) for points and spots (Frostbite convention, colour as stored:
    unit 38 normalised colours to unit luminance, which made saturated blue lamps 4–6× too strong),
    × lamp scale.
  - Range window `(1 − (d/r)⁴)²`, clip box, spot smoothstep.
  - Near-field clamp at 0.3 m.
- **Lamp scale** (GI units per lux): `LAMP_GI_PER_LUX` = 1.0e-4 on every map with GI, measured from the
  mode-2 lamps baked into the probes (§ Local lights). Without GI: unit 38's per-map rule.
- **Exposure**: the post chain meters the HDR frame (centre-weighted log average, async read-back,
  current for 8 chain frames). The result is folded into the light intensities, so unlit markers and
  outlines are not exposed. Two models:
  - **game model** (unit 53, default where the map has a Hable curve and the post chain runs):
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
    the open-air irradiance) so floors under the clipped storeys stay readable.
- **Haze**: fog colour = the map's haze hue (sRGB pick → linear, unit luminance) × the horizon luminance;
  density is still unit 38's guess.
- **Tone curve**: the map's Hable curve (operator 6) with the game model (unit 53, default); ACES (Hill
  fit, same pre-scale as three) with a mild grade on maps without one, on low and with
  `dataTone: 0`. Vignette, bloom, SSAO either way. Unit 47 kept the curve off because, anchored at the
  ACES key, the flat PvP curve halved contrast. With the fitted exposure the curve sits where the game
  puts it: the histogram distance to the game frames drops from 6–10 to about 1 on Calypso and Villa
  (Outback 1.3 → 1.5, less saturated than its map art).
- **Grading**: the map's 16³ LUT is applied to the display colour after the sRGB encode (2 texture
  fetches, post pass only, so the material sampler budget is unchanged); maps without one skip it. The
  low preset (no post chain) has neither.
