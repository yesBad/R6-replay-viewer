# Unit 61: third-person held items (`tp-items`)

Unit 61 makes third-person characters hold what the game's Match Replay shows them holding when they use
something other than a gun. Before this unit, a gadget switch gave the 3P rig weapon kind `none`: empty
hands and procedural arms. The brief had four items:

1. **Items in the 3P hands**, attached the way the game attaches them, with the item models unit 58 draws
   in first person.
2. **The 3P gadget clips**, driven by the replay's events (switch, throw, deploy, drone) and exact on seek.
3. **Aim and lean from the game's clips**, with unit 54's 2.25°/tick mapping if it holds.
4. **First person where unit 58 stopped**: the drone phone model, the knife and shields.

Items 1 and 2 are built for gadgets (throwables, deployables, other gadgets) and the drone phone. Item 3
is built for held items only (the GadgetAim sweeps); the gun aim and lean stay procedural, see the gaps.
Item 4 found no attach data for the phone, the knife or the shield, so nothing new is drawn in first
person. What the data says and what is a judgement call is marked below.

## What was built

### Forge: the items' third-person clips (`packages/forge/src/animation/fp.ts`, `character/fpitems.ts`, `character/fpanim.ts`)

- **`TP_ITEM_ROLES`.** Maps the 3P placeholders that a gadget's animation set (kind `0x4E940857`)
  replaces to roles: `aim`, `aimCrouch` (the GadgetAim pitch sweeps), `equip`, `throw`, `throwLow`,
  `deploy`, `deployCrouch`, `deployProne`. Each placeholder was found in the 3P action machines under
  graph root `0xBD168A52D`; the table is in [animation.md § Third-person items](../research/animation.md).
  `tpItemRoles(pairs, throwable)` takes the first pair per role, like `itemRoles`. A throwable whose set
  has 3P clips but leaves a standing throw alone gets the machine's own throw (`TP_THROW_CLIPS`: ThrowHigh
  `0x10C70B84C9`, ThrowLow `0x10C70B84CE`), because the game plays the placeholder when a set does not
  replace it (see the findings).
- **`TP_PHONE_CLIPS`.** The drone phone has no set. It plays the 3P "Drone" use clips of machine
  `0x2BA06426E5`: `hold` `0x254CCDE3` (8.6 s) and `holdProne` `0x3296094F8`.
- **fpanim.json version 4.** `items[].clips3p` holds the role → clip index map. The clips are packed into
  `fpanim.bin` with the FP ones. `FP_ANIM_VERSION` 3 → 4, so the asset stamp is now `ch7.fp4`. A cached
  character rebuilds only its fpanim files (about 0.5 s per hero; 25–525 ms measured with the forge open).
- **Coverage, Outback R02 operators.** Every gadget with a set has 3P `aim` / `aimCrouch`. Ash's
  claymore and Mute's jammer also have `equip` and `deploy*`. Tubarão's canister (set `0x5D5EB3BDB3`) and
  Gridlock's Trax have their own `throw` / `throwLow`. Ela's Grzmot has its own `throw`, and its `throwLow`
  is the machine's. The nitro cell (set `0xBD168A40E`, Tubarão here) has no standing throw of its own, so
  both of its throws are the machine's. Blitz's shield, the drones and Ash's breaching rounds have no 3P
  set.

### Renderer: the 3P item layer (`features/characters/tpItems.ts`, `index.ts`, `fpItems.ts`, `fpanim.ts`)

- **Which item.** The renderer uses unit 58's `heldItemAt` for every tier-2 player that is alive and not
  DBNO. It reads the replay's switches (`slot` through the cast), throw releases and deploy events, so
  the 3P state matches first person. `itemClips3p` finds the hero's fpanim item by the loadout UI ids, or
  the phone item.
- **`tpItemPlan`: the clips at t.** Every clip time is a function of replay time and the replay's events,
  so the layer is exact on seek:
  - **Hold.** The GadgetAim sweep, sampled at the view pitch: tick = 40 + pitch / 2.25°, clamped to 1..80.
    Frame 0 is the sweep's reference pose and is never sampled. The crouched sweep is blended in by the
    rig's crouch weight.
  - **Equip** plays from the switch and cross-fades into the hold over its last 0.2 s. Items without an
    equip clip fade in over 0.2 s.
  - **Throw.** Release at `THROW_LEAD` (0.35 s) into the clip, as in first person. `throwLow` is used when
    crouched. Each throw is matched to a gadget slot by the replay's switch at the release.
  - **Deploy.** The clip ends at the deploy event (crouched / prone variants).
  - **Drone phone.** The use loop on replay time, faded out over the last 0.25 s before the switch away.
  - **Prone** with no prone clip: nothing plays (procedural pose, no model).
