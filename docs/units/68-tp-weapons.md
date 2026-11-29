# Unit 68: third-person weapons — holster, draw, shields, the mirror (`tp-weapons`)

Unit 68 closes the gaps unit 64 left in the third-person gun, from the game's own clips and machines. The
brief had six items:

1. Play the Holster / Draw clips (machine `0x3465065304`) on the replay's weapon switches, exact on seek.
2. Give each weapon kind its sweeps and holds (shotguns, LMGs, shields, launchers); find how the game picks
   a kind's set.
3. Use the pistol sweeps (theater `0x5EB9FA58EA`, one-hand `0x23541B7C6B`) where the data says.
4. Blend the four prone yaw clips (`0x279FB8CDF6` / `EF` / `E8` / `E1`) as the tree does.
5. Decode `PawnWeapon_MirrorDampTime`.
6. Mirror the reload during a left lean.

Every item below is marked **data** (read from the game's files or the replay), **judgement** (a choice
the data does not make) or **not in the data**.

| Item              | Result                                                                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 Holster / draw  | Built. Clips, states and set substitutions from the data; the holster span from the replay's own empty-hand span (corpus median until the parser exposes it per switch: integration need); the draw rate is a judgement. |
| 2 Weapon kinds    | Data: no kind branch exists; each weapon's set replaces the sweeps. Shotguns and LMGs already played their set's sweep. Shields built (one-handed sweep). Launchers: not built (not weapon items).                       |
| 3 Pistol sweeps   | One-hand sweep built for shields (data). Theater pistol sweep not used: only the cinematic theater machine plays it (data).                                                                                              |
| 4 Prone           | Data: the four are not yaw clips but two pairs of pitch sweeps (belly, back), each played plain and mirrored. The pair selector is not decoded; `E8` stays.                                                              |
| 5 Mirror damp     | Data: default 0.15 s. Built as a seek-exact damped mirror weight; the first-order law is a judgement.                                                                                                                    |
| 6 Mirrored reload | Built: the reload clip mirrors by the damped weight and the gun rides the left hand.                                                                                                                                     |

## What was built

### Forge (`packages/forge/src/animation/fp.ts`, `character/fpanim.ts`)

- **`TP_WEAPON_CLIPS`** gains five 3P roles (placeholder → the weapon set's substitute, else the
  placeholder, as unit 64's `tpWeaponRoles`):
  - `holster` `0xBDBCB102` (state "Holster"), `holsterPistol` `0xBDBCB0FA` ("Holster_Pistol");
  - `draw` `0xBDBCB106` ("Draw", "Draw_Pistol", "Draw_Mac11"), `drawShield` `0x3DEE7F0680`
    ("Draw_Shield_Equipped");
  - `oneHand` `0x23541B7C6B`, the aim tree's one-handed sweep. **`TP_SET_ONLY`**: it is packed only where
    the set replaces it, because the placeholder turns the socket with both hands still (the game sets the
    hands by IK).
- **fpanim.json version 6** (`FP_ANIM_VERSION` 5 → 6, stamp `ch7.fp6`): the new roles in
  `weapons[].clips3p`. Only the fpanim files rebuild.

### Renderer (`features/characters/tpSwitch.ts`, `tpAim.ts`, `fpanim.ts`, `timeline.ts`, `index.ts`)

- **`tpSwitch.ts`: holster and draw on the switches.** `switchPhaseAt(switches, t, drawDur, shots)` is a
  pure function of the switch list, the shots and t (seek-exact):
  - **Holster** of the outgoing weapon over [start, switch] for weapon → weapon switches (slots 2 ↔ 3),
    the clip stretched over that span, as the machine's `PawnWeapon_Anim_Total_Time` binding does (data).
    `start` is the event's `holsterAt` when the parser gives it, else the switch time minus the corpus
    median of the replay's empty-hand span (`HOLSTER_SPAN`: 1.024 s to the primary, 0.706 s to the
    secondary; data, per-switch value an integration need). Slot 3 plays `holsterPistol`, slot 2 `holster`
    (judgement: the machine's selector is not decoded).
  - **Draw** of the new weapon from the switch, at the clip's own rate (judgement: the game's draw time is
    not in the replay), for any switch into slot 2 / 3 except the round's first item. It fades out over its
    last 0.2 s (judgement, the FP draw's fade), yields to the first shot after the switch (data: the gun is
    up) and to the replay's ADS (as unit 56's FP draw).
  - The holster's last frame blends into the draw over 0.1 s, the machine's transition time (data).
  - Upright only: prone switches keep unit 54's lowering (the prone holster `0xE5E9F280B` is not
    packed).
  - While a phase plays, the switch lowering (`switchLower`) is off for the aim layer.
