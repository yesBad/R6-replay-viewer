# Unit 53 — lighting reference

Unit 47 decoded the map's tone curve but left it off, because the game's exposure model was missing.
This unit measures our frames against frames the game rendered itself and calibrates the exposure on
them. It also fixes what the comparison showed.

What changed:

- **Exposure and tone curve.** One global exposure law, E = 2^3.81 · L^−0.521 on the metered scene
  luminance L, fitted to 4 game frames on 3 maps (0.36 EV RMS). The map's Hable curve is now on by
  default, without unit 47's anchor. Against the game frames, the histogram distance drops from 6–10
  to 0.8–1.2 on Calypso and Villa; Outback stays about the same (1.3 → 1.5).
- **Sky panorama.** The map's own sky (the dome's 4096×2048 BC6H texture) is the visible sky and the
  outdoor environment / reflection map, turned to its stored azimuth and scaled by its stored intensity.
- **Opaque hill cards were a bug (fixed).** Alpha-blended cards (material header byte 33 = 4 or 10)
  rendered opaque. On Villa they showed as white slabs that cast shadows over the map.
- **Low-sun shadows.** The sun's static shadow map now reaches far enough for the long shadows of a low
  sun: Villa's 4° sun gets a 152 m margin around the core.
- **Low preset.** The lamp weight of the unmetered exposure estimate is refitted: 0.33 → 0.02, 0.95 →
  0.81 EV RMS on 56 player-camera frames. Low keeps ACES and has no LUT; reasons under Known gaps.
- **Lamp shadows: not added.** Reasons under Known gaps.
- **Meter freshness.** The rig used the post chain's exposure meter only within 500 ms of the read-back,
  so below ~2 fps it switched between meter and estimate. The meter now stays current for 8 chain
  frames.

## What was built

### Reference views (`apps/desktop/e2e/53-lighting-reference.spec.ts`, real data only)

The game ships in-engine footage and pre-rendered map art. Neither has a replay, so the spec loads any
world's map scene under an open round (new test hook `engine.loadWorld(worldId | null)` in
`mapSystem.ts`) and renders it from a given pose. It has two modes:

- **Batch** (`R6_53_REFS=<refs.json>`): renders every view, then exits.
- **Workbench** (`R6_53_WORKBENCH=1`): runs JSON command files dropped into `<out>/cmd/` until a
  `{"quit":1}`.

A command sets the world, replay time, camera view or free pose (eye, target / quaternion, fov), and
named `engine.tune` variants. It can also read the HDR frame back (`post.hdr`: scene radiance in GI
units, 8×8 box-filtered per output texel), call test hooks, and pick at canvas points. Per variant it
saves the canvas-only PNG, after the adaptation settles over rendered frames rather than wall time,
plus the lighting stats. Console shader or link errors fail the test.

The game references used, all kept under `%TEMP%` and never committed:

| Reference        | Source                                                      | World                | Kind                             |
| ---------------- | ----------------------------------------------------------- | -------------------- | -------------------------------- |
| Calypso hub, f05 | `videos\y11s2_hub_core_playgo.webm` (game install), frame 5 | Calypso 419965653950 | in-engine gameplay frame (night) |
| Calypso map art  | `assets\ui\mapart\419965653950.png` (UI job's map art)      | Calypso              | pre-rendered overview, night     |
| Outback map art  | `assets\ui\mapart\441825219764.png`                         | Outback 441825219764 | pre-rendered overview, noon      |
| Villa map art    | `assets\ui\mapart\409325881472.png`                         | Villa 409325881472   | pre-rendered overview, dusk      |

- The hub frame's camera was found by a PnP fit on hand-picked point pairs: eye (49.45, −8.86, 32.66),
  yaw 157.7°, pitch −0.5°, fov 44.4°, near plane 4.5 m to cut a pillar the game camera stands in front
  of.
- The map-art views are perspective views from 200–380 m up (fov 40°). Outback's art is registered to
  our render by unit 47's automatic search. That search failed on Calypso and Villa, so their art uses a
  similarity transform fitted to 5 and 4 hand-picked point pairs.
- Masks drop regions where the game's geometry differs from our scene: props in the hub frame, roofs
  and the art's borders.
- The tutorial videos (`y8s3_onbrd_tutorial01–03`) are 2023 footage of the pre-Siege X engine, so they
  were not used.

Metrics (offline, `%TEMP%`; the brief's set): mean linear luminance, sRGB channel means, HSV saturation,
histogram distance (EMD over 32 bins of display luminance, in bins), and per-region error on a 16×9
grid (mean colour difference in 8-bit levels; RMS luminance difference in stops). The fits minimise the
per-region error in stops.

### Exposure model (`lighting.ts`, `post/look.ts`, `post/PostPipeline.ts`)

- `LightingTune`: `dataTone` (1 = the map's curve with the game exposure model, the default; 0 = ACES
  and the unit-38/47 key model), `expoA` = 3.81, `expoSlope` = 0.521.
- The game model runs when the map has a valid Hable curve (operator 6) and lighting data, and the post
  chain is on. The adaptation is then E = 2^A · L^−slope, with L = the post chain's meter (centre-
  weighted log average of the HDR frame / light scale = scene luminance in GI units), or the probe
  estimate without a meter. Orthographic views multiply by `orthoKey`.
- The curve gets the exposed colour unscaled (`PostLook.scale` = 1). The key model keeps the unit-47
  anchor (`hableScale`).
- `engine.tune({ reset: 1 })` now resets the post chain to its defaults before applying the explicit
  keys. Before, a `reset` in the same call overrode explicit `dataTone` / `dataLut` keys.
- `MeterReading.frame` and `METER_MAX_AGE_FRAMES` = 8 (see Findings).

### Sky panorama (forge `lighting/environment.ts`, `extract.ts`; renderer `lightingData.ts`, `lighting.ts`)

- Forge: sky-settings component `0x49C8DC5F` → dome material (u64 at +8) → material f32 @162 rotation,
  @166 intensity, @170/@174 kept raw → TextureMapSpec @142 → BC6H texture. Extracted to its own file,
  `lighting-sky.bin` (`LIGHTING_VERSION` 3; scenes rebuild).
- Renderer: fetched in parallel with the GI binary and uploaded as one compressed BC6H texture (8 MiB,
  no mips; skipped without BPTC). The sky dome samples it by direction:
  `u` = 0.5 + (compass − rotation) / 360°, `v` = elevation / 90°, rows 0–1 skipped (black on every
  map). Below the horizon it fades to the ground colour, at texel × intensity × adaptation. The same
  dome feeds the PMREM env map. It is no new sampler in the map materials (the env map was already
  there), so the 16-sampler budget is unchanged.
- `engine.tune({ dataSky: 0 })` forces the analytic dome.
- A black data sun with a valid direction is now data (Calypso's sun sits on the horizon, fully
  extinguished), not a reason to fall back to the GI estimate.

### Material blend code (forge `mapscene/source.ts`, `mapscene/materials.ts`)

- `MATERIAL_BLEND_BYTE` = 33: the map source attaches the material header's byte 33 as `blendCode`.
- `BLENDED_CODES` = {4, 10}: an otherwise opaque map material with one of these codes becomes `blend`
  (it casts no shadow and writes no depth, as other blended map materials).
- `MAP_MATERIAL_VERSION` 3, `FORGE_SOURCE_VERSION` `forge-5`: scenes rebuild.

### Sun shadow coverage (`lighting.ts`)

`shadowMargin(elevation)` = clamp(12 m / tan(elevation) − 20 m, 0, 200 m): the static shadow map covers
the core box plus this margin, so a 12 m caster's shadow lands. The cap grows with it (260 m + 2 ×
margin). Results:

- Villa (4°): 152 m margin, texel 0.081 → 0.182 m at 2048² (high).
- Outback (50°): no margin.

`engine.tune({ shadowReach })` overrides the margin, and the stats report `sun.shadowMarginM` and
`sun.shadowTexelM`.

## Findings (numbers)

### Exposure: the game's law, fitted

For each reference, the exposure E (multiplier on the HDR scene radiance) that best matches the game
frame was fitted through the map's Hable curve and LUT, on the masked, registered pixels. Against the
log of the HDR-derived meter:

| Frame           | log2 L (meter) | log2 E (fit) | residual of the law (EV) |
| --------------- | -------------- | ------------ | ------------------------ |
| Calypso hub f05 | −12.42         | 10.30        | +0.02                    |
| Calypso map art | −14.14         | 11.57        | +0.39                    |
| Outback map art | −6.96          | 7.59         | +0.16                    |
| Villa map art   | −12.11         | 9.55         | −0.57                    |

