# Unit 62 — interior match

Phase-4 unit (branch `t3/62-interior-match`, base `phase4-wave4`). Problem: gameplay interiors display at
mean linear luminance 0.011–0.031 (Outback R02, Villa R01); the game's interior footage sits at
0.04–0.10. Goals: register interior game frames to viewer poses, compare region by region to find the low
term, fix it from data, and keep the exteriors.

What changed:

- **One hub-video interior is registered**: the Clubhouse garage of `y10s2_hub_core_playgo.webm` at 5.0 s.
  The pose and fov come from five hand-picked correspondences (PnP), then a dense edge registration. The
  tile residual is 12.9 px RMS at 2560 × 1440 (15 of 28 tiles). Fortress' hall (y11s3) was searched for
  and not found. The other core interiors are maps the unit cannot identify.
- **No single term is low, so no constant changed.** In exposed values (inverse game chain on both
  displays), log2(game / viewer) on the registered frame:
  - GI-lit walls: +1.2 to +1.3 EV.
  - The ceiling above the stairs (GI): −2.0 EV.
  - The lamp-lit floor: +1.1 EV, no further off than the walls beside it.
  - The emissive window: +3.3 EV (a lower bound).
  - A fluorescent tube: −1.6 EV.
  - Both frames sit at Clubhouse's minimum EV. The exposure is not the gap: frame log-means differ by
    0.32 EV.
  - Scaling the GI, the lamps, the 1/16 exposure factor or the emissive would move regions that are
    already too bright along with those that are too dark.
- **The one data-backed missing term is added: room fills in the relit probes.** The maps' bake-only
  lights (one per room, 137,325 lm and up) are not in the bake. The game's probe-update shader lights its
  rays with the clustered lights, and can compensate a light by the exposure. The relight now adds them
  at the predicted level (`FILL_GAIN` = 1, not fitted). Effect:
  - the registered frame: the regions' mean gap 0.79 → 0.72 EV, and their spread unchanged (1.43 → 1.45
    EV);
  - Outback and Villa interiors: +0.005 to +0.10 EV;
  - exteriors: unchanged (≤ 0.003 EV).

  Uncompensated, the fills would move the garage's meter off the minimum EV the game sits at, and would
  widen the spread to 1.75 EV, so that reading is ruled out.
- **The interior gap stays.** The registered frame displays at 0.0255 (game 0.0489). The Outback /
  Villa interiors display at 0.012–0.031. The gap is in where the light lands (walls vs ceilings,
  missing bulbs, emissive cards), not in one scale.

## What was built

### Spec 62 (`apps/desktop/e2e/62-interior-match.spec.ts`)

The unit-53 workbench (world, time, pose, tune variants, HDR read-back, test-hook calls; batch `R6_62_REFS`
or interactive `R6_62_WORKBENCH`) plus what registration needs:

- `rays: [w, h]`: casts a grid of rays through the pixel centres of a pose with `engine.raycast` and
  writes `<id>.rays.json` (a 3D point per cell, NaN on a miss).
- `rayAt`: the same for single canvas points.
- `rayNear`: the rays start on the plane at this distance in front of the eye. A game camera that sits
  behind a wall is drawn with `lighting.near` at the same distance, and the rays then see past the wall
  too.
- `pickAt`: `engine.pick` at canvas points: the front mesh, its material and its scene path. It is how
  the window card and the tube were identified.

Real data only (`R6_REAL=1`, `R6_62_ROUND`, `R6_62_CACHE`); the asserted part is no shader errors.

### Registration (offline scripts, not committed)

1. **Contact sheets** of every hub video, to classify them (§ Hub videos).
2. **Pose search.** A viewer pose is set up by hand on the room, then refined:
   - five correspondences, picked in the game frame against 3D points from the ray grid;
   - PnP (Levenberg–Marquardt over eye, yaw, pitch, roll and vertical fov);
   - a dense pass: the render's log-luminance edges at the grid's 3D points, projected into the game
     frame and scored by normalised cross-correlation against the game frame's edges;
   - Nelder–Mead, coarse to fine (blur σ 4 → 0.6 px at 640 wide).