- **`tpAim.ts`:**
  - **Switch layers** over the aim sweeps: the first layer by its weight, each next one over the last,
    re-rooted and turned by the aim yaw like the sweeps.
  - **Damped mirror** (`mirrorAt`, `mirrorSteps`, `evalMirror`): the left side's weight follows a target of
    1 while the camera-eased lean is below 0, with `τ = MIRROR_DAMP` = 0.15 s
    (`PawnWeapon_MirrorDampTime`'s default, data; first-order law, judgement). The crossings of 0 are
    solved from the ease keys (inverse smoothstep), so the weight is exact on seek. The mirror now applies
    to the whole hold (sweeps, prone, holster / draw), as the trees' mirrored twins do.
  - **Shield**: the one-handed sweep replaces the master sweep; no lean sweep and no mirror (data: the
    tree has one one-handed node, two of each other sweep).
  - Stats: `holster`, `draw`, `shield` frame counters, `last[p].sw` (switch time, clip, progress, weight)
    and `byWeapon` (view / weapon pitch per weapon name and stance).
- **`fpanim.ts` `reloadLayer(…, mirror?)`**: the reload clip's arms mirror by the aim layer's damped weight
  (pairs swap, deltas reflect, as the lean), and the gun follows the left hand's motion by the same share.
- **`index.ts`**: wires the phase, the mirror weight, the shield flag (a player with no slot-2 weapon
  track whose secondary's set replaces the one-handed sweep; judgement) and the mirrored reload; test hook
  `characters.tpWeapons({switch, mirrorDamp, shield, reloadMirror})` for A/B.
- **`timeline.ts`**: switches keep rec-parser's `slot`, `fromSlot`, `initial` (and `holsterAt` when
  present).

## Findings with numbers

Full tables and offsets: `docs/research/animation.md`, "Third-person holster, draw, shields and the mirror
damp (unit 68)".

### The holster / draw machine (data)

- `0x3465065304`: `PawnWeapon_EquipState == 1` enters "Holster"; transitions blend 0.1 s; every Holster /
  Draw play node binds `PawnWeapon_Anim_Total_Time`, so the clip runs over the game's switch time.
- Clips (all 0.833 s): `0xBDBCB102` is the rifle holster (the gun stays on the chest at pitch 0, the right
  hand goes to the hip, hand–socket 0.17 → 0.46 m); `0xBDBCB0FA` is the pistol holster (the gun swings to
  the right thigh, pitch 0 → −73°, z 1.16 → 0.64 m); `0xBDBCB106` draws from a low ready (pitch −39°, yaw
  21°) to level by 0.6 s; `0x3DEE7F0680` draws past the shield (pitch −72°, yaw −62° to level at 0.8 s).
- **Correction to unit 64's notes:** they had the two holster clips swapped (Holster `0xBDBCB0FA`, pistol
  `0xBDBCB102`). The state table reads Holster → `0xBDBCB102`, Holster_Pistol → `0xBDBCB0FA`, and the clips'
  motion agrees (the rifle does not go to the thigh).
