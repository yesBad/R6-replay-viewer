# Unit 83: operator shields

Unit 71 left the shields undrawn ("the shield is not in the data"). It is in the data. Each shield operator's gadget item has a **held prefab**: prefab 1 of the gadget's appearance. That prefab is a skinned plate on a small skeleton of its own, and the FP clips key a socket that holds it on the left hand.

## What the data says

### Items

| Operator | Slot | Item         | Held prefab entity            | Notes                                      |
| -------- | ---- | ------------ | ----------------------------- | ------------------------------------------ |
| Blitz    | 5    | 303618727677 | 303618727718                  | drawn                                      |
| Montagne | 5    | 238373641701 | 199595513874 (`0x2e78d1d812`) | drawn; fold clips 0xCFD4AB08 / 0x108D8EA85 |
| Fuze     | 7    | 271542711145 | 271542710040 (`0x3f3934ef18`) | drawn only when carried (see below)        |
| Clash    | 5    | (CCE)        | —                             | not drawn                                  |

A shield skeleton carries both handle bones (`0x6864078F`, `0xAC29D80B`) and is **not** rooted on the pawn bone `b_22E53C03`.

- **Clash.** The CCE skeleton 423193332030 has the handle bones but is pawn-rooted with an identity rest. Its bones are moved by the CCE clips (`0x62FCC86065`, `0x62FCC86075` …), so it needs its own unit.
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

## Deployable shields

No placed Deployable Shield (device uid 248730238908) occurs in the corpus: every round of the `Match-2026-11-2x` matches was scanned for devices and misc barricades with that uid, and none matched. The map's pre-spawned shield-like barricades are drawn by unit 36 (rotation from the replay, intact until break / despawn).

Osa's Talon appears in 7 rounds. The spec's deployable section photographs any device or barricade whose uid or name is a shield (see e2e).

## Not drawn / open

- Clash's CCE shield.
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
