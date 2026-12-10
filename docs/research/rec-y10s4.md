# `.rec` Y10S4 (`version` = `Y10S4_01`, `code` 9429324)

How Y10S4 replays differ from the Y11S3 layout in [rec-format.md](rec-format.md), and how the full parser
reads them. Until this note, Y10S4 was routed to the legacy reader ([rec-legacy.md](rec-legacy.md): header,
players, kill feed, outcome only), so the 3D viewer could not replay it.

**Data.** 12 local matches (2026-01-03 … 01-06), 63 rounds, all build 9429324. Not committed. Compared
with the 35 Y11S3 matches (builds 10030685 / 10048442).

**Result.** Y10S4 is the Y11S3 layout with two differences, in the possession entry (§3) and in the pawn
camera block (§2). Everything else (container, channel ids, property tree hashes, weapon hashes, entity
classes, destruction, devices, decals) reads unchanged. `profileFor('Y10S4_01')` now gives the **full**
profile `Y10S4` (`core/profiles.ts`): the Y11S3 constants with `POSS_Y10S4` and `CAM_Y10S4`. The possession
and pawn decoders read those two from `ctx.profile.constants`. All 63 rounds decode with every decoder
`ok`, 629/629 players have a position track and a view track, and the kill feed matches the legacy
reader on all 443 kills. Y11S1 (build 9636829) measures as the same layout and is decoded with this
profile too (§5).

## 1. Container, header, stream: unchanged

Measured on every round. No difference in:

- the prefix (`dissect\0`, container version 8);
- the KV header encoding;
- the frame table, the `StreamInfo` (25 B) and `Locator` (36 B) tables;
- the `CMPRV002` blobs, the frame-stream descriptor and the frame-stream sections (`parseFrameStream`
  reads every section to its terminator).

The same 10 channel type ids are present (`E3C4A520 0BDD8FA9 D354FE63 35C4A4AC 3D6AEEF5 832DE4EE 6F97875F
C1C2B926 1C78F6E3 67425EBE`).

The differences are small (header keys: all 63 rounds; rates: one round of each version):

| Item           | Y10S4                                                                     | Y11S3                                   |
| -------------- | ------------------------------------------------------------------------- | --------------------------------------- |
| Header keys    | 115 for 10 players (116 with `matchresult`): never `starttime`, `endtime` | 117 (`starttime`, `endtime` at the end) |
| Frame table    | ~68 frames/s (15,371 for a 225 s round)                                   | ~270 frames/s (55,252 for 204 s)        |
| Entity records | ~24 Hz                                                                    | ~29 Hz                                  |

Without `starttime`, the match date comes from the folder name (`startTimeFromMatchFolder`, as before), and
the round duration from the frame table.

Also unchanged, as the decoders show:

- the property tree `0BDD8FA9` (the kill feed, clock, phases, scoreboard, health, loadouts and ammo all
  resolve);
- weapon hashes and slots: 71 % of shots and 78 % of kills carry a weapon name (13 rounds; Y11S3: 83 % / 83 %
  on 8 rounds). Unit 143 names hashes from the shot stream (`SHOT_HASHES`): 97.4 % of the shots of all 63
  rounds (before: 78.6 %; Y11S3 83.8 % → 97.5 %);
- entity classes, device spawn tags, the destructible component;
- the pawn transform, foot IK (92–93 % of pawn updates; Y11S3 84–89 %) and hand IK (97–98 %; Y11S3 92–96 %),
  on two rounds of each version.

## 2. Pawn camera block (`E3C4A520`, rec-format.md §2.2)

The block has the same framing: an optional `A5F3B2A5, u32 1, f32` header, then `u32 flags`, the fields in
bit order, and a terminator byte. The difference: two fields are new (`0x4` and `0x40`), and every Y11S3
field from `0x40` up moves one bit higher (`CAM_Y10S4` in `channels/entities/pawnPayload.ts`).

