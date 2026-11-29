# Unit 69 — scene-referred emissive

Phase-4 unit (branch `t3/69-scene-emissive`, base `phase4-fix`; master merged up to 89f047e, unit 70).

**The problem.** Unit 66 selects the game's scene-referred emissive term with w · a > 0 (header weight ×
scene factor). It sizes the term with one constant, C_scene, fitted on one emitter: the Clubhouse garage
window card. Every other scene-referred material was drawn at that one emitter's level:

- the Outback vending machine has the window's scene strength (0.00234) and drew clipped white at
  fpv-132;
- Villa's scene materials have 100 to 260 times the window's scene strength;
- no game frame shows either of them.

**Where the reference comes from.** The game's own GI bake. The baked DDGI probes (`lighting.json`) hold the
light every emissive surface put into the bake, in the same GI units the viewer draws its indirect light
in, with no exposure. This unit measures each scene-referred material's radiance from the probes around it.
The registered garage frame checks the method on the one emitter that has a game reference.

What changed (each result is marked **data**, **reference frame** or **judgement**):

- **The bake gives each scene-referred material its own radiance.** It measures 21 of 51 scene materials
  on the five built maps (data).
  - **The garage window card bakes at +0.82 EV over unit 66's C_scene.** The registered game frame wanted
    +0.36 (region) to +1.20 EV (emitter pixels) more than unit 66 drew (reference frame). Bake and game
    frame agree on the only scene-referred emitter with a reference.
  - **Every other measured scene material bakes 1.9 to 12 EV below that level** (data). The vending
    machine is −3.75 EV.
- **The selector stays w · a > 0** (data). No header or ShaderDefines field separates the window from the
  materials that bake far below it: the two that share its shader bake 5.6 and 6.9 EV below.
- **C_scene is replaced by the measured value where there is one** (data). Where there is none, the
  material gets its map's median baked / scene-strength ratio (judgement).
- **The scale** (data, via unit 57/60's exposure scale): the scene term is the baked radiance × 2^1.35
  (game HDR units per GI unit) × the exposure per game HDR unit. It is drawn at exactly the exposure the
  viewer draws the GI that light produced.
- **Vending machine (Outback R02 fpv-132):**
  - unit 66: clipped white (panel display L 0.90, 84 % clipped, saturation 0.14);
  - after: readable cyan artwork (L 0.60, 0.1 % clipped, saturation 0.37);
  - frame mean 0.0526 → 0.0362 (unit 65: 0.0242).
  - No game frame exists, so the panel's level is the bake's, not a match to a frame.
- **The four registered emitters stay within their errors** (reference frame):
  - window: region +0.36 → −0.15 EV, emitter pixels +1.20 → +0.82;
  - tube −1.25, sconce +1.51 and pool −1.06 EV are unchanged.
- **Exposure RMS holds at 0.09 EV** (0.087 → 0.089): Outback art moves +0.000, Calypso hub −0.006 and
  Villa art +0.001 EV (reference frames).
- **Calypso art** goes back to unit 65's frame mean (0.0398 → 0.0319; art 0.054). Unit 66 drew two sets of
  lights clipped white; both now draw through the compensated term only:
  - the backdrop city's red, green and orange lights (443473790083 … 085: s 3.0, a 1), which are small
    coloured dots now;
  - the pool-deck lights, which turn pink as in the art.
  - No probe sees the backdrop lights, so their zero is the map-median fallback (judgement, below).
- **Mat-22 cubes**: no data field hides them, and the bake shows no light from them (−6.49 EV in the game
  frame). They stay drawn compensated (known gap).
- **Build cost:** 0.4 … 9.4 s per map in the MapScene build (Clubhouse 9.4 s, Calypso 3.8 s, the rest
  under 1 s).
- **Shader:** no change. The served lit map program is byte-identical to master's (`r6map-9`, 100,210
  chars with unit 70). It compiles and links in 536 / 525 ms on master 89f047e and 527 / 526 ms on this
  branch (medians of 3, two runs each, compile probe).
- **Unchanged elsewhere:** 11 of the 15 spec 62 frames move by ≤ 0.001 EV. Before the unit 70 merge, spec
  67's Kanal and Fortress regions stayed within 0.03 EV of unit 67.

