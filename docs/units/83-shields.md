# Unit 83: operator shields

Unit 71 left the shields undrawn ("the shield is not in the data"). It is in the data. Each shield operator's gadget item has a **held prefab**: prefab 1 of the gadget's appearance. That prefab is a skinned plate on a small skeleton of its own, and the FP clips key a socket that holds it on the left hand.

## What the data says

### Items

| Operator | Slot | Item         | Held prefab entity            | Notes                                      |
| -------- | ---- | ------------ | ----------------------------- | ------------------------------------------ |
| Blitz    | 5    | 303618727677 | 303618727718                  | drawn                                      |
| Montagne | 5    | 238373641701 | 199595513874 (`0x2e78d1d812`) | drawn; fold clips 0xCFD4AB08 / 0x108D8EA85 |
| Fuze     | 7    | 271542711145 | 271542710040 (`0x3f3934ef18`) | drawn only when carried (see below)        |
| Clash    | 5    | 415620825710 | 415620824630 (`0x60c4ee7e36`) | drawn (unit 83b, below); pawn-rooted       |

A shield skeleton carries both handle bones (`0x6864078F`, `0xAC29D80B`) and is **not** rooted on the pawn bone `b_22E53C03`.

- **Clash.** The CCE skeleton 423193332030 has the handle bones but is rooted on the pawn bone. Its own state machine poses it, so it is handled apart: see [Clash's CCE](#clashs-cce-unit-83b).
- **Osa.** Osa's Talon (slot 5) is a deployable, not a held shield.
- **Fuze.** Fuze's shield is an alternative to his primary weapon. In Fuze R03 (`Match-2026-11-25_21-44-36-22976`), Fuze took a rifle: the loadout has no shield item and he has a primary track, so nothing is drawn, which is correct.

### Grip

`SOCKET_FP_Shield` (`b_59B3A6EA`, crc32) is in the FP / combined skeleton `0x5BAB946D`. In **every** clip that keys it, it equals the left hand times one constant transform (`SHIELD_GRIP`):

- t (0.03363, 0.00814, −0.00268)
- q (0.71404, 0.69945, −0.01924, −0.02336), which is the bind rotation of `SOCKET_ATT_LHand`

The constant holds within 1.5 mm and 0.3° in these clips:

- Blitz's FP hip (`0x10A607F7D`), ADS (`0x10A607F79`), bash (`0x32961175E`) and reload (`0x329604B16`);
- the 3P one-hand sweep `0x243CA791BE`;
- Montagne's FP hip (`0x28741125`) and ADS (`0x28741121`).

So the shield follows the posed left hand, in first and third person, without a clip of its own.

### Where the socket puts the shield

In Blitz's FP hip, the socket sits **0.127 m in front of the eye** (0.110 right, 0.094 down). The game holds the shield at the face, and you look through its viewport window.

The held models of Blitz and Montagne share one root frame. Their handle bones sit in the same place (`b_AC29D80B` identical, `b_6864078F` within 2 cm), and their held-bind × inverse-bind rotations are equal.

The renderer draws a shield as follows:

- the shield's root axes are turned by `SHIELD_MOUNT`;
- about the point of Blitz's plate bone `b_80643B9A` (`SHIELD_PLATE`, data);
- placed on the socket.

`SHIELD_MOUNT` = (0.5, −0.5, 0.5, 0.5) is a judgement. It maps root x → socket z, y → −x and z → −y, and it was chosen by casting screen rays against the actual model in the FP hip and ADS sockets. Of the 24 axis-aligned turns, it is the only one that puts the window in front of the eye, with the plate around it:

| Pose | Screen centre    | Lower corners        |
| ---- | ---------------- | -------------------- |
| Hip  | window at 0.19 m | plate at 0.20–0.23 m |
| ADS  | window at 0.15 m | plate                |

The plate then stands up and faces forward, with the handle towards the body. Its roll about the view is −0.7° at the hip and −14° aimed: the clips themselves roll the socket 13° between the two poses. With the plate bone's own 19° bind turn, the roll would be 17.6° and 4.9°.

The earlier choice (the model origin on the grip with a turn chosen for up/forward scores) put the plate 4–7 cm from the eye in FP: an opaque wall.

The window is the held model's only texture-less material: a flat grey, double-sided, 0.33 × 0.43 m on Blitz. It is drawn as glass: see-through, faintly tinted, with no depth write (`shieldGlass`). It is a glass shader that the material build does not translate.

### Montagne's fold

Montagne's held skeleton is bound extended (1.95 m). His clips:

- `0xCFD4AB08` folds; its end is the carried pose (1.17 × 1.01 m).
- `0x108D8EA85` unfolds.
- `0xCFD4AB04` holds the shield extended (= bind).
- `0x68DB4A45F9` ends folded.

The fold clip keys only the segments, not the root. The renderer shows the shield folded while carried, unfolds it over the unfold clip after a switch to the shield slot, and folds it after a switch away. The pose is baked at 0.1 s steps.

### Montagne's mount

His FP hip clip (`0x28741125`) and his 3P ready pose hold the left hand under the pistol with the forearm level. The socket is the same hand × grip, but on Blitz's `SHIELD_MOUNT` the plate normal points up, so the folded shield lay flat in front of the waist, like a tray, in first and third person.

**Plate axes (data).** The principal axes of the plate geometry at the bind pose, in the held skeleton's root frame, are the same for both shields within 2°:

- the long axis (`SHIELD_PLATE_UP`, the plate's height): (0.160, 0.862, 0.481), 30° off root y;
- the face normal on the handle side (`SHIELD_PLATE_NORMAL`): (0.983, −0.182, −0.001), within 11° of root x.

So the two held models differ only in where their grips put the root, not in where the plate sits in it.

**Derivation.** For each of Montagne's own clip frames, the exact mount that stands the plate up was solved: the long axis vertical and the handle side towards the body (the normal pointing back). Measured on Blitz's mount at Clubhouse R01, t 48 s, the frames are FP hip (view frame) q (0.348, −0.653, 0.478, 0.473) and 3P ready (body frame) q (0.472, −0.513, 0.518, 0.495).

- Solved in the FP hip socket: (0.2745, −0.2450, −0.4787, 0.7972).
- Solved in the 3P ready socket: (0.3203, −0.3599, −0.5600, 0.6740).
- The two are 22° apart. `SHIELD_MOUNTS[199595513874]` is their midpoint (slerp ½): **(0.2988, −0.3038, −0.5218, 0.7390)**.

| Pose                    | Plate up: roll / lean | Normal off backward |
| ----------------------- | --------------------- | ------------------- |
| FP hip                  | −7.4° / 1.9°          | 8°                  |
| 3P ready (t 48)         | 7.1° / −2.9°          | 8°                  |
| 3P aimed (t 60, sample) | −19.1° / −12.7°       | 15°                 |

The aimed row moves with the clip's own hand motion. An axis-aligned turn (as Blitz's mount is) was tried first: x → z, y → x, z → y on top of `SHIELD_MOUNT`. It stood the root up but left the plate rolled 33° in 3P and 48° in FP, because the plate's long axis is not a root axis.

Blitz keeps `SHIELD_MOUNT` unchanged. Fuze has no per-shield mount: his shield has never been seen carried, so no clip frame to solve it from.

**Extended.** The replay never logs a switch to Montagne's shield slot. A scan of the 12 Montagne rounds in `Match-2026-11-2x` (header + parse) found his switches only go to slots 1, 3 and 5, while the shield's UI id sits in loadout slot 2. So `shieldPoseAt` never reaches `unfolding` / `extended` on real data. The extended pose was checked with the test hook's forced state (`force: 'extended'`): the bind-pose shield on the same mount and grip, on the pistol arm (no extended-arm clip exists).

## Implementation

**Forge** (`packages/forge/src/character/shields.ts`, `fpitems.ts`, `fpanim.ts`):

- The slot scan includes slots 5 and 7.
- A gadget item whose prefab skeleton is a shield skeleton becomes an fpanim item of kind `shield`, with `shield: { held, rest, fold?, unfold? }`.
- `rest` is the held bind relative to the model frame. It is kept for diagnostics; the renderer no longer uses it.
- `FP_ANIM_VERSION` 8: every character's fpanim.json rebuilds once.

**Contract** (`contracts/animation.ts`, additive):

- `FpItemKind` gains `'shield'`.
- New type `FpShieldInfo`.
- `FpItemAnims.shield?`.

**Renderer** (`features/characters/shields.ts`):

- The held GLB (`gadgets/<held entity uid>`, built on demand) is skinned once on the CPU (positions, normals, tangents) at the bind pose or at a fold-clip time.
- It is cached under `shield:<uid>:<clip@t|bind>`.
- It is placed by `WeaponHolder`s: `CharacterView.shield` (body materials) and `Viewmodel.shield` (viewmodel materials; the glass keeps its opacity).

**When a shield is drawn:**

- The player is alive and not DBNO.
- The character's fpanim has the shield item.
- The loadout holds the shield item. Without a loadout match, the player must have no primary weapon track (unit 68's judgement).
- In 3P it is hidden while another item (gadget, phone, knife) is in the hands; in FP it is hidden with no weapon in hand.

**Cost:** about 0.03 ms per shield frame; one bake per pose.

**Test hook:** `characters.shields` takes `{ on, fold, reset, clear, mount, force }` and returns the counters, the last frames, the cache size and the round's carriers (with `toSlot`, the times of their switches to the shield slot). `mount: { <held uid>: q | null }` overrides a per-shield mount (the A/B); `force: 'extended' | 'carried' | null` forces the fold state.

## Clash's CCE (unit 83b)

### What the data says

**Item and model.** Clash's slot-5 gadget item is 415620825710 (a variant, 435976351133, has the same model). All four of its prefabs draw one skinned mesh, 421851214331 (15 bones), on skeleton 423193332030 (33 bones, in `datapc64_ondemand.forge`). The held model is prefab 1, entity 415620824630.

**Skeleton.** Root → `b_22E53C03` (the pawn bone) → `b_6460DD67` (the shield body, 1.225 m up) → the plate segments, the handle bones and the grip bones. The bind is the shield **extended and standing on the pawn's origin**: 0.76 m wide, from the floor to 1.81 m. The viewport window is at eye height, in the plane of the eye.

**Its own machine.** Record 0x1D2C7340D8 names it `Clash_CCEShieldMK2_FPTP_SM` and lists seven clips. The machine 0x5AE4E9D9A1 plays them by state. Its variables are `PawnGadget_Gadget_State`, `PawnGadget_Anim_Total_Time` and `Clash_ShieldExtension_Ratio`.

| State         | Clip(s)                                | What it is                                          |
| ------------- | -------------------------------------- | --------------------------------------------------- |
| Idle          | `0x628B9F541B` (0.33 s)                | retracted at 0 s → extended at its end (the ratio)  |
| Unequipped    | `0x62D4336B5B` (1 frame)               | retracted: bottom up to 0.94 m, top down to 1.50 m  |
| Unequip       | `0x628B9F541B`                         |                                                     |
| DeployShield  | `0x62D433EC9A`, `0x62D433ECA1` (2.5 s) | extends and sets it down; root moves 0.56 m forward |
| PickupShield  | `0x62D433EC93`, `0x63D7075A8C` (1.5 s) |                                                     |
| DeployedWorld | `0x62D433EC9A`                         |                                                     |
| Equip_Static  | `0x62D4332B56` (2 s)                   |                                                     |
| Equip_Open    | `0x628B9F541B`                         |                                                     |

Of 15 131 clips in `datapc64_ondemand.forge`, only these clips and three long ones key more than two CCE bones. The long ones are `0x62FCC86065` (12.4 s), `0x62FCC86075` (25.1 s) and `0x63CE904247` (13.7 s). None of Clash's body clips (her CCE set 423249280939, 62 pairs) keys a CCE bone.

**The hold.** The CCE set substitutes Clash's FP clips. Its substitute of `0x8D70A424` is `0x628B9F7F86`, an 8 s idle, and her other FP clips share its hand placement: LeftHand (−0.150, 0.320, 1.054), RightHand (−0.042, 0.352, 1.249) in the pawn frame. These clips also key `SOCKET_FP_Shield`. It is LeftHand × `SHIELD_GRIP` (0.7 mm), as it is for Blitz and Montagne.

**Grips (data).** The CCE's bones `b_C84EB665` and `b_F129073E` are its left and right grips. In her FP hold, with the shield **unturned** and its root at `CCE_PAWN` = (−0.002, 0.368, −0.036) in the pawn frame, both bind grips sit on her hands within 6 mm. The shield then stands 0.37 m in front of her, 0.31–1.77 m up, its window at the eye: the game's first person, where she looks through the window.

**The replay.**

- The CCE never has a weapon track. Her loadout holds its UI ids in slots 2 and 4. Her switches go only to slots 3 (her secondary, also the `initial` switch at 0 s) and 5 (impact grenades).
- A placed CCE is a device with the item's uid (415620825710): `deploy`, then `pickup` or `destroy`. This is DeployShield / DeployedWorld.
- Corpus: Y11S3 rounds with Clash are Outback `Match-2026-11-22_15-47-23` R03 (P2) and `Match-2026-11-22_17-04-03` R04 (P0), and Lair `Match-2026-11-30_21-03-46` R08. Villa `Match-2026-12-08_19-34-37` R05 is Y11S4. `Match-2026-11-30_21-40-24` R02 / R05 have no loadout or events for her. Older matches (2026-01, 2026-04) also have her.

### Implementation

**Forge** (`character/shields.ts`, `fpitems.ts`, `fpanim.ts`):

- A pawn-rooted skeleton with both handle bones is a shield (`isPawnShield`). Its fold clips are never taken.
- `carry` is the machine's Idle clip, when it keys the item's own bones (beyond Root and the pawn).
- `hold` is the item set's substitute of `0x8D70A424`.
- `FP_ANIM_VERSION` 9. Only Clash's items change; a scan of all 324 heroes finds no other pawn-rooted shield.

**Contract:** `FpShieldInfo.carry` and `.hold` (clip indices, additive).

**Renderer** (`features/characters/shields.ts`, `index.ts`):

- **Model.** Baked at the carry clip's last frame (extended), CPU-skinned like the others, about its own anchor `SHIELD_ANCHORS[CCE]` (the socket in the CCE's root frame) instead of Blitz's plate point.
- **First person.** While it is in her hands, her arms play the hold clip as a loop and her secondary is hidden. The shield follows the left hand: hand × `SHIELD_GRIP` × `SHIELD_MOUNTS[CCE]`. The mount is the inverse of her socket's turn at the hold's 0 s, so there the shield is unturned at `CCE_PAWN`. The walk sways it with the hands (the right grip stays within 4 cm of the right hand in the nav clip `0x628B9FB12E`).
- **Third person (judgement).** No 3P clip holds it in front. The CCE set's upright clips (`0x62D432EB2C`, `0x206B76B37F`, `0x62D431EAC1`) hold it at her left side, edge-on, so they are not the carry. The shield therefore stands in the pawn frame at `CCE_PAWN` (`shieldFramePawn3p`). It turns with her chest (Spine2's delta yaw) and drops with her hips (crouch, −0.45…+0.05 m). Her secondary is hidden. Her arms keep the secondary's aim pose behind the plate.
- **State (`pawnShieldStateAt`, judgement where noted):**
  - `world`: the CCE's device is alive (spawn ≤ t < despawn). Nothing is drawn on her; the device draws the placed shield (unit 36).
  - `secondary` (judgement): from 1 s before to 3 s after each of her shots and reloads. Nothing is on her, and her secondary is drawn.
  - `equipped`: every other time.

