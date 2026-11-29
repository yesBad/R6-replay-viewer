# Unit 56: ADS polish (`ads-polish`)

Unit 56 makes first person look like the game's Match Replay at the hip and aimed down sights, for every
operator and sight. It builds on unit 54 (the game's FP clips) and unit 55 (the real sights). The brief
had five items:

1. Ash's R4-C with the 2.5x at 47.75 s (Outback R02) showed a small scope and a tilted weapon.
2. Ash's hip frame at 3:00 showed no weapon.
3. The holo reticle was not visible in Tubarão's dim ADS frame.
4. Unit 55's 2° offset: the aimed reticle must be at screen centre for every operator.
5. A hip and ADS survey of every operator on Outback R02 and Villa R06, against the game's footage.

Every fix sits behind a switch in `adsPolish` (all on), so the e2e takes before and after shots of the
same frame in one run. What is measured and what is still a guess is marked below.

## What was built

All edits are in the owned paths `features/characters/**`, `features/optics/**` and
`apps/desktop/e2e/56-*.ts`.

### Characters (`apps/desktop/src/renderer/src/features/characters/`)

- **`adsPolish.ts`** (new): the switches `drawYield`, `hipFallback`, `vmFov`, `aimCentre`, `adsZoom` and
  `reticle`, all true. It also holds the e2e tuning `adsTuning` (`reticleIntensity`, `vmFovBase`; NaN =
  default) and the `characters.adsPolish(flags?)` hook.
- **`viewmodel.ts`**: the viewmodel FOV is `GAME_VM_FOV` (50°) × the replay zoom (`viewmodelFov`). Unit 26
  used a fixed 62° (`VM_FOV`, kept for the A/B "before"). The arms and weapon are depth-compressed by
  `tan(vmFov/2) / tan(camFov/2)` as before (`compressionFor`). `nearClear` is the least eye distance
  the camera's near plane leaves drawn at that compression, plus `NEAR_LENS_MARGIN` (0.012 m).
- **`drive.ts`**: `adsFromZoom(times, zoom, t)`. The ADS weight is `(1 − zoom) / (1 − aimed zoom)`, the
  aimed zoom being the lowest zoom of the zoomed segment around `t` (samples below 0.995, at most 3 s
  away). Unit 22's ramp (the share of the last 150 ms below 0.98) is kept for the A/B switch.
- **`fpanim.ts`**:
  - the draw clip yields to the aimed pose by the ADS weight (`× (1 − ads)`), like the sprint;
  - a hip pair that maps the placeholder to itself takes the hip base from the first frame of the set's
    reload (else tactical) clip (`hipFrom`);
  - `aimShift`: aimed, the weapon's aim point goes on the view axis sideways (x) as well as vertically
    (z), from the ADS clip's aimed pose, and the rear lens stays at least `EYE_RELIEF_MIN` (0.06 m) and
    `FpFrame.nearClear` ahead of the eye (y). All scaled by the ADS weight. Without an aim point: unit
    54's vertical shift.
  - the aimed pose that `aimShift` centres is measured as `solveFp` draws it: the ADS clip over the hip
    base, not over the bind pose (cached per ADS and hip clip);
  - `FpFrame` gains `aim`, `eyepiece`, `nearClear` and `drawYield`; `FpPose` gains the applied `shift`.
- **`index.ts`**: passes the weapon's aim point, eyepiece and `nearClear` to the FP frame, the replay zoom to the
  viewmodel, and registers `characters.adsPolish` and `characters.vmSight`. `vmSight` reports how the
  last first-person frame was drawn (`clip` / `procedural` / `hidden` and why, the layers, `hipFrom`,
  the aim `shift`) and the sight probe.
- **`vmProbe.ts`** (new): `probeSight` measures the posed viewmodel on screen without rendering:
  - the effective viewmodel FOV;
  - every lens (holder Y, eye depth, height as a share of the screen) and the rear one;
  - where the collimated reticle lands, its yaw and pitch from the camera axis, whether it is inside the
    window, and its size in pixels;
  - the aim point and the weapon's screen box.

### Optics (`apps/desktop/src/renderer/src/features/optics/`)

- **`reticle.ts`**:
  - **coverage shading**: a minified mask line keeps its coverage as alpha instead of the material's
    0.992 alpha test, which dropped the thin holo ring and the red dot below about 60 px;
  - **display intensity** `RETICLE_DISPLAY_INTENSITY` = 20 (linear HDR), so the reticle reads bright
    red after the map's tone curve and LUT;
  - **axis = aim node**: a ray parallel to the sight axis sees the reticle at the sight's aim node
    (`uAxis`), not at the quad centre;
  - `tubeMaterial()`: the scope tube interior (`optic: 'tube'`) drawn unlit black.
- **`compose.ts`**:
  - passes the aim node to the reticle material;
  - draws the tube interior with `tubeMaterial()`, flagged by the builder or recognised by shape
    (`isTubeInterior`);
  - `splitFrontCap`: a sight's forward-facing triangles that cover the opening, ahead of the rear lens, go
    to their own front-faced mesh (shared vertex buffer, own index, a `FrontSide` clone of the material),
    cached per GLB primitive and freed with it.

### E2E (`apps/desktop/e2e/56-ads-polish.spec.ts`, new)

Real data only (`R6_REAL=1`, `R6_SHOTS_ROUND`, `R6_SHOTS_CACHE`). For each player it finds hip and ADS
moments from the replay state, skips frames that are hidden, sprinting, drawing, reloading or throwing,
and shoots the first settled one per held weapon. Explicit frames come from
`R6_ADS_TIMES=p:t:kind,…`. Each shot logs the `vmSight` probe, the post chain and the pixels at the
reticle and screen centre, and saves a centre crop.

- `R6_ADS_AB=1`: also a "before" shot with every switch off.
- `R6_ADS_CAL=1,4,…`: reticle intensity calibration shots.
- `R6_ADS_VMBASE=50,60`: viewmodel FOV base shots.
- For ADS frames, the replay zoom from t − 1.5 to t + 0.75 s.

### Unit tests

- `drive.test.ts`: the ADS weight from the zoom (Ash-shaped data: 0.019 at 47.75 s where unit 22's ramp
  said 0.75; a 1x segment at 0.9).
- `fpanim.test.ts`: the draw under ADS, the placeholder hip, `aimShift` (sideways centring by the
  ramp, the eye-relief and near-plane floors), and the aimed pose over the hip base (a hand bone only
  the hip clip moves).
- `optics.test.ts`: the aim node on the sight axis (the 2.5x chevron tip), coverage shading, the tube
  material, the tube shape test, and the front cap split.

## Findings

Shots are 1600 × 900 at exposure 1. "H" is a share of the screen height. Reference round: Outback R02
(`Match-2026-11-26_20-04-49-3440-R02`). Second round: Villa R06 (`Match-2026-11-26_21-21-48-3440-R06`).

### 1. Ash's 2.5x at 47.75 s: small scope, tilted weapon

There were four causes. Each one applies to every weapon.

- **The viewmodel FOV did not narrow with the sight.** Unit 26 drew the arms and weapon at a fixed 62°.
  With the 2.5x the replay zoom is 0.42 and the camera FOV 37.8°, so the viewmodel was depth-stretched
  1.75× and the scope shrank. Ubisoft (2017): the guns are rendered at 50 FOV whatever the world FOV.
  Aimed, the weapon narrows with the sight's zoom like the world, so the viewmodel FOV is now 50 × zoom
  (21° for the 2.5x, 45° for 1x sights). Ash, 47.25 s: reticle 29 → 95 px, weapon top edge 335 → 78 px.
  Thermite's 2.5x (Villa, 58.52 s): rear lens 0.105 → 0.341 H. The 50 vs 60 choice is below.
- **The ADS weight lagged the zoom.** Unit 22's weight was the share of the last 150 ms with zoom below
  0.98. The game's zoom ramps are linear: in over 0.55 s (46.20 → 46.75 s), out over 0.40 s
  (47.40 → 47.80 s). At 47.75 s the zoom was back at 0.981 (camera FOV 87.5°) but the weight said 0.75.
  The weapon was three quarters aimed, canted, under a hip-FOV camera. `adsFromZoom` gives 0.032 there;
  the weapon is at the hip.
- **The draw covered the aimed pose.** Ash switches to the R4-C at 46.02 s. The R4-C set has no draw of
  its own, so the generic `fp_draw` runs for 1.13 s, to 47.15 s. The replay zooms in from 46.20 s, so the
  game was aiming during the draw. At 46.75 s the draw (weight 1) held the weapon low: aim point 228 px
  off centre, reticle outside the window. The draw now yields by the ADS weight. The aim point is at
  811, 449 and the reticle in the window.
- **The reticle centre was the quad centre.** The 2.5x reticle is one texture on two quads, the stadia
  below the chevron. Unit 55 put the quad centre on the sight axis, so the middle of the stadia sat on
  the crosshair. The aim node is at the chevron tip (attachments.md §4) and is now the axis point.

### 2. Ash's hip frame at 3:00 shows no weapon

3:00 on the round clock is 45.75 s. Ash is in the drone view until 45.50 s. From then until the
"initial" weapon switch at 46.02 s, the held entity is the drone controller (`4027571223`, pawn − 94,
both hands on it in `ik.held`). There is no FP clip for the controller, so the viewmodel is hidden
(`vmSight`: `hidden (nothing held (4027571223))`). Thermite and Gridlock have the same 0.52 s gap. In the
game this is the controller being put away. The R4-C is in view from 46.02 s.

The survey found a second cause of a missing hip weapon. One clip set of 340 maps its hip placeholder to
itself (Noor's Commando 9, `0x6A128F4C`). The placeholder parks the weapon socket 0.22 m behind the eye,
turned 180°, so the weapon was drawn behind the camera. Every set's full and tactical reloads start on
its hip base (R4-C 0 mm, 556xi 0 mm, MPX 9 mm, the Commando 9's other set 0 mm). Such a set now takes its
hip from the reload's first frame (`hipFrom`).

### 3. Reticles

- **Thin lines vanished.** The holo ring and red dot masks have 6–8 texel lines. Minified, the mip
  average fell below the material's 0.992 alpha test, so the reticle disappeared below about 60 px.
  Coverage shading keeps a line at least one pixel wide and opaque.
- **Brightness.** At intensity 1 the tone curve and LUT turned the reticle dull red. Tubarão's holo
  (Outback 48.25 s), brightest reticle pixel: 102 / 149 / 188 / 226 at intensity 1 / 4 / 12 / 32. The
  bloom halo grows past 12. The game's footage holo ring peaks at 238–255 with no halo. 20 is used.
- **Size.** Tubarão's holo reticle is 37 px at 900 (0.041 H). The footage holo ring is 36–38 px at 1080
  (0.034 H). Sight type and FOV of the footage are unknown.
- **Colour** is the data default. The game lets players pick a colour; the replay does not record it.
  The footage scopes show small red dots.
- **Scope tube.** The 2.5x scopes showed a bright white ring around the eyepiece opening in Villa. It is
  the tube interior lit by the scene environment: `scene.environment` overrides a material's
  `envMapIntensity`, so even a black tube took a grey sheen at grazing angles.
  - The 2.5x B's tube is flagged black by unit 55's builder.
  - The 2.5x A (Thermite's 556xi, Ash's R4-C) lines its tube with an untextured grey 0.13, the colour of
    the B's rear-lens material, so the builder's black-only rule missed it.

  Both are now drawn unlit black. The A's is recognised by shape (`isTubeInterior`: untextured, ≥ 3 cm
  along the axis, ≥ 75 % of side normals facing in). Over all 21 cached sights it matches the A's tube
  and the 6 flagged tubes, and nothing else.

- **Red dot front cap.** Lesion's red dot (`367839579467`, Villa 69.50 s) showed an opaque honeycomb
  across the whole opening; the reticle sat on it and the target behind was hidden. The sight closes its
  front with a textured, forward-facing honeycomb disc (a kill-flash): 118 triangles at y 0.095 m,
  14–16 mm from the axis, in the housing material. That material is double-sided (the game's `twoSided`)
  and its albedo has no alpha, so from the eye the disc's back faces covered the view. Every ray through
  the rear lens hit it. Now the forward-facing triangles inside one lens width of the axis, more than 2 cm
  ahead of the rear lens, are drawn from the front only (`splitFrontCap`), and only when one of them
  covers the axis. From the eye the world shows through, with the red dot centred; from the front the
  honeycomb is still drawn. Over all 21 cached sights only this one splits (the other matches are glass
  lenses, which compose draws separately).

### 4. The aimed reticle at screen centre

Unit 54 put the sight on the view axis vertically only, from the ADS clip's aimed pose. Unit 56 adds:

- **Sideways centring.** `aimShift` moves the weapon so the aim point is on the axis in x as well as z.
  Before, Blitz's one-handed shield pistol aimed 42 px left of centre (Outback 46.50 s).
- **The aimed pose measured as blended.** `aimedPose` sampled the ADS clip over the bind pose, but
  `solveFp` blends it over the hip base. Bones the ADS clip has no track for keep the hip's values, so
  where those bones lie between the camera and the weapon, the drawn weapon sat off the measured place.
  Denari's secondary (Villa 34.45 s) aimed 157 px right of centre, reticle outside the window, with the
  measured shift 0. Measured over the hip base, the shift is −0.024 m; the aim point is at 799, 450 and
  the reticle in the window (`shift` in the log).
- **Eye relief floor.** In the game's aimed clip poses the rear lenses sit 0.10–0.31 m ahead of the eye
  (before the depth compression; Ela's holo 0.10, Thatcher's 2.5x 0.31). Maestro's ALDA rail optic came
  to 0.02 m: the eye inside the sight, reticle 1602 px. The rear lens is now kept at least 0.06 m ahead
  (`EYE_RELIEF_MIN`), which moves only such cases. The game's per-sight eye relief is not in the data.
- **The near plane.** The viewmodel shares the world camera, whose near plane is 0.05 m. With the depth
  compression (0.48 aimed at 1x), everything nearer than 0.104 m of the clip's eye distance is clipped.
  The 50 × zoom viewmodel FOV made this bite: Maestro's ALDA holo (Outback 119.25 s, rear lens 0.029 m
  in camera space) showed nothing of the holo, only the rifle's front post, with no reticle (red pixels
  0). Ela's holo (0.047 m, Outback 123.00 s and Villa 88.25 s) lost its rear hood and lens. Aimed, the
  rear lens is now also kept `(near + 0.012) / compression` ahead (`Viewmodel.nearClear`, 0.129 m at
  1x, 0.115 m at the 2.5x): the 0.012 m leaves room for the housing behind the lens. Both holos now show
  their full window (0.253 H) with a 47 px reticle at 800, 450. Sights moved: Maestro's ALDA (0.02 m),
  Ela's holo (0.10 m), and Denari's rifle sight and Lesion's red dot slightly (to 0.062 m camera depth,
  Villa run 5f). The floor is measured on the aimed clip pose, so the idle and walk layers still move the
  lens a little: Bandit's holo is not moved and is drawn at 0.060 m, 0.010 m clear of the near plane. The
  2.5x scopes (0.13 m and more) are not moved.
