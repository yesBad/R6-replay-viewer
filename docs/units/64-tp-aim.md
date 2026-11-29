# Unit 64: third-person aim, ADS and lean (`tp-aim`)

Unit 64 makes third-person characters aim, aim down sights and lean the way the game's Match Replay shows
them, using the game's own 3P clips instead of unit 26's procedural aim. Before this unit, the 3P gun hold,
aim pitch, ADS and lean were procedural (`dressPose`), and unit 61 used the game's sweeps for held items
only. The brief had four items:

1. **3P aim from the weapon sweeps, with the game's ADS**, driven by the replay's ADS / zoom state and
   view pitch, exact on seek.
2. **Lean from the lean sweep**, mirrored for the left lean through the game's bone mirror map, verified
   bone by bone, driven by the replay's lean value.
3. **Lowered and sprint holds from the game's clips**, with the weapon's pitch against the view pitch per
   stance and gait.
4. **If the data allows:** the prone gadget hold, the item through a throw's swing, the 3P drone throw, and
   the throwables' 3P equip (`Equip_And_Cook`).

Items 1–3 are built. For item 4, the data was checked but nothing was built; the gaps section says what is
in the data for each. What the data says and what is a judgement call is marked throughout.

## What was built

### Forge: the 3P weapon clips and the mirror table (`packages/forge/src/animation/fp.ts`, `character/fpanim.ts`)

- **`TP_WEAPON_CLIPS`.** These are the 3P aim placeholders of the guns, with their roles:
  - `ready` `0x224C47D2FF`: the master pitch sweep.
  - `leanRight` `0x235418A05B`: the right-lean pitch sweep.
  - `readyProne` `0x279FB8CDE8`: the prone pitch sweep.
  - `adsOffset` `0x60946D67BC`: the Match Replay ADS offset.

  `tpWeaponRoles(pairs)` takes the weapon set's substitute for each placeholder, or the placeholder when the
  set has none. The game plays the placeholder in that case (unit 61's finding for the throws). Of the 1011
  animation sets, 180 substitute the master sweep, 10 the lean sweep, 8 the prone sweep and none the ADS
  offset. For example, the MPX set has its own master sweep `0x23541BAE2A`.
- **`parseMirrorTable` / `MIRROR_SKELETON`.** These read the game's bone mirror table from skeleton record
  `0x63E98316` (see the findings).
- **fpanim.json version 5.** Each weapon gets `weapons[].clips3p` (role → clip index), and the asset gets
  `mirror` (`{ skeleton, pairs: [hash, mirror hash, mode][] }`). The 3P clips are packed into `fpanim.bin`
  with the FP ones and shared between a hero's weapons. On Thermite (`423855857`) that is 5 clips and
  143,488 bytes of 3,361,324.
  - `FP_ANIM_VERSION` goes from 4 to 5, so the asset stamp is now `ch7.fp5`.
  - A cached character rebuilds only its fpanim files. `readFpAnims` rejects other versions, and the
    rebuild takes about 0.5 s per hero.
  - The renderer still reads version 4 files. They have no `clips3p`, so those heroes keep the procedural
    aim.

### Renderer: the 3P aim layer (`features/characters/tpAim.ts`, `animLoco.ts`, `anim.ts`, `fpanim.ts`, `rig.ts`, `index.ts`)

- **Who gets the layer.** It applies to tier-2 players who are alive, not DBNO and not in a down state.
  They must hold a rifle or pistol (not a unit 61 item), not be in an action clip (melee, death, revive),
  and have a hero with `clips3p` loaded. For those players `RigInput.clipAim` is set:
  - The clip locomotion (`locoPose` → `dressPose`) skips the procedural aim, lean and arm IK. It keeps
    only the leg IK.
  - The gun goes to the locomotion clips' own 3P socket (`locoSocket`: the blended socket locals on the
    blended Spine2, sign-aligned).
  - `applyFlinch` is the flinch-only term of `dressPose`'s chain rotation (the same push and turn, with no
    aim or lean), for the layer to apply on top.