3. **Reprojection error.** The frame is cut into 8 × 4 tiles. Each tile's best shift (±6 px at 640 wide,
   0.5 px steps) is its residual, and the shifts feed back into the PnP as pseudo-correspondences
   (5 rounds). Tiles with an NCC peak below 0.35, or a peak at the search edge, are not used. The RMS of
   the final shifts is the reported error.
4. **Region comparison.** The game frame and the viewer's display at the registered pose both go through
   the inverse of the game's SDR chain (`x / (0.977096 x + 1.465643)`, 1/2.2; Clubhouse has no LUT), as
   exposed values, compared per region in log2. The viewer's HDR read-back with each term switched off
   (lamps, sun, GI, bake vs relit, emissive) gives each region's term shares.

### Room fills (`engine/lightingBounce.ts`, `engine/lighting.ts`)

- `roomFills(lights, giPerLux, log2EMin, scaleLog2, gain)`. Per bake-only light with a clip box, E = Φ ·
  colour / A, where A is the box's surface area: the enclosure's direct irradiance, with the colour
  scaling the power as for the lamps (unit 47).
  - × `LAMP_GI_PER_LUX` converts lux to GI units.
  - × 2^s / E_min compensates the exposure, as the shader's bit-25 path does (s = `expoScale`, E_min =
    the map's exposure at its minimum EV).
  - Up to 512 fills.
- Pass A of the sun-bounce relight adds ρ/π · E_fill to every probe-ray hit inside a fill's box. The
  bounces carry it on, and the stats report `fills`.
- `engine.tune({ fill })` is a gain on the prediction (0 = off, default 1). `FILL_GAIN` = 1 is the
  prediction, not a fit.
- The fills ride on the sun-bounce relight, so they run only where it runs: maps with a sun, the sun
  shadow and the post chain.
- Tests: `lightingBounce.test.ts` § room fills: the Clubhouse garage fill's level, skip cases, colour /
  gain scaling, the cap, and the texture packing.

## Hub videos

Twelve `videos\ui\*_hub_*.webm` files (2560 × 1440). Sheets: `%TEMP%\r6-e2e\62\sheets\core6-t5.png` and
`other6-t4.png`.

| Video                                          | Length | Content                                                                        | Map                      | Use                                                      |
| ---------------------------------------------- | ------ | ------------------------------------------------------------------------------ | ------------------------ | -------------------------------------------------------- |
| y10s2_hub_core_playgo                          | 11.5 s | garage: motorbikes, stairs, mezzanine, high window                             | Clubhouse (407193663917) | **registered** (t = 5.0 s)                               |
| y10s3_hub_core_playgo                          | 30.0 s | sci-fi control room, wall plants, light strips                                 | not identified           | –                                                        |
| y10s4_hub_core_playgo                          | 26.0 s | control room, red chairs, a dusk skyline in the windows                        | not identified           | –                                                        |
| y11s1_hub_core_playgo                          | 24.0 s | sewer canal with boats                                                         | not identified           | –                                                        |
| y11s2_hub_core_playgo                          | 24.0 s | Calypso's courtyard at night                                                   | Calypso (419965653950)   | exterior; unit 53's "Calypso hub" frame, used as a check |
| y11s3_hub_core_playgo                          | 30.0 s | domed hall, fountain, sun shafts                                               | Fortress                 | **searched, not found** (§ Known gaps)                   |
| y10s2 / y10s3 / y10s4 / y11s1 `_hub_dualfront` | –      | Dual Front: rooftop over a city, red jukebox room, smoke on tiled walls, "A-1" | Dual Front's map         | not among the unit's map builds; not attempted           |
| y10s4_hub_invitational                         | –      | broadcast footage (players, HUD)                                               | –                        | –                                                        |
| y11s3_hub_bundle_kali_laolin                   | –      | character art                                                                  | –                        | –                                                        |

## Registered frame

