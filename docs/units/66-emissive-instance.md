# Unit 66 — per-instance emissive

Phase-4 unit (branch `t3/66-emissive-instance`, base `phase4-emissive`).

**The problem.** Unit 65 drew every map emissive exposure-compensated, with one fitted K ≈ 16.1 (±1.2 EV).
The game's term has a scene-referred part too, and the header weight w (A0 − 53) did not select it:
the Clubhouse window card and the Calypso pool both have w = 1, but only the window fits scene-referred.
Unit 65 blamed the undecoded per-instance terms: instance data @ +128, TEXCOORDEMISSIVE and
TEXCOORDEMISSIVECOLOR.

**Goals:**

- decode those terms;
- decide from the data which term each emitter gets;
- draw each emitter with its own intensity and colour;
- measure on the registered frames without making the exteriors worse.

What changed:

- **The per-instance terms are decoded, and they are not map data.**
  - The map-mesh emissive is computed in the G-buffer PSMain s03401; the forward permutation s03328
    computes the same. It is (M.x · AE@20 + M.y) × I / 255 × E × C.rgb × colour, where:
    - I = float @ +128 of the 144-byte instance record;
    - E = .w @ +144 of the 192-byte GPU-scene record;
    - C = packed RGB8 in .w @ +160 of that record.
  - TEXCOORDEMISSIVE* are particle inputs. Unit 65's s00985 is a particle trail shader, and its "464-byte
    record +80" was that shader's particle record.
  - No placed-entity component carries I, E or C. They are runtime state, so the viewer takes them as
    identity.
- **The data selects the scene-referred term: w × the header scene factor a (A0 − 45) > 0.**
  - This fits all four emitters fitted on registered frames: the tube, the sconce and the pool are
    compensated, and the window is scene-referred.
  - Each emitter draws with its own strength s (compensated, × K), its own scene strength s · w · a
    (× C_scene × the exposure per game HDR unit) and its own header colour.
  - 41 of 268 emissive materials on Clubhouse, Calypso and Outback get the scene term.