- **`tpAimLayer`: aim.** The master sweep is sampled at the replay's view pitch with the machine's mapping:
  80 ticks, 2.25°/tick about tick 40 (unit 61's `sweepTime`). The clip's upper body (Spine and above, both
  arms) is re-rooted at the posed Spine and turned by the aim yaw (clamped to ±1.3 rad, ±0.8 prone), like
  the melee and item layers. The legs stay on the locomotion. The gun sits on the clip's 3P socket
  `b_02325860` (Spine2 · `b_C4C3F53F` (identity) · socket local).
- **Prone.** The prone sweep `0x279FB8CDE8` is blended in by `smoothstep(0.3, 0.7, prone)`, with the same
  pitch mapping.
- **Lean.** The right-lean sweep is blended over the master sweep by |lean|. For a left lean, the blended
  sample is mirrored through the game's mirror table (`mirrorPairs`, `mirrorSample`), weighted by |lean|:
  - Left and right bones swap.
  - Every delta reflects across the body's x = 0 plane: q → (x, −y, −z, w), p → (−x, y, z).
  - The socket mirrors the same way, so the gun goes to the left shoulder, as in the game's
    "Leaning_Mirrored" state.
  - The lean value comes from `leanAt`. It reads the replay's view lean (0 none, 1 left, 2 right) with the
    camera's own lean keys (`leanKeys` + `buildEaseKeys` / `evalEaseKeys`; classic mode, 0.18 s ease, 0.12 s
    minimum hold). The 3P body therefore leans exactly when the first-person camera does, and is exact on
    seek.
  - The FP HUD (`FirstPersonHud`, `hud/model.ts`) shows the same replay value as a step: left arrow for 1,
    right arrow for 2, with no easing.
- **ADS.** The Match Replay machine's offset clip `0x60946D67BC` is sampled at `ads × duration` (unit 54's
  seek-exact `adsAt` ramp from the replay's zoom). Its socket movement from tick 0 is applied in the posed
  Spine2 frame, and both hands follow the socket by two-bone IK, keeping their orientation and elbow side.
  At full ADS the shift is 48 mm.
- **Sprint and the lowered hold.** The layer's weight is `aim = (1 − sprint share) · (1 − lower)`:
  - The sprint share is the weight of the sprint cycles in the locomotion blend (`sprintShare`).
  - `lower` is unit 54's switch bump and device use.
  - As the weight falls, the upper body and the gun go back to the locomotion clips' own pose and socket.
    The game's sprint cycles carry the gun 20–34° low (see the findings).
- **Flinch.** Melee-hit flinch is applied on top of the layer, and the gun rides on Spine2.
- **Switches and diagnostics.**
  - `tpAimFlags.on` is the A/B switch. Off means the procedural `dressPose` for everyone, as before this
    unit.
  - Test hook `characters.tpAim(on?)` returns and resets these counters:
    - frames, ms, leaning, mirrored, prone, ADS and carry frames;
    - weapon-pitch samples against the view pitch, per category (stand, crouch, prone, sprint, lowered);
    - the last frame per player: category, pitch, weapon pitch, lean, mirrored share, ADS, ADS shift, aim
      weight, position and yaw.

## Findings

### The 3P aim machine

Machine `0x404D72D69C`'s "Master_PitchSweep" tree (under graph root `0xBD168A52D`) contains:

- the master sweep `0x224C47D2FF` in four nodes (two 0 / 1 blends on `0x12E2CE59`);
- the right-lean sweep `0x235418A05B` in two nodes;
- the one-hand sweep `0x23541B7C6B` and the handgrips `0x224C47CAAE` ×2.

`PawnLean_Lean_Angle` is tested against 0. The left side runs the same tree through "Leaning_Mirrored",
damped by `PawnWeapon_MirrorDampTime` (999999 / 0.8).

The prone tree "Master_PitchSweep_prone" plays `0x279FB8CDF6` / `EF` / `E8` / `E1`. Its remaps are
[−90, 90] → [0, 1] and [−45, 45] → [0.35, 0.65]. `E8` lies like the prone idle `0x962D3E58`: Hips 0.50 m
behind the root, head in front.

The sweeps are the hip "Ready" hold. There is no ADS pose set in the 3P aim machine. The reload machine
`0x3465065302`'s ADS transition `0xBDBCBDA6` moves the socket at most 3.3 cm and back, so it is a
transition, not a hold.

### ADS in Match Replay: the theater offset

The Match Replay (theater) machine `0x5EB9FAC77A` has a state "ADS_adjustement_and_tilt" /
"Theater_ADS_Offset" that plays `0x60946D67BC` (40 ticks, 0.333 s). Over the clip, the 3P socket moves
(+20, −44, −1) mm in the Spine2 frame, 48 mm in total, with no rotation. Nothing else moves except the
right index finger. The machine's variables are the hand-to-gun IK weights, so the game moves the gun and
the hands follow by IK. That is what the layer does.

