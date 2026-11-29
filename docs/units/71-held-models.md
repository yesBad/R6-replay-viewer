# Unit 71: held models — knife, drone phone, Trax, shield (`held-models`)

Unit 71 draws the items a character holds besides the gun, in first and third person, seek-exact, with the
game's materials and the viewer's lighting. The brief had four items:

1. The carried shield (Blitz, Montagne, Fuze, Clash).
2. The melee knife during melee.
3. The drone controller phone while droning.
4. Gridlock's Trax in hand.

Every result below is marked **data** (read from the game's files or the replay), **judgement** (a choice
the data does not make) or **not in the data**.

| Item     | Result                                                                                                                                                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Shield | Not drawn (not in the data). The model and its attach bone are found (`SOCKET_FP_Shield`, by name), but the held skeleton on that bone lies flat in every Blitz clip; no clip or decoded record gives the socket-to-shield offset. |
| 2 Knife  | Built (data). The slot-12 item on `SOCKET_ATT_LHand`, which every melee clip keys to the grip; FP from the FP pose, 3P from the melee clip carried by the layered hand.                                                            |
| 3 Phone  | Built (data + judgement). Unit 58's "phone" was the rappel's carabiner (slot 10). The phone is the pawn's phone object (slot 16 for defenders), drawn on the socket in FP and 3P; the socket frame is the judgement.               |
| 4 Trax   | Built (a measurement fix). Unit 58 measured the skinned template before its matrices were updated and took the canister for its deployed mat; it is drawn like the other throwables.                                               |

## What was built

### Forge (`packages/forge/src/character/fpitems.ts`, `fpanim.ts`)

- **Knife item.** `fpItemSources` adds the operator's slot-12 item as kind `'knife'` (model = the item, no
  clips of its own). `FP_ITEM_SLOTS.knife = 12`.
- **Phone item.** `FP_ITEM_SLOTS.phone = 16` (was 10). The phone is the first slot-16 object item of the
  operator's records, else `PAWN_PHONE` (292559241702, the pawn config's phone). Slot 10, the rappel, is
  no longer read. The phone keeps the machine's DroneTablet clips (`FP_PHONE_CLIPS`, `TP_PHONE_CLIPS`).
- **`FP_ANIM_VERSION` 6 → 7**: only fpanim.json rebuilds (about 0.5 s a character), no full character
  rebuild.

### Renderer (`features/characters/heldModels.ts`, `fpItems.ts`, `character.ts`, `viewmodel.ts`, `index.ts`)

- **`heldModels.ts`** (new):
  - `knifeModel(hero)`: the knife item's model. The 3P path asks for it only with the FP section of the
    library and a loaded character, the guard the other fpanim.json callers use (absent in mock mode).
  - `knifeFrameFp(rig, pose)`: `SOCKET_ATT_LHand` from `FpPose.world` while the melee layer is on.
  - `knifeFrame3p(sk, play, pose)`: LeftHand of the melee clip pose × the clip's `SOCKET_ATT_LHand` key,
    made relative to the clip's hand and carried by the layered pose's hand (the melee layer re-roots the
    clip at the posed spine and turns it by the aim yaw).
  - `socketModel(kind)`: whether a kind's model is drawn on the socket (the phone switchable).
  - `heldFlags` / `heldStats`, the `characters.heldModels` test hook (A/B switches, counters, sizes).
- **`CharacterView.held`, `Viewmodel.held`**: a second `WeaponHolder` for the knife (same materials and
  render order as the weapon), set without rebuilding; tier 0 draws none.
- **`SOCKET_MODELS` gains `'phone'`**: the FP viewmodel and the 3P layer draw the phone on the socket, as
  every socket item.
- **`itemWeapon` measures the model as drawn** (`drawnSize`: every part rigid in the bind pose the gadget
  build bakes) against `HELD_MAX`; `heldSizes` records the drawn and template sizes.

### Tests

- `heldModels.test.ts` (6 tests): the 3P knife frame equals LeftHand × key re-rooted, turns with the aim
  yaw, stays rigid on the blended hand, is null without the key; the FP frame on / off; `drawnSize`.