| Field                    | Y11S3 bit                   | Y10S4 bit                   | Payload                                                                                                        |
| ------------------------ | --------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| view quaternion          | `0x2`                       | `0x2`                       | 16 B                                                                                                           |
| second quaternion        | —                           | **`0x4`**                   | 16 B; the same rotation as the view quaternion in the blocks inspected (equal within ~10⁻⁴, sometimes negated) |
| zoom                     | `0x8`                       | `0x8`                       | f32 (0.9 sights, 0.42–0.5 scopes)                                                                              |
| f32 (0.85–1.0)           | `0x10`                      | `0x10`                      | f32                                                                                                            |
| entity                   | `0x20`                      | `0x20`                      | u64                                                                                                            |
| device-view state        | —                           | **`0x40`**                  | 19 B `{u8, u8 01/ff, u8 index, u64 viewed entity, f32 yaw, f32 pitch}`                                         |
| f32, f32                 | `0x40`, `0x80`              | `0x80`, `0x100`             | f32 each                                                                                                       |
| u8 / 24 B / 9 B          | `0x100` / `0x200` / `0x400` | `0x200` / `0x400` / `0x800` | as Y11S3                                                                                                       |
| stance, lean             | `0x4000`, `0x8000`          | `0x8000`, `0x10000`         | u8 each, written after speed                                                                                   |
| list `{0xDB16A235, f32}` | `0x40000`                   | `0x80000`                   | `u32 n`, n × 8 B                                                                                               |
| speed                    | `0x80000`                   | `0x100000`                  | `u32 A644FE30`, f32                                                                                            |

The device-view struct repeats the possession channel's viewed-device fields inside the pawn: the drone
entity id, and yaw/pitch while it is being flown.

**Trailer.** A new component can follow the terminator: `u8 0x20, u16 n, n × entry`. `20 00 00` is the
common form. Entries are mostly 65 B and hold native pointers (`…f67f0000`). `trailerLength` accepts the
empty form and n × 65 B (`CamLayout.trailerList`); the Y11S3 forms (`10 00`, `07` + 10 B, `0f` + 14 B)
still occur.

**Parse rate.** These are the flagged updates over the 63 rounds:

| Layout                    | Parsed                              |
| ------------------------- | ----------------------------------- |
| Y11S3 `CAM` (before)      | 130,288 / 1,111,158 (11.7 %)        |
| Y10S4 `CAM_Y10S4` (after) | 1,141,898 / 1,143,718 (**99.84 %**) |

The remaining 0.16 % are of two kinds:

- `20 n` trailers with entries of other sizes (variable-length entries, not decoded);
- an inventory list component (`u32 1, u8 n, n × u64` item entities) that ends some updates which carry no
  camera block.

The full-state (spawn) header (`A5F3B2A5, 1, f32, 00, u32 flags ffff…, u16 n, n × u64`) has the same shape
as in Y11S3.

**Pre-camera component.** The unidentified `u32 0x98C11363` component that can precede the camera block is
61 bytes in Y10S4 and Y11S1 and 62 in Y11S3 and Y11S4. The Y11S3 form adds a `u8 1` after the hash. The
flags `u32` follows the component directly (61 B after the hash on Y10S4/Y11S1, 62 on Y11S3/Y11S4; the magic
header one byte later). When the component ends an update, the update has no camera block. `CAM_Y10S4`
carries the length (`preCamLength: 61`) for `cameraAbsent` (unit 143).

**View quality.** `cli calibrate-eye` on 4 Y10S4 matches gives:

- 27 rounds and 193 kills, with every header player attributed in 27 of 27 rounds;
- kill aim at the target: p50 **2.40°**, p75 5.5°, p90 12.7° (Y11S3 on 2 matches: 2.01° / 4.1° / 9.2°);
- 82 % of kills under 10°;
- fitted eye heights: stand 1.64, crouch 0.94, prone 0.43 m.

The stance and lean split is like Y11S3, with leans 1 and 2 dominant.

## 3. Possession `35C4A4AC` (rec-format.md §3)

The entry `u64 playerId, u16 flags, fields` has **no view-type byte**. Every field above it moves down one
bit, and the write order is the same (`POSS_Y10S4` in `channels/possession/parse.ts`):

| Field                       | Y11S3 bit     | Y10S4 bit   |
| --------------------------- | ------------- | ----------- |
| slot, team, rec flag, index | `0x08`–`0x40` | same        |
| view type (u8)              | `0x80`        | —           |
| viewed device (u64)         | `0x100`       | **`0x80`**  |
| (no payload)                | `0x200`       | `0x100`     |
| body pawn (u64)             | `0x400`       | **`0x200`** |
| spectated player id (u64)   | `0x800`       | `0x400`     |
| look yaw, pitch (f32 × 2)   | `0x1000`      | `0x800`     |
| list (`u32 n`, n × 9 B)     | `0x2000`      | `0x1000`    |

