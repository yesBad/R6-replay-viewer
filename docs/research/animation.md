# Character animation clips and graphs (forge kind `0x47B2697D`)

Unit 45, Y11 install (the Outback corpus build). Decoder: `packages/forge/src/animation/clip.ts`. Graph
reader: `graph.ts`. Library build: `library.ts`. CLI: `bun run --cwd packages/forge cli character anim …`.
All numbers below come from `anim scan --all` and scratch scans over the extracted clips (kept in
`%TEMP%\r6-e2e\45\raw`, never committed).

**Status: decoded.** 22,692 of 22,692 clips parse byte-exactly: the last block ends exactly at the end of
the payload. Keys are **not compressed**: values are raw f32 quaternions, vectors and scalars, so no
codec is needed. The earlier note in `characters.md` ("keyframe compression undecoded") was wrong.

## 1. Where the clips are

| Forge                                | Clips  | MB    |
| ------------------------------------ | ------ | ----- |
| `datapc64_ondemand.forge`            | 15,131 | 408.0 |
| `datapc64_ondemand_playgo.forge`     | 2,449  | 109.5 |
| `datapc64.forge`                     | 2,019  | 58.7  |
| `datapc64_ondemand_set01.forge`      | 1,983  | 40.6  |
| `datapc64_ondemand_set02.forge`      | 783    | 17.9  |
| `datapc64_mtx.forge`                 | 270    | 25.3  |
| `datapc64_r6_menuworld_playgo.forge` | 15     | 26.6  |
| 30 map / tutorial forges             | 42     | 0.3   |
| **Total**                            | 22,692 | 686.7 |

- Payload size: 113 B to 4.66 MB, median 5.2 KB.
- Duration: 1/60 s to 200 s, median 1.07 s.
- The melee clips are in `datapc64.forge` (always installed).

## 2. Clip layout

All values are little-endian. Offsets are from the start of the sub-file payload (the kind magic).

### 2.1 Header

| Offset | Type             | Field                                                                                        |
| ------ | ---------------- | -------------------------------------------------------------------------------------------- |
| +0x00  | u32              | kind magic `0x47B2697D`                                                                      |
| +0x04  | f32              | duration in seconds                                                                          |
| +0x08  | u32              | clip hash                                                                                    |
| +0x0C  | f32              | rate: 1.0 in 22,262 clips, 0.95 in 430 (playback rate?)                                      |
| +0x10  | u32              | 0                                                                                            |
| +0x14  | u8               | `setMode`: 0 = one shared time set (19,483 clips), 1 = masked shared time sets (3,209 clips) |
| +0x15  | u32              | `setWords`: u16 words in the shared time-set region                                          |
| +0x19  | u16 × `setWords` | shared time-set region (§2.4); ends at `setsEnd = 0x19 + 2 × setWords`                       |

After `setsEnd` comes opaque data up to the track list:

- 33 bytes in 16,972 clips: a `0x6F697D77` sub-object (`77 7D 69 6F 21 00 00 00 01 …`).
- Other lengths in the rest (286, 124, 57, 353, … bytes).
- The decoder does not need it. It finds the track list by its marker.

Example: `Knife_Hit` `0x75683002` (`datapc64.forge`, 37,422 B):

```
0000  7d 69 b2 47  00 00 80 3f  1a 30 6a a9  00 00 80 3f   magic · duration 1.0 · hash · rate 1.0
0010  00 00 00 00  00  19 00 00 00  19 00  04 00  08 00 0c 00 …
      u32 0        |   setWords 25  n=25   ticks 4, 8, 12, 16, 20, 24, 28, 36, 48, … 116, 120
                   setMode 0
```

The 25 shared ticks are dense around tick 28, the impact.

### 2.2 Track list

| Offset    | Type     | Field                                                 |
| --------- | -------- | ----------------------------------------------------- |
| +0        | u32      | marker `0x4CAE02CB`                                   |
| +4        | u32      | track-list hash                                       |
| +8        | u32      | T = track count                                       |
| +12       | 8 bytes  | 0 in the examples                                     |
| +20 + 16i | 16 bytes | track i: u32 tag `0x6FC3B59D`, u32 bone id, 8 bytes 0 |

- Bone ids are CRC32 of the bone names, the same hashes as the skeleton (`boneNames.ts`, `BoneInfo.hash`).
- Ids ≥ `0xFFFFFF00` are curves (§2.6).
- `Knife_Hit` has its list at `0x208`, with T = 121.

### 2.3 Blocks

After the list end (`listEnd = list + 20 + 16T`) there is a gap. The gap is:

- 35 bytes in 22,467 clips;
- 101 bytes in 216 clips;
- 158 bytes in 9 clips.

The last 4 bytes of the gap are u32 T; in the common case that is at `listEnd + 31`. Then come T blocks,
one per track in list order. The last block ends exactly at the end of the payload. The decoder looks for
the first u32 = T after `listEnd` from which T blocks chain to the end of the payload.

Block:

| Offset | Type        | Field                                                                                                                                                              |
| ------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| +0     | u8          | `code`: channel and time mode (table below)                                                                                                                        |
| +1     | u32         | size. It is not exactly the block length: 3 bytes over it in 965,763 of 1,283,076 blocks, up to ~18 over in the rest. Not used.                                    |
| +5     | u32         | K = number of keys (≥ 1)                                                                                                                                           |
| +9     | u32         | V = number of stored values (1 ≤ V ≤ K)                                                                                                                            |
| +13    | ticks       | `code % 3` = 0: (K−1) × u8 ticks; 1: (K−1) × u16 ticks; 2: none, the track uses a shared time set. The first tick (0) is implicit. Ticks are absolute, not deltas. |
| …      | u8 × K      | key → value map, present only when 1 < V < K (held poses). V = 1 is a constant track; V = K is one value per key.                                                  |
| …      | V × element | values                                                                                                                                                             |

Codes (counts over the 1,283,076 tracks of the corpus):

| Code       | Channel                          | Element        | Own u8 / own u16 / shared ticks |
| ---------- | -------------------------------- | -------------- | ------------------------------- |
| 0, 1, 2    | rotation quaternion (x, y, z, w) | 4 × f32 (16 B) | 34,851 / 15,769 / 825,966       |
| 3, 4, 5    | translation (x, y, z)            | 3 × f32 (12 B) | 1,722 / 3 / 302,864             |
| 6, 7, 8    | scalar curve                     | f32 (4 B)      | 0 / 0 / 83,863                  |
| 15, 16, 17 | u8 marker                        | u8 (1 B)       | 2,047 / 1,765 / 0               |
| 36, 37, 38 | u64 event word                   | 2 × u32 (8 B)  | 12,756 / 1,470 / 0              |

Corpus totals:

- tick modes: 1,212,693 shared, 51,376 own u8, 19,007 own u16;
- 92.9 M keys in all;
- 290,083 tracks with a key → value map;
- 4,348 single-key tracks;
- up to 491 tracks in one clip.

### 2.3a Y11S4 layout (unit 123)

Y11S4 (10050079) changed the track list and the block chain. The header, the shared time sets and the blocks
themselves are as above. Every one of the 23,478 clips of that build decodes with it (`anim scan --all`), and 216 of
the 220 clips of the library are bit-identical to Y11S3 after packing.

- The track list marker is `0xAE8E6EBA` and the entry tag is `0x7A685EF7`. Both are re-hashed class ids that
  the class-id table (`core/classIds.ts`) cannot pair: every clip changed length, so no positional pairs exist.
- A track entry is 17 bytes: tag, bone id, a u8 channel (5 for a rotation, 4 for a translation in the examples),
  then 8 bytes 0. `listEnd = list + 20 + 17T`.
- After the gap, u32 T comes twice. Each block is preceded by its u32 track index (0, 1, … T−1).
- The decoder picks the layout by the list marker and checks the indices. `AnimClip.layout.y11s4` marks it.

`Knife_Hit` `0x75683002` in Y11S4: 38,031 B (Y11S3: 37,422 B; +121 for the entry bytes, +4 for the second
count, +484 for the indices), list at `0x208`, T = 121, the two counts at `0xA44`, block 0 at `0xA4C`. The class-id translation rewrites
exactly two words of every clip: the kind at +0 and the `0x6F697D77` sub-object id; no float of the 222 library
clips matched a table id by chance.

### 2.4 Shared time sets

- **`setMode` 0.** One set: u16 n, then (n−1) × u16 ticks (tick 0 implicit). Every shared-tick track uses
  it, and its K equals n.
- **`setMode` 1.** Consecutive sets fill the region exactly. Each set is:
  - a track mask of `ceil((L + 1) / 16) × 2` bytes, where L is the index of the last track whose code
    has `code % 3 = 2`;
  - u16 n;
  - (n−1) × u16 ticks.

  Bit i of the mask (byte `i >> 3`, bit `i & 7`) means track i uses this set.
- A shared-tick track with K = 1 that no set claims has the single tick 0.

### 2.5 Time base and values

- **Time.** Ticks are 120 Hz: time = tick / 120 s. The last tick is `round(duration × 120)`, except in 19
  clips where it is slightly beyond. Between keys, rotations nlerp (shortest arc) and positions and
  scalars lerp.
- **Rotations.** Parent-relative local rotations in the **skeleton's bind frames**: the same frames as the
  skeleton resource `0x8A6E72CB` / `buildRig` node `q`. The local bind rotation of a bone is the rotation
  of `inverse(parentInverseBind) · inverse(inverseBind)`. Bones without a track keep their bind local.
- **Translations.** Parent-relative. Hips has a translation track (root motion and height). Its parents
  (`Root`, `b_22E53C03`) are identity, so Hips is effectively in model space:
  - Z up, +Y forward, metres;
  - standing Hips z ≈ 1.0; prone below 0.4 m.
- **Verification.** Poses were rendered on Thermite's skeleton (`anim render`, contact sheets
  `%TEMP%\r6-e2e\45\anim_*.png`). The real tests (`animation.real.test.ts`) check:
  - head above 1.35 m and feet below 0.2 m standing;
  - forearm length kept;
  - prone hips below 0.4 m and head below 0.7 m;
  - the knife hand reaching more than 0.5 m forward at the impact.

### 2.6 Curves (track ids `0xFFFFFFxx`)

Corpus counts of curve tracks: `A0` u64 7,379 · `04` f32 5,520 · `C0` u64 3,870 · `01` f32 3,814 ·
`D0` u8 3,812 · `03` f32 3,726 · `06` f32 3,439 · `0C` f32 1,539 · `D2` u64 1,241 · `A1` u64 986.