- **The reticle axis point is the aim node** (item 1).

The collimated reticle shows where the sight's axis points. Denari's secondary holo is yawed −1.55° from
the view axis in both its hip and aimed clip poses, so its reticle sits 14 px left of the aim point,
inside the window. Every other sight in both rounds has yaw and pitch 0.00°.

### Viewmodel FOV base: 50 or 60

Every explicit Villa frame was shot at both bases (`R6_ADS_VMBASE=50,60`, run 3):

| Frame                            | 50 × zoom                         | 60 × zoom               | Game footage                                   |
| -------------------------------- | --------------------------------- | ----------------------- | ---------------------------------------------- |
| Thermite 2.5x A, 58.52 / 66.06 s | rear lens 0.341 / 0.327 H         | 0.283 / 0.271 H         | ACOG opening 0.28–0.33 H, housing about 0.45 H |
| Glaz, zoom 0.30, 61.19 s         | rear lens 0.419 H, reticle 79 px  | 0.348 H, 66 px          | none                                           |
| Ash 2.5x A, 53.75 s              | rear lens 0.553 H                 | 0.459 H                 | none                                           |
| Thatcher 2.5x, 71.93 s           | rear lens 0.220 H                 | 0.182 H                 | none                                           |
| Bandit holo, 79.02 s             | window 0.250 H, reticle 46.5 px   | 0.203 H, 37.8 px        | holo window 0.167–0.18 H, reticle 0.034 H      |
| Tubarão holo (Outback), 48.25 s  | reticle 37 px (0.041 H)           | about 30 px (0.034 H)   | reticle 0.034 H                                |
| Thermite hip, 69.33 s            | rear lens 0.079 H, weapon x ≥ 859 | 0.064 H, weapon x ≥ 848 | 2015 hip: eyepiece 0.125 H                     |

