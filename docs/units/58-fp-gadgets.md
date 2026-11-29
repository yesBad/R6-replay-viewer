# Unit 58: first-person gadgets and the viewmodel near plane (`fp-gadgets`)

Unit 58 completes first person against the game's Match Replay. The brief had four items:

1. **Items in the hands.** Gadgets, the drone controller, throwables, deployables, the knife and shields,
   with their FP models and FP clips, driven by the replay's own triggers (Ash at 3:00, Outback R02, holds
   the drone controller). Third person holds the same items where its model shows them.
2. **The viewmodel's own near plane**, so that unit 56's near-plane push goes (Ela's holo window 0.253 H
   against 0.334 H in the game's pose). Lighting, shadows and exposure stay the same; every sight in unit
   56's survey is re-checked.
3. **Unit 56's open points**, where the data allows: the holo reticle size (0.041 H against 0.034 H in the
   footage) and the reticle outside the window until about 90 % aimed.
4. **Measure.** Real-data FP sequences about 0.1 s apart for each item, and the aimed sights after the
   near-plane change.

Both changes sit behind switches (`fpItemFlags.items`, `vmPass.ownNear`, both on), so the e2e shoots the
same frame before and after in one run. What is measured and what is still a guess is marked below.

## What was built

### The viewmodel's own near plane (`features/characters/viewmodel.ts`)

The viewmodel is drawn in the world camera's render, in the transparent list at renderOrder 1000–1003
after a depth clear (unit 26). The camera's near plane (0.05 m) clipped every sight whose aimed clip pose
puts its rear lens nearer than 0.104 m (after the 0.48 depth compression at 1x). Unit 56 pushed such sights
back to 0.129 m, which shrank Ela's holo from 0.334 H to 0.253 H.

- **Projection swap, no extra pass.** The depth-clear mesh (renderOrder 1000) also swaps the camera's
  projection depth terms for the viewmodel's own near and far (`VM_NEAR` 0.004 m, `VM_FAR` 6 m,
  `viewmodelProjection`). A second invisible mesh at `VM_RESTORE_ORDER` (1010, after the flash at 1002)
  puts the camera's projection back. The x / y terms (FOV, view offset) are untouched, so the image is
  the same: same pixels, same lights, same shadow maps, same exposure. Only nothing near the eye is
  clipped any more.
- **Why it holds.** Both hook meshes use a `ShaderMaterial` of their own, so drawing one always switches
  programs, and three uploads `projectionMatrix` on every program switch. The draw after each hook
  therefore sees the projection that hook set. Nothing else in the scene draws between 1000 and 1010
  (fx at 20 and 100 000, tactical markers ≤ 33, map ≤ 2). `attach()`, `hide()` and `dispose()` also
  restore the projection as a safety net. The swap applies only to the camera the viewmodel is attached
  to, and only to a perspective projection. `projectionMatrixInverse` is not touched, so post passes see
  the camera's.
- **Unit 56's push removed.** `nearClear()` returns undefined while `vmPass.ownNear` is on.
  `NEAR_LENS_MARGIN` and the push stay for the A/B "before". `EYE_RELIEF_MIN` (0.06 m, unit 56) stays: it
  keeps the eye out of Maestro's ALDA, which its aimed clip pose puts at 0.02 m.
- **Depth range.** 24-bit depth over 0.004–6 m resolves about 0.1 mm at 0.3 m. The far plane only has to
  hold the weapon (≤ 1.2 m at compression ≤ 3).

### Items in the hands

**Forge (`packages/forge/src/`)**: fpanim.json gains an `items` section (`FP_ANIM_VERSION` 2 → 3). The
version is part of the asset stamp (`ch7.fp3`), so every character rebuilds once.