In `Knife_Hit` (ticks as in §2.1):

- `0xFFFFFFD0` u8, the **phase marker**: keys 0, 28, 120 → values 1, 2, 3. Every melee clip has the
  same keys, so the **impact is at 28/120 = 0.233 s**. The library stores the phase times
  (`AnimClipInfo.phases`).
- `0xFFFFFF0C` f32, the **blend-out**: 1 at tick 0, 0 from tick 4 to tick 100, then back to 1 at tick 120
  (0.104, 0.352, 0.648, 0.896, 1). The renderer uses weight = 1 − value.
- `0xFFFFFF02` f32: 0 → 1 by the impact, back to 0 at the end. `0xFFFFFF01` f32: 0, then a ramp up from
  tick 104. `0xFFFFFF04` f32: constantly 1. Their meaning is unknown (layer weights?).
- `0xFFFFFFC0` u64 at ticks 0, 16, 96, 120 and `0xFFFFFFA0` u64 (single key): event words such as
  `(29360134, 2)`. Probably sound or fx triggers. Not decoded.

## 3. Animation graphs

- State machines are kind `0x49B72A1D`. There are also weapon state machines (`0x7A73EE31`) and graph
  roots (`0x7C32F565`).
- A **clip state** stores `0A <u64 clip uid>`. A few dozen bytes later (51 in the melee machine) comes its
  state name as `FF FF FF FF <u8 length> 01 <ASCII name>`. `namedClipRefs` searches up to 120 bytes after
  the reference.
- **Blend-tree nodes** (locomotion, aim sweeps) reference clips with no name next to them; they would need
  the node parameters (only partly decoded, see unit 51 below).

### Melee state machine

`0x3465065301` in `datapc64.forge`. When the uid moves, `findMeleeMachine` looks for a state machine
with `Knife_Start` / `Knife_Hit` / `Knife_Missed` / `GunButt_Start` / `Punch_Missed` states. It has 91 clip
references, 80 of them named. The named states come in blocks, each starting at a `Knife_Start`:

| Block | Posture                                             | States                                                                                    |
| ----- | --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1     | standing                                            | `Knife_*`, `Punch_*`, `GunButt_*` (+ `_OneHanded`, `_OnShield_Hit`): Start / Hit / Missed |
| 2     | prone on the belly                                  | the same families, plus `Knife_Hit_Pawn`                                                  |
| 3     | prone on the back                                   | `GunButt_HitWall` / `_HitShield` instead of `_Hit`                                        |
| 4–6   | standing knife-only variants                        | not used                                                                                  |
| then  | `Breakable*` / `Unbreakable*` wall and floor states | not used                                                                                  |

- **Posture.** A block's posture comes from its knife clip's Hips height: standing when above 0.55 m.
- **Lying blocks.** Lying blocks are belly first, then back. This is graph order, checked visually with
  `anim render`.
- **Hit clip.** Hit prefers `_Hit`, then `_Hit_Pawn`, then `_Start`, then `_HitWall`.

Library selection on this build: 22 entries over 21 distinct clips. Every clip is 1.000 s with phases
0 / 0.233 / 1.

| Move             | Stand hit / miss                 | Prone hit / miss                                     | Prone back hit / miss              |
| ---------------- | -------------------------------- | ---------------------------------------------------- | ---------------------------------- |
| knife            | `Knife_Hit` / `Knife_Missed`     | `Knife_Hit_Pawn` / `Knife_Missed`                    | `Knife_Hit` / `Knife_Missed`       |
| punch            | `Punch_Hit` / `Punch_Missed`     | `Punch_Hit` / `Punch_Missed`                         | `Punch_Hit` / `Punch_Missed`       |
| gunButt          | `GunButt_Hit` / `GunButt_Missed` | `GunButt_Hit` / `GunButt_Missed`                     | `GunButt_Start` / `GunButt_Missed` |
| gunButtOneHanded | none                             | `GunButt_Hit_OneHanded` / `GunButt_Missed_OneHanded` | `GunButt_Start_OneHanded` (both)   |

**Standing knife, as played.** The left hand stabs: it is 0.15 m forward of the chest at 0.1 s and
0.64 m at 0.25 s, just after the 0.233 s impact. The right hand lowers the gun. The blend-out starts at
0.83 s (tick 100).

### Locomotion, death and aim (unit 49)

**The locomotion graph.** The third-person locomotion state machine is `0x3962EA2216` (`datapc64.forge`,
253 clip references, almost none named). Its blend trees list the directional cycles as runs of
`0A <uid>` 52 bytes apart. A run often starts and ends on the same clip, which closes the 0 → 360° circle.
The blend parameters (speed and direction thresholds, sync groups) are reflection-serialised objects with
type hashes and GUIDs. They are not decoded, so the clips cannot be placed in a blend from the graph alone.

**Measured instead.** Locomotion clips are authored in place: the Hips do not travel. Each clip referenced
by the machine was sampled on Thermite's rig. Travel speed and direction come from the slide of the planted
foot (frames within 2.5 cm of the foot's lowest point, sliding opposite to travel). Hips height, head
height and loop error separate the stance sets and the cycles from transitions. Direction convention:
0° = forward (+Y), +90° = right (+X).

| Set    | Gait   | Clips (uid)                                                                                                 | Speed (m/s) | Cycle      |
| ------ | ------ | ----------------------------------------------------------------------------------------------------------- | ----------- | ---------- |
| stand  | idle   | `0x62D431EAEC` (single frame, rifle at the chest)                                                           | 0           | 0.03 s     |
| stand  | walk   | `0xBFCB16A1` 0°, `…B5` 90°, `…95` 180°, `…B1` −90°                                                          | 0.93–1.02   | 1.07 s     |
| stand  | run    | `0xD8A733405` 0°, `…346` 90°, `…355` 180°, `…341` −90°                                                      | 2.13–2.25   | 0.67–0.8 s |
| stand  | sprint | `0x2D32C41EC6` 0° only                                                                                      | 3.92        | 0.67 s     |
| crouch | idle   | `0x29C0FCB672` (squat, rifle up; machine `0x3257C56486`)                                                    | 0           | 3.83 s     |
| crouch | walk   | `0x29C0FCB679` 0°, `…695` 45°, `…6A3` 90°, `…680` 135°, `…68E` 180°, `…687` −135°, `…6AA` −90°, `…69C` −45° | 0.65–1.41   | 1.0 s      |
| prone  | idle   | `0x962D3E58` (state `Moving` of `0x3B3626D781`, no foot slide)                                              | 0           | 1.0 s      |
| prone  | crawl  | `0x2D32C5F6B1` 0°, `…6B8` 90°, `…6C6` 180°, `…6BF` −90°                                                     | 0.33–0.54   | 1.0 s      |

- Speeds are re-measured at build time on the reference rig (`character anim loco` prints them). The measured
  directions are within 3° of the nominal ones except the forward crawl (−9°).
- The machine also holds variants that were not picked: a second right / left run (`0xD8A733350`,
  `0xD8A73334B`), low-motion runs (`0xD8A73333C`, `0xD8A733337`, feet barely lifted), a fast left walk
  (`0xBFCB16AD`, 1.34 m/s), other sprints (`0x2D4273B788`, `0x55F06B5BDE`, `0x1A855855FC`, 3.6–4.2 m/s),
  slow 3–4 s walks (`0x20FD990…`, `0x20446FBC…`, 0.45–1.16 m/s; shield or ADS walk, unidentified) and
  turn-in-place steps (`0x3257C562BC` …).
- The crawl clips sit about 0.25 m lower in their root than the prone idle. The library raises each cycle
  (`lift`): standing and crouched clips put their lowest joint where the standing idle has it; crawl
  cycles take the prone idle's Hips height.
- `0x2D32C5F951` (machine `0x3465067C3E`) looked like a crouch idle by height but is a one-knee kneel.
- **Foot phase.** Each cycle's `lead` is the normalised time where the left foot is furthest ahead along
  the travel direction. The replay's foot IK targets (`IkTrack`, the game's own foot positions) give the
  same event in replay time, so the renderer syncs every blended cycle to the game's actual steps.

**Death machine `0xBD168A539`** (as unit 49 read it; unit 51 decodes the selection below).

