# `.rec` in Y11S4 (Vital Signal): differences from Y11S3

Y11S4 replays (`version` = `Y11S4_Alpha05`, `code` 10050079) keep the Y11S3 container, channels and most
record layouts in [rec-format.md](rec-format.md). This page lists only what changed and what was checked
unchanged. The parser decodes them with the **`Y11S4` version profile** (`packages/rec-parser/src/core/profiles.ts`,
`profileFor`): the Y11S3 constants with the changed groups replaced. `Y11S4` is the newest entry of
`FULL_LAYOUTS` (`Y10S4`, `Y11S3`, `Y11S4`), so later seasons are decoded with it too (`verified: false`).

**Measured** on 4 matches, 28 rounds (2026-12-08; Coastline, Oregon, Villa, Chalet). The comparison set is the
35 Y11S3 matches of the corpus (builds 10030685 and 10048442). Nothing was taken from other sources.

## 1. Possession `35C4A4AC`: the bit layout moved

The record framing is unchanged (`u8 count; count × {u64 playerId, u16 flags, fields}`), and so is the write
order of the fields. Two Y11S3 fields are gone (`index`, old `0x40`, and `viewType`, old `0x80`). Every
higher bit moved down two places:

| Field                                 | Payload              | Y11S3 bit  | Y11S4 bit  |
| ------------------------------------- | -------------------- | ---------- | ---------- |
| slot                                  | u8                   | `0x08`     | `0x08`     |
| team                                  | u8                   | `0x10`     | `0x10`     |
| recording flag                        | u8                   | `0x20`     | `0x20`     |
| index of the viewed thing             | u8                   | `0x40`     | —          |
| view type                             | u8                   | `0x80`     | —          |
| viewed drone / camera                 | u64                  | `0x100`    | `0x40`     |
| (no payload)                          | —                    | `0x200`    | `0x80`     |
| body pawn (0 = dead)                  | u64                  | `0x400`    | `0x100`    |
| spectated player                      | u64                  | `0x800`    | `0x200`    |
| look angles (written before the body) | f32 yaw, f32 pitch   | `0x1000`   | `0x400`    |
| list                                  | u32 n, n × {u64, u8} | `0x2000`   | `0x800`    |
| `0x01`, `0x02`, `0x04`                | —                    | no payload | no payload |

Example (static snapshot, one entry): Y11S3 `39 04 | 00 01 ff | <u64 pawn>` (body `0x400`); Y11S4
`39 05 | 04 01 ff | <f32 yaw, f32 pitch> | <u64 pawn>` (look `0x400` + body `0x100`). A dead player watching a
world camera is `61 00 | ff | <u64 camera>` (viewed `0x40`) in Y11S4, `61 01 | ff 0b | <u64 camera>` in Y11S3.

| Records parsed exactly | Y11S3 bits               | Y11S4 bits          |
| ---------------------- | ------------------------ | ------------------- |
| Y11S4, 28 rounds       | 16,226 / 18,737 (86.6 %) | **18,737 / 18,737** |
| Y11S3, 33 rounds       | **28,524 / 28,524**      | 6,719 / 28,524      |

Read with the Y11S3 bits, the "0x400 body" of Y11S4 is the look angles, so most pawns were never mapped: the
fallbacks (pawn trailer, byte search) found 3–7 of 10 players, two players could claim one pawn, and the
mis-framed entries produced player ids that are not in the header. Y11S4 spectating ids all resolve to header
players (173 / 173 segments). `viewing[].viewType` is not set on Y11S4 rounds (the field no longer exists).

Code: `POSS_Y11S4` in `channels/possession/parse.ts`; `parsePossessionRecord(data, bits)` and
`possessionTimeline` take the bits from `ctx.profile.constants.possession`.

## 2. Destructible component: one more byte in the hit header

