# Unit 57 — exposure data

Unit 53 fitted one exposure law to four game frames, E = 2^3.81 · L^−0.521, and ran the map's Hable
curve after it. This unit decodes what the game itself does, from the engine's shader bank and the map's
post settings, and replaces the law with it where the map has the data.

What changed:

- **The game's auto-exposure, decoded.** Metered EV100 of the HDR frame, plus a per-map compensation
  curve (32 whole-EV entries, EV −10 … 21), clamped to a per-map EV range (1 … 4 on Outback, 1 … 5 on
  Villa), times a per-map key, then a damped spring with per-map times (0 = instant on most maps). All
  of these come from the map's data now. Two constants are not in the data and are fitted: the scale
  between our GI units and the game's HDR units, and the key's absolute factor.
- **The game's display chain, decoded.** The SDR colour-correction pass runs a fixed curve,
  x / (0.977096 x + 1.465643), encodes with 1 / 2.2, and only then applies the map's LUT. **No game
  shader uses the map's Hable curve.** The viewer now runs the game's chain by default.
- **Saturation.** The Hable curve was a cause of Outback's low saturation: at Outback's exposure its
  log-log slope is 0.55, against 0.83 for the game's curve, so it squeezed the channel ratios. On the
  Outback art the saturation goes 0.363 → 0.411 (game 0.655). The rest of the gap is not the exposure
  or the curve (Findings).
- **Fit against the game frames.** Villa art: mean L 0.063, the same as the game (unit 53: 0.082).
  Calypso hub: 0.054 vs 0.060 (unit 53: 0.054). Outback art: 0.195 vs 0.175 (unit 53: 0.165).
  Histogram distance (EMD) is better than unit 53 on Villa (0.88 vs 1.02) and the Calypso hub (0.51 vs
  0.72), slightly worse on Outback art (1.67 vs 1.56).
- **Interiors.** No in-engine interior frame registered to a pose exists. The Siege X hub videos hold
  interiors of other maps at a display level of 0.04–0.10; they bound the level but cannot be fitted.
  The decoded range decides interiors: Outback's and Villa's meter below the map's min EV and are held
  there. Mean L is 0.015–0.031 on Outback (unit 53: 0.021–0.036) and 0.013–0.025 on Villa (unit 53:
  0.022–0.035): deeper shadows, similar midtones.
- `dataTone: 2` restores unit 53's look for A/B.

## What was built

### Decoding (shader bank, read-only)

`<game>\ekshaderspcdx12compress.bin`: 816 zstd chunks, 7,869 DXIL containers, disassembled with the
Windows SDK's `dxc -dumpbin` into `%TEMP%\r6-e2e\57\shaders\dis`. Struct and source names survive. The
details are in `docs/research/lighting.md` § The game's display chain and auto-exposure:

- `AutoExposure` (564-byte constant buffer): histogram over EV100 −10 … 21, mean log2 luminance,
  compensation lerped over whole EVs, clamp to [min, max], E = key · 5464 / 2^EV', and a spring on log2 E
  with separate times for falling and rising.
- `ColorCorrections` (SDR): the fixed curve above, 1 / 2.2, vignette, bloom on the encoded value, and
  the 16³ LUT. HDR output runs Uchimura's GT curve instead (not built).
- `ColorLUTGenerationProvider`: builds the 16³ LUT from the map's strip, at the same texel layout as
  unit 47's lookup.
  - It also blends a second strip (transitions), lerps with the identity by a strength, and applies a
    3×3 matrix.
  - Those three are CPU constants not found in the data. The viewer applies the map's strip at full
    strength.

### Data (forge `lighting/environment.ts`, contract `MapExposure`)

The post settings' tone component holds this constant buffer's content after the 18 tone floats.
From byte t + 77:

- u8 1 and a lead float (0 on every PvP map);
- the 32 compensation entries;
- min EV, max EV, and an undecoded float;
- the two adaptation times;
- the key.

`parseExposure` reads the block and validates it (finite, min < max, times 0 … 30 s, key > 0). Any
other block yields no exposure, and the map falls back to the law.

The key is identified by position, by elimination, and by one check:

- Of the fields the four exposure shaders read, `reg1.x` is the only one the block does not otherwise
  fill.
- 21 of 28 settings have 0.75, Villa and five others 0.6, and Calypso 1.
- The two game frames inside their map's range need keys about 0.75 EV apart, and log2(1 / 0.6) = 0.74.

`LIGHTING_VERSION` 4.

### Viewer (`lightingExposure.ts` new, `lighting.ts`, `post/look.ts`, `post/shaders.ts`, `post/PostPipeline.ts`)

- `gameExposure(x, L, scale, key)`: the decoded target. `springStep`: the decoded spring.
  - The rig steps the spring per frame with the map's times; T = 0 snaps, as the game does.
  - Outback, Villa and most maps have times 0 0, so the exposure now follows the meter at once. Unit
    53's smoothing (1.2 / 2.5 per s) is kept for the law and key models.
  - A switch between the meter and the probe estimate shows as a step. That only happens while the
    meter is stale, after a load or quality change; cuts snap anyway.
  - Overhead / orthographic views keep a law (× `orthoKey`): they are not a game camera, and the map's
    range would hold their exterior level at max EV. Outback overhead was 0.38 mean L that way, against
    unit 53's 0.17.
- Maps without exposure data use the law refitted through the game chain: log2 E = 1.24 − 0.541 log2 L.
- Composite: `useGameTone` runs the curve, 1 / 2.2, vignette, then the LUT in that encoding and dither.
  Bloom stays where unit 38 put it, in HDR before the curve.
- Stats:
  - `lighting.exposureModel`: `data` | `game` | `hable` | `key`;
  - `lighting.ev`: metered and adapted EV100;
  - `post.tone`: `game` | `hable` | `aces`.

Fitted constants (`lightingExposure.ts`, `engine.tune` `expoScale` / `expoKey`):

- log2 s = 1.5, game HDR units per GI unit;
- log2 key factor = −3.94, on the map's key.

## Findings (numbers)

### Exposure fit

The meter in the viewer is centre-weighted and differs from an offline frame average by up to 0.7 EV,
so the fit is made on viewer renders. The workbench renders each frame at unit 53's registered pose,
1600×900, high, fog off. Metrics use unit 53's masks.

| Frame                 | Regime                   | Game L | 57 L  | 57 sat / game | 53 L  | EMD 57 / 53 |
| --------------------- | ------------------------ | ------ | ----- | ------------- | ----- | ----------- |
| Villa art             | in range (EV 2.1 in 1–5) | 0.063  | 0.063 | 0.424 / 0.509 | 0.082 | 0.88 / 1.02 |
| Calypso hub           | at min (EV 1.7, min 1.9) | 0.060  | 0.054 | 0.342 / 0.298 | 0.054 | 0.51 / 0.72 |
| Outback art           | at max (EV 7.0, max 4)   | 0.175  | 0.195 | 0.411 / 0.655 | 0.165 | 1.67 / 1.56 |
| Calypso art (not fit) | at min (EV 0.4, min 1.9) | 0.054  | 0.038 | 0.164 / 0.391 | 0.032 | 1.36 / 1.19 |

- **Regimes.** Inside the range only the key sets the level (full adaptation). Outside it, only scale +
  key does.
- **Key factor.** Villa art and the Calypso hub fix it: log2 −3.94 with the map's key. With one global
  key they disagreed by 0.75 EV, and the hub came out at 0.041 (the run before the key).
- **Scale.** Outback art fixes scale + key.
  - Scale 1.3 matches its level exactly (0.174, EMD 1.05). 1.5 is best on mean luminance over the three
    frames: 0.13 EV RMS, against 0.17 at 1.3 and 0.18 at 1.7.
  - Sweep (Villa / hub / Outback): 1.3 → 0.063 / 0.049 / 0.174; 1.7 → 0.063 / 0.059 / 0.219.
- **Calypso art.** Its rendered mean barely follows the exposure (log-slope 0.3 against 0.8), so it
  cannot fit anything. In the render, dark roofs and white cards dominate it.