The holo reticle favours 60. The 2.5x and the hip framing favour 50: at 60 the hip weapon is smaller than
in the footage, which already shows it larger than at 50. Ubisoft states 50. `GAME_VM_FOV` stays 50.
The footage is of other sight models at unknown FOV settings, so this is a judgement, not a measurement.

### 5. Survey: every operator in Outback R02 and Villa R06

The e2e shot one settled hip and one settled ADS frame per held weapon for every player, plus the
explicit frames, each with every fix on (after) and off (before). Every after shot and centre crop was
read on contact sheets. Positions are in 1600 × 900 pixels; the screen centre is 800, 450.

**Outback R02** (run 5b; the near-plane fix in run 5e):

| Operator | Hip                                                                  | ADS                                                                                     |
| -------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Tubarão  | pistol 5.75 s (one-handed hip from the fire clip), rifle 66.50 s     | holo 47.75 / 48.25 s: reticle 37 px at 800, 450                                         |
| Noor     | rifle 6.50 s (`hipFrom reload`), pistol 12.00 s                      | holo 47.25 / 47.75 s: reticle 38 px at 800, 450                                         |
| Maestro  | ALDA 5.00 s, pistol 15.25 s                                          | pistol red dot 51.25 s: dot at 800, 450; ALDA holo 119.25 s: near plane (item 4), fixed |
| Ela      | pistol 8.75 s, rifle 54.25 s                                         | pistol 16.25 s: dot at 800, 450; rifle holo 123.00 s: near plane, fixed                 |
| Mute     | rifle 12.75 s, SMG-12 118.25 s                                       | SMG-12 holo 85.00 / 85.25 s: reticle 32 px at 800, 450                                  |
| Ash      | R4-C 61.75 s; 114.75 s arms only (a gadget); 45.75 s hidden (item 2) | 2.5x 46.75 / 47.25 s: chevron at 800, 450, 95 px; 47.75 s at the hip (zoom 0.981)       |
| Thermite | none settled (1 hip and 3 ADS candidates, all moving or switching)   | 52.25 s (explicit): mid-ramp, ADS 0.72 under a 0.15 sprint, reticle outside the window  |
| Gridlock | 2.5x B 58.75 s                                                       | 2.5x B 51.75 s: reticle at 800, 450, 75 px                                              |
| Blitz    | pistol 52.75 s, one-handed, no shield                                | pistol 46.50 s: front sight at 800, 450 (sideways shift 0.021 m)                        |