**Judgement:** the machine holds no ADS variable. The clip is sampled at the replay's ADS ramp
(`ads × 0.333 s`).

The same machine also has "Theater_MasterPitchSweep_Pistol" (`0x5EB9FA58EA`), which is not used (see the
gaps).

### Aim and ADS pitch error

The barrel pitch of the posed weapon is compared with the replay's view pitch.

At the moments (aim weight 1), weapon − view pitch is within ±0.5°:

| Moment          | Stance | View   | Weapon | Error | ADS shift |
| --------------- | ------ | ------ | ------ | ----- | --------- |
| ads p0          | stand  | −9.4°  | −8.9°  | +0.5° | 48 mm     |
| ads p2 (pistol) | stand  | 6.4°   | 6.3°   | −0.1° | 48 mm     |
| crouch p0       | crouch | −10.7° | −10.2° | +0.5° | 0         |
| crouch p1       | crouch | −12.4° | −12.5° | −0.1° | 0         |
| prone p0        | prone  | −2.9°  | −2.8°  | +0.1° | 0         |
| prone p2        | prone  | −6.6°  | −6.3°  | +0.3° | 0         |
| stand p0        | stand  | 1.8°   | 1.6°   | −0.2° | 0         |
| stand p1        | stand  | −5.0°  | −4.8°  | +0.2° | 0         |
| leanRight p0    | crouch | −5.8°  | −6.0°  | −0.2° | 0         |