| Field        | Value                                                                                                                                   |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Video, time  | `y10s2_hub_core_playgo.webm`, 5.0 s (`%TEMP%\r6-e2e\62\frames\ch-garage-t5.png`)                                                        |
| Map          | Clubhouse, world 407193663917, loaded with round `Match-2026-11-26_20-57-31-3440-R01`                                                   |
| Eye (replay) | (−61.1962, 77.0876, 1.5838) m                                                                                                           |
| Rotation     | q = (−0.002222, 0.005162, 0.958987, −0.283394); yaw −147.07°, pitch 0.64°, roll −0.08°                                                  |
| Vertical fov | 44.65°                                                                                                                                  |
| Reprojection | tile residual 12.9 px RMS, median 10.8, max 25.6 px (15 of 28 tiles, 2560 × 1440); 5 hand points 20.1 px RMS                            |
| Near plane   | `lighting.near` 2 m: the game's camera is about 1 m behind the garage's north wall                                                      |
| Environment  | the map's own (sun 54° azimuth, 45° up); no variant. The garage is enclosed; its one outside view, the high window, is an emissive card |

- The game's camera sits outside the room's walls, and the hub scene does not draw the wall it is
  behind. The viewer draws the same view with a 2 m near plane.
- 13 of 28 tiles are not used:
  - eight have an NCC peak under 0.35, all on the shelving, motorbikes and crates at the left and
    bottom centre, where the render and the game frame differ;
  - five peak at the search edge, four of them on the right border.
- The regions are rectangles on walls, floor, ceiling, the window and a tube, clear of the vehicles and
  props.

## Findings

All values are on the registered frame at 640 × 360 (`reg\ch-regions.json`), log2(game / viewer) of
exposed values, at the base build (fills off).

### Exposure

- Both frames are at Clubhouse's minimum EV (range 1 … 4, key 0.75). The viewer meters EV 0.05 and holds
  at 1 (adaptation 401.9 GI units).
- The game's exposed log-mean is −5.06. In range, the exposed log-mean would be the key level,
  log2 = −3.70 + log2 0.75 = −4.1. The game is 0.95 EV under it, so it is clamped too. The meter's
  weighting is worth up to 0.7 EV (unit 57).
- The viewer's exposed log-mean is −5.37: **+0.32 EV** for the game over the whole frame.
- At the clamp the exposure is a constant, so the gap is in the scene radiance.
  - The scale and key constants set that constant (E_min). Raising them by 0.32 EV would also lift the
    Calypso hub, which sits at its minimum EV and is already 0.09 EV under the game in display mean L.
  - The minimum EV itself is map data.
  - A frame-wide shift does not touch the region spread (§ Regions).

### Regions

| Region                       | Pixels  | Viewer HDR shares                  | Game display L | Viewer display L | log2 game / viewer     |
| ---------------------------- | ------- | ---------------------------------- | -------------- | ---------------- | ---------------------- |
| Wall, left (concrete)        | 3,900   | GI 0.90, sky 0.10                  | 0.031          | 0.016            | **+1.16**              |
| Brick wall, middle           | 1,925   | GI 0.91, sky 0.09                  | 0.060          | 0.026            | **+1.34**              |
| Stair wall (bulb pool)       | 4,400   | GI 0.85, emissive 0.10             | 0.145          | 0.023            | **+2.73**              |
| Ceiling above the stairs     | 2,310   | GI 0.98                            | 0.007          | 0.017            | **−2.02**              |
| Floor, front                 | 24,800  | GI 0.81, lamps 0.185               | 0.047          | 0.023            | **+1.08**              |
| Floor, right                 | 6,000   | GI 0.82, lamps 0.16                | 0.054          | 0.022            | +0.46                  |
| Window (high, emissive card) | 3,200   | GI 0.51, emissive 0.26, sun 0.22   | 0.371          | 0.055            | **+3.31** (game clips) |
| Fluorescent tube             | 400     | emissive 0.98                      | 0.157          | 0.270            | **−1.60**              |
| Whole frame                  | 230,400 | GI 0.69, emissive 0.19, lamps 0.06 | 0.049          | 0.025            | +0.32                  |

- **GI is not low by a scale.** GI-only walls are +1.2 / +1.3 EV, and the GI-only ceiling above the
  stairs is −2.0 EV: the viewer lights the ceiling 4× too bright and the walls 2.3× too dark. A
  GI decode or per-volume scale moves both together. Raising GI by 1.2 EV would put the ceiling 3.2 EV
  over the game.
