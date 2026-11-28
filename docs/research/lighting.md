# Map lighting in the forges (unit 38)

What Siege X stores for map lighting, where it is, and how the viewer uses it. Findings come from the
real install (corpus maps: Outback, Villa, Clubhouse, Border, Oregon, Chalet, Kafe) and are checked by
`packages/forge/src/lighting/lighting.real.test.ts` (`R6_REAL=1`). Parsers:
`packages/forge/src/lighting/{lights,gi,sky,extract}.ts`. Renderer: `apps/desktop/src/renderer/src/features/engine/lighting*.ts`
and `engine/post/`.

Summary:

| Data                                             | Status                                                                                    |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Local lights (point, spot)                       | **decoded**: position, direction, colour, lumens, range, cone, source radius, clip box    |
| Baked GI (DDGI probe volumes, blob `0xDA9D16FF`) | **decoded**: irradiance, visibility (distance), probe offsets / states, grid placement    |
| Sun, sky, fog, exposure, colour grading          | **not found** in the map forges; the renderer estimates the sun and sky from the GI       |
| Reflection probes                                | **not identified**; reflections come from the GI inside volumes and a sky env map outside |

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
| +93             | u8   | mode 0..2 (unknown: shadow / mobility?) — kept as `raw.mode`                                                              |
| +97, +101, +105 | f32  | colour, linear RGB (max component ≈ 1; warm 2700–3000 K whites dominate)                                                  |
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

**Lamps are not in the GI.** Interior probe irradiance is about 400× (8.6 stops) below the open sky,
even in rooms full of lamps, and lamp positions show no irradiance peak. The game lights rooms with the
realtime lights and bakes only sun and sky bounce (plus the bake-only fills). So the renderer must draw
the lamps directly and cannot calibrate lumens against the probes. The lamp scale is an estimate (below).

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

## Sun, sky, fog, exposure

None of the map's forge entities carries a directional (sun) light, sky parameters, fog, exposure or a
colour-grading LUT. The type-3 and type-2 lights are all local. The scene presumably gets them from
shared environment / weather presets that this unit did not find.

The renderer therefore **estimates** the sun from the GI (`sky.ts`, `MapSkyEstimate`):

- **Volume**: the coarsest and largest volume, top probe layer (the open sky).
- **Azimuth**: the irradiance of 24 directions at elevation z = 0.35 around the horizon gives a
  circular mean. The sun side of a clear sky is brighter. Outback 82°, Villa 55°, Clubhouse 57°,
  Border 20°, Oregon −143°, Chalet −38°, Kafe 29° (0 = +X, counter-clockwise).
- **Asymmetry** (brightest / darkest horizon direction) measures how clear the sky is: Clubhouse 2.15,
  Oregon 2.0 (dusk), Outback 4.4, Chalet 6.3, Kafe 9.9.
- **Sky colours**: E(+Z) / E(−Z) of the top layer give the sky and the ground bounce. Villa's sky is
  very red (sunset) and Oregon's is dark.

The rig derives (`lighting.ts` `sunFromSky`):

- sun illuminance = E_up · clamp(1.5 · (asymmetry − 1), 0.4, 6);
- elevation 50° by default, 32° for a reddish sky (r/b > 1.4) and 18° for a red one (r/b > 2.5);
- colour = warm white tinted by the sky.

**Elevation, intensity and colour are guesses**; only the azimuth comes from data.

## Reflection probes

No reflection-probe or cubemap entity was identified in the map forges (no cube texture is referenced
from the GI manager or the volume entities). Reflections in the viewer come from:

- the GI irradiance along the reflection vector inside probe volumes;
- a prefiltered analytic sky (PMREM) outside them.

Finding the game's reflection captures is open work.

## How the viewer renders it (unit 38)

- **Cache**: the MapScene build writes `lighting.json` (lights, volumes, sky estimate) and
  `lighting-gi.bin` (atlases + per-probe summaries) next to the scene. The manifest gets
  `lighting: MapLightingRef` (`packages/shared/src/contracts/lighting.ts`).
- **GPU**:
  - the irradiance atlases stay BC6H (`EXT_texture_compression_bptc`, uploaded as-is);
  - the distance atlases are resampled from 16² to 8² per probe on low, medium and high (native 16² on
    ultra). Every preset keeps the visibility test: without it the exterior probes leak sky light
    through walls;
  - all volumes are packed into one atlas set and sampled per fragment with the RTXGI weights;
  - the shader patch goes in after three's `lights_fragment_maps` (`lightingShader.ts`).
- **Lamps**: the nearest / strongest N per frame (`lightingPool.ts`).
  - Intensity I = Φ/4π for points and spots (Frostbite convention), × lamp scale.
  - Range window `(1 − (d/r)⁴)²`, clip box, spot smoothstep.
  - Near-field clamp at 0.3 m.
- **Lamp scale** (GI units per lux): an 800 lm lamp at 2 m (≈ 16 lx) equals the median interior probe
  irradiance. This is an estimate, tuned by eye.
- **Exposure**: the post chain meters the HDR frame (centre-weighted log average, async read-back). The
  rig adapts partially:
  - EV = EV_ext + 0.82 · (EV_scene − EV_ext), key 0.2;
  - interiors stay darker than the open map, as in the game;
  - without the post chain (low) the scene level is estimated from the probes plus the lamps around
    the camera, with the lamp weight 0.33 fitted against the meter (1.0 stop RMS);
  - the result is folded into the light intensities, so unlit markers and outlines are not exposed.
  - Overhead / orthographic views use the exterior level plus an ambient floor (30 % of the open-air
    irradiance) so floors under the clipped storeys stay readable.
- **Tone curve**: ACES (Hill fit, same pre-scale as three), mild grade, vignette, bloom, SSAO.