- **`tpItemLayer`: the pose.** The upper body (Spine and above, both arms) comes from the clips. It is
  re-rooted at the posed Spine and turned by the aim yaw, the same way the melee layer works. The legs
  stay on the locomotion. A prone clip replaces the whole body.
- **The socket.** The 3P socket `b_02325860` is computed in the clip as Spine2 · `b_C4C3F53F` (identity) ·
  the socket's sampled local, then moved like the upper body. The operator's skeleton has no socket
  bones; every 3P item clip keys the socket in full.
- **The model.** The item model is unit 58's `itemWeapon` (the gadget world model, `HELD_MAX` 1 m),
  placed on the socket through the character's `WeaponHolder`. It is drawn until the replay's release or
  deploy event. During a throw it is drawn only while the clip's right hand stays within 0.12 m of its
  hold distance from the socket, because the swing leaves the socket behind. A deploy carries the socket,
  which is the item, down to the floor. No muzzle flash while an item is held.
- **Switches and diagnostics.** `tpItemFlags.items` is the A/B switch. Test hook `characters.tpItems`
  returns the switch, frame / drawn / ms counters, the roles played and the last frame per player (plays,
  fade, hand gap, socket, root position and yaw). It also returns weapon-pitch samples: the gun's
  procedural pitch and the item socket's pitch, each against the replay's view pitch.

## Findings

### Attach bones, and how they were found

| Item            | Attach                                         | Evidence                                                                                                                                                                                                                                                                                                                                               |
| --------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gadgets (3P)    | 3P socket `b_02325860` < `b_C4C3F53F` < Spine2 | Operator entities (kind `0x3ADFCF6C`) carry property `0x9E110DE3` = `b_C4C3F53F`, in all 40 entities that have it (Thermite `0x5C7752AD` +6160). The 3P anim skeleton `0x5BAB9657` holds the chain. Every 3P gadget clip keys `b_02325860`, with the hands rigid on it (claymore hold: right (0.148, −0.042, −0.001), left (−0.182, −0.065, 0.008) m). |
| Drone phone     | not in the data                                | Rigid mesh on its own skeleton (Root → `b_22E53C03`). It shares entity `0x1B1803E3` with a rappel device, and no bone hash is stored there. The FP tablet clips key `b_45C1DF21`, which is in no skeleton record of the datapc64 forges.                                                                                                               |
| Knife (slot 12) | not in the data                                | Model found (mesh `0x670DE9FE76`, on its own Root). No bone hash in its records. The knife clips move the left-hand prop bones `b_D5ADDA99` / `b_D450C1AE`, but nothing ties the knife to either.                                                                                                                                                      |
| Shield (Blitz)  | not resolved                                   | No FP set. The 3P machines have shield states (`BalisticShield_AddonEquip` `0x6C326765`, `0x3FB62E901C`) but no attach record was found.                                                                                                                                                                                                               |

The probes are scratch scripts (forge index, record scans), not committed. Their findings are in
[animation.md § Third-person items](../research/animation.md).

### Throws

- **A set that leaves a throw alone plays the machine's.** The nitro cell set `0xBD168A40E` replaces the
  3P aim, the trigger and the three prone throws of machine `0x2BA06426E5`, but not ThrowHigh or
  ThrowLow. Those placeholders are real throws: in `0x10C70B84C9` the right hand is 0.30 m from the socket
  at 0 s and 0.76 m at 0.2 s. Tubarão's canister throw `0x5D5EB3C505` gives 0.10 and 0.70 m. Run 2,
  before this fallback, showed the cost of leaving it out: Tubarão's nitro vanished at the release at
  126.67 s with no throw. Run 3 plays the machine's ThrowHigh, and the model is drawn through the
  wind-up until 126.45 s.
- **The hand bone `b_2E1DC9B9` is not the item.** It is a child of the socket in skeleton `0x5BAB9657`,
  bind t (0.099, −0.008, 0.001). It stays 0.04–0.11 m from the right hand in every 3P item clip checked:
  holds, throws and equip. In the claymore hold it sits at the right hand while the item is centred
  between both hands on the socket. It is the right hand's target, not an attach point, so the item stays
  on the socket. During a throw the socket leaves the hand, and the model is hidden from then on.

### Aim mapping

- **The 2.25°/tick mapping holds on the 3P weapon sweeps.** Measured on the master sweep `0x224C47D2FF`
  and on the 556xi's own `0x23541BAD9E`: socket pitch = 2.25° × (tick − 40), largest error 1.2° (tick 10:
  −68.7° against −67.5°). The weapon sets replace the master sweep with their own.