- `animation/fp.ts`:
  - `FP_ITEM_ROLES` maps each placeholder of the FP gadget machine 0x3A46030D56 to its role. The names
    come from the machine state that plays each placeholder:
    - throwables: equip 0x7624E7 (Equip / Equip_Settle), hold 0x7624F3 (Cook), throw 0x7624EB (High),
      throwLow 0x7624EF, throwProne 0x329604405, trigger 0x94A45126;
    - deployables: equip 0x6D761C9F, hold 0x6D761CAB, deploy 0x762262 (StandDeployFloor), deployCrouch,
      deployProne, deployWall, toDeploy, fromDeploy.
  - `itemRoles(pairs)` reads a set's roles.
  - `itemAnimSet` factors out of `weaponAnimSet`.
  - `FP_DRONE_CLIPS` (equip 0x254CD79D 1.833 s, hold 0x254CD7A1 4.7 s, throw 0x254CD7A5 0.6 s) and
    `FP_PHONE_CLIPS` (DroneTablet equip 0x254CE812 0.9 s, hold 0x254CE1A2 9.133 s, unequip 0x254CE1A6
    0.4 s) are the machine's own clips.
- `character/fpitems.ts` (new): `fpItemSources(forge, heroUid)`, the held items of an operator over all
  its records:
  - gadget slots 5 and 6, drone slot 8, drone phone slot 10;
  - each item's loadout ids (`itemUiIds`): the UI records (kind 0x87CE3D94) it references directly,
    through its base item or through its descriptor, up to 3 levels;
  - its model (the gadget world model, `assets:ensureGadgets`);
  - its set and role clips.
  - The phone is not the slot-10 item's own model. Its appearance → prefab ref → entity lists object
    items, and the phone is the skinned one (`phoneModel`, 405370985221: 7 × 12 × 1.6 cm).
- `character/fpanim.ts`: `buildFpAnims(…, gadgets)` writes `items[]` (`FpItemAnims`: item, slot, kind,
  loadout ids, model, set, role → clip index; clip names `kind.role`). `ensureFpAnims(…, heroUid)` gets
  the sources. `character/index.ts` passes the hero.

**Renderer (`features/characters/`)**:

- **`fpItems.ts`** (new): `heldItemAt(round, player, t, throws)` reads the held item from the replay's
  own triggers:
  - **Gadget slots.** A switch to replay slot 4 or 5 names the item by its loadout entry (`itemUid` and
    `weaponHash` match `items[].ui`). Equip from the switch, then the hold loop. A deploy event plays the
    deploy clip so that the clip ends at the event. After a deploy or a throw, no model is in the hands
    until the next switch.
  - **Hand throws.** The timeline's throws (unit 45: a switch within −0.15 / +0.05 s of the release).
    The item of that switch plays its throw clip, with the release `THROW_LEAD` (0.35 s, unit 54) into
    it. The model leaves the hand at the release.
  - **Drone.** A switch to slot 1 with a drone deploy event: the drone's throw, released at the event.
    Then the phone until the next switch, its unequip clip ending at that switch.
  - **Before a drone owner's first switch.** The preparation phase is spent on the drone, so the phone is
    held, its unequip ending at the first switch. This covers Ash at 3:00.
  - **No trigger, no clip.** Nothing is invented where the replay has no trigger: there is no equip time
    for a hand throw, no nitro detonation, and no phone use besides holding it.
- **`fpanim.ts`**:
  - `FpWeaponClips` gains `throw`, `deploy`, `unequip` and `loopBase`; `FpAnimStore.item()` is new.
  - `solveFp` plays the item's own throw clip, plus deploy / unequip overrides that end at their event.
  - `loopBase` loops the hold clip from the end of the equip (`loopTime`).
- **`index.ts`**:
  - In fpv and device view on a pawn, a held item takes the viewmodel path `item` (`fpItemFrame`). Its
    hold / equip / throw / deploy / unequip clips go through `solveFp` (one-handed, no ADS).
  - The model is drawn on the FP weapon socket (`WeaponHolder`) while it is in the hand.
  - Test hook `characters.fpGadgets(flags?)`: items, ownNear, swaps, item frames and solve ms, and the
    last item frame.