## What was built

- **forge, `mapscene/emissiveBake.ts`** (new, pure):
  - the probe-field interface;
  - triangle form factors, subdivided, front side only. A triangle that faces away from the probe is
    rejected before it is split. That took the Clubhouse bake from 52 s to 9.4 s with identical results
    on all five maps.
  - per-probe least squares E(d) = c0 + c · d + Σ L_m F_m(d);
  - probe acceptance: share ≥ 0.6, visibility ≥ 0.75, column peak > 0.02;
  - the median over ≥ 8 probes;
  - `giProbeField`, which adapts the scene's GI atlases (BC6H irradiance, RG16F distance, probe states).
  - The thresholds (`BAKE_DEFAULTS`) are judgement calls, set before the results they decide.
- **forge, `mapscene/emissiveBakeScene.ts`** (new):
  - candidates: materials with emissive strength, colour and scene strength, grouped by uid;
  - their world triangles from the placements;
  - the area-weighted mean of the emissive texture (or the glowing albedo, as the renderer chooses it) ×
    mask, sRGB-decoded, with the uv transform;
  - baked = L / luminance(linear colour × mean texture);
  - `applyBakedEmission` writes `emissiveSceneBaked`: measured, else scene strength × the map's median
    ratio, else (no measured material on the map) nothing, which keeps unit 66's estimate.
- **forge, `mapscene/builder.ts`**: step 8c after the lighting. It keeps the candidates' textures through
  the texture pass, reads the lighting it just wrote and reports `bakedEmissive` (candidates, measured,
  inferred, ratio, ms). A failure is logged and leaves the materials as unit 66 had them.
- **Versions:** `MAP_MATERIAL_VERSION` 5 → 6 and `MAPSCENE_BUILD_VERSION` 8 → 9 (asset version `ms9.mm6`).
- **Renderer, `engine/map/materials.ts`**:
  - `emissiveSceneRelative(x)`: the scene term relative to the compensated one, i.e. baked ×
    2^`GAME_EXPO_SCALE_LOG2` / (s · K);
  - without the field (mock scenes, older caches) it is unit 66's s · w · a × C_scene / (s · K);
  - `emissiveSceneBaked` is part of the material extras and the material key.
  - The shader and its uniforms are unchanged.
- **Tests:**
  - `emissiveBake.test.ts`: an analytic Fibonacci-direction probe field with a reference quad form factor
    (midpoint integration, not the code under test):
    - a known emitter is recovered within ±5 %, also next to a brighter unmeasured neighbour;
    - probes behind or occluded → none;
    - a dark emitter → 0;
    - least squares;
    - the scene glue over a packed buffer set, with a uniform sRGB texture;
    - the median fallback.
  - `materials69.test.ts`: the baked uniform, 0 → no term, the unit-66 fallback, extras and key.
- **E2E `69-scene-emissive.spec.ts`:**
  - mock: gain.x = adapt · 2^−expoScale, gain.y = 1, `emissiveScene: 0` turns the term off, no console
    errors;
  - real (`R6_REAL`): Outback R02 fpv-132 vending panel (luminance, saturation, clipped share) with and
    without the scene term.
- **Docs:** map3d.md § 9.7 "Scene emission measured in the GI bake (unit 69)" covers the fit, the
  reflection check, the per-map table, the selector finding, the MapScene step and the renderer.

## Findings

### The bake as a reference (data)

The fit and its checks are in map3d.md § 9.7 (unit 69). In short:

- Reflected light is ≤ 2 % of every fitted radiance (albedo × E(n) / π from the same probes): vending
  machine 1.7e-4 vs 0.0116, window 4.9e-4 vs 0.039. So the fitted L is emission.
- The two Clubhouse window instances, fitted separately, give 0.034 and 0.041 GI. The two vending
  machines on Outback are on different materials (0.0234 and 0.0176 per unit colour × texture).
- An analytic field recovers known emitters within ±5 % (unit test).