- **The gadget sweeps do not aim the item.** Tubarão's socket goes from −14° (tick 10) to +28° (tick 80);
  the head and torso carry the pitch. The item socket's pitch against the replay pitch is the item's
  carry angle, not an aim error, so it is not used as an aim check:
  - run 1: 204 samples, aim −51…−13°, socket +35° to +93° above the view;
  - run 2: 400 samples, aim −51…+9°; by aim bin −50° +93.1°, −20° +41.2°, 0° −4.9°, 10° −7.1° (257);
  - run 3: 119 samples at aim +8°, −8.5°.

  The gadget sweeps are sampled with the weapon mapping (a judgement: the two sweep families share the
  machine variable).
- **The procedural gun hold against the replay pitch** (400 samples per run): it follows the view pitch
  to 0.1° in the aimed hold and drops in the lowered / sprint hold.
  - Run 2 (aim −5…+16°): mean −0.04°, max 0.41°.
  - Run 1 (aim −31…+1°): by aim bin −30° +0.4°, −10° 0.0°, 0° −18.5° (316 samples).
  - Run 3 (aim −5…+9°): 0° 0.0° (267), 10° −44.1° (133).

  The weapon's own sweep fits the view pitch to 1.2°. Using it would replace the procedural hold and
  drop the 3P ADS and lean (see the gaps).

### Cost

- **Solve time** per item frame: 0.082–0.115 ms.
  - Run 1: 1,560 frames, 175 ms, 0.112 ms.
  - Run 2: 2,699 frames, 221 ms, 0.082 ms.
  - Run 3: 1,533 frames, 176 ms, 0.115 ms.
- **Draws and triangles,** items on / off at the same frame (`engine.bench`, 20 frames):

  | Player and frame                              | Draws on / off | Triangles on / off    | Change             |
  | --------------------------------------------- | -------------- | --------------------- | ------------------ |
  | Ash, claymore hold, 72.4 s (run 2)            | 3,670 / 3,669  | 7,246,926 / 7,242,934 | +1 draw, +3,992    |
  | Ela, throw wind-up, 4.6 s (run 2)             | 1,453 / 1,468  | 4,857,361 / 4,863,050 | −15 draws, −5,689  |
  | Tubarão, nitro hold, 126.5 s (run 2)          | 1,305 / 1,314  | 4,620,928 / 4,639,380 | −9 draws, −18,452  |
  | Tubarão, nitro throw, 126.62 (run 3)          | 1,301 / 1,314  | 4,636,144 / 4,658,414 | −13 draws, −22,270 |
  | Mute jammer 5.0 s, Blitz phone 87.3 s (run 1) | equal          | equal                 | 0                  |

  A held gadget replaces the gun, so a small item costs less than the gun it hides.
- **Frame time** in the A/B is within the ±40 % load swing (for example 45.7 against 49.3 ms, 22.7
  against 22.0 ms). It is not a measurement.

## e2e evidence

`apps/desktop/e2e/61-tp-items.spec.ts`:

- **Mock:** the hook answers and switches; the mock round (no fpanim.json) plays no item frame.
- **Real** (`R6_REAL=1`, Outback R02 = `Match-2026-11-26_20-04-49-3440-R02.rec`): follow3p sequences, a
  front-right shot per frame, contact sheets, the pitch samples and the A/B. Players: 5 Ash (drone phone
  45.5–46.4 s, claymore 71.6–74.1 s), 8 Blitz (phone 87.0–87.8 s), 3 Ela (Grzmot throw 4.3–5.1 s), 4 Mute
  (jammer 4.0–6.1 s), 7 Gridlock (Trax throw 88.5–89.3 s), 0 Tubarão (nitro cell 126.2–126.9 s). This
  round has no shield in use and no melee by these players. Shields and the knife are not drawn anyway
  (see above).