**Test hook:** `characters.shields` takes `pawn: 'equipped' | 'secondary' | 'world' | null` to force the state. It returns `pawn` (frames per state) and `carriers[].pawn`, the state spans over the round.

### Not drawn / open (CCE)

- **Retracted** (Unequipped, `0x62D4336B5B`) is decoded but not drawn. The game puts it away while the secondary is out (the attach names list `Shield_ConstraintTo_ShieldHolster`, `Theater_EquippedShieldOnBack`, `ShieldHolsterIK`), but no holster bone is named in the FP, 3P or Clash body skeletons, so its place is not known.
- **Arms in 3P:** the arms keep the secondary's aim pose behind the plate. No 3P CCE carry clip was found.
- **Secondary timing:** the replay logs no switch to the CCE, so the secondary windows around shots and reloads are a judgement.
- **Not played:** the deploy, pick-up and equip animations of the CCE (its machine's DeployShield, PickupShield, Equip_*), the taser, and `Clash_ShieldExtension_Ratio` (it is drawn fully extended).

## Deployable shields

No placed Deployable Shield (device uid 248730238908) occurs in the corpus: every round of the `Match-2026-11-2x` matches was scanned for devices and misc barricades with that uid, and none matched. The map's pre-spawned shield-like barricades are drawn by unit 36 (rotation from the replay, intact until break / despawn).

Osa's Talon appears in 7 rounds. The spec's deployable section photographs any device or barricade whose uid or name is a shield (see e2e).

## Not drawn / open

- Clash's CCE: see [its own list](#not-drawn--open-cce).
- The shield on the back while a gadget or the phone is out (hidden instead).
- The dropped shield on death or DBNO.
- Blitz's flash: the hinge and the flash effect.
- Montagne's mount is derived from his clips (above), not checked against game footage; the FP roll (−7°) and the plate's distance from the eye come from his hip socket as it is.
- Montagne extended: no replay signal found (no switch to the shield slot in any round); in 3P and FP the arm stays on the weapon pose (no extended-arm clip).
- Fuze's shield has not been seen carried in a real round.
- The window's crack decal (a MASK material over the top of the window) is drawn as authored. Whether the game shows it before the window is hit is not known.

## e2e

`apps/desktop/e2e/83-shields.spec.ts`:

- **Mock:** the hook and switches; no shield is drawn in mock mode, and no console errors.
- **Real data:** for each carrier, follow3p, front and fpv shots at the first two times it is drawn; an on/off A/B (draw calls, triangles, pixels); for a shield with its own mount, the same front and fpv views on Blitz's mount (`*-blitzmount.png`); the extended state after switches to the shield slot, or forced at the first drawn time when the round has none (`*-ext-*.png`); then close-ups of any shield-named device or barricade.

Shots are under `%TEMP%\r6-e2e\83\final\<round>\`.