- **Earlier constants.**
  - Fitted offline with one global key on all four frames (2.46 / −4.68), Outback's exterior came out at
    0.278 (EMD 4.39).
  - Without the Calypso art (1.90 / −4.83) the hub was 0.038.
- **The lamp constant** would put log2 s at 3.9 (W/m²/sr). The fit is 2.4 EV lower; the absolute key is
  similarly off, by about 1/16. A factor exists on the CPU or in the HDR buffer that the shaders do not
  show.

### Saturation

- **Cause.** The map's Hable curve, which the game does not run.
  - At Outback's operating point (display 0.175) the Hable curve's log-log slope is 0.55; the game's
    curve has 0.83 (`look.test.ts`).
  - Channel ratios are compressed by that slope. An offline copy of the chain on unit 53's HDR moves
    Outback art 0.363 → 0.433. The viewer gives 0.411 with its own meter and exposure.
- **The rest is upstream, not the exposure or the curve.**
  - Outback's ground albedo is saturated: texture 636 (BC3, sRGB) has a linear R/G of 3.81, and the HDR
    on material 334 keeps 3.4.
  - In the render, the terrain east of the compound is pale beige where the art has red earth (contact
    sheet below). The art is also a processed marketing image.
- **Three maps, 53 → 57 (game).**
  - Outback art: 0.363 → 0.411 (0.655).
  - Villa art: 0.453 → 0.424 (0.509).
  - Calypso hub: 0.361 → 0.342 (0.298).
  - Calypso art: 0.195 → 0.164 (0.391).

  The game's curve raises saturation on bright views and lowers it slightly on dark ones: Hable's toe
  boosts it there. The Outback round's interiors drop by 0.01–0.05 (below).

### Interiors