The 108-byte hit header of rec-format.md §2.4 is 109 bytes in Y11S4: a `u8` follows `i32 x` (+100), so the
entry count moves from +104 to +105 and the entries start at +109. The new byte was 0 in all 14,425 Y11S4
hits. Entries (40 B) and everything else in the component are unchanged.

```
… +100 i32 x | +104 u8 (0) | +105 u32 n | +109 n × 40-byte entry
```

| Destructible updates parsed | Y11S3 layout (108)       | Y11S4 layout (109)  |
| --------------------------- | ------------------------ | ------------------- |
| Y11S4, 28 rounds            | 2,028 / 15,851 (no hits) | **15,851 / 15,851** |
| Y11S3, 33 rounds            | **18,213 / 18,213**      | 1,892 / 18,213      |

With the Y11S3 layout only the updates without a hit parsed, so Y11S4 rounds had almost no `destruction` and
`melee` events (14.9 and 0.1 per round): that was the "half as many events". Code: `HIT_LAYOUT_Y11S4` in
`channels/destruction/parse.ts`; `scanDestruction(ps, layout)` takes `ctx.profile.constants.destruction`
(`hitHead`, `hitCountAt`).

## 3. Feed messages are localised

Kill-feed rows are unchanged. Feedback messages (`feedType` 2) changed. In Y11S3, "&lt;player&gt; has found the bombs" is
literal text: `feedText` (`0x790009E3`) = −1 and array element 0 = the text. In Y11S4 the same message is a
localisation template with arguments and no element 0:

```
feedText (u64) = 0x6500000000059165          template id
feedText[1] u8 3                              argument count
feedText[2] u32 0x0EB17F3C, [3] string        player name
feedText[4] u32 0xD301FFF0, [5] string        bomb site 1 (e.g. "2F Master Bedroom")
feedText[6] u32 0xF82CAC33, [7] string        bomb site 2
```

Y11S3 already sent some other messages as templates (ids `…F439`, `…2F466` with a player argument). The
parser renders a template only when its Y11S3 wording is known: `FEED_TEMPLATE.bombsFound` → "&lt;player&gt; has
found the bombs" (`channels/properties/hashes.ts`, `feedTemplateText`). Messages: 0 → 12 on the 28 Y11S4 rounds
(0.43 per round; Y11S3 0.4).

## 4. Checked and unchanged

- **Container**: version 8, same KV header, tables, blob and chunk format; the same channel type ids.
- **Entity channel**: update / spawn classes, the position and rotation rule, spawn record layout (0 bad spawns
  of 14,581). **Spawn tags (device classification) are unchanged**: the per-round tag-set census of Y11S4 and
  Y11S3 lists the same sets at the same rates (pawn `DDA8C5A6`, drone `725A7F58+00F6E547`, projectile
  `16F69084`, deployable `9A86604C`, defuser `2959F6D0`, destructible `351CA56E` …). Y11S4 rounds have fewer
  placed projectiles and gadgets (18.6 / 17.1 vs 22.7 / 21.1 per round on 4 Y11S3 matches) with the same
  pooled spawn counts (44.9 / 28.4 vs 44.4 / 32.0): more of the pool was never thrown, which is gameplay, not layout.
- **Pawn payload**: transform, foot and hand IK entries, the camera block and its flags. Camera block parsed in
  99.93 % of flagged updates (Y11S3 99.94 %); foot targets per update 0.925 (0.922), hand targets 0.973 (0.973).
- **Property tree**: every property, link and class hash the decoders use is present at Y11S3 rates (kills,
  deaths, clock, defuser, sites, scoreboard, player tree, inventory and slot hashes, ammo `DE96CA77` /
  `29C80A40` / `3E6D5B6D`, item uid `88BE9E0E`). One write change: the player id (`C845D4EE`) now comes as a
  `0x22` property of the current entity instead of a `0x23` entity property; the decoders read both forms.
  Y11S4 adds properties no decoder uses yet (`9322B31F` on 10 entities per round, link `CE91504C`).