- `heldModels.real.test.ts` (R6_REAL, 6 tests): the attach names and their CRC32; the phone resolution
  (pawn phone @3991, a defender's slot-16 phone derived from it @115, slot 10 = "RAPPEL"); the knife item
  and model; the melee clips' constant knife key; the 3P drone-use loop's attach bones on the socket; the
  FP DroneTablet socket ahead of the eye, between the hands, z axis towards the eye.
- `e2e/71-held-models.spec.ts`: the mock part (hook, switches, nothing drawn without game data) and the
  real part (sequences, front shots aimed at the item, sizes, A/B with a front on / off pixel count, cost),
  skipped without R6_REAL.

## Findings with numbers

### Attach bone names (data)

Record `50757935782` (kind `0xD6FFC33C`) lists attach names (`SOCKET_ATT_RHand_To_SOCKET_ATT_LHand`,
`GunBone_To_SOCKET_ATT_LhandGun`, `HackerTablet_To_SOCKET_ATT_RHand`, `Shield_To_SOCKET_FP_Shield`, …). The
CRC32 of the names matches pawn skeleton nodes:

| hash       | name                  | skeleton                                |
| ---------- | --------------------- | --------------------------------------- |
| `D5ADDA99` | `SOCKET_ATT_LHand`    | FP / combined `0x5BAB946D`              |
| `0A7DF37A` | `SOCKET_ATT_RHand`    | `0x5BAB946D`                            |
| `53A4F2D1` | `SOCKET_ATT_LHandGun` | 3P `0x5BAB9657` (`Lhand` in the record) |
| `3A95D1C8` | `SOCKET_ATT_RHandGun` | 3P `0x5BAB9657` (`Rhand` in the record) |
| `59B3A6EA` | `SOCKET_FP_Shield`    | `0x5BAB946D`                            |

### Knife (data)

- The model is the operator's slot-12 item (Thermite 243887658309, Tubarão 399508305160): one rigid mesh
  on its Root, identity inverse bind, 0.247 × 0.05 × 0.02 m along x, 1500 triangles.
- Every melee clip keys `SOCKET_ATT_LHand` to one constant grip, 4.8–5.3 cm off its bind: 3P Knife_Hit
  `0x75683002` (0.072, 0.030, 0.054) rot (0.450, 0.484, −0.483, 0.575); FP `0x7568227D` (0.067, 0.030,
  0.051) (0.502, 0.421, −0.507, 0.561); bind (0.053, 0.028, 0.005).
- Trigger: the replay's melee events (unit 45). The knife is drawn while the melee clip plays and nowhere
  else; the replay has no other knife trigger.

### Drone phone (data + judgement)

- **Unit 58's phone was the rappel's carabiner.** Slot 10 of an attacker's record is the rappel: its base
  item's descriptor `423856378` reads "RAPPEL". Its entity `454558691` holds the grappling hook
  387135447037, an object without a mesh, and the carabiner 405370985221 (0.068 × 0.015 × 0.122 m, a
  C-shaped clip; unit 58 took the first skinned object for the phone).
- **The phone** is an object item: the pawn config `664322146` (kind `0x85B0AF13`) references 292559241702
  @3991. Defenders' records hold a slot-16 phone (e.g. 307636113268) that references 292559241702 @115 and
  shares its appearance `84704896344`. The phone's entity `91863584200` runs the
  `Dokkaebi_LogicBomb_HackedPhone_FPTP_SM` graph. The model: a smartphone, 0.08 × 0.14 × 0.02 m, 2499
  triangles, screen normal along model z, its own 10-bone skeleton; only the hacked-phone clip
  `0x15C03B89E1` keys those bones.
- **FP frame.** In the DroneTablet hold `0x254CE1A2` (camera frame, t = 1 s) the FP socket sits at (0.003,
  0.143, −0.011), between `SOCKET_ATT_LHand` (−0.093, 0.162, −0.089) and `SOCKET_ATT_RHand` (0.084, 0.153,
  −0.097), its z axis at (0.02, −1.00, 0.06): the phone is landscape, its screen towards the eye. Unit 58
  saw "the screen sideways" because the carabiner lies in its x–z plane.
- **3P frame.** In the drone-use loop `0x254CCDE3` both gun attach bones meet the 3P socket within 1 mm at
  (0.09, 0.22, 1.27) in the root frame, axis-aligned: the phone lies screen up at the chest.
- **Judgement:** the phone's frame is the socket's (no offset in the data), as for every socket item.

### Trax (measurement fix)

Unit 58 measured `Box3.setFromObject(template)` before any `updateMatrixWorld`. That skins the box with
stale bone matrices and gave the deployed mat (1.21 × 1.39 m), above `HELD_MAX` = 1 m. The model as drawn
(every part rigid in the baked bind pose) is the folded canister, 0.174 × 0.174 × 0.19 m. The template
measures the same once `gadgetWeapon` has updated its matrices. Trax 238373641084 is now drawn like the
other throwables, from prefab 0 (unit 58's choice; a judgement).

### Shield (not in the data)

- **Model (data).** Blitz's shield 303618727677 ("Flash Shield", operator slot 5): 0.69 × 0.17 × 1.09 m,
  plate in the model x–z plane, 7678 triangles. Prefab 0 has skeleton 151769669599 (plate bones at
  identity). The held prefab 1 has skeleton 3312494874: the plate bones `b_F34D556A` (bottom),
  `b_6A4404D0` (top) and `b_AC29D80B` at rot (−0.335, 0.386, 0.555, 0.656) about its Root, so Root is an
  attach frame.
- **Attach bone (data).** `Shield_To_SOCKET_FP_Shield` names `SOCKET_FP_Shield` (`b_59B3A6EA`). It is keyed
  by 886 of the 2019 clips of `datapc64.forge` (and moves with the left hand: in Blitz's FP hip it
  coincides with `b_D450C1AE` at (0.110, 0.127, −0.094)).
- **The offset is not in the data.** The held Root on `SOCKET_FP_Shield` lies the plate flat:
  - FP hip `0x10A607F7D`: bottom (−0.42, 0.36, 0.11), top (0.50, −0.08, −0.18), normal (0.17, −0.26, 0.95);
  - FP ADS likewise;
  - 3P ready and drawShield leave the FP socket at its bind, 1.98 m up.

  No clip keys the plate bones: only `b_80643B9A`, a hinged part, in 5 clips of
  `datapc64_ondemand_playgo.forge`. No pawn skeleton, attach record or other decoded record holds the
  shield's bone hashes or a socket-to-shield transform. Drawing it would need a hand-placed offset.

### Hub videos

The 12 hub videos (`<game>\videos\ui\*.webm`: y10s2–y11s3 core_playgo, dualfront, invitational,
bundle_kali_laolin) were read as contact sheets. They show scenery and first-person gun footage
(y10s4_hub_invitational). None shows a knife, a phone, a Trax or a shield, so placement could not be
measured against them; the e2e frames below are the evidence.

## e2e evidence

Real run: Outback R02 (`Match-2026-11-26_20-04-49-3440-R02.rec`), the app rebuilt from this branch, my
cache copy `%TEMP%\r6-e2e\71\assets`. Screenshots in `%TEMP%\r6-e2e\71\shots-r02c\` (not committed).
`front-*` frames come from a camera placed in front of the player by raycast (`front()` in the spec).

| What                  | Frames                                                                                      | Seen                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Knife FP (Tubarão)    | `seq-fpv-p0-t29.85…30.45`, `sheet-fpv-p0-29.85-30.45.png`                                   | 7 of 7 frames have the knife (clip t 0.041–0.641, melee weight 0.52 then 1). The blade below the centre at 29.85, then the fist with the tip into the wall.  |
| Knife 3P (Tubarão)    | `seq-follow3p-p0-*`, `front-p0-*`                                                           | Frame computed on every frame (0.96–1.38 m up). He stabs a wall, so both cameras see his back and the knife is hidden (0 px change on / off). See R03 below. |
| Phone FP (Ash, Blitz) | `seq-fpv-p5-t45.60.png`, `seq-fpv-p5-t46.00.png`, `seq-fpv-p8-t87.00.png`, `ab-phone-fpv-*` | Both hands hold the phone, landscape, screen to the eye. At 45.80 (Ash) the hold is in its equip move and the phone is below the view.                       |
| Phone 3P (Ash, Blitz) | `front-p5-t45.60.png`, `front-p8-t87.20…87.60.png`                                          | A dark rectangle in both hands at the chest, socket 0.78–0.79 m up crouched (Blitz) and 1.26 m standing (Ash). From behind it is hidden by the body.         |
| Trax (Gridlock)       | `front-p7-t88.70.png`, `front-p7-t88.90.png`, `seq-fpv-p7-t88.90.png`                       | 3P: the canister in both hands at the chest. FP: the canister at the right wrist (88.90); out of view at 88.70.                                              |
| Shield (Blitz)        | `seq-follow3p-p8-t48.00.png`                                                                | Not drawn (see the findings).                                                                                                                                |

Counters over the run (`characters.heldModels`): knife frames FP 202, 3P 383, missing 0; phone 3P frames 354.
Measured sizes of the drawn models (`heldSizes`, the model as drawn = the template after its matrices update):

| Model        | Item         | Size (m)              | Held (≤ `HELD_MAX` 1 m) |
| ------------ | ------------ | --------------------- | ----------------------- |
| Knife        | 399508305160 | 0.247 × 0.05 × 0.02   | yes                     |
| Phone        | 292559241702 | 0.078 × 0.144 × 0.015 | yes                     |
| Trax         | 238373641084 | 0.174 × 0.174 × 0.19  | yes                     |
| Ash's charge | 238373641564 | 0.41 × 0.322 × 0.232  | yes                     |

A/B (the item switched on / off at one time, 30 frames each, twice):

| Item  | View     | Draws on / off | Triangles on − off | Frame ms (noise ±40 %)            |
| ----- | -------- | -------------- | ------------------ | --------------------------------- |
| Knife | fpv      | 1858 / 1857    | +1500              | 44.1 / 44.1, 168.9 / 38.7 (spike) |
| Knife | follow3p | 2206 / 2205    | +1500              | 36.8 / 39.6, 42.9 / 38.6          |
| Phone | follow3p | 2984 / 2982    | +2499              | 52.0 / 50.1, 45.9 / 47.8          |
| Phone | fpv      | 2861 / 2859    | +2499              | 43.2 / 37.7, 36.7 / 42.6          |

**Cost per 10 characters:**

- Knife: CPU 19–46 µs per character frame over 4 runs (R02: 83 frames 3.8 ms, 328 frames 7.9 ms; R03: 325
  frames 6.9 ms, 314 frames 6.1 ms; includes the test hook's bookkeeping), so 0.2–0.46 ms for 10
  characters in melee at once. GPU: 1 draw and 1500 triangles each, 10 draws and 15 000 triangles. Only
  during a swing (about 0.6 s).
- Phone: no CPU of its own (the socket path every item already takes, its model built once). GPU: 2 draws
  (2 materials) and 2499 triangles each, 20 draws and 25 000 triangles for 10 droning characters.
- Trax: the throwable path unit 58 built; no new cost.
- Frame ms differences are inside the ±40 % noise of this machine under load.

**Third person seen from the front.** The follow camera sits behind the player, so the 3P A/B shots above
change 0 pixels. The spec's A/B also takes a front shot, aimed at the item's point from the hooks, with the
same camera on and off, and counts the pixels that change (RGB sum > 30):

| Run                                   | Item, player, t       | Pixels on vs off (front)       | Shots                                                |
| ------------------------------------- | --------------------- | ------------------------------ | ---------------------------------------------------- |
| R03 (`…-21624-R03.rec`), `shots-r03c` | Knife, IQ, 107.5      | 704 px, box 772,428–816,493    | `ab-front-knife-follow3p-p7-t107.50-on.png` / `-off` |
| R03, `shots-r03c`                     | Knife, IQ, 107.6      | 252 px, box 786,442–816,461    | `ab-front-knife-follow3p-p7-t107.60-on.png` / `-off` |
| R03, `shots-r03c`                     | Knife, IQ, 107.8      | 0 px (behind the victim's arm) | `ab-front-knife-follow3p-p7-t107.80-on.png` / `-off` |
| R02, `shots-r02d`                     | Knife, Tubarão, 30.04 | 0 px (into the wall)           | `ab-front-knife-follow3p-p0-t30.04-on.png` / `-off`  |
| R02, `shots-r02d`                     | Phone, Blitz, 87.3    | 1491 px, box 756,435–845,464   | `ab-front-phone-follow3p-p8-t87.30-on.png` / `-off`  |
| R02, `shots-r02d`                     | Phone, Ash, 45.6      | 1327 px, box 276,262–833,464   | `ab-front-phone-follow3p-p5-t45.60-on.png` / `-off`  |

- Crops (2×, on left, off right): `%TEMP%\r6-e2e\71\crop-phone3p-blitz-87.3.png` shows the phone lying flat
  between Blitz's hands at the chest, screen up; `crop-knife3p-iq-107.5.png` shows the knife at IQ's left
  hand, mostly behind the victim's arm (IQ stabs at close range, crouched, the knife 0.90 m up).
- R03 sequence (`shots-r03`): IQ's melee event at 107.4–107.9, the knife in FP on all 6 frames (clip t
  0.063–0.563, melee weight 0.88 then 1) and its 3P frame on all 6 (0.70–1.01 m up, crouched). Counters:
  knife FP 174, 3P 315, missing 0. The three knife models loaded in R03 (243887658223, 243887658247 = IQ's,
  243887658315) all measure 0.247 × 0.05 × 0.02 m.
- **First use loads the model.** On the first seek of a run straight into a melee or a droning player, the
  knife (R03 107.5) and the phone (R02 Blitz 87.3) were not drawn yet: their files load on first request,
  like every gadget model (unit 58), and the phone's took more than the 38 frames of that A/B row under load.
  Once loaded, every later seek draws them at once. In playback the knife model is requested every frame
  for a player with melees, so it is loaded before the swing.

**Regression specs** (built bundle, `--retries=0`, one worker):

- Mock parts of 26, 39, 54, 58, 61, 64, 68 and 71: 7 passed, 6 real parts skipped. The first run failed 26
  (both tests) and 39 on a console 404 for `characters/<hero>/fpanim.json`: the 3P knife asked for the FP
  anim file in the mock round. With the guard above they pass.
- Real parts on Outback R02 (my cache copy): 58 passed (7.9 min), 61 passed (5.5 min), 68 passed (12.7
  min). 71 on R03 after the guard passed (3.0 min): the same 3P knife frames, 0 missing, the same front
  on / off change (704 px, box 772,428–816,493), 20.4 µs per character frame.

## Contract changes (additive)

- `FpItemKind` gains `'knife'` (`packages/shared/src/contracts/animation.ts`).
- `FpItemAnims.slot` doc: 12 knife, 16 drone phone (no type change).
- fpanim.json version 7: items gain the knife; the phone item is the phone object (slot 16 / the pawn's),
  no longer the slot-10 rappel. Old version-6 files rebuild on first use.

## Integration needs

None outside the owned paths. The new fpanim version rebuilds fpanim.json once per character (about 0.5 s
each) on the first run after the merge.

## Known gaps

- **Shield: not drawn, not in the data.** See the findings: the attach bone and the constraint name are
  found, the socket-to-shield transform is not. The same holds for Montagne, Fuze and Clash (no clip keys
  a shield plate bone).
- **Knife outside the melee: not in the data.** The replay has no knife trigger besides the melee events,
  so it is not drawn on the belt or between swings.
- **Phone in the socket frame: judgement.** No offset is stored between the socket and the phone. In FP
  the phone fills the centre of the view while droning, as the DroneTablet hold puts it 0.14 m ahead of the
  eye; the game cuts to the drone's camera there.
- **Phone screen: not in the data.** The screen shows Dokkaebi's hack art (a skull on red), the phone
  model's own material: 2 materials, `m0` (albedo, normal, ORM; 2431 triangles) and `m1` (albedo only, 68
  triangles, the screen). The model is the HackedPhone's (`Dokkaebi_LogicBomb_HackedPhone_FPTP_SM`); the
  game draws the drone's feed on the screen at run time, which no record holds. The material is drawn as
  stored; hiding `m1` would be a hand-made choice.
- **Phone skins: judgement.** Each defender's slot-16 phone shares the pawn phone's appearance; per-skin
  phone cases are not read.
- **Trax prefab 0: judgement** (unit 58): the held model is the world prefab's bind pose.
- **Hub videos: not in the data** for these items (no frame shows them).