- **The lamps are not low.** The front floor gets 18.5 % of its HDR from the pool's lamps and is +1.08 EV,
  the same as the GI-only walls beside it. If the lamp convention were the low term, the lamp-lit floor
  would be further off than the walls. It is not.
- **The 1/16 exposure factor** (research § Fit) acts on the whole frame like any exposure constant
  (§ Exposure). It cannot explain a region spread from −2.0 to +3.3 EV.
- **Emissive has no single scale.** The window card `mat524` (forge emissive intensity 1.9984, orange)
  is at least +3.3 EV (the game clips), and the tube is −1.6 EV. Forge intensities cluster at 0.0072,
  0.249, 1, 2, 8, 16 (unit 37's estimate, strength ÷ 24/1024, max 16), and the viewer draws them
  display-referred. A shared scale would brighten the tube by the same amount as the window.
- **A bulb is missing.** The stair wall in the game has a bright pool under a wall bulb (+2.7 EV).
  - In the viewer the region has emissive (10 % of its HDR) but almost no lamp light (0.1 %).
  - Either the lamp is not among the 16 pool lamps (76 candidates at this pose), or its clip box
    excludes the wall.
  - Not resolved (§ Integration needs).
- **Joint fit.** Fitting the exposure plus one scale per term (GI fixed) to every valid pixel moves the
  log-L1 cost only from 1.34 to 1.26 EV per pixel. The best scales (lamps +1.75, sky +1.25, emissive
  +5.8, sun −4 EV) trade regions off against each other. No set of term scales explains the frame.

### Room fills

The probe-update shader (`DDGIProbeUpdateCS`, s00281) shades probe-ray hits with the clustered lights.
Bit 26 of a light's flags picks one of two evaluation paths (clear is not skip). Bit 25 multiplies its
colour by `AutoExposureAnalysis[20]` = 1 / exposure. The bake-only lights are the only lights missing
from both the bake (unit 47) and the viewer's pool, so they are the term the runtime probes could add.
The prediction (§ What was built) is 4.3e-4 GI units for the garage fill (603,149 lm, box 12.0 × 15.6 ×
9.5 m).

Gain sweep at the registered pose (`wb3\c0-fill{0..4}`, `unc\c1-unc`), log2 game / viewer. Mean / SD
are over the six map-geometry regions (walls, brick, stair wall, ceiling, both floors). The SD does not
depend on the exposure.

| Gain                  | Wall L | Brick | Stair wall | Ceiling | Floor front | Floor right | Mean / SD       | Frame | Display L (game 0.0489) |
| --------------------- | ------ | ----- | ---------- | ------- | ----------- | ----------- | --------------- | ----- | ----------------------- |
| 0 (base)              | 1.16   | 1.34  | 2.73       | −2.02   | 1.08        | 0.46        | 0.79 / 1.43     | 0.32  | 0.0246                  |
| **1**                 | 1.12   | 1.32  | 2.67       | −2.10   | 1.04        | 0.29        | 0.72 / 1.45     | 0.23  | **0.0255**              |
| 2                     | 1.07   | 1.29  | 2.61       | −2.18   | 1.01        | 0.16        | 0.66 / 1.46     | 0.16  | 0.0263                  |
| 3                     | 1.04   | 1.26  | 2.56       | −2.25   | 0.98        | 0.05        | 0.61 / 1.47     | 0.09  | 0.0272                  |
| 4                     | 0.99   | 1.24  | 2.50       | −2.31   | 0.95        | −0.05       | 0.55 / 1.48     | 0.03  | 0.0280                  |
| 157.7 (uncompensated) | 1.37   | 2.04  | 2.46       | −2.62   | 1.55        | −0.44       | 0.73 / **1.75** | 0.03  | 0.0293                  |

- The fills reach surfaces only within a probe's ray length (2.6 m in the 1 m volumes). At gain 4 the
  walls move 0.17 EV and the right floor 0.51 EV, while the ceiling, already too bright, gains 0.29 EV.
- No gain fits. The mean falls with the gain, but the spread grows. A gain that zeroes the frame
  log-mean (≈ 4) overshoots the right floor and leaves the walls at +1.0 EV. `FILL_GAIN` stays at the
  prediction, 1.
- **Uncompensated fills are ruled out.** Without the bit-25 compensation (gain 2^(log2 E_min − s) =
  157.7), the garage meters EV 3.0 instead of 0.05 and adapts off Clubhouse's minimum EV (the shot is at
  EV 3.6, still settling). The game frame's exposed level puts the game at the minimum (§ Exposure). The
  spread widens from 1.43 to 1.75 EV.