- **No registered interior frame exists.** The game `videos\` folder:
  - the tutorial videos are pre-Siege X;
  - the hub videos (`videos\ui\*_hub_core_playgo.webm`, Siege X, 2560×1440) show a Clubhouse garage
    (0.048), a control room (0.044), Fortress' hall (0.099) and Calypso's courtyard at night (0.065),
    none at a known pose.
- **The decoded range decides interiors.**
  - Outback's interiors meter at EV −0.3 … 0.8, below min EV 1, and are held there: E = 2^(max − min) =
    8× that of a sunlit view.
  - They display at 0.015–0.031, close to unit 53 (0.021–0.036) and under the hub-video level.
  - If the game's Outback interiors are as bright as those hub interiors, the gap is in our interior
    radiance relative to the exterior (GI and lamps), not in the exposure.

## E2E evidence

All renders come from the unit 53 workbench (`53-lighting-reference.spec.ts`, owned).

- Real data, high, 1600×900.
- Cache copy `%TEMP%\r6-e2e\57\assets`; the lighting files there were updated to the final field layout.
- Command files in each run's `cmd\`. Metrics script:
  `C:\Users\Bad\AppData\Local\Temp\claude\d2255351699c72c9\cc2aecdf-41d3-43d3-9e7d-0a701d422133\scratchpad\pngm.mjs`.
- Every run passed, with no shader errors.

- **Reference frames**, `%TEMP%\r6-e2e\57\wb3\r-*-{new,s13,s17,u53}.png` and `ob-art-*` (with
  `.hdr.json` and `.json` stats).
  - Sheet `%TEMP%\r6-e2e\57\wb3\sheet-refs.png` (game | 57 | 53), read.
  - Calypso hub: 57 is a little more contrasty than 53, with the same level. The game's sky is dusk
    purple; ours is grey-blue.
  - Calypso art: ours is dark roofs with white cards; the art is a purple-lit night painting.
  - Outback art: 57 is warmer and brighter than 53. The east half of the terrain is beige in both.
  - Villa art: the vine-row strips still glow (unit 53's known gap).
- **Outback R02 round**, 57 | 53, `%TEMP%\r6-e2e\57\wb3\ob-{fpv-32,fpv-72,fpv-132,follow3p-12,follow3p-52,overhead-60}-{new,u53}.png`.
  Sheet `%TEMP%\r6-e2e\57\wb3\sheet-ob.png`, read: no artefacts. Interiors are near unit 53 with deeper
  blacks. Player outlines and markers come out more saturated through the game curve.

  | View        | 57 L / sat    | 53 L / sat    | EV metered → held |
  | ----------- | ------------- | ------------- | ----------------- |
  | fpv 32      | 0.031 / 0.484 | 0.032 / 0.527 | 0.79 → 1          |
  | fpv 72      | 0.031 / 0.568 | 0.036 / 0.606 | 0.59 → 1          |
  | fpv 132     | 0.025 / 0.360 | 0.033 / 0.369 | −0.29 → 1         |
  | follow3p 12 | 0.015 / 0.503 | 0.021 / 0.549 | −0.23 → 1         |
  | follow3p 52 | 0.027 / 0.601 | 0.029 / 0.637 | 0.70 → 1          |
  | overhead 60 | 0.154 / 0.288 | 0.166 / 0.240 | law (overhead)    |

- **Villa R01 round**, 57 | 53,
  `%TEMP%\r6-e2e\57\wb4\vi-{fpv-20,fpv-45,fpv-75,fpv-110,fpv-150,follow3p-15,follow3p-60,follow3p-120,overhead-60}-{new,u53}.png`.
  Sheet `%TEMP%\r6-e2e\57\wb4\sheet-villa.png`, read.
  - Every gameplay view is inside, and every one meters below Villa's min EV (−0.6 … 0.3), so all are
    held at EV 1.
  - Villa's key (0.6) puts them 0.32 EV under Outback's.
  - Mean L drops 0.6–0.8 EV against unit 53. On the sheet that is mostly the shadows: midtones are
    close, and lamps and lit walls are brighter. The pictures stay readable, with more contrast than
    unit 53.

  | View         | 57 L / sat    | 53 L / sat    | EV metered |
  | ------------ | ------------- | ------------- | ---------- |
  | fpv 20       | 0.013 / 0.592 | 0.023 / 0.692 | −0.61      |
  | fpv 45       | 0.014 / 0.535 | 0.023 / 0.631 | −0.39      |
  | fpv 75       | 0.014 / 0.509 | 0.025 / 0.587 | −0.45      |
  | fpv 110      | 0.025 / 0.738 | 0.035 / 0.815 | 0.34       |
  | fpv 150      | 0.016 / 0.418 | 0.029 / 0.494 | −0.48      |
  | follow3p 15  | 0.013 / 0.632 | 0.022 / 0.726 | −0.26      |
  | follow3p 60  | 0.014 / 0.599 | 0.024 / 0.688 | −0.42      |
  | follow3p 120 | 0.024 / 0.704 | 0.033 / 0.789 | 0.30       |
  | overhead 60  | 0.054 / 0.232 | 0.058 / 0.263 | law        |

- **Earlier runs:** `%TEMP%\r6-e2e\57\wb2` (before the key; constants 2.46 / −4.68 and 1.90 / −4.83).

- **Frame cost.** Interleaved runs, thresholds unchanged.
  - Base: `phase4-wave3` built in `%TEMP%\r6-e2e\57\base`. Order: base, 57 per spec; then a second
    24 pair, 57 first.
  - Logs and evidence are in `%TEMP%\r6-e2e\57\ab\`.
  - 27-tactical passed on both sides (13.4 / 13.5 s).
  - 46-frame-cost: its stress per-pass test passed on both sides. Its CPU-profile and real-round tests
    are opt-in and were skipped on both.
  - 24-engine, all three tests: the base's first run failed its stress threshold (aerial orbit 53.4 fps
    < 58) under load; every other run passed.

  | Run                 | aerial / street / inside fps              | synced ms (a / s / i) | draws (a / s / i) | triangles (a / s / i) |
  | ------------------- | ----------------------------------------- | --------------------- | ----------------- | --------------------- |
  | 24 base #1          | 53.4 / 70.5 / 91.5                        | 12.76 / 12.03 / 9.17  | 1217 / 1271 / 879 | 9.90 / 9.96 / 9.47 M  |
  | 24 unit 57 #1       | 67.7 / 74.0 / 96.7                        | 11.80 / 11.61 / 9.26  | 1216 / 1273 / 881 | 9.90 / 9.96 / 9.47 M  |
  | 24 unit 57 #2       | 69.6 / 73.1 / 96.2                        | 12.02 / 11.87 / 9.23  | 1216 / 1273 / 879 | 9.89 / 9.96 / 9.47 M  |
  | 24 base #2          | 62.2 / 69.7 / 88.4                        | 12.28 / 12.17 / 9.82  | 1218 / 1271 / 881 | 9.90 / 9.96 / 9.47 M  |
  | 46 base (GPU ms)    | 68.1 / 74.3 / 96.6 (12.21 / 11.59 / 8.70) | composite 0.02        | 1224 / 1271 / 881 | 9.90 / 9.96 / 9.47 M  |
  | 46 unit 57 (GPU ms) | 67.5 / 73.4 / 96.6 (12.04 / 11.68 / 8.63) | composite 0.02        | 1224 / 1271 / 879 | 9.90 / 9.96 / 9.47 M  |
  - Draw calls match within 2 and triangles match.
  - The composite pass costs 0.02 ms GPU on both sides. The game branch is a uniform branch, and the
    mock stress scene has no lighting data, so it runs the ACES path.
  - The rig's CPU cost is 0.01–0.02 ms on both.
  - The data model's extra per-frame work is one compensation lookup and one spring step.

## Contract changes

`packages/shared/src/contracts/lighting.ts`, additive:

- `MapExposure`: `compensation` (32), `minEv`, `maxEv`, `adaptTimes` [falling, rising], `key`, `raw`
  [flag, lead, undecoded third value].
- `MapEnvironment.exposure?: MapExposure`.
- `MapToneCurve.raw`'s doc now points at the exposure block.

Versions: `LIGHTING_VERSION` 4 (folded into `FORGE_SOURCE_VERSION`, so cached scenes rebuild on first
open); the renderer's `SUPPORTED_LIGHTING_VERSION` 4.

Engine tune keys:

- `dataTone`: 1 = game chain + game exposure (default), 2 = unit 53's Hable curve and law, 0 = ACES /
  key model.
- `dataExpo`: 0 = the law on every map.
- `expoScale`, `expoKey`: the fitted constants.
- `expoA` / `expoSlope` defaults are now the refitted law (1.24 / 0.541).

Stats: `exposureModel` adds `data` and `hable`; `lighting.ev`; `post.tone` adds `game`.

## Integration needs

- None outside the owned paths. `check-owned 57` reports no files outside them.
- Cached map scenes rebuild once (lighting v4).
- Units 58 and 59 do not read the exposure or the tone stats. Anything that compares screenshots
  against unit 53's numbers will see the new look; `dataTone: 2` gives the old one.

## Known gaps

- **Fitted constants.** The key is identified by position and by one two-frame check, not by a shader
  that names it. The key factor and the scale rest on three frames on three maps; the lamp constant
  disagrees with the scale by 2.4 EV.
- **Not decoded:**
  - the third float after the range (5 … 14 on most maps; maybe the manual EV, `reg1.w`);
  - the lead float (non-zero only on the plane and a stadium);
  - the histogram weight texture (`reg34.w`). The viewer keeps its centre-weighted meter.
- **Saturation** stays short on exteriors (Outback art 0.41 against 0.66). The evidence points to the
  terrain materials, not this chain.
- **Interiors** have no registered game frame (above).
  - Villa's are 0.6–0.8 EV darker in mean L than under unit 53.
  - Their level depends on the fitted scale through the min-EV hold. At the lamp constant's scale
    (+2.4 EV) they would meter inside the range and come out near the art's level. Outback's art rules
    that scale out unless our exterior radiance is off by that much.
  - One registered in-engine interior frame would settle it.
- **Bloom** is still added in HDR before the curve; the game adds it to the encoded value after the
  curve.
- Not built:
  - HDR output (Uchimura GT);
  - `FinalPostEffect` (the user's brightness setting).
- **Low preset** has no post chain and keeps the key model with ACES.
- **Calypso art** is not reproduced (0.038 vs 0.054, saturation 0.16 vs 0.39).