All three real runs passed, 2 of 2 tests each. Each ran on a copy of the seed cache
(`%TEMP%\r6-e2e\61\assets`); the fpanim files were rebuilt in that copy only. Screenshots are under
`%TEMP%\r6-e2e\61\` and are not committed (they carry player names). Each run folder has `log.txt` with
the per-frame plays, fade, hand gap and socket.

- **Run 1** (`run1\`, 4.6 min), default sequences, follow3p only:
  - The phone holds play: Ash 45.5–45.95 s, Blitz 87.0–87.6 s, each fading before the switch away
    (46.02 and 87.77 s).
  - Claymore: equip → hold → crouched deploy; the socket reaches the floor (z 0.01 m) at 73.35 s.
  - Ela's throw, Mute's jammer equip and deploy, Gridlock's Trax low throw (arms only).
  - This run showed the claymore hidden mid-deploy under an absolute hand-gap rule, so the rule became
    relative to the hold and applies only to throws.
- **Run 2** (`run2\`, 3.6 min), adds the front-right camera:
  - `front-p5-71.85-73.85.png`: Ash holds the claymore in both hands at the chest (`front-p5-t72.35.png`),
    then crouches and lays it on the floor. It is drawn through the deploy.
  - `front-p4-4.30-6.10.png`: Mute's jammer equip and crouched deploy, seen through walls.
  - `front-p0-t126.50.png`: Tubarão holds the nitro cell at the chest. It vanished at the release with no
    throw (fixed in run 3).
  - `front-p5-45.50-45.95.png`, `front-p8-87.00-87.60.png`: the phone hold, empty-handed.
  - A/B: `ab-p5-t72.40-*.png`, `ab-p3-t4.60-*.png`, `ab-p0-t126.50-*.png`.
- **Run 3** (`run3\`, 2.7 min), after the throw fallback, 0.05 s steps:
  - `front-p0-126.30-126.90.png`: Tubarão's overhand nitro throw (machine ThrowHigh). Wind-up from
    126.35 s, model drawn to 126.45 s, release at 126.67 s. The thrown cell is then drawn by the gadget
    layer.
  - `front-p3-4.40-4.90.png`: Ela's Grzmot throw. The model shows only at 4.45 s: her clip's hand leaves
    the socket by 0.1 s into the throw.
- **Mock parts of 26, 45, 49, 51, 54 and 58:** 3 passed, 5 skipped (real-only), on the same build
  (`others.log`).

## Contract changes (additive)

`packages/shared/src/contracts/animation.ts`:

- `TpItemRole`: `aim | aimCrouch | equip | throw | throwLow | deploy | deployCrouch | deployProne | hold |
holdProne`.
- `FpItemAnims.clips3p?: Partial<Record<TpItemRole, number>>` (fpanim version 4).

## Integration needs

- None for the merge. Unit 61 edits no file outside its ownership. `viewmodel.ts` (unit 60) is untouched.
- The asset stamp changes (`ch7.fp3` → `ch7.fp4`). The first run after the merge rebuilds each cached
  character's fpanim files (about 0.5 s per hero), not the characters.

## Known gaps

- **Gun aim and lean stay procedural** (judgement). The data is there: per-weapon 3P pitch sweeps fit
  2.25°/tick to 1.2°, and lean is a lean-right sweep (`Master_PitchSweep_LeanRight` `0x235418A05B`) that
  the game mirrors (`Leaning_Mirrored`). But the sweeps are the hip "Ready" pose. Swapping the procedural
  hold for them would drop the 3P ADS, and the mirrored lean needs a bone mirror map that is not decoded.
  Held items use their sweeps; while an item is held, the procedural lean is not applied.
- **Drone phone model** (not in the data). The phone's attach bone `b_45C1DF21` is in no skeleton. The
  3P and FP arms play the phone clips empty-handed.
- **Knife** (not in the data). Model found, attach bone not. Not drawn in either view.
- **Shields** (not in the data). There is no FP set for Blitz's shield, and no attach record was found
  for 3P. Not drawn.
- **Drone throw in 3P** (not in the data). No 3P drone throw clip was found (the "Drone" states are the
  use loop). During the 0.25 s drone throw window the rig stays procedural.
- **Prone gadget hold** (not in the data). There is no prone GadgetAim sweep. Prone players holding a
  gadget keep the procedural pose without a model, except during a prone deploy.
- **3P throw release** (judgement). The 3P throws carry no release key, so the FP `THROW_LEAD` 0.35 s is
  used.
- **The item during a throw's swing** (judgement). Once the clip's right hand leaves the socket (0.12 m
  past its hold distance), the model is hidden until the release. The hand bone `b_2E1DC9B9` follows the
  hand, but nothing ties the item to it (see the findings). Ela's Grzmot therefore shows only for the
  first 0.05 s of her throw.
- **Throwables' 3P equip** (not decoded). No throwable set has a 3P equip, and the machine also has an
  Equip_And_Cook state. Which equip a throwable plays is not known, so its hold fades in over 0.2 s.
- **After a nitro throw** (not in the data). The player holds the detonator until the next switch. The
  3P detonator model and its attach were not found, so the arms keep the empty gadget hold.
- **Gadget sweep mapping** (judgement). The GadgetAim sweeps use the weapon sweep's 2.25°/tick. They hold
  no level reference to check it against.
- **The claymore's 3.7 s 3P clip** `0x909E05532` (hands rigid on the socket) is referenced by no graph
  record. It is not used; the GadgetAim sweep is the hold.
- **Gridlock's Trax** is not drawn in 3P either (`HELD_MAX`: its rest pose is the deployed 1.2 × 1.4 m
  mat). Its arms play the throw.
