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
  the node parameters (not decoded).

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

## 4. Packed library (`anims/`, contract `packages/shared/src/contracts/animation.ts`)

- **`library.json`** (`AnimLibrary`):
  - `format: 'r6-anims'`, `version` (`ANIM_LIBRARY_VERSION` = 1), `builtAt`, `fingerprint`;
  - `bin: 'clips.bin'`;
  - `clips[]` (`AnimClipInfo`: uid, state name, duration, offset and length in the bin, track count,
    phase times);
  - `melee[]` (`AnimMeleeClip`: kind × posture × outcome → clip index);
  - `stats`.
- **`clips.bin`**: packed clips back to back. Each clip is:

```
+0  u32 magic 'R6AC' (0x43413652) · +4 f32 duration (s) · +8 u16 track count · +10 u16 tick rate (120)
per track: u32 bone · u8 kind (0 rot, 1 pos, 2 scalar) · u8 0 · u16 K
           · K × u16 ticks · pad to 4 · K × width × f32 (rot 4, pos 3, scalar 1)
```

- Key → value maps and shared sets are expanded, so every track carries its own ticks.
- u8 and u64 tracks are dropped; the phases live in `library.json`.
- This build: 21 clips, 776,972 bytes, built in about 0.2 s from a fresh forge index.

## 5. Open questions

- The opaque region between the time sets and the track list: the `0x6F697D77` sub-object and longer
  variants.
- The 8-byte pads in the track list, the gap contents before T, and the exact meaning of the block size
  field.
- The u64 event words (`0xFFFFFFA0` / `A1` / `C0` / `D2`) and most scalar curves.
- The rate field (0.95 in 430 clips).
- The parameters of blend-tree nodes (locomotion speed and direction, aim pitch). Without them the
  locomotion and aim clips can't be placed in a blend.
