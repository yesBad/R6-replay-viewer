# Unit 67 — more registered game frames

Phase-4 unit (branch `t3/67-reference-frames`, base `phase4-ref`).

**The problem.** Unit 66 chose the emissive selector (w · a) and fitted C_scene and K on one registered
interior (unit 62's Clubhouse garage) and one exterior (unit 53's Calypso hub). Two other rules fitted the
same four emitters, C_scene rests on one emitter, and it was open whether the interior gap is one term.

**Goals:**

- survey every hub video of the install and register the usable frames, with their reprojection error;
- pick the selector from the new evidence and refit C_scene and K;
- measure the interior gap per frame and fix a term only if several frames agree;
- keep unit 53's exteriors within 0.087 EV RMS.

What came out:

- **Two new frames are registered**: Kanal's control room (`y10s4`, 9.2 px tile residual) and Fortress'
  hammam (`y11s3`, 1.3 px). With unit 62's garage that is three interiors. Spec 67 renders all three at
  their registered poses and scores them against the game frames.
- **The selector stays w · a.** No emitter on the new frames has w = 1. The nearest w = 1 instances stand
  behind the hub cameras.
- **K and C_scene are unchanged.** The refit over 11 compensated emitters on four frames gives
  log2(K / K_shipped) = −0.53 ± 0.53, inside the shipped ±1.2 EV. C_scene still has one emitter.
- **The interior gap is frame-specific.** GI-lit walls are +0.7 … +0.9 EV in the game on all three frames,
  but one GI scale cannot close it: Fortress' gap is a frame-wide level, and the clamped frames' gaps are
  a distribution. No constant changed, so the exteriors are unchanged.

## Video survey