**Villa R06** (run 5a; Lesion in runs 5c and 5d):

| Operator | Hip                           | ADS                                                                                        |
| -------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| Denari   | pistol 20.00 s, rifle 66.25 s | rifle 74.50 s: green reticle at 800, 450; pistol 34.45 s: fixed (item 4), 14 px yaw offset |
| Mute     | rifle 8.25 s, pistol 168.25 s | pistol 164.25 s (10 ADS candidates in the round): green reticle at 800, 450                |
| Lesion   | rifle 7.50 s                  | red dot 69.50 s: the honeycomb cap (item 3), fixed; dot at 800, 451                        |
| Ela      | pistol 8.25 s, rifle 54.50 s  | holo 88.25 s: rear lens at 0.047 m, the near-plane case of Outback                         |
| Bandit   | rifle 14.75 s                 | holo 12.25 s: window 0.261 H, reticle 48.5 px at 800, 450                                  |
| Glaz     | rifle 45.00 s                 | EosHolo at zoom 0.30, 61.00 s: rear lens 0.418 H, reticle 79 px at 800, 450                |
| Thermite | 2.5x A 49.75 s                | 58.25 s at ADS 0.91 (aim point 88 px right, reticle in the window); 58.52 s settled        |
| Thatcher | 2.5x 60.50 s                  | 2.5x 47.50 s: rear lens 0.220 H, reticle at 800, 450                                       |
| Ash      | 2.5x A 144.75 s               | 47.25 s at ADS 0.83 (on the ramp, reticle outside the window); 53.75 s settled (run 3)     |