`0x800` (look) and `0x200` (body) never occur in the same entry, so their relative order cannot be
measured; the Y11S3 order is kept. Y10S4 look yaw spans ±π (Y11S3 ±1.57).

| Layout             | Exact records               | Players with a body                                                     |
| ------------------ | --------------------------- | ----------------------------------------------------------------------- |
| Y11S3 `POSS`       | 34,478 / 39,717 (86.8 %)    | none: all mapped by the trailer / byte-search fallbacks, 605/629 tracks |
| Y10S4 `POSS_Y10S4` | 39,717 / 39,717 (**100 %**) | all, from `0x200`: 629/629 tracks, no fallback                          |

## 4. Before and after, per match

- **Before** = the dispatch until now: the legacy reader.
- **After** = the full parser with the Y10S4 profile.
- Tracks = players with position samples / header players.
- Events and warnings are per round (mean).
- Kills: legacy / full / same killer → victim.

On all 63 rounds the winner and every kill's headshot flag are equal, and kill times agree within 0.0 s.

| Match            | Rounds | Before tracks | Before events/round | Before warnings/round |  After tracks | After events/round | After warnings/round |  Kills L / F / same |
| ---------------- | -----: | ------------: | ------------------: | --------------------: | ------------: | -----------------: | -------------------: | ------------------: |
| 2026-01-03_22-43 |      8 |        0 / 80 |                10.9 |                   2.8 |       80 / 80 |                921 |                 0.50 |        55 / 55 / 55 |
| 2026-01-03_23-50 |      5 |        0 / 50 |                10.2 |                   1.6 |       50 / 50 |               1172 |                 0.60 |        31 / 31 / 31 |
| 2026-01-04_19-40 |      9 |        0 / 90 |                12.1 |                   3.3 |       90 / 90 |               1063 |                 0.56 |        65 / 65 / 65 |
| 2026-01-04_20-22 |      9 |        0 / 90 |                11.7 |                   2.0 |       90 / 90 |               1123 |                 0.89 |        66 / 66 / 66 |
| 2026-01-04_21-27 |      3 |        0 / 30 |                11.3 |                   1.7 |       30 / 30 |                779 |                 1.67 |        22 / 22 / 22 |
| 2026-01-04_22-01 |      3 |        0 / 29 |                10.0 |                   1.7 |       29 / 29 |                730 |                 1.00 |        18 / 18 / 18 |
| 2026-01-04_22-20 |      5 |        0 / 50 |                11.6 |                   1.8 |       50 / 50 |                829 |                 1.40 |        38 / 38 / 38 |
| 2026-01-06_18-48 |      4 |        0 / 40 |                11.0 |                   2.2 |       40 / 40 |               1113 |                 0.50 |        26 / 26 / 26 |
| 2026-01-06_19-08 |      5 |        0 / 50 |                11.8 |                   1.8 |       50 / 50 |               1123 |                 0.60 |        37 / 37 / 37 |
| 2026-01-06_22-07 |      3 |        0 / 30 |                10.7 |                   1.7 |       30 / 30 |                715 |                 1.00 |        20 / 20 / 20 |
| 2026-01-06_22-38 |      4 |        0 / 40 |                11.2 |                   1.5 |       40 / 40 |                822 |                 0.75 |        29 / 29 / 29 |
| 2026-01-06_22-55 |      5 |        0 / 50 |                11.2 |                   2.6 |       50 / 50 |                984 |                 1.40 |        36 / 36 / 36 |
| **All**          | **63** |   **0 / 629** |            **11.3** |               **2.2** | **629 / 629** |            **984** |             **0.84** | **443 / 443 / 443** |

**Before (legacy) warnings.**

- every round: `tracks, weapons, devices, health, loadouts, misc not decoded (legacy format)`;
- 75 header/body operator mismatches;
- 1 kill-feed entry with an unknown victim.

**After (full) warnings.**

- 38 rounds: `assembly: dropped N event(s): exact duplicate`. Assembly de-duplicates the same way on Y11S3
  (15 such warnings in 4 of the 5 Y11S3 matches exported for the regression check, §7).