The ADS offset has no rotation, so the ADS pitch error is the sweep's own error. The sweep itself is
within 1.2° of linear (unit 61's table).

Over the whole round the run recorded these samples (Outback R02, real round, the layer on; categories from
`tpAimCategory`: lowered > prone > sprint > crouch / stand):

| Category | Samples | View pitch range | Weapon − view: mean | Mean abs | Max    | By 10° view-pitch bin: mean (samples)                                                               |
| -------- | ------- | ---------------- | ------------------- | -------- | ------ | --------------------------------------------------------------------------------------------------- |
| stand    | 4265    | −43.8…14.3°      | −0.22°              | 0.87°    | 9.87°  | −40: −0.6 (168), −30: 6.6 (106), −20: 1.4 (313), −10: 0.1 (467), 0: −0.6 (2972), 10: −0.5 (239)     |
| crouch   | 2611    | −32.5…−2.2°      | −0.81°              | 0.89°    | 3.11°  | −30: −1.4 (1472), −20: −0.4 (34), −10: −0.1 (476), 0: 0.0 (629)                                     |
| prone    | 552     | −34.6…−2.9°      | 0.23°               | 0.24°    | 0.46°  | −30: 0.2 (251), −20: 0.5 (120), −10: 0.3 (59), 0: 0.1 (122)                                         |
| sprint   | 3742    | −38.8…13.7°      | −14.49°             | 16.79°   | 33.88° | −40: 12.2 (177), −30: 6.6 (242), −20: −2.4 (304), −10: −17.6 (872), 0: −19.6 (2088), 10: −16.2 (59) |
| lowered  | 1000    | −51.1…1.4°       | 4.82°               | 5.27°    | 49.69° | −50: 38.2 (72), −40: 14.3 (65), −20: 20.6 (61), 0: −0.1 (802)                                       |

How to read the table:

- **Stand and crouch** frames include the fades in and out of sprint and switches (aim weight 0.25–1). In
  those frames the hold is part locomotion carry. The stand −30° bin (+6.6°) is such frames.
- **Sprint** is the game's own sprint carry, not an error. The sprint locomotion clip `0x2D32C41EC6` keys
  its socket at −20.7…−34.4° pitch and −6.6…−37.4° yaw, so the gun points about 20° below a level view.
- **Lowered** (switch bump, device use) is the locomotion clips' own carry. Walk `0xBFCB16A1`, run
  `0xD8A733405`, crouch idle `0x29C0FCB672` and crouch walk `0x29C0FCB679` all hold the socket at ≈0°
  pitch. The gun is level, so the error grows with how far the view looks down.

### The mirror map and how it was verified

- **Where it is.** The pawn animation record `0x5C7752AD` (kind `0x3ADFCF6C`, next to graph root
  `0xBD168A52D`) names skeleton record `0x63E98316` right before the 3P animation skeleton `0x5BAB9657`.
  Record `0x63E98316` (9078 bytes) holds 36 objects of type `0x0C8755FC`: `<type> <bone hash>
  <mirror bone hash> <u32 mode>`.
- **What it says.**
  - 9 entries map a bone to itself:
    - mode 1: Root, `b_A9CEFD4A`, `b_22E53C03`;
    - mode 2: Hips;
    - mode 4: Spine, Spine1, Spine2, Neck, Head.
  - 27 entries are Left / Right pairs, all mode 4: UpLeg, Leg, Foot, ToeBase, Shoulder, Arm, ForeArm,
    Hand, 15 finger bones and 4 InHand bones.
  - **Check 1, names.** All 27 pairs follow the Left ↔ Right name rule, with 0 mismatches.
- **Check 2, bind symmetry.** On the 3P skeleton `0x5BAB946D` (104 bones), the largest position asymmetry
  of a tabled pair in the bind pose is 0.02 mm. Each pair's frame correction, (M R_partner M)ᵀ R_bone with
  M = diag(−1, 1, 1), is 180.0° for every pair. A mirror of the bind-relative deltas (posed · bind⁻¹) is
  therefore exact with no per-bone correction: swap the pair and reflect. That is what `mirrorSample` does.
- **Check 3, the game's own authored pair.** The 3P machine's "Stealth" state has an authored right lean
  `0x2FAEC84F55` and left lean `0x2FAEC84F4E`. Mirroring the right clip through the table and comparing it
  with the left clip bone by bone (model space):

  | Frame                 | Body bones (Hips, Spine–Head, both legs) | Worst                                      |
  | --------------------- | ---------------------------------------- | ------------------------------------------ |
  | tick 40 (level)       | 14 bones, mean 0.0 mm / 0.04°            | Head 0.1 mm, 0.19°                         |
  | tick 1 / 20 / 60 / 79 | mean 61 / 25 / 54 / 144 mm               | the pitch extremes are authored separately |

  The right-side arm also matches at tick 40 (RightShoulder 0.0 mm / 0.0°, RightArm 0.0 mm / 4.8°). The
  other arm does not (LeftArm 108 mm, LeftHand 204 mm), because the authored stealth left lean keeps the
  gun in the right hand.

  So at the frame where the game's animators made the two leans mirror images, the table and the
  reflection convention reproduce the left lean to 0.1 mm. The other authored left / right pairs checked
  are not mirror images of each other (mean 85–314 mm over the 23 tabled body and arm bones): `0x2FAEC84F71` / `6A`, `0x5B4CA6178A` /
  `83`, `0x674E200B88` / `0x672A5A8721`, `0x6A407FAC8A` / `91`.
- **The modes are not used** (judgement). The layer re-roots only Spine and above plus the arms. Root,
  `b_A9CEFD4A` and `b_22E53C03` (mode 1) are not in it. Hips (mode 2) stays on the locomotion.
- **Unit tests** (`tpAim.test.ts`): a right lean and a left lean of a synthetic sweep reflect about the
  spine, the forearm bend mirrors, and `mirrorSample` applied twice gives the identity.

### Lean in the replay

The replay's view track holds `lean` 0 (none), 1 (left) or 2 (right) per sample. The layer uses the
first-person camera's lean easing, so the 3P lean and the FP camera lean move together.

On Outback R02, the run recorded 1118 mirrored (left-lean) frames out of 14,654 layered frames. The lean
counter of the hook was fixed after the run, so the right-lean frames were not counted.

The left-lean moments of both players in the run coincide with a real weapon switch:

- p0 switches from slot 2 to slot 3 at 57.06 s, during a lean starting at 57.03 s;
- p1 switches from slot 3 to slot 2 at 39.73 s, during a lean starting at 39.56 s.

The contact sheets therefore also show the lowered pulse.

### Cost

Measured by playing 6 s of the round four times, with the layer on, off, on and off in turn:

| Pass | Locomotion calls | Loco ms | Layer frames | Layer ms | Per character frame | Per 10 characters |
| ---- | ---------------- | ------- | ------------ | -------- | ------------------- | ----------------- |
| on   | 702              | 28.8    | 500          | 25.1     | 76.8 µs             | 0.768 ms          |
| off  | 776              | 38.7    | 0            | 0        | 49.9 µs             | 0.499 ms          |
| on   | 776              | 30.5    | 550          | 27.9     | 75.3 µs             | 0.753 ms          |
| off  | 756              | 35.5    | 0            | 0        | 47.0 µs             | 0.470 ms          |

- The layer costs about 50 µs per frame (25.1 / 500, 27.9 / 550).
- The locomotion gets cheaper with the layer on, 41 / 39 µs against 50 / 47 µs, because `clipAim` skips the
  procedural aim and arm IK.
- Net: **+27–28 µs per character frame, +0.27–0.28 ms per 10 characters** on top of unit 49's clip layer.
- At the real maps' 16–27 fps (37–62 ms frames), that is under 1 % of a frame for 10 characters.
- The machine was loaded by other units, so the absolute numbers swing (±40 %).
- **Draw calls and triangles do not change** (on / off):

  | Moment       | Draws       | Triangles             |
  | ------------ | ----------- | --------------------- |
  | leanLeft p0  | 3103 / 3103 | 6,968,387 / 6,968,387 |
  | leanLeft p1  | 3131 / 3131 | 6,664,257 / 6,664,257 |
  | leanRight p0 | 2575 / 2575 | 6,012,198 / 6,012,198 |

## e2e evidence

`apps/desktop/e2e/64-tp-aim.spec.ts`:

- **Mock:** the hook answers and switches, the mock round (no fpanim) plays no 3P aim clip, and there are
  no console errors. It passes (5.2–7.0 s).
- **Real data:** `R6_REAL=1`, Outback R02, the asset cache copy `%TEMP%\r6-e2e\64\assets`. It passed in
  4.3 min.

Screenshots are in `%TEMP%\r6-e2e\64\shots-run1\` (not committed; they carry the HUD's player names):

- **Follow-camera A/B**, `f3p-<kind>-p<i>-t<t>-on.png` / `-off.png`, for leanLeft, leanRight, ads, crouch,
  prone, sprint and stand. Two players each, for example:
  - `f3p-leanLeft-p0-t57.48-on.png`: the upper body leans further left than with the procedural lean;
  - `f3p-ads-p2-t51.45-on.png`;
  - `f3p-prone-p0-t64.44-on.png`: prone, the gun forward on the prone sweep.
- **Front shots** (layer on), `front-<kind>-p<i>-t<t>-on.png`:
  - `front-ads-p2-t51.45-on.png`: Maestro's revolver held up at the face at full ADS;
  - `front-crouch-p1-t11.53-on.png`: crouched pistol hold;
  - `front-leanRight-p0-t62.75-on.png`: crouched right lean over a table.
- **Left-lean sequences**, 0.05 s steps: `seq-leanLeft-p0-t56.88…57.48.png` and
  `seq-leanLeft-p1-t39.41…40.01.png`, also as contact sheets `sheet-leanLeft-p0-57.03.png` and
  `sheet-leanLeft-p1-39.56.png`.
  - `seq-leanLeft-p1-t40.01.png`: Noor leaning left at ADS 0.79, the rifle on the left shoulder (mirrored).
  - Log `%TEMP%\r6-e2e\64\shots-run1\log.txt` holds the per-moment numbers, the pitch table, the draw /
    triangle A/B and the cost passes.

Regression runs (`--retries=0`):

- **Mock parts:** 26 (2 tests), 45 (mock), 61 (mock) and 64 (mock) pass. The run was 5 passed and 7 real
  parts skipped, in 40 s.
- **Real-data parts** on the same round and cache, layer on: all pass.
  - 49: 3.3 min. The clip layer measured 0.516 ms per 10 characters.
  - 51: 5.1 min.
  - 54: 8.9 min.
  - 58: 5.0 min.
  - 61: mock and real, 4.1 min.

  Outputs are in `%TEMP%\r6-e2e\64\reg\`.
- **Not rerun:** the real part of 45. It moves the animation library in and out of its cache, and it
  covers the melee swing. The layer does not run while a melee clip plays.

Gates: `bun run typecheck`, `bun run lint` (the 3 known warnings in `data/index.ts` / `Viewport3D.tsx`),
`R6_WORKER=1 bun run test` (1776 passed, 157 skipped) and `bun run check-owned 64 --base phase4-aim`.

## Contract changes (additive)

`packages/shared/src/contracts/animation.ts`:

- `TpWeaponRole = 'ready' | 'leanRight' | 'readyProne' | 'adsOffset'`.
- `FpWeaponAnims.clips3p?: Partial<Record<TpWeaponRole, number>>`: the 3P clips, as indices into
  `FpAnimAsset.clips`.
- `AnimMirrorTable { skeleton: U64; pairs: [number, number, number][] }` and `FpAnimAsset.mirror?`: the
  bone mirror table.

The cache format version changes: `FP_ANIM_VERSION` goes from 4 to 5, so the stamp `ch7.fp4` becomes
`ch7.fp5`. Only the fpanim files rebuild.

## Integration needs

- None for the merge. Unit 64 edits no file outside its ownership. It does not touch `features/fx/**`, the
  engine light pool, `packages/forge/src/operator/**` or `packages/forge/src/extract/**`.
- The first run after the merge rebuilds each cached character's fpanim files (about 0.5 s per hero), not
  the characters.
- `camera/curves.ts` and `camera/sampler.ts` are imported read-only (`buildEaseKeys`, `evalEaseKeys`,
  `leanKeys`). If unit 64 merges after a change to the camera's lean easing, the 3P lean follows it.

## Known gaps

- **3P weapon switch clips** (in the data, not built). Machine `0x3465065304` has the 3P Holster / Draw
  states:
  - Holster `0xBDBCB0FA`, pistol `0xBDBCB102`, Draw `0xBDBCB106`;
  - "_M" variants `0x3EE830ED7B` / `89` / `82` / `90`;
  - `AutoDraw`, `Draw_LauncherFromBack`.

  They are not played. During unit 54's switch bump the gun fades to the locomotion clips' carry, which
  is level (judgement). The "_M" clips are not mirrors of the plain ones (mean 237–408 mm over the tabled bones by the same
  check).
- **Lowered hold = level carry** (judgement). Walk, run and the crouch cycles keep the 3P socket at ≈0°
  pitch, so a "lowered" gun points level, not down. The game's lowered pose during a switch is the Holster
  / Draw clips above.
- **Prone lean** (not in the data). The prone tree has no lean sweep, so the lean weight is faded out by
  the prone weight.
- **Prone yaw.** The prone tree plays four clips (`F6` / `EF` / `E8` / `E1`) with a [−45°, 45°] →
  [0.35, 0.65] remap. Only `E8` is used, turned by the aim yaw clamped to ±0.8 rad (judgement). How the
  other three blend is not decoded.
- **The pitch mapping for prone** (judgement). It uses the standing 2.25°/tick. The prone error stays within
  0.46° on this round (−35…−3° view pitch).
- **ADS time** (judgement). The theater offset is sampled at `ads × duration`, because the machine holds no
  ADS variable.
- **Mirror weight = lean weight** (judgement). While the lean eases in (0.18 s), the hold is a blend of the
  unmirrored and mirrored pose, so the hands pass through each other's side. The game damps the switch by
  `PawnWeapon_MirrorDampTime`, which is not decoded.
- **Reload while mirrored** (judgement). Unit 54's reload layer places the gun from the procedural
  right-hand hold. During a left lean the reload therefore plays with the gun on the right.
- **Pistols** use the weapon set's master sweep like rifles. The theater machine's
  "Theater_MasterPitchSweep_Pistol" `0x5EB9FA58EA` and the one-hand sweep `0x23541B7C6B` are not used.
  Which pistols take them is not decoded.
- **Shotguns, LMGs, shields, launchers** keep the procedural hold. The layer runs only for weapon kinds
  rifle and pistol (unit 26's kinds).
- **Item 4 of the brief**, checked against the data, nothing built:
  - **Prone gadget hold.** The only named prone gadget state in the prone tree is "MPS_prone_EGScanner"
    (`0x656E5999EC` / `0x656E58BBB8`), for one gadget. There is no general prone GadgetAim sweep (unit 61).
    Not in the data for other gadgets.
  - **The item through a throw's swing.** Unchanged from unit 61. No record ties the item to the hand bone
    `b_2E1DC9B9`. Not in the data.
  - **3P drone throw.** No 3P drone throw clip was found; the "Drone" states of `0x2BA06426E5` are the use
    loop. Not in the data.
  - **Throwables' 3P equip.** Machine `0x2BA06426E5` has `Nav_FragGrenade_Cook` and `Equip_And_Cook`
    states. Which equip state a throwable takes, and when, is not decoded, so unit 61's 0.2 s fade stays.
    In the data, not decoded.
- **The real part of spec 45** was not rerun (see the e2e section).