Every hip frame with a weapon held shows it, lower right, both hands on it (pistols one-handed where the
game's set is one-handed). Every settled ADS frame has its reticle within 1 px of the screen centre,
except Denari's yawed secondary holo (14 px). The hidden frames are gadgets (Ash's drone controller,
Denari's prep phase).

## E2E evidence

All shots are outside the repo, under `%TEMP%\r6-e2e\56\` (asset cache copy: `assets\`). Each run
folder has the shots, the centre crops and `log.txt` with the probe line of every shot. Every run passed.

| Run              | Round       | What                                                                                                                      |
| ---------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| `run3`           | Villa R06   | survey and explicit frames at viewmodel FOV base 50 and 60 (`R6_ADS_VMBASE=50,60`)                                        |
| `run4a`          | Villa R06   | the explicit frames again at both bases                                                                                   |
| `run4c`          | Villa R06   | the white tube ring: Denari 34.25–34.50 s and Thermite 58.52 s, sight parts hidden one by one (a temporary hook, removed) |
| `run4d`          | Villa R06   | the tube drawn unlit black (Thermite's 2.5x A), Denari, Ash                                                               |
| `run5a`          | Villa R06   | full survey, before and after, plus Denari 34.45 / 20.00 s and Thermite 58.52 / 69.33 s                                   |
| `run5c`, `run5d` | Villa R06   | Lesion's red dot cap: the first split radius (no split) and the final one (world visible)                                 |
| `run5b`          | Outback R02 | full survey, before and after, plus Ash 45.75–47.75 s and the item frames of every player                                 |
| `run5e`          | Outback R02 | the near-plane floor: Maestro 119.25 s, Ela 123.00 s; Tubarão 47.75 s, Ash 47.25 s unchanged                              |
| `run5f`          | Villa R06   | the near-plane floor: Denari 74.50 / 34.45 s, Ela 88.25 s, Lesion 69.50 s, Bandit's survey                                |

Contact sheets: `sheets5b\` (explicit frames, hip survey, ADS crops, the near-plane fix). Footage
comparisons: `cmp\`.

Commands (Git Bash, from the repo root):

```sh
R6_REAL=1 R6_ADS_AB=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<copy> R6_SHOTS_OUT=<dir> \
R6_ADS_TIMES="5:45.75:hip,5:47.75:ads" bun run --cwd apps/desktop e2e 56-ads-polish.spec.ts --retries=0
```

`R6_ADS_PLAYERS=2,3` limits the survey to some players.

## Frame cost

Run one at a time with no other e2e of this worktree running, thresholds unchanged, `--retries=0`:

- `24-engine.spec.ts`: 3 passed, including "stress scene (~20k instances / ~11M tris) holds 60 fps".
- `27-tactical.spec.ts`: 1 passed.
- `46-frame-cost.spec.ts`: 1 passed, 2 skipped; stress scene fpsAvg 69.1 and 73.9,
  uncapped 84–109 fps.

Unit 56 adds no per-frame work outside first person. In first person: one `aimedPose` sample per ADS
and hip clip pair (cached), the `nearClear` arithmetic, and one more draw call for a sight with a front
cap (Lesion's red dot). Logs: `%TEMP%\r6-e2e\56\perf-*.log`.

## Contract changes

None. `FpFrame` (renderer-internal) gains optional fields.

## Integration needs

None. Every edit is in unit 56's owned paths. For whoever owns the attachment builder next:

- The 2.5x A's tube wall is recognised in the renderer (`isTubeInterior`, `optics/compose.ts`), not by
  the builder. Flagging it in `packages/forge/src/attachment/build.ts` (`isTubeGroup` with the inward
  test instead of the black-only colour) needs an `attachments` cache version bump (`at1` → `at2`), so
  every attachment rebuilds. The renderer check would then be redundant but harmless.

## Known gaps

What still differs from the game, or is still a guess:

- **Gadgets in first person.** Only weapons are drawn. While a gadget, the drone controller or a phone is
  held, the viewmodel is hidden. This covers Ash's 3:00 frame (the controller being put away,
  45.50–46.02 s) and Denari's prep-phase frames (Villa 7.5–27.75 s, entity `4028722906`).
- **Blitz's shield** is not drawn in first person.
- **Viewmodel FOV 50.** The base is from Ubisoft's 2017 statement and the footage (see the 50 vs 60
  comparison). The narrowing with the replay zoom is inferred: Ubisoft states the world ADS FOV is the
  FOV × the optic's modifier, not how the gun is drawn.
- **2.5x opening.** The world shows over 0.20 H inside a black tube that ends at the rear lens (0.34 H)
  in Thermite's 2.5x A (Villa 58.52 s). The 2015 footage shows the world over 0.28–0.33 H, inside a
  housing ring of about 0.45 H. That footage is of an older scope model, at an unknown FOV setting.
- **Holo reticle size.** 0.041 H against 0.034 H in the footage (sight model and FOV setting unknown).
- **Reticle brightness and colour.** Intensity 20 is matched to the footage peak (238–255), not read from
  game data. The colour is the data default; the player's choice is not in the replay.
- **Eye relief.** `EYE_RELIEF_MIN` (0.06 m) is a floor, not the game's per-sight value.
- **Near-plane floor.** Aimed sights whose clip pose puts the rear lens nearer than 0.129 m (1x) are
  pushed back to it: Ela's holo from 0.10 m, so its window is 0.253 H instead of the clip's 0.334 H, and
  Maestro's ALDA holo from 0.02 m. The game draws them at the clip's distance. The viewmodel shares the
  world camera (near 0.05 m, `features/engine`); a separate viewmodel pass, or a smaller near plane in
  first person, would remove the push. That is outside unit 56's paths.
- **Denari's secondary holo** is yawed −1.55° from the view axis in its clip poses, so its collimated
  reticle sits 14 px left of the aim point (inside the window). If the game's reticle shader is not
  collimated, its reticle would sit on the aim point.
- **Glaz** has zoom 0.30 with an EosHolo (`mag 1`) on the OTs-03, so the holo fills 0.48 H at a 15°
  viewmodel FOV. How the game draws that sight is not verified.
- **Scope image.** It is not magnified inside the lens (unit 55); the whole view zooms with the replay
  zoom.
- **`hipFrom`** rests on reloads starting on the hip base (measured on 4 sets). A set whose reload starts
  elsewhere would show that pose at the hip.

- **The ADS ramp.** Between hip and aimed the weapon blends from the hip pose to the aimed one by the ADS
  weight, the reticle outside the window until about ADS 0.9 (Thermite Outback 52.25 s at 0.72 under a
  0.15 sprint; Ash Villa 47.25 s at 0.83; Thermite Villa 58.25 s at 0.91, aim point 88 px right). How the
  game moves the weapon on its ramp is not checked against footage.
- **Thermite in Outback R02** has no settled survey frame (1 hip and 3 ADS candidates, all moving or
  switching), so only the explicit ramp frame was shot.
- **Gadgets after a throw.** Ash at Outback 114.75 s holds a gadget after a throw: arms only, no item in
  the hands (the gadget gap above).
- **Lesion's honeycomb cap** is drawn from the front only. How the game hides it from the eye is not
  known (no footage of this sight); a sight that cannot be seen through is taken not to be the game's.
- **Reticle colours** follow the data default per sight: green for Denari's rifle sight and Mute's pistol
  sight in Villa, red elsewhere.