- **Models**: `itemWeapon(uid)` loads the gadget world model and turns it into a rigid holder source. The
  GLB frame is the socket frame, checked visually on the claymore, drone, Grzmot and jammer. Two kinds of
  model are not drawn:
  - **The phone** (`SOCKET_MODELS`): its mesh is skinned to its own Root → b_22E53C03 (the FP rig's
    camera parent), not to the socket, and nothing ties it to a bone of the FP clips. On the socket it
    stood upright between the open hands.
  - **Models larger than `HELD_MAX`** (1 m): a skinned gadget's world model is its rest pose, which for
    Gridlock's Trax (238373641084) is the deployed mat, 1.21 × 1.39 m in nine pieces.

### Test hooks and e2e

- `engine.experiment` gains `vmNear` and `fpItems` (`features/engine/Engine.ts`, an owned path), so unit
  46's frame-cost spec can A/B the viewmodel pass in one build.
- `apps/desktop/e2e/58-fp-gadgets.spec.ts` (real data only) writes:
  - sequences (`R6_FP58_SEQ`) with contact sheets;
  - items on / off frames (`R6_FP58_AB`);
  - aimed sights with the own near plane on / off (`R6_FP58_ADS`): centre crops, reticle and eyepiece
    probes, red pixels;
  - SSAO on the viewmodel with the own near plane on / off (`R6_FP58_AO`).

  It settles on rendered frames, not wall time.
- Unit tests: `fpItems.test.ts` (held items from switches, throws and deploys; the projection) and
  `packages/forge/src/animation/fp.test.ts` (item roles: claymore and nitro sets, no overlap with the
  weapon roles).

## Findings

### Item data (real assets)

- **Ash** (Outback R02): claymore 307477103266 (deployable, equip 0.83 s, hold 3.33 s, deploy 1.30 s),
  drone 407956311459, phone 238373640056 → model 405370985221. 21 items across Ash's records, 565 ms
  including the set index (first build).
- **Tubarão**: nitro-type throwables 399508320710 and 399508304869 (with `trigger`), 32 ms.
- **Blitz's shield** 303618727677 has no animation set, so no FP clips. It is not drawn (see gaps).
- fpanim.bin grows by 1.35–1.9 MB per hero.
- **The claymore's deploy clip** carries the socket out of the right hand from 0.6 s. At 1.3 s (its end)
  the socket is 1.475 m below the eye, on the floor. So the clip ends at the deploy event, and the model
  is hidden after it.
- **The drone throw clip** (High, 0.6 s) opens the hand at about 0.4 s, consistent with unit 54's
  `THROW_LEAD` of 0.35 s.

### Sequences (Outback R02 `run1`, Villa R06 `villa1`)

Each frame's log line gives the viewmodel path, the item, model state and clip times, and the layer
weights. Every sheet was read.

| Item                          | Frames                   | What the sheet shows                                                                                                                                           |
| ----------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ash, drone phone (prep phase) | 45.5–46.4 s, 0.1 s       | the DroneTablet hold, unequip 45.70–46.00, the R4-C drawn from 46.10. The phone model was drawn wrongly (upright between the hands) and is now off: clips only |
| Ash, claymore                 | 71.6–74.1 s, 0.1 s (26)  | the right-hand grip from the equip (71.70), hold, the deploy clip from 72.6 carrying it to the floor, released at the deploy event 73.89; empty hands after    |
| Blitz, drone                  | 86.0–86.6 s, 0.1 s       | the drone in the hand from 86.10, thrown at the deploy event 86.40                                                                                             |
| Blitz, phone                  | 87.0–87.8 s, 0.2 s       | the tablet hold and unequip ending at the switch 87.77; the pistol from 87.80                                                                                  |
| Ela, Grzmot                   | 4.3–5.1 s, 0.1 s         | the throw clip from 4.50, the mine in the hand until the release at 4.755                                                                                      |
| Gridlock, Trax                | 88.5–89.3 s, 0.1 s       | the throw clip from 88.70 (left hand leading, right hand behind the camera); the model on the socket was off screen. It is now not drawn at all (`HELD_MAX`)   |
| Mute, jammer                  | 4.0–6.1 s, 0.15 s (15)   | the jammer in both hands, antennas up, from 4.15; lowered to the floor; gone at the deploy event 6.00; the deployed jammer on the floor at 6.10                |
| Ela, ADS ramp (Villa)         | 87.5–88.3 s, 0.05 s (17) | see the ADS ramp below                                                                                                                                         |
| Ash, Villa 45.5 s             | 45.5–46.1 s              | the 2.5x R4-C (Ash had switched before 45.5 s in this round): no item                                                                                          |