The fit gives log2 E = 3.81 − 0.521 · log2 L, with 0.36 EV RMS. A single global fit, no per-map terms.

- The slope is a partial adaptation: a scene 1 EV darker gets 0.52 EV more exposure.
- Calypso alone (2 frames) gives a slope of about 0.77. The difference may be the per-EV compensation
  array (below) that differs between maps. With 4 frames on 3 maps it cannot be separated from the
  slope.
- **Hable vs ACES**, each at its best exposure per frame:

  | Frame           | Hable: region st / EMD / sat | ACES: region st / EMD / sat | game sat |
  | --------------- | ---------------------------- | --------------------------- | -------- |
  | Calypso hub f05 | 1.06 / 0.88 / 0.36           | 1.55 / 2.35 / 0.54          | 0.30     |
  | Calypso art     | 1.21 / 1.53 / 0.18           | 1.50 / 1.24 / 0.51          | 0.39     |
  | Outback art     | 0.36 / 1.51 / 0.36           | 0.48 / 0.57 / 0.60          | 0.66     |
  | Villa art       | 1.31 / 0.89 / 0.45           | 2.01 / 4.55 / 0.53          | 0.51     |

  The map's curve has the lower region error on all four frames and the closer histogram on the hub
  frame and Villa. ACES keeps more saturation and the closer histogram on the Calypso
  and Outback art. The art is post-processed; the only gameplay frame (hub) is less saturated than
  either. The curve is on by default; `dataTone: 0` restores ACES.

Shipped renders, metered and converged (`%TEMP%\r6-e2e\53\wbv\r-*`). Old = ACES + key model, as at the
base; new = the default.

| Frame           | Game: L / rgb / sat       | Old: L / rgb / sat / EMD / region           | New: L / rgb / sat / EMD / region          |
| --------------- | ------------------------- | ------------------------------------------- | ------------------------------------------ |
| Calypso hub f05 | 0.062 / 73·70·67 / 0.30   | 0.310 / 163·150·129 / 0.35 / 9.74 / 2.66 st | 0.054 / 70·65·59 / 0.36 / 0.76 / 1.08 st   |
| Calypso art     | 0.054 / 78·63·58 / 0.39   | 0.238 / 132·134·137 / 0.20 / 8.85 / 2.80 st | 0.033 / 49·51·53 / 0.19 / 1.23 / 1.30 st   |
| Outback art     | 0.175 / 163·101·63 / 0.66 | 0.209 / 160·117·80 / 0.57 / 1.32 / 0.51 st  | 0.166 / 132·110·87 / 0.36 / 1.54 / 0.36 st |
| Villa art       | 0.063 / 92·66·45 / 0.51   | 0.251 / 158·133·104 / 0.50 / 6.12 / 2.29 st | 0.085 / 99·79·55 / 0.45 / 1.11 / 1.37 st   |

- **Brightness.** Mean luminance comes within 0.1–0.7 EV of the game on all four frames. The old look
  was 2.0–2.3 EV too bright on the night and dusk frames.
- **Calypso and Villa.** Histogram distance falls 5–13×, per-region error by 40–60 %.
- **Outback.** The per-region error improves (0.51 → 0.36 st), but saturation drops (0.57 → 0.36,
  art 0.66) and the histogram distance rises a little. Map art is more saturated than gameplay: the
  hub frame's saturation is 0.30.
- **The renders match the offline prediction:** fitted L 0.055 / 0.032 / 0.158 / 0.085 against
  rendered 0.054 / 0.033 / 0.166 / 0.085.

**Tone curve tail.** After the curve's A–F and W, the component holds 31 floats plus a pair:

- Outback, Oregon, Clubhouse: a bump of up to 1.2 at indices 10–18.
- Border: −0.25 … −1.
- The rest: zeros.
- Pairs: Outback 1 4, Villa 1 5, Calypso 1.9 6, Border 1.5 5.5, Chalet −0.5 8.

It reads like an exposure compensation per scene-EV bin plus the EV range of the auto-exposure. That
is not shown: the bins' EV origin is not known, and only Outback among the fitted maps has a non-zero
bump. It is not used.