`videos\ui\` of the install (read-only). Frames were read with ffmpeg at 0, 5, 10, 15, 20 and 25 s; scene
cuts from `select='gt(scene,0.3)'`. Scratch: `%TEMP%\r6-e2e\67\vid\` (contact sheets, cut lists) and
`%TEMP%\r6-e2e\67\frames\`.

| Video                          | Length | Cuts | Content                                                           | Map                   | Result                        |
| ------------------------------ | ------ | ---- | ----------------------------------------------------------------- | --------------------- | ----------------------------- |
| `y10s2_hub_core_playgo`        | 11.5 s | 0    | garage, motorbikes, stairs, window card                           | Clubhouse             | registered by unit 62         |
| `y10s3_hub_core_playgo`        | 30.0 s | 0    | command alcove: octagonal ceiling light, plant walls, cyan strips | Nighthaven asset set  | not located (below)           |
| `y10s4_hub_core_playgo`        | 26.0 s | 0    | control room, wall displays, windows at dusk                      | Kanal (coast guard)   | **registered** (10 s)         |
| `y11s1_hub_core_playgo`        | 24.0 s | 0    | sewer canal, inflatable boats, fluorescent wall lamps, screens    | not identified        | not searched                  |
| `y11s2_hub_core_playgo`        | 24.0 s | 0    | courtyard pool                                                    | Calypso               | registered by unit 53 (`f05`) |
| `y11s3_hub_core_playgo`        | 30.0 s | 0    | hammam: fountain pavilion, octagonal dome, stairs                 | Fortress              | **registered** (10 s)         |
| `y10s2_hub_dualfront`          | 40.0 s | 0    | rooftops and skyline                                              | Dual Front (District) | no forge in the install       |
| `y10s3_hub_dualfront`          | 10.0 s | 0    | red-lit room, yellow device                                       | Dual Front            | no forge                      |
| `y10s4_hub_dualfront`          | 24.0 s | 0    | alley, red smoke                                                  | Dual Front            | no forge                      |
| `y11s1_hub_dualfront`          | 20.0 s | 0    | orange "A-1" building                                             | Dual Front            | no forge                      |
| `y10s4_hub_invitational`       | 73.2 s | 30   | broadcast montage with overlays                                   | several               | unusable (cuts, overlays)     |
| `y11s3_hub_bundle_kali_laolin` | 24.0 s | 0    | character art                                                     | none                  | unusable                      |

- The core hub videos are near-static loops (Fortress orbits slightly). One frame per video is enough.
- The menu world has 14 instances and no emitters.

**Searches** (forge CLI on the worktree index; emitter lists per world from the material headers):

- Kanal: the control room was found from the emitter clusters (screens, consoles) and confirmed with a
  render.
- Fortress: the hammam's fountain pavilion was found on top-down mesh slices (around (−79.6, 86.4)).
- Nighthaven (`y10s3`): emitter clusters, a top-down slice of the labs (x 24 … 62, y −26 … 12) and three
  candidate renders did not find the alcove. Its lights would decide the selector (below). Lair shares
  the asset set (materials 155216497969, 422722301340, 426284093135) and was not rendered.
- `y11s1` was not searched.

## Registered frames

Method: unit 62's (hand PnP for the start, then tile alignment on a ray grid of the viewer render). Unit 62's
tile feature (NCC on gradient magnitude) failed on Kanal (NCC 0.19, 2 of 32 tiles, 2° roll drift: the hub
screens and the dusk light differ). This unit's variant correlates the doubled-angle gradient orientation
instead, with the magnitude saturated at its 90th percentile, which ignores contrast sign and lighting.
The residual is the tile shift (8 × 4 tiles, ±24 px search, peak > 0.35) at the exact shipped pose, with
the ray grid cast at that pose.

| Frame              | Video, time                   | World        | Pose (eye; q x, y, z, w; vertical fov)                                             | Near  | Error (2560 × 1440)                                        |
| ------------------ | ----------------------------- | ------------ | ---------------------------------------------------------------------------------- | ----- | ---------------------------------------------------------- |
| Clubhouse garage   | `y10s2_hub_core_playgo`, 5 s  | 407193663917 | (−61.1962, 77.0876, 1.5838); (−0.002222, 0.005162, 0.958987, −0.283394); 44.648°   | 2 m   | tile 12.9 px RMS (unit 62)                                 |
| Kanal control room | `y10s4_hub_core_playgo`, 10 s | 441408792952 | (−38.0214, −111.1312, 8.6815); (0.004941, −0.000329, −0.001848, 0.999986); 45.767° | 2 m   | tile 9.2 px RMS, 19 of 32 tiles; 9 hand points 11.8 px RMS |
| Fortress hammam    | `y11s3_hub_core_playgo`, 10 s | 398899676157 | (−89.2567, 90.2506, 24.001); (−0.000233, −0.000126, 0.913511, −0.406814); 44.968°  | 4.2 m | tile 1.3 px RMS, 26 of 32 tiles; 9 hand points 10.6 px RMS |

- **Kanal.** The hub removes a wall at y = −109.7, 1.5 m ahead of the camera; the near plane cuts it.
  Masked for the alignment: the floor (the hub has an open hatch and debris) and the windows (dusk sky in
  the hub). Kanal's floor is at z ≈ 7.4.
- **Fortress.** A hand fit (11 points, 2 dropped as misses, 8.0 px RMS) put the camera 1.3 m behind a column
  and a pool wall that the hub does not have; the near plane at 4.2 m cuts them and the bottom 10 % of the
  floor, which the regions leave out. Masked: the fountain top (the map has plant pots, the hub none) and
  the arch (the map has a wooden door, the hub an open arch). The tile fit then moved the pose 1.3 m back
  and narrowed the fov from 50.6° to 45.0°.
- The 9 hand points on Kanal are corners of displays, windows and the hatch; on Fortress, the doorframe, the
  fountain cornice and arch, the stair edges and a column band.

## Per-frame region tables

log2(game / viewer) of exposed luminance (the inverse of the game's SDR chain on both displays, 640 × 360,
mean of log2), with the viewer's dominant HDR term (variants `lamps`, `sun`, `gi`, `sky`, `emissive` = 0).
Scorer: `%TEMP%\r6-e2e\67\scripts\regions.mjs` (unit 62's method; it reproduces unit 66's garage table to
0.01 EV). Regions are in spec 67.

**Clubhouse garage** (unit 66's shipped table, reproduced on this branch): window +0.35, wallL +1.00,
brickMid +1.32, stairWall +2.44 (a bulb pool the viewer lacks), ceilR −2.10, tube −1.26, floorFront +1.04,
floorRight +0.29, whole frame +0.14.

**Kanal control room:**

| Region     | log2(game / viewer) | Viewer term            | Note                                         |
| ---------- | ------------------- | ---------------------- | -------------------------------------------- |
| ceilLights | +4.18               | GI 0.98                | specular in the game (glossy panels reflect) |
| ceiling    | +0.26               | GI 1.00                |                                              |
| screens    | +0.54               | emissive 0.51, GI 0.47 | live UI content in the game                  |
| windows    | +0.08               | sky 0.49, sun 0.41     | dusk in the hub                              |
| deskFront  | +1.30               | GI 0.94                |                                              |
| partition  | +1.16               | GI 1.00                |                                              |
| floorMid   | +0.07               | GI 1.00                |                                              |
| wallL      | +0.80               | GI 0.88                |                                              |
| wallR      | +0.37               | GI 0.96                |                                              |
| frame      | +0.11               |                        | exposed log-mean: game −5.83, viewer −5.94   |

**Fortress hammam:**

| Region   | log2(game / viewer) | Viewer term         | Note                                   |
| -------- | ------------------- | ------------------- | -------------------------------------- |
| wallL    | +0.49               | GI 0.98             |                                        |
| wallC    | +1.29               | GI 0.97             |                                        |
| wallR    | +1.19               | GI 0.98             |                                        |
| ceilL    | +0.64               | sun 0.55, GI 0.42   |                                        |
| dome     | +1.26               | GI 0.83, sun 0.16   |                                        |
| fountain | +2.01               | GI 0.98             | tiles glow brighter in the game        |
| floorL   | +0.48               | sun 0.43, GI 0.53   | sun patches in both                    |
| floorR   | +0.99               | GI 0.88, lamps 0.12 |                                        |
| stairs   | +0.33               | GI 0.98             |                                        |
| frame    | +0.82               |                     | rows 0 … 324; game −3.02, viewer −3.84 |

**Is the gap one term?** The GI-lit walls and floors are brighter in the game on every frame, by about the
same amount: means +0.91 (garage, 4 regions), +0.66 (Kanal, 6), +0.93 (Fortress, 6). Variants tested on all
three frames (spec 62 workbench, `c1`, `k6`, `f12`):

| Frame     | Term       | cur   | `gi` 1.5 | `gi` 1.78 | `fill` 3 |
| --------- | ---------- | ----- | -------- | --------- | -------- |
| Clubhouse | GI regions | +0.91 | +0.40    | +0.24     | +0.80    |
| Clubhouse | ceilR      | −2.10 | −2.67    | −2.85     | −2.25    |
| Clubhouse | frame      | +0.14 | −0.36    | −0.52     | 0.00     |
| Kanal     | GI regions | +0.66 | +0.09    | −0.16     | +0.42    |
| Kanal     | frame      | +0.11 | −0.39    | −0.60     | −0.08    |
| Fortress  | GI regions | +0.93 | +0.69    | +0.68     | +0.87    |
| Fortress  | frame      | +0.82 | +0.61    | +0.61     | +0.76    |

- The garage and Kanal sit at their minimum EV in both the game and the viewer, so a GI gain moves them
  1 : 1. Their walls close at `gi` ≈ 1.5–1.8, but their whole frames then go 0.4–0.6 EV dark and the
  garage ceiling to −2.9. Their gap is how the GI spreads over walls, floors and ceilings, not its level.
- Fortress' exposure is just at its minimum EV of 2 (metered 1.8). A GI gain puts it in range and the
  exposure takes the gain up, so its walls move only 0.25 EV. Its gap is the frame-wide level.
- **Verdict: frame-specific.** No constant changed; the sign agreement on walls is reported, not fitted.

## Selector decision

Every emitter on the new frames was identified by `engine.pick` at the peaks of its emissive blob (HDR
`cur` − `emissive: 0`, share > 0.5, ≥ 100 px on Kanal, ≥ 6 px on Fortress):

| Frame    | Material     | s       | w   | a (A0 − 45) | b41 | log2(game / viewer)                  | Note                                     |
| -------- | ------------ | ------- | --- | ----------- | --- | ------------------------------------ | ---------------------------------------- |
| Kanal    | 216716492600 | 0.00725 | 0   | 0.1         | 0   | +0.97 (17 blobs, sd 1.9)             | screens; live UI in the game             |
| Kanal    | 4623138035   | 0.750   | 0   | 0.1         | 0   | +0.80                                | skyline backdrop through the windows     |
| Kanal    | 446472196766 | 0.0234  | 0   | 0.001       | 0   | −2.73 (4 blobs)                      | ceiling panels; dark grating in the game |
| Kanal    | 82001411498  | 0.0234  | 0   | 0.005       | 0   | −9.8 (2 blobs)                       | floor monitors; not in the hub           |
| Fortress | 429524533284 | 0.187   | 0   | 0.2         | 0   | −1.62 (3 blobs: −2.55, −0.54, −1.02) | ceiling lamps                            |

- All have w = 0. "w · a > 0", "w = 1 and b41 = 0" and "w = 1 and a12 < 1" all draw them compensated, so
  they cannot tell the rules apart.
- The nearest w = 1 instances are behind the cameras: Kanal 360728361524 (w 1, a 0, b41 0; 3.3 m behind),
  Fortress' vending machine 424915031929 (w 1, a 0.15; 2.3 m behind).
- **Decision: w · a stays** (unit 66's reasons). Frames that would decide it, by emitter class:
  - w 1, a 0, b41 0 (w · a compensated, both alternatives scene-referred): Nighthaven 426284093135
    (189 instances, the likely `y10s3` ceiling lights), Outback 176137054056 (146), Villa 78195118697 (21),
    Lair 422722301340 (20), Fortress 454265900815 (6), Clubhouse / Kanal 360728361524;
  - w 1, a 0, b41 1 (only "a12 < 1" scene-referred): 155216497969 (Nighthaven 113, Lair 107);
  - w 1, a > 0, b41 1 (only "b41 = 0" compensated): 393704167970 (Fortress 7, Villa, Calypso, Kanal),
    4442003056.
- **Vending-machine class** (w 1, a ≈ 0.1, low s): Fortress' is the only one near a registered pose, and it
  is behind the camera. Not settled.

## Refits

**K** (compensated term). Same measure as unit 66's per-emitter table: exposed log2(game / viewer) over
the picked emitter's pixels, at the shipped K = K₀ · 2^−1.41 ≈ 16.1.

| Frame (unit)     | Emitters                                                          | log2(game / viewer)                      |
| ---------------- | ----------------------------------------------------------------- | ---------------------------------------- |
| Clubhouse (66)   | tube 22406798669, sconce 3768506460                               | −1.25, +1.51                             |
| Calypso hub (66) | pool, strips, "CALYPSO", 412399509845, 430174125363, 437554709345 | −1.06, −2.90, +1.92, +0.26, −3.27, −1.16 |
| Kanal (67)       | screens 216716492600, backdrop 4623138035                         | +0.97, +0.80                             |
| Fortress (67)    | ceiling lamps 429524533284                                        | −1.62                                    |

- 11 emitters, 4 frames: log2(K / K_shipped) = −0.53, standard error ±0.53, spread (sd) 1.74 EV. Frame
  means +0.13 / −1.04 / +0.89 / −1.62.
- With Kanal's ceiling panels (dark in the game) as a twelfth: −0.71 ± 0.52.
- Left out, as unit 66 left out the mat-22 cubes: emitters the game shows dark or absent (Kanal's ceiling
  panels, its floor monitors).
- **K unchanged.** The shift is one standard error, inside the shipped ±1.2 EV, and the frames disagree
  with each other by more than that. The spread is the per-instance runtime terms (unit 66).

**C_scene.** No scene-referred emitter (w · a > 0) is on the new frames. It keeps unit 66's fit on the
garage window: (1024 / 24) · 2^3.00, ±0.09 EV, +0.25 EV residual.

## Before / after

No renderer, forge or contract file changed: interiors and exteriors render exactly as on `phase4-ref`.

- Interiors: the three region tables above are both the before and the after.
- Exteriors: unit 53's frames (Outback art, Villa art, Calypso hub) are unchanged, so their exposure RMS
  stays 0.087 EV. Spec 53 still passes (below).

## E2E evidence

All runs use this unit's cache copy `%TEMP%\r6-e2e\67\assets` (copied from `phase4\m66-assets`) and
`--retries=0`. Screenshots stay under `%TEMP%\r6-e2e\67\` and are never committed (replay renders show
player names).

- **Spec 67** (new, `67-reference-frames.spec.ts`): garage, Kanal and Fortress at their registered poses,
  against the game frames in `%TEMP%\r6-e2e\67\frames-spec\` → `spec2\{ch-garage,kanal-control,
  fortress-hammam}-cur.png`, `-regions.json`, `evidence.json`. Result below.
- **Spec 62 workbench** (registration, variants, picks): `wbk\` (`k5`, `f11`: all term variants with HDR;
  `c1`, `k6`, `f12`: GI tests; `k5p`, `f11p`: picks). Comparison sheets `wbk\k5-cmp.png`,
  `wbk\f10-cmp.png`.
- **Registration**: `reg\k-reg2.json`, `reg\f-fix10.json` (poses), `reg\k-fix5.json` and the iteration-0
  tile residuals, `reg\f-hp2.json` (Fortress hand points), `reg\*-regions.json`, `reg\*-picktab.txt`.
- **Specs 47, 53, 62 (Clubhouse batch, unit 66's refs), 65**: `e2e47`, `e2e53`, `e2e62`, `e2e65`. Results
  below.

Results on the branch, all passed with no shader errors:

- **Spec 67** (3.5 min): the in-page scores match the offline scorer within 0.04 EV. Whole frames
  +0.12 (garage), +0.09 (Kanal), +0.82 (Fortress). Viewer EV metered / adapted: 0.19 / 1, −0.69 / 0.5,
  1.8 / 2 (all at the minimum EV).
- **Spec 47** (3.4 min): `e2e47\`.
- **Spec 53** (1.6 min): `e2e53\ob-art-cur.png`, `e2e53\ob-fpv-72-cur.png`.
- **Spec 62** (3.7 min, batch with unit 66’s `refs\ch.json`): `e2e62\c0-{cur,emis0,lamps0}.png`,
  `calhub-*`, `calart-cur.png`.
- **Spec 65** (6.7 min): `e2e65\evidence.json`.
- Gates: `bun run typecheck`, `bun run lint` (the 3 known warnings), `R6_WORKER=1 bun run test` (175 files,
  1788 tests passed) and `bun run check-owned 67 --base phase4-ref` pass.

## Contract changes

None.

## Integration needs

- INTEGRATION.md row for unit 67: frames registered, spec 67 added, no renderer change.
- The game frames for spec 67 come from the user's install and are extracted offline (spec header); CI
  without them still runs the renders and skips the scoring.
- Kanal's ceiling band is a specular reflection the viewer does not draw (owner of the reflection probes).

## Known gaps

- **The selector is still undecided between three rules.** The deciding emitters (list above) are on
  frames that are not registered: Nighthaven's `y10s3` alcove was not located, and `y11s1` was not searched.
- **Fortress' level gap** (+0.82 EV frame-wide at the minimum EV) is unexplained: either the hub's exposure
  for that scene differs from the map's data, or the whole scene is brighter.
- **The GI distribution** (walls bright, garage ceiling dark in the game) has no term that fits all three
  frames.
- **Kanal's screens** show live UI in the game, so their per-emitter values carry the content difference.
- **The hub scenes differ from the maps**: removed walls and props (near planes), plants, a door, debris.
- **The Clubhouse frame was not re-registered** with this unit's alignment; it keeps unit 62's 12.9 px.