- **Weapon hashes and kill feed**: 197 kills on 28 rounds, all with killer, victim, weapon hash and headshot
  flag. Weapons with an owner 22.5 per round (Y11S3 22.1), with a name 12.7 (12.3).

## 5. Result

Per-round averages, 28 Y11S4 rounds (before = decoded with the Y11S3 profile), against all Y11S3 rounds:

| Per round                                   | Y11S4 before              | Y11S4 after     | Y11S3 (203 rounds)        |
| ------------------------------------------- | ------------------------- | --------------- | ------------------------- |
| Players with a position track (of 10)       | 4.8                       | **10.0**        | 9.8                       |
| Position samples                            | 10,432                    | **20,690**      | 22,533                    |
| View samples                                | 9,282                     | **18,380**      | 20,397                    |
| Foot IK samples                             | 15,690                    | **30,769**      | 33,153                    |
| Viewing segments (drones / cameras)         | 6.0                       | **60.4**        | 82.0                      |
| Devices / with an owner                     | 53.7 / 24.7               | 53.7 / **42.4** | 59.4 / 45.4               |
| Events (all kinds)                          | 540                       | **1,079**       | 1,130                     |
| `destruction`                               | 14.9                      | **546.0**       | 554.9                     |
| `melee`                                     | 0.1                       | **7.6**         | 4.0                       |
| `message`                                   | 0                         | **0.4**         | 0.4                       |
| `kill` / `shot` / `reload` / `weaponSwitch` | 7.0 / 312.6 / 30.4 / 90.0 | same            | 7.0 / 343.5 / 32.6 / 93.5 |
| `gadget` / `explosion` / `damage`           | 49.1 / 8.4 / 19.9         | same            | 55.9 / 9.6 / 20.3         |
| Weapons with an owner / a name              | 22.5 / 12.7               | same            | 22.1 / 12.3               |
| Warnings                                    | 11.5                      | **0.7**         | 0.8                       |

The decoders that did not depend on possession or on the hit layout (kill feed, weapons, health, devices,
loadouts, decals) were already right; device owners and IK hand changes come from the pawn mapping. The
higher melee rate is gameplay: it comes from the recording team's players on all four matches, through the
same melee damage resource (`0x9EABF0048`) as on Y11S3, with swings at least 0.48 s apart.

Kill aim (`cli calibrate-eye`, the view check of rec-format.md §2.2), target error under the prior eye model:

| Rounds                      | Rounds fully attributed | p50   | p75   | p90    | chest < 10° |
| --------------------------- | ----------------------- | ----- | ----- | ------ | ----------- |
| Y11S4, before               | 0 / 28                  | 3.75° | 5.65° | 42.77° | 83 %        |
| Y11S4, after                | 28 / 28                 | 2.61° | 5.17° | 10.42° | 89 %        |
| Y11S3, 4 matches, 33 rounds | 33 / 33                 | 2.46° | 4.88° | 9.00°  | 90 %        |

Per round, `cli match` (`Trk` = players with a position track, of `Pl` = 10 in every round):

**`Match-2026-12-08_18-35-07-20168`** (Coastline)

| Round | Trk before | Trk after | Kills | Events before | Events after | Warnings before | Warnings after |
| ----- | ---------- | --------- | ----- | ------------- | ------------ | --------------- | -------------- |
| R01   | 8/10       | 10/10     | 6     | 544           | 926          | 12              | 1              |
| R02   | 3/10       | 10/10     | 8     | 575           | 1151         | 14              | 1              |
| R03   | 5/10       | 10/10     | 7     | 314           | 530          | 9               | 0              |
| R04   | 4/10       | 10/10     | 9     | 664           | 1336         | 12              | 1              |
| R05   | 5/10       | 10/10     | 9     | 683           | 1348         | 12              | 0              |
| R06   | 5/10       | 10/10     | 6     | 466           | 965          | 10              | 1              |
| R07   | 3/10       | 10/10     | 7     | 529           | 1347         | 6               | 1              |
| R08   | 4/10       | 10/10     | 6     | 483           | 845          | 13              | 1              |