- "Draw_M" / "Draw_Pistol_M" play authored clips (`0x3EE830ED90` / `0x3EE830ED82`), not mirrors.
- Sets: 21 replace the draw (11 with the thigh draw `0xBDBCB0FE`, among them Mute's SMG-11), 6 the rifle
  holster, 2 the pistol holster.

### The replay's switch timing (data)

Outback R02 and Chalet R02, 141 switches. The held slot `0xEB28D56F` sits at 0 before a weapon → weapon
switch; the event comes when the new slot appears.

| Switch              | Empty span (min / median / max) | n   | Note                                                            |
| ------------------- | ------------------------------- | --- | --------------------------------------------------------------- |
| primary → secondary | 0.687 / 0.706 / 1.018 s         | 12  | two clusters: 0.69–0.71 s (8), 0.99–1.02 s (4)                  |
| secondary → primary | 0.999 / 1.024 / 1.270 s         | 11  | 1.00–1.03 s (7), 1.15–1.27 s (4); 2 outliers                    |
| gadget → weapon     | 0.14–0.18 s                     | 44  | of 55; 5 at 1.08–1.12 s (launchers), 5 none, 1 outlier          |
| weapon → gadget     | none                            | 51  | of 58; 6 at 1.15–1.36 s (launchers and one gadget), 1 at 0.36 s |

- To the secondary, the clusters split by the weapon drawn: a machine pistol takes 0.985–1.018 s (SMG-11
  for Mute on Outback and Solis on Chalet, SMG-12 for Warden, Bearing 9 for Hibana; n 4), a handgun
  0.687–0.709 s (P12 ×2 for IQ, D-50 for Azami, Bailiff 410 for Noor, Tubarão's and Ela's secondaries;
  n 8). The game's machine also has a Holster_Mac11 state next to Holster_Pistol, so the time likely
  follows the weapon class, which the renderer does not know (not in RoundData or the fpanim sets).
- To the primary: 1.15–1.27 s for IQ's G8A1 (1.259, 1.270), Noor's Commando 9 (1.153) and Hibana's primary
  (1.159), 1.00–1.03 s for the other 7.
- The holster therefore uses the median per slot drawn (`HOLSTER_SPAN` 0.706 / 1.024 s) until the parser
  gives the span per switch (integration need).
- The first shot after a switch comes 0.42 s later at the earliest (Chalet R02 p8 at 63.671 s: shot
  +0.422 s, ADS +0.110 s), so the draw must yield to the replay's fire and ADS, as built.
- Launchers show in the spans too: Ash's slot 4 on Outback (2 → 4 1.167 s, 4 → 2 1.124 s) and Grim's slot 4
  on Chalet R02 (2 → 4 1.15–1.17 s, 4 → 2 1.08–1.11 s, 4 times each), against 0.14–0.18 s for other
  gadgets. They match the launcher set's back holster / draw, which is not built (known gaps).

### How the game picks a weapon kind's hold (data)

- The 3P aim machine `0x404D72D69C` has no weapon-kind branch for shotguns, LMGs or pistols: each weapon's
  animation set replaces the master sweep, and that was already played by unit 64. Mute's M590A1
  `0xBD168A311` → `0x23541BAFD5`, Ash's M1014 `0xBD168A2DB` → `0x23541BAFDC`, Thermite's pistol
  `0xBD168A2D7` → `0x23541BAE8C`; Tubarão's secondary set `0xBD168A2E1` replaces no 3P clip.
- Shields: the tree's one-handed node `0x23541B7C6B` sits next to the master sweep in "Master_PitchSweep"
  (one node; the master and lean sweeps have a plain and a mirrored node each). 16 sets replace it. Blitz's
  P12 set `0xBD168A2D5` replaces only it (→ `0x243CA791BE`, the right hand 74 mm from the socket over the
  sweep): before unit 68 Blitz's P12 played the two-handed master sweep.
- The theater pistol sweep `0x5EB9FA58EA` is referenced only by the theater machine `0x5EB9FAC77A`
  (cinematics); the in-game aim machine never plays it, so it is not used.
- Prone: the four "yaw" clips are two pairs of pitch sweeps, belly (`E8` / `E1`) and back (`F6` / `EF`), each
  played plain (flag 0) and mirrored (flag 1); both remaps in the block are on `PawnRotation_Aim_pitch`
  ([−90, 90] → [0, 1] and [−45, 45] → [0.35, 0.65]). Prone view-to-body yaw in 3 rounds: 92 % of 1321
  samples within ±7.5°, so there is no yaw to blend. `E8` stays.
- `PawnWeapon_MirrorDampTime`: declared default 0.15 s in `0x404D72D69C`'s variable table; in the
  parameter block it is followed by `f(999999)` and `f(0.8)` operands that are not decoded.

### The damped mirror against the lean weight (data + judgement)

Outback R02, Tubarão leaning left from 57.03 s (eased lean, the damped weight, unit 64's lean weight):

| t after the lean key | 0.05  | 0.10  | 0.15  | 0.20  | 0.25  | 0.30  | 0.40  | 0.50  | 0.60  |
| -------------------- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- |
| eased lean           | −0.19 | −0.58 | −0.93 | −1.00 | −1.00 | −1.00 | −1.00 | −1.00 | −1.00 |
| damped mirror (68)   | 0.28  | 0.49  | 0.63  | 0.74  | 0.81  | 0.86  | 0.93  | 0.96  | 0.98  |
| lean weight (64)     | 0.19  | 0.58  | 0.93  | 1.00  | 1.00  | 1.00  | 1.00  | 1.00  | 1.00  |

- The damped weight starts the moment the eased lean drops below 0 and follows with τ = 0.15 s: ahead of
  the lean at 0.05 s, behind it from 0.10 s (0.74 against 1.00 at 0.20 s), 98 % at 0.6 s. Leaving the
  lean it decays the same way; below `MIRROR_MIN` (0.001, judgement) the mirror is skipped.
- Seek-exact: the weight is a closed form of the lean keys (the 0-crossings by inverse smoothstep), so a seek
  gives the same value as playing (unit test "damped mirror (unit 68)").

## e2e evidence

`apps/desktop/e2e/68-tp-weapons.spec.ts`. Shots, sheets and logs stay under `%TEMP%\r6-e2e\68\` (they
carry the HUD's player names). Cache: the copied `%TEMP%\r6-e2e\68\assets` (fpanim version 6 rebuilt there).

- **Mock** (`tp weapons: hooks and switches on the mock round`): the `characters.tpWeapons` hook answers
  and toggles; no 3P clip of any kind plays without game data (0 frames, 0 holster / draw / shield, no
  per-weapon entry). Passed.
- **Regression** (mock parts of 26, 45, 61, 64 and 68; the real parts of 45, 49, 51, 54, 58, 61 and 64
  skip without `R6_REAL`): all passed. Spec 26's second test failed once on its 500 ms wall-clock wait
  after the 3P click (viewmodel still visible, the window was throttled) and passed on a rerun with the
  same build. Unit tests: 1826 passed.
- **Real, Outback R02** (`Match-2026-11-26_20-04-49-3440-R02.rec`): passed in 9.4 min,
  `outback3\log.txt`, no console error (`R6_TP68_SWITCHES=3 R6_TP68_FRAMES=3 R6_TP68_PLAYERS=0,4,5,8`).
  A first full run (`outback\`, 17.4 min, 6 switches) ran before the sprint fix below; its Ela 3 → 2
  switch at 52.59 s was prone (no clip, as built) and its Ela 4 → 3 had no aim frame.
- **Real, Chalet R02** (`Match-2026-11-25_21-44-36-22976-R02.rec`): passed in 12.7 min, `chaletlog.txt`,
  no console error (`R6_TP68_PLAYERS=8 R6_TP68_SWITCHES=2 R6_TP68_FRAMES=3
  R6_TP68_PARTS=switch,shield,reload,pitch`; Chalet extracted into the copied cache on the way). Rounds
  for the weapon kinds: shotguns and the shield on Outback R02 (Mute's M590A1, Ash's M1014, Blitz's P12),
  the LMG and a launcher on Chalet R02 (IQ's G8A1, Grim's slot-4 launcher). A third round with a shotgun,
  Villa R01 (Mute, Kaid's TCSG12), was only in the corpus probe, not run.

### Switch timing against the replay's events

Each switch is stepped from −1.20 s to +0.95 s in 0.05 s steps (`outback3\log.txt`). Every weapon →
weapon switch shows the same phase:

| Player (switch)          | holster from | draw until | weapon pitch at −0.35 s on / off | at +0.30 s on / off |
| ------------------------ | ------------ | ---------- | -------------------------------- | ------------------- |
| Tubarão 2 → 3 @ 4.786 s  | −0.70 s      | +0.80 s    | −0.0° / −0.1°                    | −34.4° / 1.9°       |
| Noor 2 → 3 @ 10.763 s    | −0.70 s      | +0.80 s    | −0.0° / −3.4°                    | −34.4° / −12.4°     |
| Maestro 2 → 3 @ 11.964 s | −0.70 s      | +0.80 s    | −0.0° / −5.6°                    | −34.4° / −28.4°     |

- The holster starts at the event minus 0.706 s (first step with the layer: −0.70 s, weight 0.01, 0.59 at
  −0.65 s), ends at u = 0.833 s on the event, and the draw runs to +0.80 s (weight 0.07, faded). Real
  per-switch spans for these three: 0.703 / 0.692 s and none for Maestro (no empty span in the stream).
- The rifle holster keeps the gun level on the chest (−0.0° at −0.35 s, against the aim's −5.6° for
  Maestro) and moves the right hand to the hip; the draw goes −19.5° → −39.4° (0.05 → 0.10 s, the 0.1 s
  blend out of the holster) → −14.9° (0.50 s) → +2.7° (0.60 s), the clip's low ready.
- Sprint fix (found in the first run): the clips sat under the aim weight, so a sprinting Maestro showed
  only the sprint carry (+0.30 s: −29.4° both ways). They now go on top by their own weight: −34.4° on,
  −28.4° off (`ab-p2-11.96-draw-on.png` / `-off.png`: the Bailiff rising one-handed from the hip against the
  two-handed carry).
- Sheets: `sheet-switch-p0-2to3-4.79.png` (the MPX aims, drops to the chest with the hand to the hip, the
  pistol rises; HUD ammo 31 → 16 on the switch), `sheet-switch-p1-2to3-10.76.png`,
  `sheet-switch-p2-2to3-11.96.png`; A/B pairs `ab-p{0,1,2}-*-{holster,draw}-{on,off}.png`.

- **Chalet R02, IQ (LMG).** G8A1 → P12 at 63.671 s (real span 0.707 s): holster from −0.70 s, the G8A1
  stays across the chest (weapon −0.0° at −0.35 s, off −0.8°), the draw yields to the replay's ADS from
  +0.05 s (weight 0.71 → 0.50 → 0.29 → 0.07 at +0.20 s) and the P12 fires at +0.42 s
  (`sheet-switch-p8-2to3-63.67.png`: HUD 51 → 16 on the switch, the muzzle flash at 15). Gadget → G8A1 at
  80.035 s: no holster (as built), the draw from the event to +0.80 s; +0.30 s: −34.4° on, −19.6° off
  (sprint carry).

### Shield

Blitz (Outback p8, P12, no slot-2 track), the first aimed standing frames 10 s apart:

- 48.00 s: view −3.0°, weapon −3.2° on (one-handed sweep) / −2.8° off; 64.00 s: −7.5°, −8.0° / −7.1°.
- `shield-p8-48.00-on.png`: the P12 in the right hand alone, the left forearm raised where the shield sits;
  `-off.png`: the two-handed master grip. The shield itself is not drawn (known gaps).

### Damped mirror and the mirrored reload

- Lean sequences (`sheet-lean-p0-57.03-damp.png` / `-lean.png`, `sheet-lean-p1-39.56-*`): the numbers in
  the findings table; both of this round's long left leans fall on a switch (the draw and the pistol
  holster play mirrored, −66…−73° weapon pitch for Noor's holster).
- 6 reloads with a held left lean on Outback, 11 on Chalet. Noor at 74.68 s (event 76.38 s):
  `reload-left-p1-74.68-mirrored.png` holds the Commando 9 in the left hand with the right at the
  magazine, matching the mirrored lean; `-plain.png` keeps the gun in the right hand across the mirrored
  body (3.8 % of the pixels differ). At 74.38 s (−2.00 s) the clip has just started: the mirrored shot
  shoulders the gun on the left, the plain one holds it in the right hand before the face (4.5 %).
  Gridlock at 76.42 s (event 78.42 s): the clip has not started and the two shots are identical (0 px).
  Chalet: Wamai at 86.18 s (`chalet
eload-left-p0-86.18-mirrored.png`: the gun on the left shoulder,
  the right hand at the pouch; plain: the gun in the right hand across the leaned body) and Warden; the
  four pairs differ in 2.5–3.4 % of the pixels.

### Gun pitch against view pitch, per weapon and stance

Weapon − view pitch over the aimed frames (no switch clip; stand / crouch / prone), followed players 0, 4,
5, 8 every 3 s plus every other character drawn near them. Counts are frames (3 per seek), so a still
moment counts 3 times.

| Weapon (operator)           | Kind               | Stance | Frames | View range   | Mean   | Mean abs | Max abs |
| --------------------------- | ------------------ | ------ | ------ | ------------ | ------ | -------- | ------- |
| M590A1 (Mute)               | shotgun            | crouch | 270    | −55.6…9.9°   | −0.19° | 0.25°    | 0.92°   |
| M590A1 (Mute)               | shotgun            | stand  | 51     | −27.3…−17.7° | 0.34°  | 0.34°    | 0.40°   |
| SMG-11 (Mute)               | machine pistol     | stand  | 201    | −9.3…−0.6°   | −0.20° | 0.42°    | 2.18°   |
| P12 (Blitz) + shield        | pistol, one-handed | stand  | 313    | −19.6…30.3°  | −0.41° | 0.43°    | 1.62°   |
| P12 (Blitz) + shield        | pistol, one-handed | crouch | 178    | −25.4…0.6°   | −1.24° | 1.24°    | 4.94°   |
| Bailiff 410 (Maestro)       | revolver           | crouch | 106    | −49.6…−6.3°  | 0.01°  | 0.16°    | 0.34°   |
| MPX (Tubarão)               | SMG                | stand  | 306    | −17.0…2.5°   | −0.83° | 1.02°    | 5.29°   |
| Commando 9 (Noor)           | rifle              | stand  | 676    | −18.3…2.2°   | −0.69° | 0.72°    | 4.82°   |
| R4-C (Ash)                  | rifle              | stand  | 463    | −3.3…8.6°    | −0.60° | 0.60°    | 7.06°   |
| Scorpion EVO 3 A1 (Ela)     | SMG                | crouch | 370    | −37.3…−2.0°  | −2.44° | 2.45°    | 3.96°   |
| G8A1 (IQ), Chalet           | LMG                | stand  | 57     | −6.5…6.1°    | −0.19° | 0.23°    | 1.96°   |
| 552 Commando (Grim), Chalet | rifle              | stand  | 72     | −12.4…4.1°   | −0.08° | 0.17°    | 2.18°   |
| SMG-12 (Warden), Chalet     | machine pistol     | stand  | 36     | −63.0…25.1°  | −1.35° | 1.57°    | 5.58°   |
| P90 (Solis), Chalet         | SMG                | stand  | 114    | −39.9…45.0°  | −1.20° | 1.27°    | 13.35°  |

- The shotgun and the shield's one-handed sweep track the view as well as the rifles (mean abs ≤ 0.43°
  standing), and so does the LMG (0.23°). The larger maxima (5–13°) and Ela's crouch bias (−2.4°) are not
  traced frame by frame. Ash's
  M1014 was not held on the sampled frames.

### Cost

Outback R02, followed player 0, playing 6 s from 40 s, unit 68 on / off interleaved
(`characters.tpAim` ms over aim frames, every drawn character):

| Pass | Aim frames | Holster / draw / shield / mirrored frames | µs per character frame | ms per 10 characters |
| ---- | ---------- | ----------------------------------------- | ---------------------- | -------------------- |
| on   | 447        | 9 / 22 / 35 / 33                          | 65.3                   | 0.653                |
| off  | 478        | 0 / 0 / 0 / 18                            | 51.7                   | 0.517                |
| on   | 476        | 9 / 28 / 37 / 36                          | 56.5                   | 0.565                |
| off  | 487        | 0 / 0 / 0 / 19                            | 53.0                   | 0.530                |

Mean 0.609 ms on against 0.524 ms off per 10 characters: unit 68 adds about 0.085 ms (+16 %): the
switch phase lookup on every frame, the switch layers' extra samples and the mirror on more frames (33–36
against 18–19; not profiled apart). The layer as a whole stays
under 0.7 ms per 10 characters (unit 64 measured 0.28 ms for its part on an idle machine; the machine
was shared here, so compare the on / off pairs, not the absolute values).

## Contract changes (additive)

`packages/shared/src/contracts/animation.ts`:

- `TpWeaponRole` gains the union members `'holster' | 'holsterPistol' | 'draw' | 'drawShield' |
  'oneHand'`. Nothing renamed or removed.

Cache format: `FP_ANIM_VERSION` 5 → 6 (stamp `ch7.fp5` → `ch7.fp6`). Only fpanim files rebuild (about
0.5 s per hero). The renderer reads version 5 files too; they have no switch or shield clips, so those
heroes keep unit 64's behaviour.

No other contract file changed. The switch's `holsterAt` is read from the event duck-typed (a local type in
`timeline.ts`), not declared in `contracts/replay.ts`, which unit 68 does not own.

## Integration needs

- **rec-parser (unit 02, `packages/rec-parser/src/channels/weapons/switches.ts` + `index.ts`)**: emit the
  start of the empty-hand span before a switch on `WeaponSwitchEvent` (for example `holsterAt?: number`,
  the time the held slot `0xEB28D56F` went to 0, when it returns to a different slot), and declare it in
  the `WeaponSwitchEvent` augmentation (or `contracts/replay.ts`). The renderer already reads it; until
  then it uses the corpus median per slot. Needs a round-cache version bump.
- No file outside unit 68's ownership is edited. `camera/curves.ts` and `camera/sampler.ts` stay read-only
  imports.
- The first run after the merge rebuilds each cached character's fpanim files, not the characters.

## Known gaps

- **Per-switch holster start** (in the replay, not in RoundData). The empty-hand span is in the stream
  (held slot `0xEB28D56F` = 0) but `deriveSwitches` drops it. Until the parser emits it (integration need),
  the holster starts at the corpus median before the event: primary → secondary spans run 0.69–1.02 s
  against the 0.706 s used, secondary → primary 1.00–1.27 s against 1.024 s. The spans cluster per weapon
  (Mute's M590A1 takes 1.014 s), so a shotgun's holster plays up to 0.3 s late and fast.
- **Which holster state a weapon takes** (not in the data). The machine has Holster / Holster_Pistol /
  Holster_Mac11 but none of its variables names a weapon class. Judgement: slot 3 → Holster_Pistol
  (thigh), slot 2 → Holster. A slot-3 machine pistol (Mute's SMG-11) may take Holster_Mac11 in the game,
  which plays the rifle holster clip; the replay's spans split the same way (to a machine pistol about
  1.0 s, to a handgun about 0.7 s), but the renderer has no weapon class to choose by.
- **The draw's duration** (not in the data). The draw binds `PawnWeapon_Anim_Total_Time` like the holster,
  but the replay marks only the switch. Judgement: the clip's own 0.833 s, cut by the first shot (earliest
  0.42 s after a switch) or the ADS ramp.
- **Left-lean switch clips** (in the data, not built). "Draw_M" / "Draw_Pistol_M" play their own clips
  (`0x3EE830ED90` / `0x3EE830ED82`), not mirrors; the layer mirrors the plain draw by the damped weight
  instead (judgement). "Holster_M" plays the plain holster clips, as built.
- **Prone switches** (in the data, not built). The prone holster `0xE5E9F280B` is not packed; prone
  switches keep unit 54's lowering.
- **Launchers** (in the data, not built). The launcher set `0xBD168A3FD` has a back holster `0x8D174628B`
  and back draw `0x8D174628F` ("Draw_LauncherFromBack"), but launchers are slot-4 gadget tracks, not weapon
  items in the hero's fpanim; their hold stays as before. It needs the gadget items' 3P roles (unit 61's
  `items[].clips3p`) to carry the launcher's sweep and draw.
- **The shield itself** (not built here). The shield is a gadget mesh; only the one-handed hold of the
  pistol is built, so Blitz's left forearm holds nothing (`shield-p8-48.00-on.png`).
- **Shield detection** (judgement). A player with no slot-2 weapon track whose secondary's set replaces
  the one-handed sweep is taken as carrying a shield. `PawnWeapon_Shield_Is_Equiped` is a game variable,
  not in the replay. The shield operator's own machine parts ("Pitch_Shield_*", "ShieldAimingLayer",
  shield lean) are not decoded; with the shield there is no lean sweep and no mirror.
- **Prone pairs** (in the data, not decoded). The belly pair `E8` / `E1` and the back pair `F6` / `EF`:
  what selects within a pair, and when the back pair plays, is not decoded; the replay's stance has no
  "on the back" value. `E8` stays (unit 64). The four are not yaw clips; the 2nd remap ([−45, 45] →
  [0.35, 0.65]) is on the pitch and its node is not decoded, so the prone pitch keeps the standing mapping.
- **Mirror damp law** (judgement). The time constant is the variable's default (0.15 s); the law (first
  order) and the `999999` / `0.8` operands after it are not decoded. The game may also set the variable at
  run time; the replay does not carry it.
- **Theater pistol sweep** (data: not used in game). Only the cinematic theater machine plays
  `0x5EB9FA58EA`.
- **Mirrored reload** (judgement). The reload clip is unit 54's FP reload played in 3P; it is mirrored the
  same way as the lean (pairs swap, reflect), not from an authored left-handed reload, which the data does
  not have.