Per scene-referred material (ΔEV = log2(baked / unit 66's s · w · a × C_scene), both in GI units; all
rows: `%TEMP%\r6-e2e\69\scripts\bt3-<world>.json`):

| Map       | Material                         | s      | a    | Probes | L (GI) | Baked  | ΔEV    |
| --------- | -------------------------------- | ------ | ---- | ------ | ------ | ------ | ------ |
| Clubhouse | window card 416095840409         | 0.0468 | 0.05 | 166    | 0.039  | 0.554  | +0.82  |
| Clubhouse | 416095806171                     | 0.0234 | 0.1  | 63     | 0.0038 | 0.0738 | −2.09  |
| Clubhouse | 417694790265 (window's shader)   | 0.0234 | 0.2  | 46     | 0.0027 | 0.0129 | −5.60  |
| Clubhouse | 416095813020 (window's shader)   | 0.0234 | 0.5  | 39     | 0.0028 | 0.0128 | −6.94  |
| Clubhouse | 4442003056                       | 2.12   | 0.1  | 16     | 0.0061 | 0.222  | −7.00  |
| Clubhouse | 416095840509 (other windows)     | 0.0058 | 0.05 | 196    | ≤ 0    | 0      | —      |
| Outback   | vending machine 418305024722     | 0.0234 | 0.1  | 192    | 0.0116 | 0.0234 | −3.75  |
| Outback   | vending machine 447996496860     | 0.0117 | 0.1  | 57     | 0.0087 | 0.0176 | −3.15  |
| Villa     | 181754208217                     | 0.0468 | 0.1  | 15     | 0.018  | 0.0197 | −4.99  |
| Villa     | 117909637749 (w 0.73)            | 4.24   | 0.2  | 36     | 0.014  | 0.259  | −8.32  |
| Villa     | 117909696410                     | 1.06   | 0.2  | 72     | 0.0017 | 0.0180 | −10.62 |
| Villa     | 115127201077                     | 0.187  | 0.15 | 89     | 0.0002 | 0.0009 | −11.96 |
| Fortress  | 424915031929                     | 0.0234 | 0.15 | 9      | 0.026  | 0.0280 | −4.07  |
| Fortress  | 59379642306                      | 0.0117 | 0.2  | 9      | 0.0088 | 0.0151 | −4.38  |
| Calypso   | 181754208217                     | 0.0468 | 0.1  | 10     | 0.154  | 0.168  | −1.90  |
| Calypso   | 416547375375                     | 0.0331 | 0.1  | 21     | 0.0027 | 0.0142 | −4.97  |
| Calypso   | 434615746578 (unit 66's mat 848) | 0.0117 | 0.01 | 350    | 0.0002 | 0.0002 | −6.0   |
| Calypso   | four more                        |        |      | 11–632 | ≤ 0    | 0      | —      |

- **The window is the outlier, not the rule.** The vending machine's baked radiance per unit strength
  (0.99 GI) sits inside the spread of ordinary w = 0 emitters (about 2^−0.8 GI per unit strength, ±2 EV,
  on the five maps). The bake gives it no scene-referred boost (data).
- **The same material differs by map:** 181754208217 bakes at 0.0197 on Villa and 0.168 on Calypso
  (+3.1 EV). The bake is per placement context (data). The renderer has one value per material per map,
  which is what the cache stores.

### The selector (data)

Compared fields of the window (416095840409) and the vending machine (418305024722) (`scripts\shaderdiff.ts`,
`matparams.ts`):

- emissive header: equal except s, a and colour (b41, a12, a16, a20 equal);
- ShaderDefines: the window's 0x40D7FCF0 differs from the vending machine's 0x8E6A1B956 at p16 (0 vs 2) and
  in the tint flag;
- but 417694790265 and 416095813020 share the window's ShaderDefines (p16 = 0) and bake 5.6 and 6.9 EV
  below unit 66's level.

No field separates the window. So w · a > 0 stays the selector, and the bake sets the size. A material
whose bake shows no light gets 0, i.e. compensated only. That covers the other Clubhouse window cards and
four Calypso materials.

### Fallback for unmeasured materials (judgement)

30 of 51 scene materials are not seen by ≥ 8 accepted probes. They get scene strength × their map's
median (baked / scene strength) over its measured materials. 15 of 16 nonzero measurements sit far below
unit 66's estimate, so the map's own median is the closer guess. Per map, relative to unit 66:

| Map       | Measured / candidates | Median ratio vs unit 66  |
| --------- | --------------------- | ------------------------ |
| Outback   | 2 / 4                 | −3.42 EV                 |
| Fortress  | 2 / 4                 | −4.22 EV                 |
| Clubhouse | 6 / 16                | −6.12 EV                 |
| Villa     | 4 / 6                 | −9.06 EV                 |
| Calypso   | 7 / 21                | 0 (4 of 7 bake no light) |
| Kanal     | 0 / 5                 | none: keeps unit 66      |

- Calypso's median is 0, so its 14 unmeasured scene materials draw compensated only.
- These include the three s 3.0 / a 1 coloured materials (443473790083 … 085) and the dark-blue
  404332800702.
- The spread of the medians (−3.4 to −9 EV, and 0) shows how rough this fallback is.

### Outback fpv-132 vending machine (bake; no game frame)

Spec 69, Outback R02, fpv, t 132 s, adapt 401.9 (interior clamp), gain.x 157.7. The panel is the pixels
where the scene term dominates (HDR cur > 3 × es0): 2.2 % of the frame.

| State                         | Panel HDR | Display L | Saturation | Clipped | Frame mean L |
| ----------------------------- | --------- | --------- | ---------- | ------- | ------------ |
| unit 66 (before)              | 0.0852    | 0.899     | 0.142      | 84 %    | 0.0526       |
| unit 69 (after)               | 0.00695   | 0.602     | 0.367      | 0.09 %  | 0.0362       |
| compensated only (es0, after) | 0.00038   | 0.088     | 0.259      | 0 %     | 0.0242       |

- The scene part drops by 3.69 EV ((0.0852 − 0.0004) / (0.0070 − 0.0004)), as the bake says (−3.75).
- After, the panels show the drink artwork (cyan water, the purple logo) instead of white.
- Sheet: `%TEMP%\r6-e2e\69\sheet-ob-fpv132-vending.png` (unit 66 | compensated only | unit 69).
- Whether the game shows the artwork this way is not known: no game frame of the machine exists. The level
  is the bake's.

### Villa's scene materials

No test view showed them, so this unit posed a camera on each. `scripts\scenepose.ts` takes each material's
largest instance. The eye is the GI probe 0.6 … 6 m in front of it that sees it (distance atlas) most
head-on; with no such probe, the eye is 1.8 m along the normal. Spec 62 batch: Villa R01, t 5 s, `cur` and
`es0`, before (master, `ms8`) and after (`ms9`).

The emitter pixels are where unit 66's scene term dominated (HDR cur > 3 × es0 in the before render). The
same mask is used for both renders:

| Material (source)             | s     | Object        | Before: L / clipped / sat. | After: L / clipped / sat. |
| ----------------------------- | ----- | ------------- | -------------------------- | ------------------------- |
| 117909637749 (36 probes)      | 4.24  | globe lamp    | 0.99 / 96 % / 0.01         | 0.69 / 0 % / 0.44         |
| 115127201077 (89 probes)      | 0.187 | round lantern | 0.90 / 38 % / 0.25         | 0.22 / 0 % / 0.79         |
| 117909696410 (72 probes)      | 1.06  | lamp shade    | 0.95 / 80 % / 0.08         | 0.40 / 0 % / 0.65         |
| 404332800702 (Villa's median) | 0.187 | blue sign     | 0.88 / 87 % / 0.13         | 0.08 / 0 % / 0.53         |
| 181754208217, 393704167970    |       |               | not in view (poses missed) |                           |

- Unit 66 drew all four as clipped white shapes. After, the globe's leaded pattern and the lantern's tree
  silhouette show, and the shade is warm orange.
  - Sheets: `sheet-villa-scene-before.png` and `sheet-villa-scene-after.png` (same order as the table).
  - Views: `{before,after}-vsm\vsm-<uid>-{cur,es0}.png`.
- Relative to the compensated term (s · K), unit 66's scene term was 2.1 … 21 and is now 0.0008 … 0.067
  (× the exposure per game HDR unit). The three measured lamps now draw mostly through their compensated
  term (s 0.19 … 4.24).
- 404332800702 has no measurement on Villa; it takes the map median (−9.06 EV under unit 66). Its logo, white
  and readable before, is a dim blue panel after. On Outback the same material infers −3.42 EV. This is the
  fallback's weakest case (judgement).
- No game frame shows any of them, so "plausible" here is a judgement on the renders, with the levels
  taken from the bake.

### Registered Clubhouse garage (reference frame)

Unit 62's regions (`%TEMP%\r6-e2e\62\reg\ch-regions.json`), log2(game / viewer) of exposed values, unit 66's
scorer (`scripts\regions.ts`). Before = master (unit 66 shipped) on the `ms8` cache copy, after = this
branch on the `ms9` copy; spec 62 batch.

| Region             | Before      | After       |
| ------------------ | ----------- | ----------- |
| window             | 0.36        | −0.15       |
| wallL              | 1.00        | 0.96        |
| brickMid           | 1.32        | 1.32        |
| stairWall          | 2.44        | 2.44        |
| ceilR              | −2.10       | −2.10       |
| tube               | −1.26       | −1.26       |
| floorFront         | 1.04        | 1.04        |
| floorRight         | 0.29        | 0.29        |
| frame              | 0.14        | 0.12        |
| geometry mean / sd | 0.66 / 1.39 | 0.66 / 1.39 |

- The before column reproduces unit 66's "after" column exactly.
- The window region goes from 0.36 too dark to 0.15 too bright. Its emitter pixels stay 0.82 EV too dark:
  the viewer's display rolls off highlights harder than the game (unit 66's known gap).

Per emitter, over unit 66's blobs and picks (`scripts\emtab69.ts`; `emtab-{c0,calhub}.json`):

| Frame  | Material               | w · a | Before | After |
| ------ | ---------------------- | ----- | ------ | ----- |
| garage | window 416095840409    | 0.05  | +1.20  | +0.82 |
| garage | tube 22406798669       | 0     | −1.25  | −1.25 |
| garage | sconce 3768506460      | 0     | +1.51  | +1.51 |
| garage | mat-22 cubes           | 0     | −6.49  | −6.49 |
| hub    | pool 448466415907      | 0     | −1.06  | −1.06 |
| hub    | strips 423523736310    | 0     | −2.90  | −2.74 |
| hub    | "CALYPSO" 417905836128 | 0     | +1.92  | +1.92 |
| hub    | 412399509845           | 0     | +0.26  | +0.26 |
| hub    | 430174125363           | 0     | −3.27  | −3.27 |
| hub    | 437554709345           | 0     | −1.16  | −1.16 |
| hub    | mat 848, 434615746578  | 0.01  | −5.96  | −2.54 |

- The four registered emitters (window, tube, sconce, pool) stay within their errors; the window's shrinks.
- Mat 848 goes back near unit 65's −2.19: the bake gives it 0.0002 GI (−6.0 EV under unit 66). It is a
  7 px strip under a misregistered deck, so it does not test anything.
- The strips move with the frame's exposure (w = 0).

### Mat-22 cubes (data)

412306359575: class-16 custom shader 0x1E972CCA2D, s 1.499, w 0, no textures. Its custom parameters
(Fresnel / Depth / UVScreen groups) have Vector0 and Vector1 = 0.

- No field hides them: the custom parameters are the same on every instance, and the placed-entity
  components are unit 66's list.
- The bake sees no light from them: L = −3.3e-5 over 153 probes on Clubhouse, −0.0013 over 36 on
  Outback. That agrees with the game frame, where they are 6.49 EV darker than the viewer draws them.
- They are not scene-referred (w = 0), so this unit's term does not reach them. Extending the bake to
  w = 0 emitters would switch them off. It would also switch off 13 other Outback emitters that no frame
  has checked, among them the fpv-72 emitter 426284054251. That was not done (known gap).

### Frames before / after

Display mean L (sRGB-linear luminance over the canvas; `scripts\frames.ts`, `frames-before-after.json`).
Before = master (unit 66) on the `ms8` copy; after = this branch on the `ms9` copy. Spec 62 batches with
unit 66's refs.

| Frame               | Before | After  | Δ EV   | Game (unit 60) |
| ------------------- | ------ | ------ | ------ | -------------- |
| Outback art         | 0.1871 | 0.1871 | +0.000 | 0.175          |
| Outback fpv-32      | 0.0307 | 0.0307 | +0.000 |                |
| Outback fpv-72      | 0.0308 | 0.0308 | +0.000 |                |
| Outback fpv-132     | 0.0526 | 0.0362 | −0.538 |                |
| Outback follow3p-12 | 0.0292 | 0.0292 | +0.000 |                |
| Outback follow3p-52 | 0.0162 | 0.0162 | +0.000 |                |
| Villa art           | 0.0487 | 0.0488 | +0.001 | 0.063          |
| Villa fpv-20        | 0.0135 | 0.0135 | +0.000 |                |
| Villa fpv-60        | 0.0121 | 0.0121 | +0.000 |                |
| Villa fpv-100       | 0.0190 | 0.0190 | +0.000 |                |
| Villa follow3p-40   | 0.0144 | 0.0144 | +0.000 |                |
| Villa follow3p-80   | 0.0167 | 0.0167 | +0.000 |                |
| Calypso hub         | 0.0606 | 0.0604 | −0.006 | 0.060          |
| Calypso art         | 0.0398 | 0.0319 | −0.319 | 0.054          |
| Clubhouse garage    | 0.0300 | 0.0315 | +0.073 | 0.0489         |

- The before column reproduces unit 66's "after" column to 4 digits.
- **Exposure RMS** (Outback art, Calypso hub, Villa art): unit 66 left them at +0.140, −0.054 and −0.021 EV.
  They move +0.000, −0.006 and +0.001, so the RMS goes from 0.087 to 0.089 EV, i.e. it stays at 0.09.
- **Outback fpv-132** drops 0.54 EV: the vending machine's panel is no longer clipped (above).
- **Clubhouse garage** moves towards the game frame (+0.07 EV): the window card is brighter.
- **Calypso art** goes back to unit 65's 0.0319 (`sheet-calart.png`: unit 66 | unit 69):
  - unit 66 lit two sets of lights white through the scene term: the backdrop city's dots and the
    pool-deck lights;
  - unit 69 draws them compensated only; the dots keep their colour, and the deck lights turn pink as in
    the art;
  - the frame mean moves away from the art's 0.054.
  - 17 of the 18 brightest lost blobs pick (`pk-calpick\pk-calart.json`) to the backdrop chunks of
    443473790084 / 083 / 085. These are green, red and orange (s 3.0, w 1, a 1), placed in the backdrop
    city outside the GI volumes. One pick hit a non-emissive backdrop mesh.
    - No probe within 6 m sees them, even with relaxed thresholds (share 0.3, visibility 0.5, one probe),
      so the bake cannot measure them.
    - Their zero is Calypso's median ratio, set by the 4 of its 7 measured materials that bake no light
      (judgement).
    - Unit 66 gave them its largest scene term (s · a = 3.0, 1,280 × the window's).
  - The pool-deck lights were not among the picked blobs.
  - The art is a stylised top-down map, not a registered frame. Both looks are defensible against it.
- **Kanal** (built by spec 67) has 5 scene materials and measures none, so it keeps unit 66's estimate.

### Compile time

No shader or uniform changed. Probe: `R6_COMPILE_PROBE=1 playwright test e2e/compile-probe.spec.ts`, run after
the build with master merged. It times the largest lit map program of the mock map (68 programs) in a fresh
context, 3 repetitions each (ms). Master and branch runs alternate.

| Build                                    | Served (base)   | 0 effect-light slots | 1 slot          | Translate |
| ---------------------------------------- | --------------- | -------------------- | --------------- | --------- |
| master 89f047e, run 1 (before)           | 532 / 536 / 538 | 235 / 235 / 234      | 555 / 545 / 559 | 81        |
| master 89f047e, run 2 (before)           | 532 / 524 / 525 | 243 / 244 / 240      | 552 / 551 / 558 | 83        |
| this branch on 89f047e, run 1 (after)    | 543 / 525 / 527 | 237 / 234 / 244      | 545 / 549 / 559 | 81        |
| this branch on 89f047e, run 2 (after)    | 526 / 536 / 522 | 238 / 234 / 234      | 555 / 567 / 561 | 82        |
| master a2db4c3 (before, first merge)     | 622 / 558 / 580 | 241 / 243 / 275      | 590 / 602 / 579 | 88        |
| this branch on a2db4c3, two runs (after) | 562, 560 (med.) | 246, 270 (med.)      | 598, 577 (med.) | 86, 88    |

- The fragment source is byte-identical to master's: `compile-a3\frag.glsl` = `compile-b2\frag.glsl`
  (100,210 chars, unit 70 included), and `compile-a1` = `compile-b1` (99,820 chars) before unit 70. The key
  is `r6map-9|r6lit-4|2|16|4`.
- Median per program on the merged head: 536 / 525 ms on master and 527 / 526 ms on this branch. That is
  the same within the run-to-run spread.

## E2E evidence

All real runs use this unit's cache copies and `--retries=0`:

- `%TEMP%\r6-e2e\69\assets-before`: master's `ms8.mm5` build;
- `assets-after`: this branch's `ms9.mm6` build.

Screenshots stay under `%TEMP%` and are never committed (replay renders show player names).

- The before / after measurements below compare this branch on master a2db4c3 with a2db4c3 itself (a
  `git archive` build in `base\`).
- Master then merged unit 70 (89f047e). This branch merged it (`35c1b2a`) and repeated the final checks
  on the merged head. Those results are at the end of this section.

Results, all passed with no shader errors (paths under `%TEMP%\r6-e2e\69\`):

- **Spec 69** (this unit), Outback R02 fpv-132:
  - after (this branch, `assets-after`): `s69-after\ob-fpv-132-{cur,es0}.png` plus HDR, `evidence.json`.
    Mock and real tests passed (2.5 min).
  - before (master's build, `assets-before`): `s69-before\`. The real test fails there by design: no
    `emissiveSceneBaked` field. Its evidence is the "unit 66" row above.
  - Sheet: `sheet-ob-fpv132-vending.png` (unit 66 | compensated only | unit 69).
- **Spec 62 batches** (unit 66's refs; `scripts\runset.sh`), before and after: `before-{ch,ob,villa}\`,
  `after-{ch,ob,villa}\`, with all 15 frames above.
  - Tables: `reg-{before,after}.json`, `emtab-{c0,calhub}.json`, `frames-before-after.json`.
  - Calypso art sheet: `sheet-calart.png`.
- **Villa scene-material views** (spec 62 batch, `refs\vsm.json`; poses from `scripts\scenepose.ts`):
  `before-vsm\`, `after-vsm\` (both passed), `scenepose-villa.json`, `sheet-villa-scene-{before,after}.png`.
- **Calypso art picks** (spec 62 batch, `refs\calpick.json`, passed): `pk-calpick\pk-calart.json`. The blobs
  come from `scripts\diffblobs.mjs` on the before / after `calart-cur.hdr.json`.
- **Spec 65** (Clubhouse R01, `assets-after`, 3.3 min): `s65\ch-{cur,emis0,lamps0,comp,comp0}.png`,
  `s65\evidence.json`.
  - gain [157.66, 1] at adapt 401.9;
  - window emissive share 0.975 by default (unit 66: 0.957) and 0.117 with `emissiveScene: 0`;
  - stair-wall lamp share 0.224;
  - pool 62 / 62 candidates drawn.
- **Spec 67** (garage, Kanal, Fortress; `assets-after`, 5.6 min): `s67\*-cur.png`, `*-regions.json`,
  `evidence.json`.
  - Whole frames +0.10 (garage; unit 67 +0.12), +0.09 (Kanal) and +0.82 (Fortress).
  - Kanal and Fortress regions are within 0.03 EV of unit 67's tables.
  - Garage window region −0.16 (unit 67: +0.35); the others are within 0.04.
- **Compile probe**: `compile-{a1,a2}` (this branch) and `compile-b1` (master build in `base\`).
- **Bake tables**: `scripts\bt3-<world>.json`, which reruns the shipped code on each built cache.
  - `bt-*.json` are the same tables from before the speedup, with identical values.
  - `btx-cal.json` is the relaxed-threshold diagnostic for Calypso.

**Final checks on the merged head** (`35c1b2a` + this unit's last commit; fresh build; all passed, no
shader errors):

- **Spec 69** (3.0 min, `s69-final\`): the same panel as before the merge:
  - display L 0.601, saturation 0.367, 0.09 % clipped;
  - frame mean 0.0363;
  - es0: L 0.087, frame 0.0242.
- **Spec 65** (6.9 min, `s65-final\`):
  - gain [157.66, 1];
  - window share 0.975 by default and 0.115 with `emissiveScene: 0`;
  - stair-wall lamp share 0.216;
  - pool 62 / 62.
- **Spec 67** (4.6 min, `s67-final\`):
  - garage window −0.16, frame +0.10;
  - Kanal frame +0.09 and Fortress frame +0.82;
  - Fortress regions within 0.04 EV of unit 67;
  - Kanal regions within 0.11 EV (partition −0.10, floorMid −0.11). Before the merge they were within
    0.03, so the move is unit 70's GI change; Kanal has no measured scene material.
  - adapted EV 1 / 0.5 / 2 as before.
- **Compile probe**: `compile-{a3,a4}` (branch) and `compile-{b2,b3}` (master 89f047e in `base\`), in the
  table above.

**Unit gates** (merged head):

- `bun run typecheck` passes.
- `bun run lint` reports only the 3 known warnings.
- `R6_WORKER=1 bun run test`: 1,843 passed, 157 skipped (216 files).
- `bun run check-owned 69 --base master`: ok, 13 changed files. Against `phase4-fix` it lists master's own
  a2db4c3 / unit 70 files, which came in through the merges.

## Contract changes (additive)

- `MapMaterial.emissiveSceneBaked?: number` (`packages/shared/src/contracts/mapscene.ts`):
  - the bake's scene-referred radiance in GI units per unit of linear emissive colour × mean emissive
    texture (× mask);
  - present only with `emissiveSceneStrength`;
  - 0 = the bake shows no emission (compensated only).
- forge `MapSceneBuildReport.bakedEmissive?` (forge-local): candidates, measured, inferred, ratio, ms.
- Version bumps: `MAP_MATERIAL_VERSION` 6, `MAPSCENE_BUILD_VERSION` 9 (asset version `ms9.mm6`). The map
  shader key stays `r6map-9`.

## Integration needs

- Every map scene rebuilds once on first load (`ms9.mm6`). That adds 0.4 … 9.4 s to a map's build.
- `docs/research/lighting.md` (not owned) still describes C_scene as the scene term's size. A line
  pointing to map3d.md § 9.7 (unit 69) would keep it current.
- `engine/lighting.ts` is untouched. Unit 70 shares it and has no conflict here.
- INTEGRATION.md rows for unit 69:
  - scene term measured in the GI bake;
  - fallback by map median (judgement);
  - mat-22 open.

## Known gaps

- **No game frame of a scene-referred emitter other than the garage window** (not in the data). The
  vending machine and Villa's materials are at the bake's level, not checked against a frame.
- **The baked total is used as the scene term** (judgement). The bake may include the compensated part
  at whatever exposure its baker used, and the viewer adds its own K · s on top. At the interior clamp
  that is 4 % of the vending machine's scene term (0.38 vs 9.4 exposed per unit colour × texture).
- **Unmeasured materials use the map median** (judgement): 30 of 51. The medians range from −3.4 to
  −9 EV below unit 66, and Calypso's is 0.
  - Materials outside the GI volumes (Calypso's backdrop city lights) can never be measured.
  - Calypso art loses those lights and moves 0.32 EV away from the art. Villa's blue sign (404332800702)
    turns dim.
  - A frame of either would decide between the median and unit 66's level.
- **Thresholds** (share 0.6, visibility 0.75, column 0.02, ≥ 8 probes, 2.6 m) are judgement calls.
- **One value per material per map.** The bake differs by placement (181754208217: +3.1 EV between Villa
  and Calypso; the two window instances 0.034 / 0.041). Per-instance values would need a per-instance
  field (not in the contract).
- **Mat-22 cubes** still glow (−6.49 EV vs the game). No field hides them, and the bake fix for w = 0
  emitters is not checked on the 13 other Outback emitters it would turn off.
- **The window's emitter pixels stay 0.82 EV darker than the game.** That is the display roll-off (unit 66
  gap), not the scene term: the region is already 0.15 EV brighter.
- **Per-instance runtime terms** (I, E, C; unit 66) are still identity.