**Interiors are not covered by a game frame.** At the law, Villa interiors (meter L ≈ 3.6e-5 … 8e-5)
display at a mean linear luminance of 0.02–0.03 (old look 0.09–0.13). That is about 2.2 EV darker than
before and below every game frame measured (0.054–0.175). L is inside the fitted range (Calypso art is at
−14.1), so this is the law, not an extrapolation in L. Whether the game's interiors look like this is
not checked. `expoSlope` is the knob if an interior reference turns up. Calypso's own two-frame line
(slope 0.74) would raise them by 0.3–0.5 EV.

### Meter freshness

On this machine the e2e window often renders at about 1 fps (GPU shared with other runs). The rig took
a meter reading only within 500 ms of its read-back, so it fell back to the probe estimate between
frames. That cost 8 of 17 samples in one run. On Villa the estimate is up to 4–5 EV off where a probe
sees open sky but the view is shaded.

The meter now stays current for 8 chain frames (`METER_MAX_AGE_FRAMES`; read-back ~2 frames late). The
spec's settle step waits for at least 3 rendered frames between polls. Before both fixes, the first
render pass came out 0.5–0.9 EV dark: the adaptation had not converged (Outback adapt 107 against the
law's 168). After them, every view converged within 2 % of the law.

### Opaque hill cards (fixed)

Villa's hills and fog strips around the map are cards with code 4 at material header byte 33; their
material alpha mode reads opaque. Rendered opaque, they showed as white slabs with huge shadows ("outer
terrain broken"). A header sweep over the corpus maps found the codes:

| Code | What                                                                    |
| ---- | ----------------------------------------------------------------------- |
| 0    | ordinary materials                                                      |
| 1    | glass                                                                   |
| 4    | alpha-blended cards: hill / fog strips, glow cards, decals, one glass   |
| 6    | Calypso's gradient light cards; they look additive, so they stay opaque |
| 10   | a glow card                                                             |

Codes 4 and 10 now blend; Villa's material 256 (the hill strips) reads `blend` after the rebuild.

Other checks of Villa's outer terrain:

- **Winding.** 12 of 2,710 backdrop instances face mostly down. They are not the visible faults.
- **LODs.** Backdrop instances (beyond 80 m from the playable bounds) keep LOD 0 for large terrain
  pieces (`assignLodDistances`: radius · 12 · 2^k).
- **Vineyard ground: missing from the data.** The placements hold the vine-row strips (material 162,
  an atlas with a mask) but no ground under them. A known gap.

### Low-sun shadows

Villa's sun is at 4°. With unit 47's fit (core box + fixed cap) the long shadows of the house and hills
fell outside the map and the outer terrain was fully sunlit. The 152 m margin shadows most of it, at
0.18 m texels.

The vine-row cards still catch the grazing sun at nearly full strength: a face turned to the sun gets
up to 1/sin(4°) ≈ 14× the ground's irradiance. They show as bright strips in the overhead and art
views, where the game's art has them dark. Open, see Known gaps.

### Low preset: lamp weight refit

The unmetered estimate is gi + K · lamps, with K the weight of the lamp illuminance around the camera.
Unit 38 fitted K = 0.33 against the meter, before unit 47 cut the lamp scale. Refitted at the current
scale on player cameras (fpv and follow3p, every 8–10 s), with the meter on high as the target:

| K              | Outback (34) RMS / bias | Villa (22) RMS / bias | All (56) RMS |
| -------------- | ----------------------- | --------------------- | ------------ |
| 0.33 (unit 38) | 0.575 / +0.16 EV        | 1.331 / +1.08 EV      | 0.947        |
| 0.02 (fit)     | 0.568 / −0.06           | 1.083 / +0.64         | 0.810        |
| 0              | 0.574 / −0.08           | 1.085 / +0.59         | 0.814        |

- 8 samples where the estimate overshot by more than 2 EV were left out. In those the camera's probe
  sees open sky but the view is shaded, which only the high preset's shadow map shows.
- The fit is flat between 0 and 0.1. K is near zero because the GI bakes already hold the mode-2 lamps'
  light (unit 47), so adding the lamps again counts them twice.
- Villa keeps a +0.6 EV bias from the GI term itself; not addressed.

## E2E evidence

- **Reference renders (workbench, Villa round R01, high, 1600×900):**
  `%TEMP%\r6-e2e\53\wbv\r-cal-hub2-{new,old}.png`, `r-cal-art-*`, `r-ob-art-*`, `r-villa-art-*` with
  `.hdr.json` and `.json` stats; contact sheet `%TEMP%\r6-e2e\53\wbv\ref-sheet.png` (game | old | new).
  Read: the night and dusk frames lose the old look's grey-white wash. Calypso's top view keeps its
  lit interiors against dark surroundings. Outback is right in brightness but paler than its art.
  Villa's vine-row strips glow in both.
- **Villa round, old | new** (`%TEMP%\r6-e2e\53\wbv\iv-sheet.png`): fpv at 32, 72, 132 s, follow3p at
  52 s, overhead at 60 s. The interiors are about 2.2 EV darker than before (mean L 0.02–0.03 against
  0.09–0.13) and keep their colour; the weapon viewmodel is near-black in both; overhead (0.059 against
  0.118) keeps its ambient floor.
- **Lamp-weight samples:** `%TEMP%\r6-e2e\53\lampk.json` (Outback R02), `lampk-villa.json` (Villa R01).
- Console: no shader or link errors in any workbench run (`evidence.json`: `shaderErrors: []`).
- **Real-shots, before (base `phase4-light2`, its own cache copy) / after**: Outback R02 and Villa R01 at
  30.04 / 60 / 90 s × fpv / follow3p / overhead, high, 1600×900. All 4 runs passed with no console
  shader errors. Screenshots are `%TEMP%\r6-e2e\53\rs\{base,mine}-{outback,villa}\t<time>-<view>.png`;
  sheets (base | after) are `%TEMP%\r6-e2e\53\rs\sheet-{outback,villa}.png`, all read. Whole
  screenshot, HUD included (the same in both):

  | Map, view                | Before: L / sat       | After: L / sat        | Read                                                      |
  | ------------------------ | --------------------- | --------------------- | --------------------------------------------------------- |
  | Outback fpv 30 / 60 / 90 | 0.099 / 0.026 / 0.063 | 0.067 / 0.045 / 0.052 | t60: the base frame is near-black, after shows the room   |
  | Outback follow3p         | 0.097 / 0.089 / 0.095 | 0.065 / 0.060 / 0.062 | 0.6 EV darker, sat 0.74 → 0.59 at t30                     |
  | Outback overhead         | 0.211 / 0.195 / 0.186 | 0.175 / 0.167 / 0.160 | no blown roofs or black shadows; flatter, sat 0.37 → 0.23 |
  | Villa fpv                | 0.112 / 0.028 / 0.125 | 0.046 / 0.035 / 0.054 | interiors 1.2–1.3 EV darker; t60 dark corner now readable |
  | Villa follow3p           | 0.128 / 0.114 / 0.160 | 0.048 / 0.048 / 0.057 | 1.2–1.5 EV darker, still warm (sat 0.75 → 0.67)           |
  | Villa overhead           | 0.093 / 0.117 / 0.132 | 0.061 / 0.070 / 0.075 | black surroundings now show terrain; 0.6–0.8 EV darker    |

  Both maps get darker and flatter in gameplay, most of all Villa's interiors (see Known gaps). The
  base t60 Outback fpv frame was likely caught by the time-limited meter falling back to the estimate;
  that is not verified.
- **Frame cost.** `24-engine` and `46-frame-cost` on this branch: the 24 mock-scene and context-loss
  tests and the 46 stress per-pass test pass (46's CPU-profile and real-round tests are opt-in and
  were skipped). The 24 stress test fails its 58 fps threshold, as the base does on this machine now:
  other units' Electron runs share the GPU. Interleaved runs of the
  stress test, base `phase4-light2` (built in `%TEMP%\r6-e2e\53\base`) and this branch, thresholds
  unchanged:

  | Run             | aerial orbit fps | street fps | inside fps | draw calls (a / s / i) | triangles (a / s / i) |
  | --------------- | ---------------- | ---------- | ---------- | ---------------------- | --------------------- |
  | base, pass 1 ×3 | 30.1, 24.1, 23.8 | —          | —          | —                      | —                     |
  | 53, pass 1 ×3   | 23.0, 28.1, 44.7 | —          | —          | —                      | —                     |
  | base, pass 2 #1 | 19.6             | 22.2       | 32.5       | 1215 / 1271 / 879      | 9.89 / 9.96 / 9.47 M  |
  | 53, pass 2 #1   | 25.2             | 35.1       | 45.0       | 1217 / 1273 / 881      | 9.90 / 9.96 / 9.47 M  |
  | base, pass 2 #2 | 22.6             | 28.0       | 43.6       | 1217 / 1273 / 881      | 9.89 / 9.96 / 9.47 M  |
  | 53, pass 2 #2   | 22.4             | 27.7       | 35.2       | 1216 / 1271 / 879      | 9.90 / 9.96 / 9.47 M  |

  Pass 1 kept only the first failing number (aerial orbit) of each run. Draw calls and triangles match
  within 2 draws, and fps scatter is the same on both sides. Per frame the changes add only the sky dome's
  panorama fetch (the dome was drawn before too). The static sun shadow map covers a larger area on
  low-sun maps, but it renders once per load. Evidence:
  `%TEMP%\r6-e2e\53\ab\*.log`, `b-*.evidence.json`.

## Contract changes

`packages/shared/src/contracts/lighting.ts`, additive:

- `MapSkyPanorama`: uid, material, rotationDeg, intensity, raw, data as a BC6H view.
- `MapEnvironment.sky?: MapSkyPanorama`.

Versions:

- `LIGHTING_VERSION` 3, with a new file `lighting-sky.bin`.
- `MAP_MATERIAL_VERSION` 3 and `FORGE_SOURCE_VERSION` `forge-5`. Cached scenes rebuild on first open.

Engine tune keys added: `dataSky`, `dataTone` (now also on the lighting rig, default 1), `expoA`,
`expoSlope`, `shadowReach`. Stats added: `exposureModel`, `sun.shadowMarginM`, `sun.shadowTexelM`,
`environment.sky`.

## Integration needs

- `apps/desktop/src/renderer/src/features/engine/mapSystem.ts` (not owned): the test hook
  `engine.loadWorld(worldId | null)` (10 lines, test-only). It loads another world's map scene under the
  open round, or returns to the round's world. `check-owned 53` flags this file; it is the only one.
- None beyond the hook. The 47 spec (owned) now pins `dataTone: 1` in its `data` ("shipped look")
  variant, so it keeps measuring what ships; unit 47's recorded numbers are for `dataTone: 0`.

## Known gaps

- **Interiors are not checked against a game frame.** The law comes from exterior and overview frames,
  and interiors land 2.2 EV darker than before (above). The tutorial videos are pre-Siege X footage.
- **Outback saturation** is 0.36 against its art's 0.66. Map art is processed; the one gameplay frame
  (Calypso) matches at 0.36 / 0.30.
- **Chalet and Clubhouse** (Hable's published constants, a different curve) have no game frame and are
  untested under the law.
- **The tone tail** (33-float compensation array plus pair) is undecoded and unused.
- **Villa's vineyard ground** is missing from the placements (data gap). The vine-row cards catch the
  grazing sun and show as bright strips where the game's art has them dark.
- **Sparkles** on Villa's foliage under the low sun : seen, cause not investigated.
- **Calypso code-6 cards** stay opaque: they look additive, and the scene contract has no additive mode.
- **Low preset LUT: not added.** The LUT is applied in the post composite, which low skips. Low would
  need a texture unit in every lit material (all 16 are allocated, see lamp shadows) plus a change to
  three's global tonemapping chunk, which is outside this unit. Low keeps
  ACES (key model) and no grading.
- **Lamp shadows: not added.** The 16 fragment texture units are fully allocated: 9 to the map
  material's own textures (`MATERIAL_SAMPLER_BUDGET`), 7 to the env map, sun shadow map, DFG table and
  GI. Each shadowed lamp would take one more unit from every lit map material's textures. Each would
  also need its own shadow pass (6 faces for a point light), re-rendered whenever the nearest-N lamp
  set changes with the camera; the sun's map is static (cost not measured). The GI bakes already carry
  the lamps' occluded light, so the error is the unshadowed direct term near lamps. Not attempted.
- **Exposure law data**: 4 frames, 3 maps, one gameplay frame. Each new in-engine frame at a known pose
  would tighten A and the slope; the spec and the offline scripts are set up for that.