Items on / off (`sheet-ab.png`):

- Off is unit 54's empty-handed gadget, or a hidden viewmodel ("nothing held").
- On draws Ash's phone clips (45.6 s), the claymore (72.4 and 73.3 s), Blitz's drone (86.2 s), Ela's
  Grzmot (4.6 s) and Mute's jammer (5.0 s).

### The near plane: every sight of unit 56's survey

The aimed frames of unit 56's near-plane runs, own near plane on (after) and off (unit 56's push,
before). Each value is the rear lens's share of the screen height, its camera depth and the reticle size
at 1600 × 900.

| Frame                           | After                              | Before                     | Note                                |
| ------------------------------- | ---------------------------------- | -------------------------- | ----------------------------------- |
| Ela holo, Outback 123.00 s      | 0.336 H @ 0.047 m, reticle 60.7 px | 0.253 H @ 0.062 m, 47.0 px | the game's pose: 0.334 H            |
| Ela holo, Villa 88.25 s         | 0.334 H @ 0.047 m, 60.7 px         | 0.253 H @ 0.062 m, 47.0 px | the game's pose: 0.334 H            |
| Maestro ALDA, Outback 119.25 s  | 0.539 H @ 0.029 m, 92.1 px         | 0.253 H @ 0.062 m, 47.0 px | at `EYE_RELIEF_MIN` (0.06 m × 0.48) |
| Denari rifle, Villa 74.50 s     | 0.191 H @ 0.057 m, 16.8 px         | 0.175 H @ 0.062 m, 15.4 px | pushed slightly before              |
| Lesion red dot, Villa 69.50 s   | 0.163 H @ 0.061 m, 7.5 px          | 0.159 H @ 0.062 m, 7.4 px  | pushed slightly before              |
| Denari secondary, Villa 34.45 s | 0.245 H @ 0.075 m, 39.6 px         | same                       | not pushed                          |
| Bandit holo, Villa 79.02 s      | 0.250 H @ 0.063 m, 46.5 px         | same                       | not pushed                          |
| Tubarão holo, Outback 48.25 s   | 0.197 H @ 0.079 m, 37.3 px         | same                       | not pushed                          |
| Thermite 2.5x A, Villa 58.52 s  | 0.341 H @ 0.082 m, 97.8 px         | same                       | not pushed                          |
| Thatcher 2.5x, Villa 71.93 s    | 0.220 H @ 0.166 m, 48.1 px         | same                       | not pushed                          |
| Glaz, Villa 61.19 s             | 0.419 H @ 0.133 m, 79.0 px         | same                       | not pushed                          |
| Ash 2.5x A, Villa 53.75 s       | 0.553 H @ 0.066 m, 99.3 px         | same                       | not pushed                          |
| Ash hip, Outback 47.75 s        | 0.111 H (ADS 0.03)                 | same                       | the hip is not moved                |