- 3 first rounds (`01-04_21-27 R01`, `01-04_22-20 R01`, `01-06_22-55 R01`): possession lists 1–2 player
  ids that are not in the header (lobby joins / leavers). The same rounds carry the follow-on warnings:
  - `matchEvents: N header players have no property-tree entity`;
  - `health: 2 health components without a known player`;
  - `loadouts: 2 players without an inventory`.

  Every header player still has a track, and its presence ends at its death.
- 1 round: `matchEvents: 1 kill-feed participants did not resolve to a player`. The kill totals stay equal:
  the legacy reader also drops one entry, whose victim it does not know.

<details><summary>Per round: tracks · events · warnings, before | after, kills legacy / full</summary>

| Round                | Before        | After            | Kills |
| -------------------- | ------------- | ---------------- | ----- |
| 2026-01-03_22-43 R01 | 0/10 · 13 · 3 | 10/10 · 854 · 0  | 9 / 9 |
| 2026-01-03_22-43 R02 | 0/10 · 12 · 3 | 10/10 · 959 · 1  | 8 / 8 |
| 2026-01-03_22-43 R03 | 0/10 · 11 · 3 | 10/10 · 1197 · 0 | 7 / 7 |
| 2026-01-03_22-43 R04 | 0/10 · 12 · 1 | 10/10 · 887 · 1  | 8 / 8 |
| 2026-01-03_22-43 R05 | 0/10 · 9 · 2  | 10/10 · 611 · 0  | 5 / 5 |
| 2026-01-03_22-43 R06 | 0/10 · 9 · 4  | 10/10 · 823 · 1  | 5 / 5 |
| 2026-01-03_22-43 R07 | 0/10 · 10 · 3 | 10/10 · 676 · 0  | 6 / 6 |
| 2026-01-03_22-43 R08 | 0/10 · 11 · 3 | 10/10 · 1359 · 1 | 7 / 7 |
| 2026-01-03_23-50 R01 | 0/10 · 11 · 2 | 10/10 · 1166 · 1 | 7 / 7 |
| 2026-01-03_23-50 R02 | 0/10 · 10 · 2 | 10/10 · 1348 · 1 | 6 / 6 |
| 2026-01-03_23-50 R03 | 0/10 · 10 · 2 | 10/10 · 1245 · 0 | 6 / 6 |
| 2026-01-03_23-50 R04 | 0/10 · 10 · 1 | 10/10 · 1494 · 1 | 6 / 6 |
| 2026-01-03_23-50 R05 | 0/10 · 10 · 1 | 10/10 · 606 · 0  | 6 / 6 |
| 2026-01-04_19-40 R01 | 0/10 · 12 · 3 | 10/10 · 932 · 1  | 8 / 8 |
| 2026-01-04_19-40 R02 | 0/10 · 12 · 3 | 10/10 · 780 · 1  | 8 / 8 |
| 2026-01-04_19-40 R03 | 0/10 · 10 · 2 | 10/10 · 986 · 0  | 6 / 6 |
| 2026-01-04_19-40 R04 | 0/10 · 16 · 2 | 10/10 · 668 · 0  | 8 / 8 |
| 2026-01-04_19-40 R05 | 0/10 · 11 · 4 | 10/10 · 1224 · 1 | 7 / 7 |
| 2026-01-04_19-40 R06 | 0/10 · 11 · 1 | 10/10 · 1119 · 0 | 7 / 7 |
| 2026-01-04_19-40 R07 | 0/10 · 13 · 4 | 10/10 · 1567 · 1 | 7 / 7 |
| 2026-01-04_19-40 R08 | 0/10 · 12 · 6 | 10/10 · 1235 · 1 | 6 / 6 |
| 2026-01-04_19-40 R09 | 0/10 · 12 · 5 | 10/10 · 1053 · 0 | 8 / 8 |
| 2026-01-04_20-22 R01 | 0/10 · 12 · 1 | 10/10 · 896 · 1  | 8 / 8 |
| 2026-01-04_20-22 R02 | 0/10 · 11 · 3 | 10/10 · 1154 · 1 | 7 / 7 |
| 2026-01-04_20-22 R03 | 0/10 · 11 · 3 | 10/10 · 1278 · 1 | 7 / 7 |
| 2026-01-04_20-22 R04 | 0/10 · 12 · 2 | 10/10 · 753 · 1  | 8 / 8 |
| 2026-01-04_20-22 R05 | 0/10 · 10 · 1 | 10/10 · 676 · 0  | 6 / 6 |
| 2026-01-04_20-22 R06 | 0/10 · 11 · 1 | 10/10 · 1093 · 1 | 7 / 7 |
| 2026-01-04_20-22 R07 | 0/10 · 11 · 2 | 10/10 · 1625 · 1 | 7 / 7 |
| 2026-01-04_20-22 R08 | 0/10 · 16 · 3 | 10/10 · 1040 · 1 | 9 / 9 |
| 2026-01-04_20-22 R09 | 0/10 · 11 · 2 | 10/10 · 1588 · 1 | 7 / 7 |
| 2026-01-04_21-27 R01 | 0/10 · 11 · 1 | 10/10 · 673 · 5  | 7 / 7 |
| 2026-01-04_21-27 R02 | 0/10 · 12 · 3 | 10/10 · 856 · 0  | 8 / 8 |
| 2026-01-04_21-27 R03 | 0/10 · 11 · 1 | 10/10 · 809 · 0  | 7 / 7 |
| 2026-01-04_22-01 R01 | 0/10 · 12 · 1 | 10/10 · 791 · 1  | 8 / 8 |
| 2026-01-04_22-01 R02 | 0/10 · 9 · 1  | 10/10 · 672 · 1  | 5 / 5 |
| 2026-01-04_22-01 R03 | 0/9 · 9 · 3   | 9/9 · 727 · 1    | 5 / 5 |
| 2026-01-04_22-20 R01 | 0/10 · 12 · 2 | 10/10 · 732 · 4  | 8 / 8 |
| 2026-01-04_22-20 R02 | 0/10 · 12 · 2 | 10/10 · 1306 · 1 | 8 / 8 |
| 2026-01-04_22-20 R03 | 0/10 · 13 · 1 | 10/10 · 628 · 1  | 9 / 9 |
| 2026-01-04_22-20 R04 | 0/10 · 11 · 2 | 10/10 · 802 · 0  | 7 / 7 |
| 2026-01-04_22-20 R05 | 0/10 · 10 · 2 | 10/10 · 676 · 1  | 6 / 6 |
| 2026-01-06_18-48 R01 | 0/10 · 13 · 3 | 10/10 · 967 · 1  | 7 / 7 |
| 2026-01-06_18-48 R02 | 0/10 · 10 · 2 | 10/10 · 1294 · 1 | 6 / 6 |
| 2026-01-06_18-48 R03 | 0/10 · 12 · 2 | 10/10 · 1380 · 0 | 8 / 8 |
| 2026-01-06_18-48 R04 | 0/10 · 9 · 2  | 10/10 · 810 · 0  | 5 / 5 |
| 2026-01-06_19-08 R01 | 0/10 · 14 · 2 | 10/10 · 875 · 1  | 8 / 8 |
| 2026-01-06_19-08 R02 | 0/10 · 11 · 1 | 10/10 · 1668 · 1 | 7 / 7 |
| 2026-01-06_19-08 R03 | 0/10 · 11 · 1 | 10/10 · 912 · 0  | 7 / 7 |
| 2026-01-06_19-08 R04 | 0/10 · 10 · 3 | 10/10 · 1121 · 1 | 6 / 6 |
| 2026-01-06_19-08 R05 | 0/10 · 13 · 2 | 10/10 · 1040 · 0 | 9 / 9 |
| 2026-01-06_22-07 R01 | 0/10 · 7 · 2  | 10/10 · 571 · 3  | 3 / 3 |
| 2026-01-06_22-07 R02 | 0/10 · 13 · 1 | 10/10 · 706 · 0  | 9 / 9 |
| 2026-01-06_22-07 R03 | 0/10 · 12 · 2 | 10/10 · 869 · 0  | 8 / 8 |
| 2026-01-06_22-38 R01 | 0/10 · 13 · 1 | 10/10 · 1281 · 0 | 9 / 9 |
| 2026-01-06_22-38 R02 | 0/10 · 12 · 2 | 10/10 · 449 · 1  | 8 / 8 |
| 2026-01-06_22-38 R03 | 0/10 · 11 · 2 | 10/10 · 831 · 1  | 7 / 7 |
| 2026-01-06_22-38 R04 | 0/10 · 9 · 1  | 10/10 · 729 · 1  | 5 / 5 |
| 2026-01-06_22-55 R01 | 0/10 · 9 · 2  | 10/10 · 907 · 5  | 5 / 5 |
| 2026-01-06_22-55 R02 | 0/10 · 13 · 3 | 10/10 · 748 · 0  | 9 / 9 |
| 2026-01-06_22-55 R03 | 0/10 · 12 · 3 | 10/10 · 1075 · 1 | 8 / 8 |
| 2026-01-06_22-55 R04 | 0/10 · 12 · 2 | 10/10 · 1008 · 1 | 8 / 8 |
| 2026-01-06_22-55 R05 | 0/10 · 10 · 3 | 10/10 · 1184 · 0 | 6 / 6 |

