# Unit 143: decode quality on older seasons (`old-decode-quality`)

Branch `fix/143-old-decode-quality`. Part of "make sure all features work, for example older version support".
Two gaps on the Y10S4-layout seasons (Y10S4, Y11S1), measured on every local round of the full-format seasons:

1. One Y11S1 round parsed its pawn camera blocks in only 91.9 % of updates, and the real-data test had been
   lowered to 90 % for Y11S1.
2. Fewer shots carried a weapon name on Y10S4 than on Y11S3. Several hashes (e.g. `1366019448`) were named
   only by forge's sound-map hints, not by the `@r6/game-data` catalogue that the parser uses.

No renderer change: the parser and game-data tables only. The sound map picks up the new names
(`SOUNDMAP_BUILD_VERSION` 3 → 4, see below).

## Data

Local corpus (not committed): Y10S4 63 rounds (12 matches), Y11S1 18 (3), Y11S3 205 (35; the two unfinished
rounds hold no stream data), Y11S4 28 (4). 314 rounds in all. The scripts print counts only.

## 1. Camera blocks: the 61-byte pre-camera component

**Finding.** In `2026-04-28_19-35 R05`, 2,296 of the 2,321 unparsed updates had the same shape: they end
exactly 61 bytes after the hash `0x98C11363`, the unidentified component that some pawns carry just before
the camera block. They belong to two pawns. `cameraAbsent` treats an update that ENDS with that component
as carrying no camera block, but it looked for the Y11S3 form, 62 bytes long. Comparing the two seasons:

| Season       | Bytes from the hash to the camera flags | With the magic header | First non-zero byte after the hash |
| ------------ | --------------------------------------: | --------------------: | ---------------------------------- |
| Y10S4, Y11S1 |                                      61 |                    62 | `0x10` at +41                      |
| Y11S3, Y11S4 |                                      62 |                    63 | `0x01` at +4 (then `0x10` at +42)  |

The Y11S3 form adds a `u8 1` right after the hash; the rest is the same. The 62-byte "ends the update" form
never occurs on the Y10S4 layout, and the 61-byte one never on Y11S3/Y11S4.

**Change.** `CamLayout.preCamLength` (optional, default 62). `CAM_Y10S4` sets 61, and
`cameraAbsent(b, dv, layout)` uses it. The pawn decoder passes the round's layout. No decoded value changes;
the parse-rate denominator no longer counts updates that have no camera block.

**Result** (camera-flagged updates whose block parses, every round):

| Season | Rounds | Before                          | After                           | Lowest round after | Rounds < 99 % before / after |
| ------ | -----: | ------------------------------- | ------------------------------- | -----------------: | ---------------------------: |
| Y10S4  |     63 | 1,141,898 / 1,143,718 (99.84 %) | same                            |            99.68 % |                        0 / 0 |
| Y11S1  |     18 | 346,010 / 348,573 (99.26 %)     | 346,010 / 346,277 (**99.92 %**) |            99.84 % |                    **1 / 0** |
| Y11S3  |    205 | 4,139,136 / 4,141,725 (99.94 %) | same (layout unchanged)         |            99.83 % |                        0 / 0 |
| Y11S4  |     28 | 514,512 / 514,856 (99.93 %)     | same (layout unchanged)         |            99.88 % |                        0 / 0 |

`2026-04-28_19-35 R05` goes from 91.88 % to 99.90 %. The rest of the Y10S4-layout misses (≈ 0.1 %) are the
two kinds listed in rec-y10s4.md §2 (`20 n` trailers with other entry sizes, an inventory list ending an
update), a handful per round.

**Test.** `match/y10s4.real.test.ts` checks at least **99 %** per round on both Y10S4 and Y11S1 (was 98 % /
90 %). It reads the pawn decoder's own counts (`pawnDecodeStats`), because the decoder's warning only reports
rounds below 98 %, so a warning-based check cannot hold a 99 % floor. `entities.test.ts` covers the 61-byte
form (absent with `CAM_Y10S4`, not with the Y11S3 layout, and the 62-byte form not with `CAM_Y10S4`).

## 2. Weapon names on shots