- `DefaultDeath` (`0x6C3254DD`, 0.67 s) is a stagger: the knees give and the torso folds forward, and it
  ends crouched. The game hands over to its ragdoll here, and so does the viewer (procedural fall from the
  clip's last pose).
- Directional pairs follow it: Back `0x68711C05/09`, Front `0x68711BF9/FD`, Right `0x68711BE1/E5`, Left
  `0x68711BED/F1`, plus `0x9897492D`, `0xA9E9A99C` …, 1.6–2.7 s, ending on the ground. Hit-location
  variants (Head / Leg / Chest / Arm, Fast / Slow, `UpperBody_Randomized` …) and special deaths (Freeze,
  Seated, Ladders, `Aussie`) are also present. What selects them is in the graph parameters (not decoded),
  so only `DefaultDeath` is used.
- `Prone` (`0x524CA2084`) and `Prone_Back` (`0x6DA5AC41A`) are the lying deaths. The replay's stance does
  not tell belly from back, so lying deaths stay procedural.

**DBNO.** The prone machine `0x3B3626D781` and `0x28C22BBC6A` / `0x3F38DBCE75` hold the revive states
(`Incap_Solo_Revive`, `Incap_Distant_Revive`, `Incapacitated_Revive_Master/Slave`). The down-and-crawl
cycles were not identified by unit 49; unit 51 found them in `0x28C22BBC6B` (below).

**Aim.**

- `MasterPitchSweep_Ready_Default_Handgrips` (`0x224C47D2FF`, machine `0x5EB9FAC77A`; 0.667 s): frame 0 is
  a level reference pose, and ticks 4–80 raise the arms monotonically from about −52° to +76°. It is an
  additive pitch sweep.
- Per-weapon sweeps (`0x23541Bxxxx`, 288 in total) are listed by the weapon appearance records
  (`0x7FE5F877`, e.g. `0x2CEAAA817` @370) and the anim-set records (`0x4E940857`).
- `0x224C47CAAE` (machine `0x28C22BBC69`) covers only about 18° of hand elevation and moves the hips.
- Unit 45's "Stand_AimFromHips" `0xD448AA3A` is a reload (left arm out and back). It is in the reload
  machine `0x3465065302`, whose states are named after the aim posture.
- No standing lean clips are named. The prone machine `0x2BA06426E5` has `ProneBelly/BackLean*` and lying
  throws.

### State-machine records, deaths, DBNO and revive (unit 51)

**Record grammar** (kind `0x49B72A1D`, read by `packages/forge/src/animation/actions.ts`):

- **Names are post-order.** A state's clips come first, then its name, then its ancestors' names as each
  parent closes: `<clips of Back> "Back" <clips of Front> "Front" "Stand_and_Crouch" "Explosion"`. Each name
  closes the clips since the previous name (`stateGroups`). A group's ancestors are the first later names
  out of a known set (`scopeOf`). Random selectors list their clips 52 bytes apart.
- **Transition conditions** start with `6A 4E 2D B8 03 60`:
  - integer compare: `00 08 <u32 value> <u32 2> <u32 variable>`;
  - float compare: `00 10 <f32 value> <u32 0> <u32 variable> [f32]`.

  The compare operator is not identified (`>` and `<` read the same). The branch structure says which.
- **Variable table** at the end of the record: `<u32 hash> <u8 length> 01 <ASCII name>`. The hash is the
  CRC32 of the name (checked for every entry), so each condition's variable has a name.
- **Reflection tokens.** Other parameters are tagged values (`00 10 <f32>`, `00 07 <u32>`, `00 08 …`) and
  nodes (`02 00 <u32 type hash> …` with a 16-byte GUID). Only the pieces below are decoded.

**Death machine `0xBD168A539`: what selects a clip.** It reads ten variables, all named through CRC32:

- `PawnPosture_Posture_Type`, `PawnRappel_Stance`;
- `HitReaction_Context`, `HitReaction_DamageType`, `HitReaction_ShootingType`;
- `PawnSpeed_CachedHighSpeed`, `PawnRotation_Move_yaw`;
- `HitReaction_HitSide`, `HitReaction_HitZone`;
- `Is_China`.

| Branch                                           | Selected by                                                                                     | Groups (clips)                                                                         |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `Explosion` / `Shotgun`                          | damage type / context, then `HitReaction_HitSide` (1 front, 2 back, 3 left, 4 right)            | explosion Back / Front / Left / Right 3 each; shotgun Front 3, Back 2, Left 3, Right 2 |
| `Melee`                                          | context                                                                                         | `DefaultDeath` (1)                                                                     |
| `Bullets` → `StandingStill` → `Standing`         | speed < 1.5 m/s, posture stand, `HitReaction_HitZone`                                           | `UpperBody_Randomized` 17, `Head_Randomized` 36, `Legs_Randomized`                     |
| `Bullets` → `StandingStill` → `Crouch`           | posture crouch, hit side (`Cr_Front` / `Cr_Back` / `Cr_Left` / `Cr_Right`), then zone           | Head F7 B8 L7 R4, Chest F2 B1 L1 R2, Leg, LeftArm, RightArm                            |
| `Bullets` → `Moving`                             | `PawnSpeed_CachedHighSpeed` ≥ 1.5 (≥ 3.01: Fast), `PawnRotation_Move_yaw` beyond ±90°: backward | `death_Forward` Fast 12, Slow 12; `death_Backward` Slow 3                              |
| `Incapacitated`                                  | killed while down, hit side                                                                     | Back (starts on the DBNO idle pose), Front (starts on the belly pose)                  |
| `Prone_NoDeathAnims`                             | posture prone                                                                                   | `Prone` (belly), `Prone_Back`                                                          |
| `FreeRagdoll`, `BearTrap`, `Seated`, `Ladders` … | special contexts                                                                                | not used (no replay trigger)                                                           |

- **Thresholds.** The float conditions give `PawnSpeed_CachedHighSpeed` 1.5 and 3.01 m/s and
  `PawnRotation_Move_yaw` ±90° (the library's `deathParams`). `Reorient_*` under `Moving` are turn
  transitions, not deaths. `Aussie`, `Rope` and `Freeze_Deaths` are further special branches.
- **Variants.** The clips in a random group have equal weight.
- **Landings.** Each clip's landing is measured at build time:
  - `fall`: heading of the head's final position from the Hips start;
  - `travel`: the Hips' horizontal travel;
  - `rest`: the final Hips height.

  The crouched head groups land away from the shot: `Cr_Front` 134…−175°, `Cr_Back` −36…62°,
  `Cr_Left` 61–109°, `Cr_Right` −58…−103°. Shotgun Front lands at 141–177° and Left at 44–83°. The
  crouched Chest groups, the other shotgun groups, Explosion, the standing random groups and
  `death_Forward` land in mixed directions. `death_Backward` lands at 113–164°.
- **Hit zones.** `HitReaction_HitZone` takes 17 values (1–17). The replay records only `headshot`, so the
  Head groups are the only zone it can select.

**DBNO machine `0x28C22BBC6B`.** It reads these variables:

- `PawnIncapacitated_Anim_State`, `PawnIncapacitated_Type`;
- `PawnIncapacitated_EntryPosture` (0 stand, 1 crouch, 2 prone);
- `PawnGroundNav_ProneStance`, `IncapacitatedStance`, `Incapacitated_Angle`;
- `HitReaction_HitSide`;
- `PawnRotation_Aim_yaw` (±90°: turns), `PawnRotation_Move_yaw` (±45° / ±135°), `PawnSpeed_Speed`.

Its states:

- **`Entry` → `Entry_Oriented`** → Stand / Crouch / Prone_Back / Prone_Belly: 20 entry clips. Every one
  ends within 0.05 m (mean joint distance) of `Idle_BackLt`.
- **Plain `DBNO` entries.** There is also a plain `DBNO` entry by hit side (Front / Back / Left / Right under
  Stand, plus Escort and others). Most of these end in a belly pose, not the idle. Which entry family plays
  depends on `PawnIncapacitated_Type`, which the replay does not record.
- **`BasePose` → `Idle_BackLt`**: the idle, lying on the back.
- **`Nav` → `Nav_BackLt`** → Forward / Backward / Leftward / Rightward: the crawl.
  - The states switch on `PawnRotation_Move_yaw` at ±45° and ±135°: one state per quadrant, not a blend
    of neighbours.
  - The clips are authored in place. The feet slide at 0.02–0.1 m/s, so no travel speed can be measured
    from them.

**Revive machine `0x28C22BBC6A`.**

- **States.** `Front_Pose` / `Back_Pose` → `Incapacitated_Revive_Slave` (the revived player) and
  `_Master` (the reviver).
- **The Back_Pose slave clip** `0x4CF8F509` lasts 4.0 s, with phases at 0 / 0.133 / 2.867 / 4. A second
  slave clip, `0x8C4D17EE2`, also exists.
- **Variables.**
  - `PawnToPawn_Interaction_Type` and `PawnToPawn_InteractionState` (hash values);
  - `PawnPosture_Posture_Type`, `PawnIncapacitated_Type`;
  - `PawnInteraction_InteractTime`, `PawnToPawn_InitialInteractionAngle`.
- **Start time.** The replay records only the completed revive, so it does not record when the clip
  starts.

**Locomotion machine `0x3962EA2216`: what is decoded and what is not.**

- **Variables.** There are 27, named through CRC32. They include:
  - `PawnSpeed_Speed`;
  - `PawnRotation_Move_yaw`, `PawnRotation_Aim_yaw`, `PawnRotation_Aim_pitch`,
    `PawnRotation_Aim_Yaw_Speed`;
  - `PawnGroundNav_Move_Type`, `PawnGroundNav_ForwardSlopeAngle` (conditions at ±2°, ±10° and ±30°);
  - `PawnPosture_PostureBlend`, `DashAnimState`, `PawnWeapon_*`.
- **Sprint gate.** The only speed condition is `PawnSpeed_Speed` 3.55 m/s. It is stored right after the
  sprint clip references (`0x2D32C41EC6` at @58510 and @84478), so it is the sprint state's gate.
- **Blend samples.** Samples are records of type `0xEB8598EE` (36 bytes, one f32 at +18). They are grouped
  under blend nodes of type `0x12E2CE59` (`… <guid> 00 00 00 00 <u8 count>`). There are 278 samples, in
  clusters of 2, 3, 5 or 9:
  - 9-sample clusters run from −180° to 180° in 45° steps (the crouched 8-way walk);
  - 5-sample clusters use 90° steps (the standing 4-way cycles);
  - 2- and 3-sample clusters hold 0 / 1 and 0 / 0.5 / 1.

  So the directional blends are linear between neighbours in Move_yaw, which is what unit 49 does. The
  speed blends run on a normalised 0–1 parameter.
- **Speed mapping (not decoded).** The mapping from `PawnSpeed_Speed` to that parameter sits in remap-like
  tokens next to the variable. Examples: `PawnSpeed_Speed, 0, 4.5, 0.6, 1.3`; `0, 4, 1`;
  `0, 10, 0.1, 10`; `(2.5 | 3 | 5 | 7.5), 0.001, 2`. Their node types are not identified.
  - The bytes alone do not show which pair is the walk / run split and which is a playback-rate scale.
  - So the renderer keeps unit 49's measured clip speeds.
- **Sync groups.** No sync groups were found as named data.

**Aim sweep `0x224C47D2FF`.**

- **The sweep.** Frame 0 is a reference pose. Ticks 10–80 raise the line of the hands steadily:

  | Tick       | 10   | 20   | 30   | 40  | 50  | 60  | 70  | 80  |
  | ---------- | ---- | ---- | ---- | --- | --- | --- | --- | --- |
  | Hand pitch | −78° | −51° | −26° | 0°  | 20° | 40° | 53° | 58° |

- **Bones.** `b_63DADDF5` and `b_F92A73B3` are hand IK targets. `b_A9CEFD4A` behaves like a camera.
- **Not used.** The game's pitch ↔ time mapping is a blend parameter, not stored next to the clip, and the
  curve is not linear in pitch. The viewer keeps the procedural aim.

**Throws** (prone / throw machine `0x2BA06426E5`).

- **Clips.**
  - `ThrowHigh` `0x5C1A9ED5` (0.6 s) and `ThrowLow` `0x5C1A9F08` (1.0 s);
  - duplicates `0x10C70B84C9` / `0x10C70B84CE`;
  - an `Equip` group, `Stand_Cr_ProneBelly`, and prone variants.
- **Not played.** The clips carry no phase markers, so there is no release time. The replay's gadget
  `throw` events are projectile spawns, which cannot be told apart from launcher rounds. (Unit 54:
  they can, by the replay's switch to the gadget at the spawn; see First-person clips.)

**Turn in place.**

- **No standing turn steps.** The locomotion machine has no standing turn-step clips. The `0x3257C562BC` /
  `…B5` clips that unit 49 listed as turn steps are slope additives (`PawnGroundNav_ForwardSlopeAngle`).
- **Turn states found.** `Reorient_*` in the death machine and the DBNO machine's `Aim_yaw` ±90° states
  are the only ones.

### First-person clips (unit 54)

Read by `packages/forge/src/animation/fp.ts` and `packages/forge/src/character/fpanim.ts`, played by
`apps/desktop/src/renderer/src/features/characters/fpanim.ts`.

**One skeleton for both views.** The FP clips pose skeleton `0x5BAB946D` (104 bones), which carries the
body and the first-person bones:

- the camera bone `b_A9CEFD4A` (under `b_22E53C03` < Root) and, under the camera via `b_88A408A0`, the
  first-person root `b_FD4ABB12` and the **FP weapon socket `b_DF9A0D3A`**;
- the arms hang off Hips → Spine2, as in third person;
- the **third-person socket `b_02325860`** (< `b_C4C3F53F` < Spine2) sits at the same world transform as
  the FP socket in every clip measured;
- the right hand stays rigid on the socket: (0.042, −0.057, 0.008) m in the socket frame.

The camera bone frame is the viewer's view frame (+Y forward, +Z up, origin at the eye). So a clip pose
expressed relative to the camera bone is the viewmodel pose, and no retargeting is needed.

**Arms mesh.** The operators' `fparms` GLB (group 2) has 92 joints. 44 of them are in `0x5BAB946D` with
the same bind positions. The forearm binds are rotated 44.9° from the animation skeleton's, but the bone
lengths are the same for every operator. A joint matrix is therefore the clip's FK world directly, and
the 48 `b_` helpers follow their nearest posed parent bind-relatively.

**Weapon sets** (kind `0x4E940857`, 1,011 records in `datapc64.forge`, scanned in about 0.3 s):

- **Entry:** `02 00 CF C0 23 71 05 78 00 0A <u64 from> 00 0A <u64 to> <f32 0.2> 00`. `from` is a
  placeholder clip of the generic FP machines and `to` the weapon's substitute. 0.2 is probably the
  cross-fade.
- **Finding a weapon's set:** item payload +8 → appearance (`0x7FE5F877`). Its clip references are the
  `to` side of exactly one set, so pick the set with the most shared clips (at least 2; ties go to the
  smaller set, then the lower uid).
- **Roles** (`FP_WEAPON_ROLES`), with placeholder machines:

  | Placeholder  | State (machine)                                 | Role       |
  | ------------ | ----------------------------------------------- | ---------- |
  | `0x6A128F4C` | `Default_PlacementShoulder` (`0x30ACF40876`)    | `hip`      |
  | `0x6C327547` | `FP_Stand_Base` (`0x38359F0347`): sight on axis | `ads`      |
  | `0x5B946B93` | reload (`0x4CE9C05F8C`)                         | `reload`   |
  | `0x5B94678B` | tactical reload                                 | `tactical` |
  | `0x5B9464CE` | hip fire kick (`0x3465067C44`)                  | `fireHip`  |
  | `0xBBE535EC` | aimed fire kick                                 | `fireAds`  |
  | `0x94A44DDB` | draw (equip `0x3465067C3F`)                     | `draw`     |

- **Coverage:** 175 sets carry hip + aimed + reload. 15 sets are one-handed (shield-capable) pistols.
  They replace `0x10B180B69` (`Shield_PlacementShoulder_Override`), `0x10B180D2E`, `0x6D763671` and/or
  `0x6D7639E0`. 5 of them have neither rifle base and 6 have only one.
- **One-handed sets** without rifle bases (Tubarão's secondary, set `0xBD168A2E1`): the set's hip fire clip
  `0x1F43F103` starts exactly on the `0x6D763671` substitute `0x1F43DF2B`: socket (0.220, 0.313, −0.133) m
  from the camera, the left hand down at the hip. So the bases are taken from the frame 0 of the set's
  fire clips. The aimed one, `0x1F43EE15`, has the socket on the axis at (0, 0.244, −0.105).

**Base poses measured** (weapon socket relative to the camera bone, m; ammo key = time of the refill
event in the clip):

| Weapon (set)                    | Hip                    | Aimed                  | Reload                       | Tactical                     |
| ------------------------------- | ---------------------- | ---------------------- | ---------------------------- | ---------------------------- |
| MPX (`0xBD168A3C1`)             | (0.107, 0.249, −0.134) | (0.000, 0.081, −0.138) | `0x57EC3524E` 3.10 s, 2.733  | `0x57EC39A3A` 2.40 s, 1.933  |
| 556xi (`0xBD168A34C`)           | (0.096, 0.163, −0.176) | (0.000, 0.062, −0.175) | `0xB43CD3D9` 3.20 s, 2.800   | `0xB43CCE3B` 2.67 s, 2.367   |
| Thermite pistol (`0xBD168A2D7`) | (0.060, 0.248, −0.125) | (0.000, 0.328, −0.100) | `0x94A46C52` 1.90 s, none    | `0xB1C58855` 1.60 s, none    |
| Tubarão pistol (`0xBD168A2E1`)  | (0.220, 0.313, −0.133) | (0.000, 0.244, −0.105) | `0x5BFA5BA239` 1.90 s, 1.733 | `0x5BFA5BA240` 1.60 s, 1.433 |

The aimed socket is on the view axis (|x| < 2 mm) in every set. The reload clips start on the hip pose
(within 1 cm).

**Generic FP clips** (library `fp.clips`):

| Role                  | Clip                        | Length  | Use                                                          |
| --------------------- | --------------------------- | ------- | ------------------------------------------------------------ |
| `fireHip`             | `0x5B9464CE`                | 1.5 s   | additive kick, relative to frame 0                           |
| `fireAds`             | `0xBBE535EC`                | 1.067 s | additive kick, relative to frame 0                           |
| `nav`                 | `0x2D32C5F66B`              | 1.0 s   | `Normal_Nav` sway: ±22 mm, two dips per cycle (one per step) |
| `idle`                | `0x2D42721893`              | 8.5 s   | breathing                                                    |
| `sprint`              | `0x59213952D5`              | 9.8 s   | high ready, then across the chest; phases 0, 7.63, 9.8 s     |
| `draw`                | `0x94A44DDB`                | 1.133 s | weapon switch                                                |
| `throw`               | `0x7624EB`                  | 0.6 s   | `High` throw                                                 |
| `reload` / `tactical` | `0x5B946B93` / `0x5B94678B` |         | used when a weapon has no set                                |

- **FP melee machine `0x4CE9C05F8B`:** knife hit `Knife_Start` `0x7568227D` (impact phase 0.233 s), miss
  `0x75682285`, punch `0x5974C62796` / `0x5974C6278F`. `Knife_Start` lists several clips before its name,
  so the owner of a clip is the first state name after it (`clipOwners`).
- **Sprint gate:** every `Sprint_Start*` state of the FP nav machine `0x3465067C3E` tests
  `PawnSpeed_Speed` against 4.5 m/s. The third-person gate is 3.55.
- **Hand throws in the replay.** The gadget `throw` events are projectile spawns, launcher rounds
  included. A hand throw is the one the replay pairs with the thrower's `weaponSwitch` to a non-weapon
  item at the spawn: 42 of the 44 uid-attributed throws of the reference match (−0.07 … +0.03 s; the
  other two are repeat throws with the gadget already held). A launcher fires 1.4–17 s after its last
  switch. The switch comes at the release, not at the equip, so the weapon is still "held" through the
  wind-up.

**Fire machine `0x3465067C44` (unit 126).** Each group alternates `ShootA` and `ShootB` (the same clip, a
`NullState` between), so a re-triggered round blends in from the running kick. Groups: `Shoot_From_Hip`
(`0x5B9464CE`); `Shoot_ADS` with `Normal` (`0xBBE535EC`), `OneHanded` (`0x62167FDA95`, `0x1F43EE15`),
`Pistol_Scoped` (`0x1B9FA1113A`), `Shotgun_Scoped` (`0x37700EA8DB`). 69 of the 1,011 weapon sets substitute the
hip placeholder, 48 the aimed one, none the other three. No fire clip animates the camera bone: aimed kicks move
the socket straight back (generic 18 mm; sets 24–43 mm, pitch ≤ 1.1°), hip kicks pitch it 2.3–5.8° (pump and
revolver secondaries 30–40° while cycling). The nav machine's `ADS` / `ADSNAV` states name no clip.

**Event curve `0xFFFFFFA0`.** u64 keys. In the reload clips, id `54525971` (`ANIM_EVENT_AMMO`) is keyed
when the magazine goes in. That is the moment the replay's reload `t` records (the first refill of the
ammo channel), so the clip is aligned on it. The replay's tactical `start` (magazine out) is 1.1 s
before `t`, which puts it 0.83 s into the MPX tactical clip. Other ids: `125829155` (pistol reloads at
0 s), `12582913` (draw at 0.1 s). Curve `0xFFFFFF0C` is the melee fade, but it is a constant 1.0 or 0.571
in the reload clips, so it is not read as a weight there.

**Aim sweep pitch mapping.** On the FP skeleton, which carries the weapon sockets, the sweep is linear in
time. `MasterPitchSweep_Ready_Default_Handgrips` (`0x224C47D2FF`) pitches both sockets
2.25°·(tick − 40), so ticks 5…80 → −79.5° … +90° (within 1.2° of linear), and frame 0 is the reference.
Unit 51's −78° … 58° were the hand IK targets on the third-person skeleton, which lag at the top. The
second sweep `0x224C47CAAE` is linear too but spans −64.5° … +76.8°. The FP sweeps `0x51C909DFC` / `E00`
leave the socket still. Reading the normalised parameter as (view pitch + 90°) / 180° matches
`0x224C47D2FF` exactly. The game's own parameter source is still not found, and third-person aim stays
procedural.

**Speed remaps.** Each `PawnSpeed_Speed` reference in the FP nav machine is
`00 08 <crc32 variable>` followed by four `00 10 <f32>` fields. `Normal_Nav` has (0.03, 1.875, 0.001, 1)
and (0.3, 3.4, 0.01, 1). Stairs and gadget states have (0.3, 3.4, 0.01, 1). Sprint `Exotic` has
(2.3, 8.6, 0.5, 2). One reading is input range → output range, (speed 0.03…1.875 → 0.001…1). Another is
min speed, reference speed, then rate clamps. The node type that would decide between them is not
identified, so the nav sway stays on the procedural gait phase.

### First-person items (unit 58)

The FP gadget machine `0x3A46030D56` plays placeholders that a gadget's animation set replaces with its
own clips, the same way weapon sets do (`FP_ITEM_ROLES`, `packages/forge/src/animation/fp.ts`). The role is
the first state name after the placeholder:

| Placeholder   | Role         | State(s)             | Kind       |
| ------------- | ------------ | -------------------- | ---------- |
| `0x7624E7`    | equip        | Equip, Equip_Settle  | throwable  |
| `0x7624F3`    | hold         | Cook                 | throwable  |
| `0x7624EB`    | throw        | High                 | throwable  |
| `0x7624EF`    | throwLow     | Low                  | throwable  |
| `0x329604405` | throwProne   | Prone                | throwable  |
| `0x94A45126`  | trigger      | Trigger, PostTrigger | throwable  |
| `0x6D761C9F`  | equip        | Equip, Equip1        | deployable |
| `0x6D761CAB`  | hold         | NullState, Cook      | deployable |
| `0x762262`    | deploy       | StandDeployFloor     | deployable |
| `0xB1C599C9`  | deployCrouch | CrouchDeployFloor    | deployable |
| `0xB1C5A5B9`  | deployProne  | ProneDeployFloor     | deployable |
| `0xB1C5ABFA`  | deployWall   | StandDeployWall      | deployable |
| `0x94D940B8`  | toDeploy     | Idle_tr_Deploy       | deployable |
| `0x94D940C0`  | fromDeploy   | Deploy_tr_Idle       | deployable |

- **The drone and the drone phone** have no set. They play the machine's own clips: the drone
  `FP_Nav_Stand_Drone_Equip` `0x254CD79D` (1.833 s), its idle `0x254CD7A1` (4.7 s) and the throw `High`
  `0x254CD7A5` (0.6 s; the hand opens at about 0.4 s). The phone (state `ControlTablet_Stand`) plays
  `DroneTablet_Equip` `0x254CE812` (0.9 s), `_Idle` `0x254CE1A2` (9.133 s) and `_Unequip` `0x254CE1A6`
  (0.4 s). The tablet clips hold the hands about 0.35 m apart. They also key two bones that are not in
  the FP rig, `0x1E6431BA` and `0x45C1DF21`; `0x1E6431BA` sits under the spine chain of the 3P skeletons
  1537971799 / 1537971709.
- **Operator record slots:** 5 and 6 are the gadgets, 8 the drone (attackers; defenders' slot 8 has the
  same mesh under another category), 10 the drone phone, 12 the knife. The phone's model is not the
  slot-10 item's own model. Its appearance → prefab ref → entity lists object items, and the phone is the
  skinned one (405370985221, 7 × 12 × 1.6 cm, skinned to its own Root → `b_22E53C03`, the FP rig's camera
  parent). **Unit 71 correction:** slot 10 is the rappel (descriptor "RAPPEL") and 405370985221 is its
  carabiner; the drone phone is slot 16 or the pawn's phone (see unit 71 below).
- **Replay loadout ids.** `round.loadouts` entries name an item by its UI records (kind `0x87CE3D94`):
  `itemUid` and `weaponHash`. The item references them directly, through its base item or through its
  descriptor (kind `0x39FA6E4A`). The replay's own slot numbers are 1 for the drone and 4 / 5 for the
  gadgets, and `weaponSwitch` events carry that `slot`.
- **Model frame.** A gadget's world GLB frame is the FP weapon socket `b_DF9A0D3A` frame (claymore,
  drone, Grzmot, jammer checked on screen). The claymore's deploy clip (1.30 s) carries the socket out of
  the right hand from 0.6 s, and at its end the socket is 1.475 m below the eye. So the clip ends at the
  replay's deploy event.
- **Shields** (Blitz 303618727677) have no animation set.

### Third-person items (unit 61)

Read by `packages/forge/src/animation/fp.ts` (`TP_ITEM_ROLES`, `TP_PHONE_CLIPS`) into fpanim.json
`items[].clips3p` (version 4). Played by `apps/desktop/src/renderer/src/features/characters/tpItems.ts`.

- **Attach bone.** Operator entities (kind `0x3ADFCF6C`) carry property `0x9E110DE3` (type 1). Its value is
  `b_C4C3F53F` in all 40 entities that have it, for example Thermite's `0x5C7752AD` at +6160. In the 3P
  animation skeleton `0x5BAB9657` (datapc64.forge, 63 nodes), `b_C4C3F53F` sits under Spine2 with an
  identity local. Under it is the 3P weapon socket `b_02325860`, bind t (0.170, 0.351, 0.008)
  q (0.043, 0.724, 0.011, 0.688). The operator body models do not have these bones: their skeletons are
  `0x97B6DE48` (107 nodes), `0x1FE7E5975E` and `0x170CB39D82`. Every 3P item clip keys the socket in full
  (rot + pos), so its world transform is Spine2 · socket local.
- **Hands on the socket.** In Ash's claymore 3P hold the hands are rigid in the socket frame: right
  (0.148, −0.042, −0.001), left (−0.182, −0.065, 0.008) m. In Tubarão's GadgetAim sweep the right hand is
  at (0.05, −0.07, −0.06), about 0.10 m from the socket. The item model frame is the socket frame, as in
  first person.
- **Roles.** The gadget sets also substitute 3P placeholders. The machines below are under graph root
  `0xBD168A52D`.

  | Placeholder    | State (machine)                                           | Role           |
  | -------------- | --------------------------------------------------------- | -------------- |
  | `0x2354181C07` | GadgetAim / Throwable / EHealMonitor (`0x30ACF6CC19`)     | `aim`          |
  | `0x30ACF6CC1B` | GadgetAim, crouched: socket 0.55 m lower (`0x30ACF6CC19`) | `aimCrouch`    |
  | `0x654EC1A5`   | Default / Equip (`0x2BA06426E5`)                          | `equip`        |
  | `0x10C70B84C9` | ThrowHigh (`0x2BA06426E5`)                                | `throw`        |
  | `0x10C70B84CE` | ThrowLow (`0x2BA06426E5`)                                 | `throwLow`     |
  | `0x76225C`     | DeployGroundStand (`0x28C22BBC68`)                        | `deploy`       |
  | `0x654ED34A`   | DeployGroundCrouch (`0x28C22BBC68`)                       | `deployCrouch` |
  | `0x654ED346`   | DeployGroundProne (`0x28C22BBC68`)                        | `deployProne`  |

  Claymore set `0xBD168A428`: aim `0x30ACF6DA40`, equip `0x909E05536` (0.8 s), deploy `0x909E05252`
  (1.3 s). Tubarão's canister set `0x5D5EB3BDB3` (item 399508320710): aim `0x5D5EB3C4F0`, throw
  `0x5D5EB3C505` (0.5 s). The claymore's
  `0x654EC19D` → `0x909E05532` (3.7 s, hands rigid on the socket) is not referenced by any graph record.
  It is left out.
- **Aim sweeps.** These are 0.667 s (80 ticks) and frame 0 is a reference pose. The weapon sweeps follow
  socket pitch = 2.25° × (tick − 40) to within 1.2°:

  | Tick | Master `0x224C47D2FF` | 556xi `0x23541BAD9E` | 2.25° × (tick − 40) |
  | ---- | --------------------- | -------------------- | ------------------- |
  | 10   | −68.7°                | −68.6°               | −67.5°              |
  | 20   | −45.6°                | −45.6°               | −45.0°              |
  | 30   | −22.1°                | −22.1°               | −22.5°              |
  | 50   | 21.7°                 | 21.7°                | 22.5°               |
  | 60   | 45.0°                 | 45.0°                | 45.0°               |
  | 70   | 68.4°                 | 68.3°                | 67.5°               |
  | 80   | 90.0°                 | 89.9°                | 90.0°               |

  The weapon sets substitute the master sweeps (556xi: `0x224C47D2FF` → `0x23541BAD9E`, `0x224C47CAAE` →
  `0x23541BAAD8`). The gadget sweeps do not hold the item level: Tubarão's socket goes from −14° to +28°.
  Its head rises evenly, about 1.4° per tick. They are sampled with the weapon mapping.
- **Throws.** The 3P throws have no release key; their only event is `0x8800001` at tick 0. The right
  hand leaves the socket between 0.1 and 0.2 s (0.7 m away at 0.2 s).
- **Throws a set leaves alone.** The nitro cell set `0xBD168A40E` (item 399508304869) substitutes the 3P
  aim, the trigger (`0x61240C63`) and the prone throws (`0x10C70B84C4`, `0x42093618`, `0x32960B2C8`, under
  the machine's Throw group: Stand_Cr_ProneBelly, ProneBelly, ProneBack). It does not substitute
  ThrowHigh or ThrowLow. The placeholders are real throws: in `0x10C70B84C9` (0.5 s) the right hand is
  0.76 m from the socket at 0.2 s, like the canister's `0x5D5EB3C505` (0.70 m). A throwable whose set
  has 3P clips but no standing throw therefore plays the machine's own (`TP_THROW_CLIPS`). Ela's Grzmot set
  has a ThrowHigh but no ThrowLow, so its low throw is the placeholder too. The throwables' 3P equip
  gets no such fallback. The machine also has an Equip_And_Cook state, and which equip state a throwable
  takes is not decoded. The Default / Equip placeholder `0x654EC1A5` holds the item in both hands.
- **Right-hand target `b_2E1DC9B9`.** It is a child of the socket (bind t (0.099, −0.008, 0.001)) and
  stays 0.04–0.11 m from the right hand in every 3P item clip checked (the canister, nitro and claymore
  aim sweeps, both throws and the equip). In the claymore hold the item is centred between the hands on
  the socket while `b_2E1DC9B9` is at the right hand, so it is the hand's target, not the item's attach.
  In the canister's aim sweep it sits on the socket (the item is in the right hand).
- **Drone phone (3P).** Machine `0x2BA06426E5` has a state group "Drone" (Idle / StartUsing / StopUsing).
  Its Stand_Cr_ProneBelly state plays `0x254CCDE3` (8.6 s) and the prone `0x3296094F8` (2.667 s).
  ProneBack plays `0x32960A0D1`. The camera-device machine `0x3465065303` (Equipping_Camera /
  Camera_Equipped `0x254CEE2B`, `0x10A60A30D`) turns the socket 60–85° sideways, so it is not the phone
  hold.
- **Phone attach: not in the data** (unit 71: 405370985221 is the rappel's carabiner, not the phone; the
  phone and its frames are in the unit 71 section). The phone object 405370985221 is a rigid mesh on its own skeleton
  `0x5E3D12D166` (Root → `b_22E53C03`, identity). It sits in entity `0x1B1803E3` together with a rappel
  device, its skeleton `0x1B180614` (9 nodes) and its graph `0xBD168A51A` (Core_RappelDevice_SM). The
  entity's matrix is a 90° turn about Z, and no bone hash is stored. `b_45C1DF21` is not in any skeleton
  record of the datapc64 forges. The FP DroneTablet hold keys it constant at (0.224, −0.170, 0)
  q (−0.236, 0.667, 0.236, 0.667), and keys `b_1E6431BA` at identity.
- **Knife: model found, attach not.** The slot-12 item (Thermite 243887658309) has a model: mesh
  `0x670DE9FE76`, bound to its own Root. Its records hold no bone hash. The knife clips key the left-hand
  prop bones: 3P Knife_Hit `0x75683002` keys `b_D5ADDA99` pos (8 values) and `b_D450C1AE`; FP `0x7568227D`
  keys the same two. No record ties the knife to one of them (unit 71: `b_D5ADDA99` is
  `SOCKET_ATT_LHand` by name, and the knife is drawn on it).
- **Lean.** Machine `0x30ACF6CC19` has `Master_PitchSweep_LeanRight` `0x235418A05B`, and
  `0x2FAECB2387` has `Leaning_Mirrored`. Lean is a right-lean pitch sweep that the game mirrors for the
  left. Unit 64 decoded it: see the next section.

### Third-person aim, ADS and lean (unit 64)

Read by `packages/forge/src/animation/fp.ts` (`TP_WEAPON_CLIPS`, `tpWeaponRoles`, `parseMirrorTable`) into
fpanim.json `weapons[].clips3p` and `mirror` (version 5). Played by
`apps/desktop/src/renderer/src/features/characters/tpAim.ts`.

- **The 3P aim machine `0x404D72D69C`.** Its "Master_PitchSweep" tree contains:
  - the master sweep `0x224C47D2FF` in four nodes (two 0 / 1 blends on `0x12E2CE59`);
  - the right-lean sweep `0x235418A05B` in two nodes;
  - the one-hand sweep `0x23541B7C6B` and the handgrips `0x224C47CAAE` ×2.

  `PawnLean_Lean_Angle` is tested against 0. The left side runs the tree as "Leaning_Mirrored", with
  `PawnWeapon_MirrorDampTime` (999999 / 0.8).

  The prone tree "Master_PitchSweep_prone" plays `0x279FB8CDF6` / `EF` / `E8` / `E1`, with remaps
  [−90, 90] → [0, 1] and [−45, 45] → [0.35, 0.65]. `E8` lies like the prone idle `0x962D3E58`: Hips 0.50 m
  behind the root, head in front. A named "MPS_prone_EGScanner" state plays `0x656E5999EC` /
  `0x656E58BBB8`.

  Of 1011 animation sets, 180 substitute the master sweep, 10 the lean sweep, 8 the prone sweep `E8`, and
  none the ADS offset below.
- **ADS: the Match Replay offset.** The 3P aim machine has no ADS pose. The reload machine
  `0x3465065302`'s ADS transition `0xBDBCBDA6` moves the socket at most 3.3 cm and back. The theater
  machine `0x5EB9FAC77A` has "ADS_adjustement_and_tilt" / "Theater_ADS_Offset", which plays `0x60946D67BC`
  (40 ticks):
  - Only the 3P socket moves, by (+20, −44, −1) mm in the Spine2 frame (48 mm), with no rotation. Apart
    from the right index finger, nothing else moves.
  - The machine's variables are the hand-to-gun IK weights.
  - It also has "Theater_MasterPitchSweep_Pistol" `0x5EB9FA58EA`.
- **The bone mirror table.** The pawn animation record `0x5C7752AD` names skeleton record `0x63E98316`
  right before the 3P animation skeleton `0x5BAB9657`. The record holds 36 objects of type `0x0C8755FC`:
  `<type> <bone hash> <mirror bone hash> <u32 mode>`.

  | Mode | Bones                                                                                                            |
  | ---- | ---------------------------------------------------------------------------------------------------------------- |
  | 1    | Root, `b_A9CEFD4A`, `b_22E53C03` (self)                                                                          |
  | 2    | Hips (self)                                                                                                      |
  | 4    | Spine, Spine1, Spine2, Neck, Head (self); 27 Left / Right pairs: legs, arms, hands, 15 finger and 4 InHand bones |
  - **Names:** all 27 pairs follow the Left ↔ Right name rule.
  - **Bind:** on `0x5BAB946D` the largest pair asymmetry is 0.02 mm, and every pair's frame correction
    (M R_partner M)ᵀ R_bone, with M = diag(−1, 1, 1), is 180.0°. So bind-relative deltas mirror by
    swapping the pair and reflecting: q → (x, −y, −z, w), p → (−x, y, z).
  - **An authored pair:** the "Stealth" state's authored leans `0x2FAEC84F55` (right) and `0x2FAEC84F4E`
    (left). The mirrored right lean equals the left lean at tick 40 within 0.1 mm / 0.19° on all 14 body
    bones. The gun arm differs, because the authored left lean keeps the gun right-handed. The ends of the
    sweep differ (25–144 mm).
  - **Not mirrors:** the other authored left / right pairs checked (`0x2FAEC84F71` / `6A`,
    `0x5B4CA6178A` / `83`, `0x674E200B88` / `0x672A5A8721`, `0x6A407FAC8A` / `91`). Nor are the 3P
    Holster / Draw clips and their "_M" variants in `0x3465065304`.
- **Locomotion carry.** The locomotion clips key the 3P socket, so they carry the gun themselves:
  - The sprint cycle `0x2D32C41EC6` holds it at −20.7…−34.4° pitch and −6.6…−37.4° yaw.
  - Walk `0xBFCB16A1`, run `0xD8A733405`, crouch idle `0x29C0FCB672` and crouch walk `0x29C0FCB679` hold it
    at ≈0° pitch (level).
- **Replay lean.** The view track's `lean` is 0 (none), 1 (left) or 2 (right). The FP HUD shows it as a
  step. The camera eases it (`leanKeys`, classic, 0.18 s), and the 3P lean uses the same keys.

### Third-person holster, draw, shields and the mirror damp (unit 68)

Read by `packages/forge/src/animation/fp.ts` (`TP_WEAPON_CLIPS`, `TP_SET_ONLY`) into fpanim.json
`weapons[].clips3p` (version 6). Played by `apps/desktop/src/renderer/src/features/characters/tpSwitch.ts`
and `tpAim.ts`.

- **The holster / draw machine `0x3465065304`** (40,063 B, 22 variables, among them
  `PawnWeapon_EquipState`, `PawnWeapon_Anim_Total_Time`, `PawnLean_Lean_Angle`,
  `PawnWeapon_Shield_Is_Equiped`, `PawnPosture_Posture_Type`, `PawnGroundNav_ProneStance`).
  - `PawnWeapon_EquipState == 1` (int condition) enters "Holster". Transitions blend 0.1 s. The
    Holster → Draw transitions test `PawnLean_Lean_Angle` against −90 and +90.
  - Every Holster / Draw play node binds `PawnWeapon_Anim_Total_Time`: the clip runs over the game's own
    switch time, not at its own rate.
  - States and clips (post-order; each state has a twin clip that poses the body within 3 mm and differs
    only in helper bones `b_59B3A6EA` … and curves `0xFFFFFF01` / `04` / `05` / `0B` / `0C`):

    | State                                | Clips                           |
    | ------------------------------------ | ------------------------------- |
    | Holster, Holster_M                   | `0xBDBCB102` + `0x3EE830ED89`   |
    | Holster_Pistol, Holster_Pistol_M     | `0xBDBCB0FA` + `0x3EE830ED7B`   |
    | Holster_Mac11, Holster_Mac11_M       | `0xBDBCB102` + `0x3EE830ED7B`   |
    | Draw, Draw_LauncherFromBack          | `0xBDBCB106` + `0x8D174628F`    |
    | Draw_Pistol, Draw_Mac11              | `0xBDBCB106`                    |
    | Draw_M / Draw_Pistol_M, Draw_Mac11_M | `0x3EE830ED90` / `0x3EE830ED82` |
    | Draw_Shield_Equipped                 | `0x3DEE7F0680`                  |
    | prone (belly) holster                | `0xE5E9F280B`                   |

  - What the clips do (all 0.833 s, on `0x5BAB946D`, the 3P socket `b_02325860`):
    - `0xBDBCB102` (rifle holster): the socket stays on the chest (pitch 0, z 1.14 m); the right hand
      leaves it for the hip (hand–socket 0.17 → 0.46 m).
    - `0xBDBCB0FA` (pistol holster): the socket swings to the right thigh, pitch 0 → −73°, z 1.16 → 0.64 m.
    - `0xBDBCB106` (draw): from a low ready (pitch −39°, yaw 21°) to level by 0.6 s, ending on the master
      rest pose.
    - `0xBDBCB0FE` / `0x3EE830ED82` (thigh draw): the pistol holster reversed, from pitch −76°, z 0.74 m.
    - `0x3DEE7F0680` (shield draw): from pitch −72°, yaw −62° to level at 0.8 s.
    - `0x8D174628B` (0.40 s) / `0x8D174628F` (0.80 s): holster onto and draw from the back (launchers).
  - Sets: 21 replace the draw `0xBDBCB106` (11 with the thigh draw `0xBDBCB0FE`, e.g. Mute's SMG-11
    `0xBD168A329`, Gridlock's secondary `0x1F345FA6F8`); 6 the rifle holster (`0x63DEC3CB7C` with the
    pistol holster, the launcher set `0xBD168A3FD` with the back holster and draw); 2 the pistol holster.
  - The variable that picks Holster / Holster_Pistol / Holster_Mac11 is not in the machine: none of its
    variables is a weapon class. Not decoded.
- **Replay switch timing** (Outback R02 + Chalet R02, 141 switches). The inventory's held slot
  `0xEB28D56F` is 0 for a span before a weapon → weapon switch; the switch event comes when the new slot
  appears. Empty spans: primary → secondary 0.687 / 0.706 / 1.018 s (min / median / max, n 12; 3 switches
  have none), secondary → primary 0.999 / 1.024 / 1.270 s (n 11; two spans of 6.0 and 52.3 s left out),
  gadget → weapon 0.14–0.18 s, weapon → gadget none. The spans cluster per weapon: to a handgun
  0.687–0.709 s (8: P12, D-50, Bailiff 410 and others), to a machine pistol 0.985–1.018 s (4: SMG-11 ×2,
  SMG-12, Bearing 9), which fits the machine's separate Holster_Mac11 state; to the primary 1.00–1.03 s (7)
  or 1.15–1.27 s (4: IQ's G8A1 1.26–1.27 s, Noor's Commando 9, Hibana's primary). Launchers (Ash's and
  Grim's slot 4): weapon → launcher 1.15–1.17 s, launcher → weapon 1.08–1.12 s. A
  span that returns to the same slot (vault, reinforce) is not a switch. The first shot after a switch is
  0.42 s later at the earliest, the first ADS zoom 0.04 s. RoundData keeps only the event: the span start
  is not exposed (unit 02's `deriveSwitches` drops the 0 samples), and the IK track's `held` changes only
  at spawn.
- **Shields: the one-handed sweep.** `0x23541B7C6B` sits in "Master_PitchSweep" next to the master sweep,
  in one node (the master and lean sweeps have two each, plain and mirrored). The placeholder turns the
  socket −90…+90° with both hands still. 16 sets replace it; Blitz's P12 set `0xBD168A2D5` replaces only
  it (→ `0x243CA791BE`, the right hand 74 mm from the socket over the whole sweep), so before unit 68 the
  P12 played the two-handed master sweep. `PawnWeapon_Shield_Is_Equiped` is a variable of both machines.
- **Shotguns, LMGs, pistols.** The aim machine has no weapon-kind branch for them: each weapon's own set
  replaces the master sweep (Mute's M590A1 `0xBD168A311` → `0x23541BAFD5`, Ash's M1014 `0xBD168A2DB` →
  `0x23541BAFDC`, Thermite's pistol `0xBD168A2D7` → `0x23541BAE8C`). Tubarão's secondary set `0xBD168A2E1`
  replaces no 3P clip.
- **The theater pistol sweep** `0x5EB9FA58EA` is only in the theater machine `0x5EB9FAC77A`
  ("ShoulderSocket" = {`0x224C47D2FF`, `0x5EB9FA58EA`}, a transition with no variable condition, vars
  `TheaterIsCinematic`, `TheaterAnimTime`, `TheaterAnimID`). The in-game aim machine never references it.
- **Prone sweeps.** "Master_PitchSweep_prone" plays the handgrips `0x224C47CAAE` and each of `F6` / `EF` /
  `E8` / `E1` twice: a play node with flag 1 (mirrored), then one with flag 0. Parameters in its block:
  `PawnRotation_Aim_pitch` [−90, 90] → [0, 1] and `PawnRotation_Aim_pitch` [−45, 45] → [0.35, 0.65] (both on
  the pitch, not the yaw: `PawnRotation_Aim_yaw` does not occur between offsets 45349 and 49281),
  `PawnGroundNav_ProneStance`, `PawnWeapon_IsAimingScalar`, `PawnWeapon_MirrorDampTime`. The four are pitch
  sweeps (2.25°/tick, frame 0 the rest pose) with the same barrel direction, so they are not yaw clips:
  - `E8` / `E1`: on the belly (Hips 0.50 m behind the root, feet at −1.35 m, head in front);
  - `F6` / `EF`: on the back (feet 1.1 m in front, head 0.2 m behind, torso raised, torso yaw −173°);
  - within a pair the socket differs by up to 164 mm and its roll above +20° (at +45°: E8 roll 18°, E1
    24°); the hands differ. Set `0x59DED8AC8C` replaces F6 and EF with one clip and E8 and E1 with
    another; set `0x56760B55F3` only EF and E1. The pair selector is not decoded.
  - Prone view-to-body yaw (3 rounds, 1321 prone samples): 92 % within ±7.5°, 75 samples at −105°.
- **`PawnWeapon_MirrorDampTime`** has the declared default 0.15 s in `0x404D72D69C`'s variable table
  (`6A 4E 2D B8 03 60 00 10 <f32>`; `PawnRotation_Aim_BodyPitchSpeed` 0.12). In the parameter block it is
  followed by `f(999999) 00 01 00 f(0) 00 01` and `f(999999) 00 01 00 f(0.8) 00 01`; their meaning is
  not decoded.

### Held models: knife, drone phone, shield (unit 71)

- **Attach bone names.** Record `50757935782` (kind `0xD6FFC33C`, 21 669 B) holds attach names such as
  `SOCKET_ATT_RHand_To_SOCKET_ATT_LHand`, `GunBone_To_SOCKET_ATT_LhandGun`, `HackerTablet_To_SOCKET_ATT_RHand`
  and `Shield_To_SOCKET_FP_Shield`. Bone hashes are CRC32 of the names: `b_D5ADDA99` = `SOCKET_ATT_LHand`,
  `b_0A7DF37A` = `SOCKET_ATT_RHand` (both in the FP / combined skeleton `0x5BAB946D`, under the hands),
  `b_53A4F2D1` = `SOCKET_ATT_LHandGun`, `b_3A95D1C8` = `SOCKET_ATT_RHandGun` (3P skeleton `0x5BAB9657`; the
  record spells them `Lhand` / `Rhand`, the hash matches the capitalised form) and `b_59B3A6EA` =
  `SOCKET_FP_Shield` (`0x5BAB946D`, Root → `b_22E53C03` → `b_A9CEFD4A` (camera) → `b_88A408A0` → it).
- **Knife (data).** The operator's slot-12 item (a weapon item, kind `0x1C5C0E2D`; Thermite 243887658309,
  Tubarão 399508305160: one rigid mesh bound to its Root with an identity inverse bind, 0.247 × 0.05 ×
  0.02 m along x, 1500 triangles). Every melee clip keys `SOCKET_ATT_LHand` to one constant grip: 3P
  Knife_Hit `0x75683002` pos (0.072, 0.030, 0.054) rot (0.450, 0.484, −0.483, 0.575), FP `0x7568227D`
  (0.067, 0.030, 0.051) (0.502, 0.421, −0.507, 0.561); bind (0.053, 0.028, 0.005) (0.714, 0.699, −0.019,
  −0.023). The knife's model frame is that bone's frame.
- **Drone phone (data).** Slot 10 of an attacker's operator record is the rappel: its base item's
  descriptor `423856378` reads "RAPPEL", and its entity `454558691` holds the grappling hook
  387135447037 (0.31 × 0.43 × 0.31 m), an object without a mesh and the carabiner 405370985221 (skinned
  to `b_22E53C03`). The phone is an object item (kind `0x39FF90CE`): the pawn config `664322146` (kind
  `0x85B0AF13`) references 292559241702 @3991, defenders' operator records hold a slot-16 phone
  (e.g. 307636113268) that references 292559241702 @115, and attackers' records have no slot 16. The
  appearance `84704896344` → prefab ref `84704943305` → entity `91863584200`, whose graph is
  `Dokkaebi_LogicBomb_HackedPhone_FPTP_SM` (`81595905763`). The model: 0.08 × 0.14 × 0.02 m, 2499
  triangles, screen normal along model z, long axis along model y, its own 10-bone skeleton (root
  `b_B1D7F50A`). Only the hacked-phone clip `0x15C03B89E1` keys its bones (no pawn bone).
- **Drone phone frames (data + judgement).** FP DroneTablet hold `0x254CE1A2` (camera frame, t = 1 s): the
  FP socket `b_DF9A0D3A` at (0.003, 0.143, −0.011), x (0.01, 0.06, 1.00), y (−1.00, −0.01, 0.01), z (0.02,
  −1.00, 0.06); `SOCKET_ATT_LHand` (−0.093, 0.162, −0.089), `SOCKET_ATT_RHand` (0.084, 0.153, −0.097); the
  wrists 0.26 m apart. The phone on the socket is landscape, its screen towards the eye, between the
  attach bones. 3P drone-use loop `0x254CCDE3` (root frame): both gun attach bones on the 3P socket
  `b_02325860` within 1 mm at (0.09, 0.22, 1.27), axis-aligned: the phone lies screen up at the chest.
  That the phone's frame is the socket's is the judgement every socket item makes.
- **Shield (not in the data).** The shield item (Blitz 303618727677, 0.69 × 0.17 × 1.09 m, plate in the
  model x–z plane) has a held prefab whose skeleton `3312494874` places the plate bones `b_F34D556A`
  (bottom), `b_6A4404D0` (top) and `b_AC29D80B` at rot (−0.335, 0.386, 0.555, 0.656) about its Root. With
  that Root on `SOCKET_FP_Shield` the plate lies flat in Blitz's clips: FP hip `0x10A607F7D` bottom (−0.42,
  0.36, 0.11) top (0.50, −0.08, −0.18) normal (0.17, −0.26, 0.95); FP ADS likewise; 3P ready / drawShield
  leave the FP socket at its bind (1.98 m up). `SOCKET_FP_Shield` and `b_D450C1AE` coincide in the FP hip
  (0.110, 0.127, −0.094). No clip keys the plate bones (only `b_80643B9A`, a hinged part, in 5 clips of
  `datapc64_ondemand_playgo.forge`), and no decoded record carries the socket-to-shield offset.

### Rappel (unit 127)

**Machine `0x2BA06426E7`** (kind `0x49B72A1D`, `datapc64.forge`, 231 KB, 343 clip refs) is the third-person
rappel graph. Its variables include `IsRappel_V2`, `IsRappel_Modernized`, `PawnRappel_State`,
`PawnRappel_Stance`, `PawnRappel_FastDescent`, `PawnRappel_CornerTurnSprint` / `CornerTurnAngle`,
`PawnRappel_YawQuadrant`, `PawnRappel_In_Out_Type`, `PawnRappel_Breach*`, `PawnRappel_Distance` / `Angle`,
`PawnSpeed_Speed` and `PawnRotation_Aim_yaw`. It holds a V1 block and two V2 blocks (from @88782). Related
machines: `0x404D72D69C`, `0x377F2536BB`, `0x235418149B`, `0x28C22BBC68`. The melee machine has
`Rappel_Floor_Hit` and the death machine a rope branch (`PawnRappel_Stance`). The device's own graph is
`0xBD168A51A` (Core_RappelDevice_SM) in entity `0x1B1803E3` (see the drone-phone notes above).

Navigation clips by state (post-order groups of `anim graph 0x2BA06426E7`):

| Stance | Role (library)      | State                                          | Clip                  | Duration      |
| ------ | ------------------- | ---------------------------------------------- | --------------------- | ------------- |
| Seated | idle                | `RappelSeated_BasePose`                        | `0x243CA768FE`        | 2.33 s        |
| Seated | upSlow / upFast     | `Seated_Move_Up_Slow` / `_Fast`                | `0x243CA768CD` / `C6` | 2.67 / 1.00 s |
| Seated | downSlow / downFast | `Seated_Move_Down_Slow` / `_Fast`              | `0x243CA768E9` / `E2` | 2.17 / 1.00 s |
| Seated | right / left        | `RappelSeated_MoveRight` / `MoveLeft`          | `0x243CA768D4` / `DB` | 0.97 / 1.00 s |
| Seated | fastDescent         | `Fast_Descent` (after `Seated_Move_Down_Fast`) | `0x2BA0659BBC`        | 1.33 s        |
| Aussie | idle                | `RappelAussie_Idle`                            | `0x243CA7693D`        | 2.33 s        |
| Aussie | upFast / downFast   | `Aussie_Move_Up1` / `Aussie_Move_Down`         | `0x243CA76913` / `2F` | 1.00 / 1.00 s |
| Aussie | right / left        | `Aussie_Move_Right` / `Aussie_Move_Left`       | `0x243CA7691A` / `21` | 0.90 / 0.73 s |
| Aussie | fastDescent         | `Fast_Descent` (after `Aussie_Move_Down`)      | `0x2BA0659BC5`        | 0.67 s        |

Not packed: `RappelStop` (`0x243CA768B8`, 0.33 s; Aussie `0x243CA76936`); `RappelSeated_BasePose_NoContact_2`
(`0x2A2F61D2`, 6.67 s); the free idles (`0x2882402C`, Talon variants); sprint (`0x5E8BE73C30` / `37`); entry
(`RappelSeated_Entry` `0x243CA768F7` 2.30 s, V2 random `0x5D4EDCC745`, `0x5F584CC44B`, `0x5E7D6F62E5`,
`0x5F584CC452`; `EntryFromWindow` `0x28C22AC84E` 2.17 s; `EntryFromBalcony` `0xB1FA2275`; Aussie
`EntryFromEdge` `0x28C22AC800` 3.83 s, V2 `0x5D652FF3A8` / `0x5E80D5BD52`); detach (seated `0x28C22AC86A`,
`0x28C22AC840`, `0x243CA768F0`, V2 `0x5D4EDFDF76`, `0x5D4EDDDFF0`, `0x5D4EDDDC36`; Aussie `0x28C22AC823`,
`0x28C22AC81C`, `0x28C22AC7F2`, V2 `0x5D84418ED0`, …`C8B`, …`974`); breach (`RappelSeated_BreachFromFront`
`0x55888869C6` / `0x28C22AC863`, 3.83 s); stance changes (`RappelAussieFree_tr_Seated_Front` ends with
`0x243CA76905`, 1.47 s, Aussie → seated; `…_Front1` with `0x243CA768B1`, 1.10 s, seated → Aussie). The entry,
detach and stance-change clips start in one pose and end in another while their root frame stays put, but the
replay turns the pawn frame in 0.15–0.35 s (rec-format.md §2.6), so their timing can't be matched to it.

**Frame.** Every rappel clip is authored in the pawn frame on the rope, which is the replay's tilted body
frame: +Y along the wall (up seated, down Aussie), +Z out of the wall, the feet on the wall. Measured on
Thermite's rig (`.claude`-local `measure` scan): the seated base pose has Hips (−0.10, −0.51, 0.85), Head
(−0.05, 0.05, 0.99), feet (±0.3, −0.83, 0.15) and hands at z 0.6–0.86 (towards the wall); the Aussie idle has
Hips (−0.06, −0.56, 0.73), Head (−0.01, −0.12, 1.16) and the feet at y −1.17 (above the Hips in the world).
In both stances the head is towards +Y of the Hips, so the two base poses blend into each other while the
frame turns over. Every clip carries the 3P weapon socket track (`0x02325860`). The clips are authored in
place: no root motion, so the renderer times their cycles by the replay's distance along the wall.

**The pawn bone.** Those positions are on the full skeleton (Root → `b_22E53C03` → Hips). The rappel clips
rotate the pawn bone `b_22E53C03` (seated base pose: ≈ −80° about +X; Aussie up: ≈ −32°) and pose the Hips
under it, while locomotion leaves it alone. The characters' skinned skeletons (`manifest.json` bones) start
at the Hips, so the renderer applies the pawn bone's blended rotation itself; without it the hanging body
comes out turned over by ≈ 170° about the wall's horizontal axis (head down, legs in the wall).

## 4. Packed library (`anims/`, contract `packages/shared/src/contracts/animation.ts`)

- **`library.json`** (`AnimLibrary`):
  - `format: 'r6-anims'`, `version` (`ANIM_LIBRARY_VERSION` = 2 since unit 49), `builtAt`, `fingerprint`;
  - `bin: 'clips.bin'`;
  - `clips[]` (`AnimClipInfo`: uid, state name, duration, offset and length in the bin, track count,
    phase times);
  - `melee[]` (`AnimMeleeClip`: kind × posture × outcome → clip index);
  - `locomotion[]` (`AnimLocoClip`: set, gait, direction, measured speed, `lead` phase, `lift` → clip index), `actions[]` (`death` → clip index) and `reference` (bind Hips height of the measuring rig, 1.01 m) — unit 49;
  - version 3 (unit 51):
    - `deaths[]` (`AnimDeathClip`: cause, posture, hit side, zone, motion, measured `fall` / `travel` / `rest`, state path → clip index);
    - `deathParams` (1.5 / 3.01 m/s, ±90°);
    - `actions[]` gains `dbnoEntry` (by posture), `dbnoIdle`, `dbnoCrawl` (by direction) and `revive`.

    Readers still accept version 2. It has no deaths, so the renderer keeps unit 49's death and the procedural DBNO;
  - version 4 (unit 54): `fp` (`AnimFpLibrary`):
    - `skeleton` (`0x5BAB946D`, parents first: hash, parent, bind-local t / q);
    - `bones` (camera, FP and third-person weapon sockets);
    - `clips` (generic FP role → clip index);
    - `melee` (FP knife / punch, hit / miss);
    - `sprintSpeed` (4.5 m/s).

    `AnimClipInfo.events` lists a clip's `0xFFFFFFA0` keys for the FP clips. A library without `fp` keeps the procedural viewmodel;
  - version 5 (unit 127): `rappel` (`AnimRappelLibrary`: seated / Aussie role → clip index, the table above),
    packed after every other clip, so the earlier clips keep their indices and bytes. `stats.rappel` and
    `stats.rappelInMachine` count the clips and how many the rappel machine still references. A library
    without `rappel` hangs an upright stand-in by its Hips instead;
  - `stats`.
- **`characters/<hero>/fpanim.json` + `fpanim.bin`** (`FpAnimAsset`, unit 54, own `FP_ANIM_VERSION` = 2):
  - per weapon item: slot, set uid, and role → clip index (`hip`, `ads`, `reload`, `tactical`, `fireHip`, `fireAds`, `draw`);
  - clips packed as in `clips.bin`, with phases and events.

  Version 4 (unit 61) adds `items[].clips3p`. Version 5 (unit 64) adds `weapons[].clips3p` (`ready`, `leanRight`,
  `readyProne`, `adsOffset`) and `mirror` (the bone mirror table, `[hash, mirror hash, mode][]`). Version 6
  (unit 68) adds the 3P roles `holster`, `holsterPistol`, `draw`, `drawShield` and, only where the set
  replaces it, `oneHand`.

  Built with the character and topped up on an otherwise cached build: about 0.3 s for the first operator (the set scan), then a few ms each. Sizes: 665 KB (Tubarão), 502 KB (Thermite).
- **`clips.bin`**: packed clips back to back. Each clip is:

```
+0  u32 magic 'R6AC' (0x43413652) · +4 f32 duration (s) · +8 u16 track count · +10 u16 tick rate (120)
per track: u32 bone · u8 kind (0 rot, 1 pos, 2 scalar) · u8 0 · u16 K
           · K × u16 ticks · pad to 4 · K × width × f32 (rot 4, pos 3, scalar 1)
```

- Key → value maps and shared sets are expanded, so every track carries its own ticks.
- u8 and u64 tracks are dropped; the phases live in `library.json`.
- This build: 21 clips, 776,972 bytes, built in about 0.2 s from a fresh forge index (version 1). Version 2
  (unit 49): 46 clips, 1,666,868 bytes, about 1 s (the reference rig and the measurements). Version 3
  (unit 51): 207 clips, 9,792,828 bytes, about 0.7 s; 139 death entries and 27 DBNO / revive actions. The
  leg and arm zone clips are not packed, because the replay cannot select them. Version 4 (unit 54): 220
  clips, 11,030,572 bytes, about 0.9 s; the 13 FP clips (9 generic, 4 melee) take 1,237,744 bytes. Version 5
  (unit 127): 234 clips, 11,545,184 bytes; the 14 rappel clips take 514,612 bytes, and the first 220 clips and
  11,030,572 bytes are identical to version 4 (`anim melee` and `anim loco` unchanged but for the stats).

## 5. Open questions

- The opaque region between the time sets and the track list: the `0x6F697D77` sub-object and longer
  variants.
- The 8-byte pads in the track list, the gap contents before T, and the exact meaning of the block size
  field.
- The u64 event words (`0xFFFFFFA0` / `A1` / `C0` / `D2`) and most scalar curves. Unit 54 identified only
  `0xFFFFFFA0` id `54525971`, the ammo refill of the reload clips.
- The rate field (0.95 in 430 clips).
- The node types of the locomotion machine's speed remaps (which values split walk / run and which scale
  the playback rate) and the transition blend times. Unit 51 decoded the direction samples, the sprint
  gate (3.55 m/s) and the death / DBNO selection. Unit 54 found the remap record layout (a variable then
  four floats), but not its node type.
- The compare operator in condition records.
- Throw release times (no key in the throw clips). The source of the aim sweep's normalised parameter: unit 54
  measured the sweep as linear in weapon pitch.
- The one-handed pistol sets' own sprint, idle and nav clips: the machines that play `0x6D763671` /
  `0x10B180D2E` reference them through no named state found.
- Weapon switch to and from gadgets: the draw clip plays on any switch.
- The 3P aim machine: the damp law behind `PawnWeapon_MirrorDampTime` (0.15 s; the `999999` / `0.8`
  operands), what selects within the prone pairs (`E8` / `E1`, `F6` / `EF`) and when the back pair plays,
  and the [−45, 45] → [0.35, 0.65] pitch remap's node. Unit 68.
- The holster / draw machine: what picks Holster / Holster_Pistol / Holster_Mac11, and the game's
  `PawnWeapon_Anim_Total_Time` for a draw (the replay gives the holster span only, and RoundData not even
  that).
- Which 3P equip state a throwable takes (`Equip_And_Cook` / `Nav_FragGrenade_Cook` in `0x2BA06426E5`).