## Before / after

Display mean linear luminance, full frame at 640 × 360, fills off (base) → on (branch). The base renders
equal unit 60's shipped renders under the same metric, within 0.0001 (Outback art 0.1857, Villa art 0.0471, Calypso
hub 0.0564, Calypso art 0.0395 in `%TEMP%\r6-e2e\60\wb6` / `wb7`). Unit 60's own table is on another
metric, so its absolute values differ.

**Registered frame** (game 0.0489): 0.0246 → **0.0255** (+0.05 EV); frame log-mean gap 0.32 → 0.23 EV.

**Interiors** (gameplay cameras):

| Outback R02 | Base   | Branch | Δ EV   | Villa R01   | Base   | Branch | Δ EV   |
| ----------- | ------ | ------ | ------ | ----------- | ------ | ------ | ------ |
| fpv-32      | 0.0304 | 0.0305 | +0.006 | fpv-20      | 0.0134 | 0.0135 | +0.019 |
| fpv-72      | 0.0301 | 0.0305 | +0.018 | fpv-60      | 0.0112 | 0.0117 | +0.072 |
| fpv-132     | 0.0255 | 0.0256 | +0.005 | fpv-100     | 0.0179 | 0.0189 | +0.079 |
| follow3p-52 | 0.0157 | 0.0160 | +0.032 | follow3p-40 | 0.0140 | 0.0143 | +0.023 |
| follow3p-12 | 0.0284 | 0.0285 | +0.005 | follow3p-80 | 0.0155 | 0.0167 | +0.102 |

Villa (87 fills) gains more than Outback (69).

**Exteriors** (unit 53's reference frames; the game's value from unit 60):

| Frame               | Game  | Base   | Branch | Δ EV   |
| ------------------- | ----- | ------ | ------ | ------ |
| Outback art         | 0.175 | 0.1857 | 0.1857 | 0      |
| Villa art           | 0.063 | 0.0472 | 0.0471 | −0.003 |
| Calypso hub (y11s2) | 0.060 | 0.0564 | 0.0564 | 0      |
| Calypso art         | 0.054 | 0.0395 | 0.0395 | 0      |

- The exposure RMS on the three fitting frames stays at unit 60's 0.11 EV, since no frame moves more
  than 0.003 EV.
- Calypso has no relight (its sun is black), so no fills either.
- Villa art's adaptation goes 175.21 → 175.19 (−0.01 %).

## E2E evidence