</details>

### Intermediate: the Y11S3 profile forced onto Y10S4

The full decoders with the Y11S3 constants already read most of Y10S4. The two layout differences show up as:

- possession: 86.8 % exact records, no body field (`0x400`), every player mapped by a fallback;
- camera: 11.7 % of camera blocks parsed;
- 24 rounds with a player who has no position samples (605/629 tracks);
- 13–17 warnings per round.

## 5. Routing and scope

`Y10S4` is the oldest entry of `FULL_LAYOUTS` (`core/formatSupport.ts`, oldest first: `Y10S4`, `Y11S3`,
`Y11S4`; `PROFILES = [Y10S4, Y11S3, Y11S4]`). Rule 1 of `formatSupport` sends a container-8 header to the
newest layout that covers its season, before the legacy claim. A layout older than Y11S3 covers only the
seasons it lists: `Y10S4_LAYOUT_SEASONS` = `Y10S4`, `Y11S1`.

- Y10S4 build 9429324 is `verified`. Another Y10S4 build, or a header with no code, is decoded the same way
  with `verified: false` and a reason.
- Y11S1 is decoded with the `Y10S4` profile, `verified: false`, reason `Y11S1 measured as the Y10S4 layout`.
- Y10S1–Y10S3 and Y11S2 have no replay to measure. They stay legacy, as before.