**`Match-2026-12-08_19-10-30-20168`** (Oregon)

| Round | Trk before | Trk after | Kills | Events before | Events after | Warnings before | Warnings after |
| ----- | ---------- | --------- | ----- | ------------- | ------------ | --------------- | -------------- |
| R01   | 2/10       | 10/10     | 9     | 495           | 988          | 15              | 0              |
| R02   | 6/10       | 10/10     | 8     | 584           | 1360         | 11              | 1              |
| R03   | 7/10       | 10/10     | 6     | 372           | 662          | 13              | 0              |
| R04   | 4/10       | 10/10     | 6     | 619           | 1378         | 11              | 1              |
| R05   | 7/10       | 10/10     | 7     | 770           | 1761         | 12              | 1              |
| R06   | 6/10       | 10/10     | 6     | 435           | 837          | 9               | 0              |

**`Match-2026-12-08_19-34-37-20168`** (Villa)

| Round | Trk before | Trk after | Kills | Events before | Events after | Warnings before | Warnings after |
| ----- | ---------- | --------- | ----- | ------------- | ------------ | --------------- | -------------- |
| R01   | 7/10       | 10/10     | 6     | 381           | 772          | 11              | 0              |
| R02   | 5/10       | 10/10     | 6     | 437           | 953          | 10              | 1              |
| R03   | 4/10       | 10/10     | 9     | 554           | 1073         | 11              | 0              |
| R04   | 2/10       | 10/10     | 8     | 540           | 1143         | 7               | 1              |
| R05   | 6/10       | 10/10     | 6     | 307           | 557          | 9               | 0              |

**`Match-2026-12-08_19-54-56-20168`** (Chalet)

| Round | Trk before | Trk after | Kills | Events before | Events after | Warnings before | Warnings after |
| ----- | ---------- | --------- | ----- | ------------- | ------------ | --------------- | -------------- |
| R01   | 4/10       | 10/10     | 7     | 584           | 1140         | 13              | 1              |
| R02   | 4/10       | 10/10     | 8     | 575           | 1337         | 13              | 1              |
| R03   | 4/10       | 10/10     | 8     | 609           | 1124         | 14              | 1              |
| R04   | 3/10       | 10/10     | 6     | 509           | 1061         | 13              | 0              |
| R05   | 5/10       | 10/10     | 6     | 408           | 636          | 10              | 1              |
| R06   | 6/10       | 10/10     | 7     | 678           | 1012         | 9               | 1              |
| R07   | 4/10       | 10/10     | 6     | 686           | 1383         | 11              | 1              |
| R08   | 7/10       | 10/10     | 7     | 760           | 1581         | 11              | 1              |
| R09   | 3/10       | 10/10     | 7     | 572           | 1022         | 22              | 1              |

The one warning left on some rounds is assembly's "dropped N event(s): exact duplicate", which Y11S3 rounds
show too.

Output for every other version is unchanged. Each round of every local match folder was decoded with
`parseMatchFolder` before and after the change, and its whole RoundData was hashed with timing fields left out.
That covers 205 Y11S3 rounds and 102 legacy rounds (Y9S3, Y10S4, Y11S1). Only the 28 Y11S4 rounds changed.

**Since the merge with the Y10S4 profile** (2026-12-08), Y10S4 and Y11S1 are no longer legacy: they decode
with the `Y10S4` profile ([rec-y10s4.md](rec-y10s4.md) §5, §8). The Y11S4 constants (possession bits
`POSS_Y11S4`, the 109-byte hit header) are unchanged by it, and `cli match --json` on every Y11S3 and Y11S4
match is identical before and after the merge. Of the replays here, only Y9S3 is still read by the legacy
reader.