- **What stays fitted:**
  - K: unit 65, ±1.2 EV. The runtime per-instance terms spread the compensated emitters −3.3 … +1.9 EV
    around it.
  - C_scene = (1024 / 24) · 2^3.00, from the window alone: ±0.09 EV (unit 65's fit), +0.25 EV residual on
    this unit's re-measurement.
- **Garage window:** +3.42 → +0.36 EV (region log2 game / viewer). Its red clipped area needs +0.25 EV
  instead of +7.65 EV. The other regions do not move by more than the exposure meter (wallL 1.12 → 1.00).
- **Exteriors hold.** Outback art 0.000 EV, Villa art −0.001, Calypso hub +0.006, so the exposure RMS
  stays at 0.09 EV. Calypso art moves +0.32 EV (0.0319 → 0.0398, art 0.054).
- **Interiors.** Villa's frames do not move: every emitter in view has w = 0. Outback fpv-132 moves
  +1.12 EV. Its vending machine (w = 1, a = 0.1) has exactly the window's scene strength (0.00234) and
  saturates at the interior's minimum exposure, as the window does in the game. No game frame of it
  exists.

## What was built

- **forge, material layout** (`material/layout.ts`, `material/material.ts`): the emissive header gains
  `sceneFactor` = A0 − 45 (≥ 0), carried as `MaterialDef.emissiveSceneFactor` on both parse paths (anchored
  layout and the legacy fallback).
- **forge, MapScene** (`mapscene/materials.ts`, `mapscene/cache.ts`):
  - `MapMaterial.emissiveSceneStrength` = strength × weight × scene factor, written only where it is > 0;
  - `MAP_MATERIAL_VERSION` 4 → 5 and `MAPSCENE_BUILD_VERSION` 7 → 8. The asset version string becomes
    `ms8.mm5.…`, so every map scene rebuilds once.
- **Renderer** (`engine/map/materials.ts`, `engine/map/shaderChunks.ts`, `engine/lighting.ts`):
  - `EMISSIVE_SCENE_PER_STRENGTH` = (1024 / 24) · 2^3.00, documented as a one-emitter fit.
    `EMISSIVE_EXPOSED_PER_STRENGTH` (K) is unchanged, and its comment now states the unit-66 spread.
  - A material with a scene strength gets `r6EmissiveScene` = (scene strength · C_scene) / (s · K): its
    scene-referred term relative to the compensated one.
  - Shader (`r6map-9`): `totalEmissiveRadiance *= (1 + r6EmissiveScene · gain.x) · gain.y`.
    - gain.x = adapt · 2^−expoScale × `tune.emissiveScene`, the exposure per game HDR unit.
    - gain.y = `tune.emissive`.
  - `tune.emissiveScene` is now a scale on the data's scene term: default 1, and 0 gives unit 65's look.
    Unit 65's research switch, which made every w = 1 material scene-referred, is gone. Its result on the
    pool (6.7 EV too bright) is why.
- **Tests**:
  - forge layout fixture (A0 − 45 round trip);
  - MapScene mapping: window-like → scene strength; pool-like (w 1, a 0) and tube-like (w 0, a 0.01) →
    none;
  - renderer: uniform ratio, shader text, the extras reader.
- **Spec 65** follows the new default. The window is scene-referred by data (share > 0.8), it still emits
  with `emissiveScene: 0` (share > 0.03), and gain.x is the exposure per game HDR unit.
- **Docs:** map3d.md § 9.7 (decode, byte layout, the s00985 correction, the components checked) and
  lighting.md § Unit 66 (selector, fits, tables).

## The decoded per-instance layout

**Shader:** s03401 (`%TEMP%\r6-e2e\57\shaders\dis\s03401.ll`), DXIL. The excerpt below is renamed for
reading; the original register names are on the right.

```
idx144 = ProviderFetchIndexes…  ;  idx192 = …  ;  mat = …
I  = asfloat(inst144[idx144 * 144 + 128])             ; %46..%48
fl = inst144[idx144 * 144 + 132]                        ; %50..%51  (flags; bits 17..23 used later)
E  = asfloat(gpu192[idx192 * 192 + 144].w)              ; %54..%56
C  = gpu192[idx192 * 192 + 160].w                       ; %58..%59  (packed RGBA8)
col = asfloat(mat656[mat * 656 + 12 + 240].xyzw)        ; %89..%97
M   = asfloat(mat656[mat * 656 + 12 + 288].xy)          ; %99..%103
k   = I * (1/255) * E                                   ; %850, %851
t   = (AutoExposure[20] * M.x + M.y) * k                ; %855..%859
SV_Target4.r = t * ((C >> 24) & 255) * col.r            ; %842 → %849, %860, %861
SV_Target4.g = t * ((C >> 16) & 255) * col.g            ; %840 → %846, %862, %863
SV_Target4.b = t * ((C >>  8) & 255) * col.b            ; %841 → %847, %864, %865
SV_Target4.a = (C & 255) * k * col.w * (%33 * texA)     ; %845 → %848, %852..%854
```

- AE@20 is 1 / exposure (unit 57's AutoExposureAnalysis layout), so M.x is exposure-compensated and M.y
  scene-referred.
- The colour bytes are not normalised. The 1 / 255 on I is what normalises them, so I · C = 255 per
  channel is identity.
- The 192-byte record also holds the previous-frame matrix (+64 … +112) and a frame stamp (+176): it is
  the per-frame GPU-scene instance record.
- Only the emissive permutations read I, E and C (`%TEMP%\r6-e2e\66\scan.json`: reads per shader).
- The RT probe update s00281 uses I / 255 × an 8.8 fixed-point material intensity × an RGB8 colour: one
  intensity per material, with no exposure split.
- TEXCOORDEMISSIVE / TEXCOORDEMISSIVECOLOR only appear as vertex-stage inputs of Splash / Trail particle
  shaders (s00985, s00674).

**Data.** What was checked for I, E and C on the placed entities of Clubhouse and Outback (scripts
`%TEMP%\r6-e2e\66\scripts\probe1…6.ts`, outputs `probe*.txt`):

| Candidate                                | Emitters / others (Outback) | Finding                                                                                         |
| ---------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------- |
| every component class                    | 514 / 6,994                 | only the light component (0x0D6DBCA9 + 0xCF25BE94) is emitter-only                              |
| light component                          | 170 / 0                     | colour ≠ the material's; one bulb material has 1,100 / 800 / 450 lm spots; Clubhouse: 23 of 523 |
| graphic component 0x89EBEBE5 tail float4 | all                         | zeros or (1, 1, 1, 1) on emitters; equal components 0.5 … 2 only on non-emitters                |
| render params 0x3C157A55 (per offset)    | 498 / 6,160                 | no emitter-specific value                                                                       |
| tint records 0xAABDCF7C                  | 490 / 4,654                 | albedo tints (unit 37), per material slot                                                       |
| 0x832E0701                               | 13 / 32                     | gameplay-device component (security cameras too); floats of 1.0                                 |
| 0x9AA868A9                               | 13 / 47                     | box extents and matrices (physics-like)                                                         |

None of them varies with the emitter. The values the brief asks for are therefore the material values,
with I · E · C = identity:

| Emitter                                 | Material uid                                                                       | s                           | w        | a (A0 − 45)             | Colour (sRGB)                  | Term                          |
| --------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------- | -------- | ----------------------- | ------------------------------ | ----------------------------- |
| Clubhouse window card `mat524`          | 416095840409                                                                       | 0.0468                      | 1        | 0.05                    | 1 / 0.549 / 0.129              | compensated + scene (0.00234) |
| Calypso pool (mats 711 / 712)           | 448105879006 / 448466415907                                                        | 1.142 / 2.774               | 1        | 0                       | 0.098 / 0.467 / 0.510          | compensated                   |
| mat-22 cubes (Clubhouse 22, Outback 15) | 412306359575                                                                       | 1.499                       | 0        | 1                       | 1 / 1 / 0                      | compensated (class 16)        |
| Clubhouse tube (mat 110)                | 22406798669                                                                        | 0.750                       | 0        | 0.01                    | 1 / 1 / 1                      | compensated                   |
| Clubhouse sconce (mats 82 / 56)         | 3768506460 / 416095847121                                                          | 1.060 / 0.0117              | 0        | 0.02 / 0.1              | 1 / 0.775 / 0.541              | compensated                   |
| Outback vending machine (fpv-132)       | 418305024722                                                                       | 0.0234                      | 1        | 0.1                     | 1 / 1 / 1                      | compensated + scene (0.00234) |
| Outback, fpv-132 card                   | 178091391456                                                                       | 0.1325                      | 0        | 0.05                    | 0.949 / 0.835 / 0.702          | compensated                   |
| Outback, fpv-72                         | 426284054251                                                                       | 0.0468                      | 0        | 0                       | 1 / 1 / 1                      | compensated                   |
| Outback, follow3p-12                    | 181754186123                                                                       | 0.0130                      | 0        | 0                       | 1 / 0.988 / 0.969              | compensated                   |
| Outback, other scene-referred materials | 181754208217 / 447996496860 / 404332800702                                         | 0.0468 / 0.0117 / 0.187     | 1        | 0.1 / 0.1 / 1           | near white / white / dark blue | compensated + scene           |
| Villa, fpv-20 / fpv-100 / follow3p-80   | 115127199976, 136377311188, 453005445871, 99321590166                              | 0.75 / 0.375 / 0.75 / 0.187 | 0        | 0.04 / 0.03 / 0.2 / 0.3 | warm whites / orange           | compensated                   |
| Villa, scene-referred materials         | 181754208217, 393704167970, 115127201077, 117909696410, 117909637749, 404332800702 | 0.047 … 4.24                | 0.73 … 1 | 0.1 … 1                 |                                | compensated + scene           |

- Outback has 56 emissive materials on 519 instances; 4 materials (19 instances) are scene-referred.
- Villa has 54 on 540; 6 (28 instances) are scene-referred. None of those is in Villa's test views.
- The emitters were identified by picking (`engine.pick`) at the peaks of the emissive blobs (HDR cur −
  emis0) of each frame (`%TEMP%\r6-e2e\66\probe-{pick,pkob,pkvilla}\`).
- Outback's signs and party-room light cards are not in the replay frames used, so they are not
  identified.

**The selector** (lighting.md § Unit 66):

- w alone fails (the pool).
- a alone fails: the tube would be +5 EV.
- w · a > 0 fits all four fitted emitters. "w = 1 and b41 = 0" and "w = 1 and a12 < 1" fit them too.
  No other scene-referred emitter is on a registered frame, so these cannot be told apart yet.
- w · a is shipped because a is the only continuous candidate: it can scale M.y. It also puts the window's
  constant at a power of two of the strength reference (+3.00 EV), which is weak support.

## Region tables (registered Clubhouse garage)

The table uses unit 62's regions (`%TEMP%\r6-e2e\62\reg\ch-regions.json`) and method, log2(game / viewer) of
exposed values. Scorer: `%TEMP%\r6-e2e\66\scripts\regions.ts`. It reproduces unit 62's game-side display
means exactly; unit 65's own scorer read the game window 0.3 EV higher. Before = `phase4-emissive` (unit
65 shipped), after = this branch, same cache, spec 62 batch.

| Region             | Before      | After       |
| ------------------ | ----------- | ----------- |
| window             | 3.42        | 0.36        |
| wallL              | 1.12        | 1.00        |
| brickMid           | 1.32        | 1.32        |
| stairWall          | 2.44        | 2.44        |
| ceilR              | −2.10       | −2.10       |
| tube               | −1.26       | −1.26       |
| floorFront         | 1.04        | 1.04        |
| floorRight         | 0.29        | 0.29        |
| frame              | 0.23        | 0.14        |
| geometry mean / sd | 0.69 / 1.40 | 0.66 / 1.39 |

- wallL moves with the window's own light in the exposure meter (metered EV 0.15 → 0.18, the adaptation
  still at the clamp).
- Window red clipped area, unit 65's method on this unit's HDR read-back (`fitclip.ts`, game chain): the
  game clips 13.6 % red and 8.0 % green.
  - Red needs log2 m = +7.65 before and +0.25 after.
  - Green needs +2.37 after: the game's window is whiter than its orange material colour. C would do
    that, and it is runtime.
- The viewer's own display clips 2.6 % red after (0 before). Its highlight roll-off is stronger than the
  game chain applied to the HDR read-back.

Per emitter (before-render emissive pixels, exposed log2 game / viewer; `emtab-{c0,calhub}.json`):

| Frame  | Material               | w · a | Before | After |
| ------ | ---------------------- | ----- | ------ | ----- |
| garage | window 416095840409    | 0.05  | +6.76  | +1.20 |
| garage | tube 22406798669       | 0     | −1.25  | −1.25 |
| garage | sconce 3768506460      | 0     | +1.51  | +1.51 |
| garage | mat-22 cubes           | 0     | −6.49  | −6.49 |
| hub    | pool 448466415907      | 0     | −1.06  | −1.06 |
| hub    | strips 423523736310    | 0     | −2.74  | −2.90 |
| hub    | "CALYPSO" 417905836128 | 0     | +1.92  | +1.92 |
| hub    | 412399509845           | 0     | +0.26  | +0.26 |
| hub    | 430174125363           | 0     | −3.27  | −3.27 |
| hub    | 437554709345           | 0     | −1.16  | −1.16 |
| hub    | mat 848, 434615746578  | 0.01  | −2.19  | −5.96 |

Mat 848 is a 7 px strip under the far deck, where the hub registration is about 20 px off
(`crop-hub-m848.png`). It cannot test the rule.

## Interiors and exteriors, before / after

Display mean L is sRGB-linear luminance over the canvas (`frames.ts`; `frames-before-after.json`). Before
reproduces unit 65's "Branch" column to 4 digits.

| Frame               | Before | After  | Δ EV   | Game (unit 60) |
| ------------------- | ------ | ------ | ------ | -------------- |
| Outback art         | 0.1871 | 0.1871 | +0.000 | 0.175          |
| Outback fpv-32      | 0.0307 | 0.0307 | +0.000 |                |
| Outback fpv-72      | 0.0308 | 0.0308 | +0.000 |                |
| Outback fpv-132     | 0.0242 | 0.0526 | +1.124 |                |
| Outback follow3p-12 | 0.0291 | 0.0291 | +0.000 |                |
| Outback follow3p-52 | 0.0162 | 0.0162 | +0.000 |                |
| Villa art           | 0.0488 | 0.0487 | −0.001 | 0.063          |
| Villa fpv-20        | 0.0135 | 0.0135 | +0.000 |                |
| Villa fpv-60        | 0.0121 | 0.0121 | +0.000 |                |
| Villa fpv-100       | 0.0190 | 0.0190 | +0.000 |                |
| Villa follow3p-40   | 0.0144 | 0.0144 | +0.000 |                |
| Villa follow3p-80   | 0.0167 | 0.0167 | +0.000 |                |
| Calypso hub         | 0.0604 | 0.0606 | +0.006 | 0.060          |
| Calypso art         | 0.0319 | 0.0398 | +0.319 | 0.054          |
| Clubhouse garage    | 0.0258 | 0.0300 | +0.217 | 0.0489         |

- **Exposure RMS.** After unit 65 the three fitting frames sat at Outback art +0.14, Calypso hub −0.06 and
  Villa art −0.02 EV. They move +0.000, +0.006 and −0.001, so the RMS stays at 0.087 ≈ 0.09 EV.
- **Outback fpv-132** (`sheet-ob-fpv132.png`: before | after). The vending machine (418305024722; w 1,
  a 0.1, s 0.0234) has the window card's scene strength. At the interior's clamped exposure (adapt 401.9,
  gain.x 158) its panel saturates, like the window card in the garage frame. No game frame of it exists;
  `engine.tune({ emissiveScene: 0 })` shows unit 65's look.
- **Calypso art** (`sheet-calart.png`: art | before | after; the art is rotated 180°):
  - street lamps and the pool-deck lights come on;
  - the frame mean moves towards the art's 0.054;
  - the deck lights are white where the art's are pink, the colour term again.
- **Clubhouse garage**: the game frame's display mean is 0.0489, so the garage moves towards it.

## Second registered frame

Not done. y10s4's control room (`y10s4_hub_core_playgo.webm`) is not identified among the unit's map
builds (unit 62's video table). Registering it needs a map search first, which this unit did not attempt.
So the selector rests on the four emitters of the two frames registered by units 53 and 62.

## E2E evidence

All runs use this unit's cache copy `%TEMP%\r6-e2e\66\assets` and `--retries=0`. Screenshots are kept under
`%TEMP%` and never committed (replay renders show player names).

- Spec 62, batch (`scripts\runset.sh`, refs in `%TEMP%\r6-e2e\66\refs\`), base and branch: all passed.
  - `before-ch`, `after-ch`: Clubhouse c0 (cur / emis0 / lamps0), Calypso hub (cur / emis0), Calypso art.
  - `before-ob`, `after-ob`: Outback art, fpv-32 / 72 / 132, follow3p-12 / 52.
  - `before-villa`, `after-villa`: Villa art, fpv-20 / 60 / 100, follow3p-40 / 80.
- Emitter identification (spec 62 batch, pickAt): `probe-pick`, `probe-emob` + `probe-pkob`,
  `probe-emvilla` + `probe-pkvilla`.
- Crops and sheets: `crop-ch-m22.png` (mat-22 cubes, game | viewer), `crop-hub-right.png`,
  `crop-hub-m848.png`, `sheet-ob-fpv132.png`, `sheet-calart.png`.
- Spec 47 (Clubhouse R01), spec 53 (Outback R02, `refs\s53.json`) and spec 65 (Clubhouse R01):
  `e2e47`, `e2e53`, `e2e65` (results below).

Results on the branch, all passed with no shader errors:

- **Spec 47** (2.3 min): `e2e47\t{30.04,60,90}-{follow3p,fpv,overhead}-{data,legacy}.png`.
- **Spec 53** (1.4 min): `e2e53\ob-art-cur.png`, `e2e53\ob-fpv-72-cur.png`.
- **Spec 65** (2.0 min): `e2e65\ch-{cur,emis0,lamps0,comp,comp0}.png`, `e2e65\evidence.json`.
  - gain [157.66, 1] at adapt 401.9, i.e. adapt · 2^−1.35;
  - window emissive share 0.957 by default and 0.117 with `emissiveScene: 0`;
  - `comp` gain [0, 1];
  - stair-wall lamp share 0.224;
  - pool 62 / 62 candidates drawn.
- **Spec 62**: the six before / after batch runs and the probe runs listed above.

Unit gates:

- `bun run typecheck` passes.
- `bun run lint` reports only the 3 known warnings.
- `bun run check-owned 66 --base phase4-emissive` passes.
- `R6_WORKER=1 bun run test` on an idle machine: 1,788 passed, 157 skipped (175 files).
  - An earlier run under parallel e2e load failed only the timing test in
    `packages/shared/src/cues/cues.test.ts` ("~650 rounds in under 30 ms").

## Contract changes (additive)

- `MapMaterial.emissiveSceneStrength?: number` (packages/shared/src/contracts/mapscene.ts): strength ×
  weight × A0 − 45, absent where 0.
- forge `MaterialDef.emissiveSceneFactor?: number` and `MaterialLayout.emissive.sceneFactor` (forge-local
  extensions).
- Version bumps: `MAP_MATERIAL_VERSION` 5, `MAPSCENE_BUILD_VERSION` 8 (the asset version `ms8.mm5`), and
  the map shader key `r6map-9`.
- Behaviour, not a type change: `LightingTune.emissiveScene` now scales the data's scene term (default 1).
  `LightingStats.emissiveGain[0]` is the exposure per game HDR unit × that scale (it was 1).

## Integration needs

- Every map scene rebuilds once on first load (`ms8.mm5`). Nothing else reads the new field.
- Unit 63 (fx-light-occlusion) owns `engine/lightingPool.ts`, `lightingShader.ts` and
  `lightingClusters.ts`; this unit did not touch them.
  - `engine/lighting.ts` changed in two places: the tune default and docs, and the emissive gain line
    near `r6GiScale`.
  - A rebase of unit 63 onto this branch only meets those lines if it edits the same block.
- Specs that read `emissiveGain` must expect gain.x = adapt · 2^−expoScale at defaults. Only spec 65 does,
  and it is updated here.
- INTEGRATION.md rows for unit 66: emissive selector shipped; K and C_scene fitted; per-instance terms
  runtime.

## Known gaps

- **Per-instance runtime terms** (I, E, C) are not reproducible from map data. They cause:
  - the compensated spread (−3.3 … +1.9 EV on the registered emitters);
  - lights the game switches off (the Calypso pool rim lines);
  - the whiter-than-material colours (window, pool, deck lights).
- **The selector rests on four emitters.** "w = 1 and b41 = 0" and "w = 1 and a12 < 1" fit them equally.
  C_scene comes from one emitter (±0.09 EV, +0.25 EV on re-measurement).
- **Outback's vending machine** saturates at the interior exposure, and there is no game reference. If a
  frame shows it readable, the scene term's scale on a = 0.1 materials is too strong (the rule or
  C_scene).
- **Villa's scene-referred materials** are not in any test view. They have scene strengths 100–260× the
  window's (393704167970: 0.212; 117909637749: 0.619), so they will be very bright wherever they are seen.
- **Mat-22 cubes** (gameplay-device entities, class 16) still glow, and the game frame does not show them.
  No static field hides them.
- **No second registered frame** (y10s4 unidentified).
- **The viewer's display rolls off highlights harder** than the game chain applied to its own HDR
  read-back. This affects clipped-area comparisons, not the HDR fits.
- **Frame cost not re-measured with spec 46.** The change adds one multiply-add per map fragment and no
  draws or programs (the shader key changed from `r6map-8` to `r6map-9`).