**Method.** For every shot event without a weapon name: its weapon hash, slot, the largest magazine of its
weapon track (chambered round included), and the shooter's operator (header operator). Each hash was matched
against the shooters' loadouts (`LOADOUTS`), the magazine and the slot; the shared uids also match unit 02's
curated uid hints (forge `weaponUids.ts`, which checked fire rates against the game's weapon banks).

**Change.** `SHOT_HASHES` in `packages/game-data/src/weapons.ts`: 52 hashes with their evidence
(`[hex, name, magazine, shots per operator]`), merged into `WEAPONS` with `confidence: 'likely'` and
`evidence: 'shots'`. The kill-feed rows and their derivation are unchanged. Siege X moved a few guns between
operators; `SHOT_LOADOUT_EXTRAS` lists the four the shot stream shows a top shooter carrying outside its
`LOADOUTS` entry (Bandit KERATOS .357, Jäger P-10C, Melusi ITA12S, Wamai SUPER SHORTY). It is kept apart from
`LOADOUTS` so the kill-feed derivation does not change. Rules: at least 5 shots, and the top shooter carries
the gun (`gameData.test.ts`).

The examples from the brief: `1366019448` (`0x516BCD78`) is Ash's / Thermite's **M45 MEUSOC** (slot 3,
7 + 1 rounds). `133651069228` (`0x1F1E39792C`) is a slot-4 gadget of Doc's (magazine 1). Gadget slots make
no shot events (`isGunSlot`), so it does not count towards this share; it stays unnamed.

Notable rows:

| Hash           | Name      | Why                                                                                                                     |
| -------------- | --------- | ----------------------------------------------------------------------------------------------------------------------- |
| `10929932395`  | MK17 CQB  | Blackbeard's only gun track, recorded in slot 3: 20 + 1 rounds, automatic ~567 rpm (MK17 585 rpm); not the 7-round D-50 |
| `139558931653` | AR-15.50  | Tubarão and Maverick, 10 + 1 rounds: the one gun both carry                                                             |
| `44316587837`  | PDW9      | Osa and Jackal, 50 + 1                                                                                                  |
| `385168104894` | POF-9     | Sens, 50 + 1                                                                                                            |
| `39149216458`  | C7E       | Jackal, 30 + 1 (PDW9 is the 50-round one)                                                                               |
| `424122423516` | GLAIVE-12 | Denari, slot 3, 4 rounds (P226 MK 25 has its own hash)                                                                  |
| `38581443712`  | M12       | Caveira, 30 + 1                                                                                                         |
| `39149216488`  | USP40     | Jackal, slot 3, 12 + 1                                                                                                  |

Left unnamed (no gun of the shooters' loadouts fits; mostly Siege X additions the loadout table does not
know):

| Hash           | Shots | Magazine | Shooters                                                                |
| -------------- | ----: | -------: | ----------------------------------------------------------------------- |
| `437464101745` | 1,579 |       36 | Dokkaebi, Rauora (primary)                                              |
| `410903041523` |   457 |       34 | seven operators across both sides (slot 3)                              |
| `431308949290` |   359 |       21 | Nøkk, Thatcher, Capitão, Hibana (primary)                               |
| `38581443658`  |   278 |      100 | Rauora, Capitão: a 100-round LMG whose rate fits no M249 bank (unit 02) |
| `449922733130` |   167 |       65 | Thunderbird, Jäger (Y11S4 only)                                         |
| `441691679238` |    47 |        9 | Solid Snake (loadout unknown)                                           |
| `168013421959` |     1 |       61 | below the 5-shot floor (forge hints it as M249 SAW)                     |
| `263048049828` |     5 |       21 | Zero                                                                    |

**Result** (shots carrying a weapon name, every round):

| Season | Rounds | Before                   | After                        | Lowest round after |
| ------ | -----: | ------------------------ | ---------------------------- | -----------------: |
| Y10S4  |     63 | 17,081 / 21,721 (78.6 %) | 21,167 / 21,721 (**97.4 %**) |             61.4 % |
| Y11S1  |     18 | 5,428 / 6,534 (83.1 %)   | 6,515 / 6,534 (**99.7 %**)   |             95.5 % |
| Y11S3  |    205 | 67,801 / 80,872 (83.8 %) | 78,832 / 80,872 (**97.5 %**) |             75.6 % |
| Y11S4  |     28 | 8,457 / 10,159 (83.2 %)  | 9,879 / 10,159 (**97.2 %**)  |             83.3 % |

The brief's figures (Y10S4 76 %, Y11S3 85 %) came from 9 rounds per season; the "before" column is every
round. The lowest rounds are the ones where a Dokkaebi, Rauora or Nøkk fires one of the unnamed Siege X guns
above. Kill-feed rows resolve through the same table (the same uids), so they gain the new names too.

## Sound map (forge output)

`buildSoundMap` maps `WEAPONS` names to sound keys before it falls back to the uid hints, so the new rows add
`weaponHashToKey` entries for hashes the hints did not cover (e.g. MK17 CQB, POF-9, C7E, M12, PDW9). The
build version goes 3 → 4 (`SOUNDMAP_BUILD_VERSION`) so cached sound maps rebuild. Every other part of the
map is built as before.

## Tests and gates

- `bun run typecheck`, `bun run lint`, `R6_WORKER=1 bun run test`: pass.
- `R6_REAL=1 … vitest run --project rec-parser match/y10s4.real.test.ts`: 6/6 pass (the first 3 Y10S4 and all 3 Y11S1 matches, every round ≥ 99 %).
- Newer seasons: the camera counts above are identical on Y11S3 / Y11S4 (their layout is unchanged).
  `match/y11s4.real.test.ts`, `match/real.test.ts`, `channels/entities/`, `channels/weapons/` with
  `R6_REAL=1`: 60/60 pass.
- `R6_REAL=1 … --project game-data`: the new weapon tests pass. `real.test.ts` "resolves every operator and
  map" fails on an unknown game-mode id in one local match (`gameModeName`, `misc.ts`). This branch does not
  touch that code; the failure predates it.
- Electron e2e: skipped (parser and data change only, per the brief).