- Every reticle sits at 800, 450 (Denari's secondary at 786, 447: its −1.55° yaw, unit 56) and inside
  its window.
- The crops show the rear hood and lens whole, with no clipping and no depth artefacts. Ela's EOTech
  hood, Lesion's honeycomb cap and the 2.5x tubes look the same as before, apart from the moved sights.
- Sights unit 56 did not push are identical to the pixel probe (same eyepiece, lenses, reticle size and
  red-pixel count).
- **Maestro's ALDA** shows the eye-relief floor: its window is now 0.539 H, against 0.253 H with the
  push. The game's per-sight eye relief is not in the data (unit 56), so the floor stays.

### Unit 56's open points

- **Holo reticle size.** The reticle is a fixed share of its window:
  - Tubarão 37.3 px / 0.197 H = 0.21;
  - Bandit 46.5 px / 0.250 H = 0.21;
  - Ela 60.7 px / 0.336 H = 0.20.

  The footage's holo is 0.034 H in a 0.167–0.18 H window, so 0.19–0.20. Against the window the reticle
  matches. The absolute difference (0.041 against 0.034 H for Tubarão) is the window's size, which
  follows the sight model and the viewmodel FOV; the footage's sight and FOV setting are unknown. Nothing
  in the data changes the reticle, so it stays.
- **The reticle on the ADS ramp** (Ela, Villa 87.5–88.3 s, 0.05 s apart): the window grows from 0.120 H
  (ADS 0.08) to 0.334 H (ADS 1.00). The reticle is outside it up to ADS 0.84 (88.05 s) and inside from
  ADS 0.97 (88.10 s). The ramp blends the game's hip and aimed clip poses by the ADS weight, as unit 56
  built it. The collimated reticle shows the sight axis, which aligns with the eye only near the aimed
  pose. No footage of the game's ramp was available to compare, so the behaviour stays as it is.

### SSAO on the viewmodel

The SSAO pass (unit 57; quality 'high' ssao 0.5 is the default) reconstructs view positions from the
depth buffer with the camera's projection. Viewmodel pixels now hold depths from the viewmodel's own
projection, so the pass reads them about 12.5× farther (0.05 / 0.004). This was measured in `ao1` (Outback
R02, own near plane on and off, each against the same frame with ssao 0). Darkening is the mean luma
without AO minus with AO, plus the share of pixels darker by more than 4 levels:

| Frame                        | Weapon region, after | Weapon region, before | World region, after / before |
| ---------------------------- | -------------------- | --------------------- | ---------------------------- |
| Ash hip, 47.75 s (same pose) | 0.96 (6.8 % px)      | 1.76 (14.8 % px)      | 0.00 / 0.00                  |
| Ash claymore, 72.4 s (same)  | 0.97 (7.7 % px)      | 1.11 (6.0 % px)       | 0.00 / 0.00                  |
| Ela holo aimed, 123.0 s      | 1.65 (15.3 % px)     | 0.49 (5.4 % px)       | 0.73 / 0.08                  |

- **The viewmodel's AO changes but stays small.** On Ash's hip weapon the AO darkening halves, from
  1.76 to 0.96 levels on a mean of 70.6. The full frames look the same side by side.
- **Ela's frame is not a like-for-like comparison:** the sight moved (0.253 → 0.336 H) and reaches into
  the "world" region.
- **The world gets no AO in first person while the viewmodel shows**, in both conditions (darkening
  0.00). This was already so before unit 58: the viewmodel's depth clear (unit 26) wipes the world's
  depth, and the AO pass treats a cleared depth as sky. See the integration needs.

### Frame cost

Each run was started on its own, thresholds unchanged, `--retries=0`. The runs were interleaved: A1
(branch), B (base `phase4-wave3`), A2 (branch), B2 (base), A3 (branch). Other units' e2e runs used the
machine at the same time.

| Run       | `24-engine` (3)                          | `27-tactical` | `46` stress | 46 fpsAvg aerial / street / inside | 46 uncapped ms/frame |
| --------- | ---------------------------------------- | ------------- | ----------- | ---------------------------------- | -------------------- |
| A1 branch | 2 passed, stress failed: 36.1 fps (≥ 58) | passed        | passed      | 36.9 / 36.9 / 48.9                 | 19.3 / 21.2 / 24.4   |
| B base    | 3 passed                                 | passed        | passed      | 69.0 / 70.3 / 93.3                 | 13.1 / 11.6 / 9.3    |
| A2 branch | 3 passed                                 | passed        | passed      | 40.2 / 48.5 / 70.2                 | 49.7 / 13.0 / 10.6   |
| B2 base   | 2 passed, stress failed: 52.5 fps        | not run       | passed      | 56.9 / 62.9 / 86.2                 | 14.8 / 13.4 / 10.0   |
| A3 branch | 2 passed, stress failed: 55.1 fps        | not run       | passed      | 30.1 / 59.5 / 83.9                 | 14.2 / 14.6 / 10.9   |

- **Load, not the branch.** The 24 stress threshold failed on the base (B2) as well as the branch, and
  passed on both (B, A2), so the failures follow the machine's load. The fps swing up to 2× between runs
  of the same tree.
- **Counts.** The stress scene has no viewmodel. Its draw and triangle counts are the same in both trees:
  street 1271 / 9 964 346 (A1, B2) or 1273 / 9 964 350 (B, A2, A3); inside 879 / 9 465 158 or
  881 / 9 465 162 in both. The 2-draw jitter shows up on the base too.
- **The viewmodel pass in first person** (46 real round, Outback R02 48.25 s fpv, own near plane on and
  off in one build):
  - 1781 against 1779 draws, 5 632 910 against 5 632 906 triangles, the same ±2 jitter as the stress
    poses;
  - CPU 69.9 against 62.7 ms, GPU 58.2 against 53.2 ms, but the machine was loaded: 13.6 against 15.7 fps.
    Follow-3P, with no viewmodel, swung from 70.0 to 90.1 ms between two identical measurements, so these
    milliseconds do not resolve the pass.
  - Against the base, first person gains one draw call a frame: the restore mesh, one triangle, colour
    and depth writes off. It also costs two 4 × 4 matrix copies and the program switch that uploads the
    projection. The clear mesh was already there. There is no extra scene pass.
- **Items.** An item frame takes 0.226 ms of solve (2383 frames, 538.6 ms, run1). It runs the same
  `solveFp` as a weapon frame, plus the held-item lookup. Each model loads once, asynchronously.
- Logs: `%TEMP%\r6-e2e\58\perf-{A1,B,A2,B2,A3}.log`, JSON in `%TEMP%\r6-e2e\46\u58-*`.

## e2e evidence

Everything is under `%TEMP%\r6-e2e\58\`. Shots carry the HUD's player names, so they are not committed.

| Run          | Round                | Contents                                                                                                                                                                                                                                                                                                                     |
| ------------ | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run1\`      | Outback R02          | `sheet-p5-45.50-46.40.png` (Ash phone), `sheet-p5-71.60-74.10.png` (claymore), `sheet-p8-86.00-86.60.png` (drone), `sheet-p8-87.00-87.80.png` (phone), `sheet-p3-4.30-5.10.png` (Grzmot), `sheet-p7-88.50-89.30.png` (Trax), `sheet-p4-4.00-6.10.png` (jammer), `sheet-ab.png`, `sheet-ads.png`, `ads-*-crop.png`, `log.txt` |
| `villa1\`    | Villa R06            | `sheet-p3-87.50-88.30.png` (Ela's ADS ramp), `sheet-p8-45.50-46.10.png`, `sheet-ads.png` and `ads-*-crop.png` (9 sights, after and before), `log.txt`                                                                                                                                                                        |
| `ao1\`       | Outback R02          | `ao-p{5,3}-t*-{after,before}-{ssao,nossao}.png` (Ash hip, Ela aimed, Ash claymore), `log.txt`                                                                                                                                                                                                                                |
| `perf-*.log` | stress / Outback R02 | the 24 / 27 / 46 runs; 46's JSON in `%TEMP%\r6-e2e\46\u58-*.json`                                                                                                                                                                                                                                                            |

```sh
R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\58\assets R6_SHOTS_OUT=<dir> \
  [R6_FP58_SEQ=p:t0:t1[:step],…] [R6_FP58_AB=p:t,…] [R6_FP58_ADS=p:t,…] [R6_FP58_AO=p:t,…] \
  bun run --cwd apps/desktop e2e 58-fp-gadgets.spec.ts --retries=0
```

The defaults are the Outback R02 frames above.

## Contract changes

All additive, in `packages/shared/src/contracts/animation.ts`:

- `FpItemRole`: equip, hold, throw, throwLow, throwProne, trigger, deploy, deployCrouch, deployProne,
  deployWall, toDeploy, fromDeploy, unequip.
- `FpItemKind`: throwable, deployable, gadget, drone, phone.
- `FpItemAnims` (itemUid, slot, kind, ui, model, set, clips).
- `FpAnimAsset.items?` (version 3).

`FP_ANIM_VERSION` 2 → 3 changes the character asset stamp (`ch7.fp3`): every character rebuilds once on
first launch.

## Integration needs

- **Replay contract (`packages/shared/src/contracts/replay.ts`, not owned).** `weaponSwitch` events carry
  a `slot` (and `initial`) that `WeaponSwitchEvent` does not declare. `fpItems.ts` reads `slot` through a
  cast. Declaring `slot?: number` on the event would be additive.
- **SSAO (unit 57, `engine/post/**`).** Two points, both measured in `ao1`:
  - **Viewmodel depths.** Viewmodel depths now come from the viewmodel's own projection
    (`VM_NEAR` 0.004, `VM_FAR` 6, `characters/viewmodel.ts`), and the AO pass reads them as about
    12.5× farther. On Ash's hip weapon, AO darkening drops from 1.76 to 0.96 luma levels. If the
    viewmodel should get the game's AO, the pass could mask viewmodel pixels, or reconstruct them with
    `viewmodelProjection(…)`, using a stencil bit or the depth slice the viewmodel writes.
  - **World AO in first person (older than unit 58).** The viewmodel's depth clear at renderOrder 1000
    leaves only viewmodel depth in `hdr.depthTexture`, so the world gets no AO in fpv (darkening 0.00
    in both conditions). Copying the depth before the clear, or computing AO from a depth taken before
    the transparent pass, would restore it. A few lines in `PostPipeline` plus a hook at the clear mesh
    (`Viewmodel.clear.onBeforeRender`, unit 58's path).
- No edit outside unit 58's owned paths. `features/engine/Engine.ts` (the `experiment` switches) is
  owned.

## Known gaps and guesses

- **Third person** holds no item. A gadget switch gives the 3P rig the weapon kind 'none' (unit 54), so
  its pose has no hand frame to put a model on, and the 3P gadget clips are not driven. Adding it needs a
  3P hand frame and grip for each item. Neither is measured, so it is not invented.
- **The drone phone's model** is not drawn, only its clips. The model is skinned to Root → b_22E53C03,
  and the clips animate two bones that are not in the FP rig (0x1E6431BA, 0x45C1DF21; 0x1E6431BA is
  under the spine chain in the 3P skeletons 1537971799 / 1537971709). How the game attaches the phone to
  the hands was not found.
- **The knife** (operator slot 12) is not drawn in melee clips: its attach bone is not identified.
- **Shields** (Blitz 303618727677) have no FP animation set. Not drawn, as before.
- **Deployed forms.** Models over `HELD_MAX` (1 m) are not drawn (Gridlock's Trax). The threshold sits
  between the largest held model measured (the jammer, 0.53 m) and the Trax mat (1.39 m). It is a
  judgement, not game data.
- **The deploy clip ends at the deploy event.** That matches the claymore's clip (the socket reaches the
  floor at its end) and the jammer's sheet. Where an operator deploys right after equipping, the deploy
  clip overlaps the equip: Mute's jammer (switch 4.08 s, deploy 6.00 s, deploy clip about 2 s) plays the
  deploy from the switch.
- **After a throw or a deploy**, the hands hold no model until the next switch (a second gadget in the
  same slot is not drawn until then).
- **The hand-throw release** is `THROW_LEAD` (0.35 s) into the throw clip, unit 54's value. The drone
  clip's hand opens at about 0.4 s.
- **The phone before the first switch** is shown only for players with a drone in their loadout. It
  rests on the preparation phase being spent on the drone.
- **Cooking, the nitro trigger, crouch / prone / wall deploys** have clips in the sets
  (`throwLow`, `throwProne`, `trigger`, `deployCrouch`, `deployProne`, `deployWall`), but the replay has
  no trigger that tells them apart. The stand clips are used.
- **`EYE_RELIEF_MIN`** (0.06 m) stays a floor; Maestro's ALDA is drawn at it.