**Y11S1 (build 9636829).** Three matches, 18 rounds, 175 header players (`Match-2026-04-28*`):

| Layouts on Y11S1 | Possession exact            | Camera blocks parsed        | Tracks    |
| ---------------- | --------------------------- | --------------------------- | --------- |
| Y11S3            | 13,029 / 14,749             | 264,960 / 343,615 (77.1 %)  | 172 / 175 |
| Y10S4            | 14,749 / 14,749 (**100 %**) | 346,010 / 348,573 (99.26 %) | 175 / 175 |
| Y10S4, unit 143  | 14,749 / 14,749 (**100 %**) | 346,010 / 346,277 (99.92 %) | 175 / 175 |

The last row counts updates that end with the 61-byte Y10S4 form of the pre-camera component as carrying
no camera block (unit 143, [143-old-decode-quality.md](../units/143-old-decode-quality.md)).

Kill-feed parity with the legacy reader, the same check as §4, on the `Y10S4` profile:

| Match            | Rounds |  Kills L / F / same | Winners same |
| ---------------- | -----: | ------------------: | -----------: |
| 2026-04-28_18-55 |      4 |        28 / 28 / 28 |          4/4 |
| 2026-04-28_19-09 |      6 |        42 / 42 / 42 |          6/6 |
| 2026-04-28_19-35 |      8 |        62 / 62 / 62 |          8/8 |
| **All**          | **18** | **132 / 132 / 132** |    **18/18** |

Every kill's killer, victim and headshot flag are equal, and the kill times are identical (largest
difference 0 s). Every decoder is `ok` on all 18 rounds, and the shortest track has 613 position samples and
443 view samples. Mean 1,044 events per round (legacy: header, players, kill feed and outcome only).

Warnings on the 18 rounds:

- 12 × `assembly: dropped N event(s): exact duplicate` (as on Y10S4 and Y11S3);
- 1 round: possession lists player ids that are not in the header (lobby joins / leavers), with the
  follow-on `matchEvents` warning; 2 rounds: `health: N health components without a known player`;
- 1 round (`2026-04-28_19-35 R05`): `pawns: camera block parsed in 91.9% of updates`. That was the only
  round below the 98 % warning threshold, and its tracks and kills were complete. Unit 143 found the cause:
  2,296 updates of two pawns end with the pre-camera component, which Y10S4 and Y11S1 write in 61 bytes
  (Y11S3: 62). They carry no camera block and are no longer counted as failures. The round now parses
  99.90 %, and every Y11S1 round parses at least 99.84 %.