All runs use the copied asset cache `%TEMP%\r6-e2e\62\assets`; paths below are under `%TEMP%\r6-e2e\62\`.
I looked at the registration overlays, the fill sweep, the before / after sheets (`sheets\ba-*.png`) and
`sheets\e2e4753.png`. The other renders were read as numbers.

- **Registration:**
  - game frame: `%TEMP%\r6-e2e\62\frames\ch-garage-t5.png`;
  - pose: `reg\ch-reg2.json` (dense + tiles), `reg\ch-p0.json` (hand points);
  - overlays: `reg\g2-cmp.png` (game / viewer), `reg\ch-grid.png` (tile shifts), `reg\ch-ratio.png`
    (per-pixel log2 game / viewer);
  - regions: `reg\ch-regions.json`, `reg\ch-regions-out.json`; term classes `reg\ch-terms-classes.png`,
    `reg\ch-terms.json`;
  - window card: `reg\ch-window.png`, picks in `wb3\p0.json`, `wb3\p1.json`.
- **Fill sweep:** `wb3\c0-fill{0..4}.png` (+ `.hdr.json`, `c0.json` with meter and bounce stats).
- **Uncompensated check:** `unc\c1-{fill0,fill1,unc}.png` (+ `.hdr.json`, `c1.json`); `unc.log` (passed).
- **Before / after:** `ob\*-fill{0,1}.png` (Outback R02), `villa\*-fill{0,1}.png` (Villa R01, Calypso
  hub and art); logs `ob.log`, `villa.log` (both passed).
- **Fortress search:** `wb2\f0…f8-*.png`, `reg\f5.jpg`, `f7.jpg`, `f8.jpg`, `fo-3.jpg`; game frames
  `frames\fo-hall-t{0,10,20}.png`.
- **Hub sheets:** `sheets\core6-t5.png`, `sheets\other6-t4.png`, `sheets\*_hub_*.png`.
- **e2e 47 and 53** (Outback R02, `--retries=0`, no shader errors):
  - 47 passed in 2.2 min, with 18 shots (follow3p / fpv / overhead × 30.04 / 60 / 90 s × data / legacy)
    in `e2e47\`;
  - 53 passed in 1.4 min, with refs `refs\s53.json` (Outback art, fpv-72) in `e2e53\`.
- **Gates:** `bun run typecheck`, `bun run lint` (3 pre-existing warnings), `R6_WORKER=1 bun run test`
  (172 files, 1757 tests passed), `bun run check-owned 62 --base phase4-wave4` (ok, 7 files).

## Contract changes

None in `packages/shared`. The `bakeOnly` comment in `contracts/lighting.ts` now says the fills are not
in the bake. Renderer-side, additive:

- `LightingTune.fill`;
- `SunBounceStats.fills`, `SunBounceInput.fills`;
- `lightingBounce.ts` exports `roomFills`, `fillTable`, `BounceFill`, `FillLight`, `MAX_FILLS`;
- `lighting.ts` exports `FILL_GAIN`;
- spec-62 command fields `rays`, `rayAt`, `rayNear`, `pickAt`.

## Integration needs

- **Unit 63 (`engine/lightingPool.ts`).** At the registered pose the pool draws 16 of 76 candidate lamps
  (high preset). The stair-wall bulb, whose pool is the frame's largest bright gap (+2.7 EV), is not lit.
  Whether it is cut by the pool's cap or ranking, or by its clip box, needs the pool's per-light list at
  this pose: `{"eye":[-61.1962,77.0876,1.5838],"q":[-0.002222,0.005162,0.958987,-0.283394],"fovDeg":44.648}`,
  Clubhouse 407193663917, t 5 s, `lighting.near` 2.
- **Emissive.** The viewer's emissive is display-referred (not × the adaptation). A scene-referred
  emissive needs a uniform in `engine/lightingShader.ts` (unit 63's) as well as `engine/map/materials.ts`.
  The registered frame gives no single scale for it (window +3.3, tube −1.6 EV), so no change is made.

## Known gaps

- **One registered frame.** The other core interiors are not identified as corpus maps, and Fortress'
  hall was not found:
  - slices f0–f4 and views f5–f8 of Fortress;
  - the open courtyard at (−57.5, 104.8), floor 22.5 m, roof 35.1 m, has a low pool but is not the
    hall.
    The hall may be a hub-only room or another map.
- **Dual Front** videos were not tried: their map is not among the unit's builds.
- **The gap's cause is located, not fixed:**
  - the GI's distribution (walls under, the ceiling above the stairs over);
  - a missing bulb;
  - emissive cards with no shared scale.
    None of these is a constant the data pins.
- **The fills' exposure compensation** is assumed. The bit-25 path exists in the shader, but which lights
  carry the bit is set on the CPU. The compensation is taken at the map's minimum EV, where the enclosed
  interiors sit; a fill seen from a room metering above the minimum is over-compensated in the viewer
  (one exposure per relight, not per frame).
- **Fills need the sun relight.** They run only where the sun bounce runs (a sun, the sun shadow, the
  post chain): not on Calypso, Tower or the low preset.
- **Hub scene vs map.** The garage's motorbikes, crates and shelving are in the map, but some materials
  differ: the left shelving is black in the game and light grey in the viewer. One crate stands in front
  of the left bike only in the viewer. The regions avoid them. A hub scene's own lights, if any, cannot
  be excluded.
- **Emissive intensities** stay unit 37's estimate (strength ÷ 24/1024, max 16).