The legacy reader still covers Y10S4 and Y11S1 for tools that call it directly (`parseLegacyRound`).

Contexts built outside round assembly must carry the profile, or the decoders fall back to the Y11S3
layouts. `roundContext` (`cli calibrate-eye`, the R6_REAL tests) now sets it. The `cli dump` context
already did.

## 6. Tests

- `core/y10s4.test.ts`: routing (Y10S4 verified and unverified builds, Y11S1 on the Y10S4 profile, the
  unmeasured neighbouring seasons Y10S1–Y10S3 and Y11S2 legacy), the constants (Y11S3 references except
  the two layouts), `PROFILES` order, and `parseRound` on a synthetic Y10S4 file.
- `channels/possession/y10s4.test.ts`: `POSS_Y10S4` records (static snapshot, look, spectating, list,
  no-payload bits), `decodePossession` with the profile, and the memo keyed by layout.
- `channels/entities/y10s4.test.ts`: `CAM_Y10S4` blocks with and without the magic header, the 0x4 / 0x40
  fields, the shifted bits, the list and the `20 n` trailer. The Y11S3 layout must not read them.
- `match/y10s4.real.test.ts` (`R6_REAL=1`, the first 3 Y10S4 and the first 3 Y11S1 matches in
  `R6_REPLAY_DIR`) checks every round for:
  - the Y10S4 profile, every decoder `ok`;
  - a position and a view track for every header player;
  - no possession or fallback warning, and camera blocks parsed in at least 99 % of the updates that carry
    one (Y10S4 and Y11S1; from the pawn decoder's counts, unit 143);
  - kills (killer → victim, headshot, time) and winner equal to the legacy reader.
- `legacy/legacy.real.test.ts` (`R6_REAL=1`): `isLegacyFormat` claims every pre-Y11S3 round of the replay
  folder (Y9S3, Y10S4, Y11S1) and no Y11S3+ round, and `formatSupport` sends Y10S4 / Y11S1 to the `Y10S4`
  profile and the rest of the pre-Y11S3 rounds to the legacy reader.

## 7. Regression: Y11S3, Y11S4, Y9S3, Y11S1 unchanged

Run on 2026-12-08. The same commands were run on a pristine copy of the base commit and on this change,
and the outputs were compared after removing timings. The 3 Y11S1 matches were added to the folder after the
base run of `cli versions`, so they are missing from its baseline only.

| Output                                                                     | Result                                                    |
| -------------------------------------------------------------------------- | --------------------------------------------------------- |
| `cli match --json`, every Y11S3 / Y11S4 match (39)                         | identical                                                 |
| `cli export`, 5 full matches (both Y11S3 builds, a truncated match, Y11S4) | identical (13–54 MB each)                                 |
| `cli match` tables, Y9S3 (4) and Y11S1 (3) legacy matches                  | identical                                                 |
| `cli match` tables, Y10S4 (12)                                             | changed: full decode (§4)                                 |
| `cli versions --parse`                                                     | only the Y10S4 rows: `legacy:Y10S4 legacy` → `Y10S4 full` |

The Y11S3 profile's constants are the same objects as before (`POSS`, `CAM`), and the decoders fall back to
them when a context has no profile.

## 8. Merge with the Y11S4 profile (2026-12-08)

The Y10S4 profile was merged with the Y11S4 one into a single `FULL_LAYOUTS` model (§5). `cli match --json`
ran on every match folder (58) on three trees: the master commit before the merge (Y11S4 profile, Y10S4
legacy), the Y10S4 branch (commit 9bdbe43, no Y11S4 profile), and the merge. The output was hashed with
timings removed (`ms`, `*Ms`, `timings`).

| Season | Matches | Profile after the merge | Output after the merge                                             |
| ------ | ------: | ----------------------- | ------------------------------------------------------------------ |
| Y11S3  |      35 | `Y11S3` full            | identical to master and to the Y10S4 branch                        |
| Y11S4  |       4 | `Y11S4` full            | identical to master (the Y10S4 branch decoded it with `Y11S3`)     |
| Y10S4  |      12 | `Y10S4` full            | identical to the Y10S4 branch (master: legacy)                     |
| Y11S1  |       3 | `Y10S4` full            | changed: legacy → full, kill feed and winners equal to legacy (§5) |
| Y9S3   |       4 | `legacy:Y9S3` legacy    | identical to master and to the Y10S4 branch                        |
