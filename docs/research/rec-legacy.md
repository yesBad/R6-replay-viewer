# `.rec` before Siege X Y11S3 (legacy formats)

How replays from Y7S1 to Y11S2 are laid out, and what `packages/rec-parser/src/legacy/` reads from them
(unit 79). The Y11S3 layout is in [rec-format.md](rec-format.md); this page lists only the differences.

Sources:

- **r6-dissect**, redraskal/r6-dissect, MIT © 2022 Benjamin Ryan, commit `e6c2ca8`
  (e6c2ca80f7f895e320ca0f8ded0f30136888ffac). Below: `r6d/<file>:<line>`.
- **The fork**, nicktstewart/r6-dissect, MIT © 2022 Benjamin Ryan, © 2026 Nick Stewart, main at `c65ca82`
  (2026-12-06). It adds Y10S4 to Y11S2 and the container tables. Its container layouts credit
  SorrowXXX/r6-rec-reverse (MIT). Below: `fork/<file>:<line>`.
- **Measured** on r6-dissect's own test replays, with r6-dissect's golden JSON next to each:
  - Y8S1: 3 files (`quick_1`, `ranked_1`, `ranked_2`).
  - Y8S2: 5 files (`attacker_recorder_site_test`, `defender_recorder_site_test_1/2`,
    `spectator_recorder_site_test_1/2`).
  - Y9S1 Update 3: 1 file (`custom_1`).
  - Also measured on the 205 local Y11S3 rounds (35 matches), with the Y11S2 code paths forced.
  - Not committed. Kept under `%TEMP%\r6-e2e\79\replays\`.

No replay from Y7, Y8S4, Y9S1 (before Update 3), or Y9S4 to Y10S3 and Y11S2 was available. Those eras follow
the byte layouts in the sources and are tested only on synthetic fixtures (`legacy/fixtures.ts`). Replays from
Y9S3 (4 matches, 21 rounds, builds 8583286 and 8605680), Y10S4 and Y11S1 are in the local corpus; they decode
with full layouts ([rec-y10s4.md](rec-y10s4.md), [unit 137](../units/137-y9s3-full.md)), and the legacy reader's
kill feed and winners on them are the parity reference. Each claim
below is marked **measured** (real files) or **layout** (from the sources only).

## 1. Eras

The header `code` is the build number. `version` is the season, for example `Y8S1` or `Y11S3_Alpha04`.
r6-dissect switches its readers on `code` (`r6d/version.go:4-27`, `fork/dissect_version.go:28-32`).

| Era (`LegacyEraId`) | First code                  | Container              | Kill feed                                                | Verified                            |
| ------------------- | --------------------------- | ---------------------- | -------------------------------------------------------- | ----------------------------------- |
| `Y7S1-Y7S3`         | 6884476                     | layout (as r6-dissect) | `activity2` + fixed offsets; clock as `"m:ss"` text      | layout                              |
| `Y7S4`              | 7338571                     | layout                 | as above; role marker in player records                  | layout                              |
| `Y8S1-Y8S3`         | 7408213 / 7601998 / 7762708 | **v7 single stream**   | `activity2` + fixed offsets                              | **measured** (8 files, golden)      |
| `Y8S4`              | 7921866                     | v8 chunked (fork)      | as Y8S1                                                  | layout                              |
| `Y9S1`              | 8111697                     | v8                     | skip 9, check `04`, skip 24                              | layout                              |
| `Y9S1U3-Y9S2`       | 8211379 / 8303162           | **v8 chunked**         | skip 38 (property rows, fixed offsets)                   | **measured** (1 file, golden)       |
| `Y9S3`              | 8506016                     | v8                     | skip 38; caster-view uiID in player records and op swaps | layout                              |
| `Y9S4-Y10S3`        | 8673114 … 9211553           | v8                     | skip 38; header has `startingteamscore`                  | layout                              |
| `Y10S4-Y11S1`       | 9394857 / 9540659           | v8                     | skip 38; defuser actor by elimination                    | layout                              |
| `Y11S2`             | 9718747 / 9734089 (Y11S2_1) | v8                     | property list (`0x26` list elements break fixed offsets) | layout; cross-checked on Y11S3 (§9) |

Not legacy:

- Y11S3: codes 10030685 and later in the local replays. Unit 77 owns it.
- Y11S4: the fork's first build is 10050079.
- Y10S4 and Y11S1 on container 8: `formatSupport` sends them to the full parser with the `Y10S4` profile
  before this check ([rec-y10s4.md](rec-y10s4.md)). `isLegacyFormat` still claims them, so
  `parseLegacyRound` reads them when called directly.
- Y9S3 on container 8: the full parser with the `Y9S3` profile (the Y10S4 constants). Its header lists one
  team only, so round assembly runs this reader on the same file for the body's player records and, since the
  header has no `startingteamscore` keys, its starting scores ([unit 137](../units/137-y9s3-full.md)).
- A header whose `version` is not a season string takes the season from its build `code` (`seasonOfCode`,
  game-data) for the full layouts; this reader's own `legacyEraOf` rule below is unchanged.
- Anything older than Y7S1: r6-dissect does not read it. The fork's container v4 (Y6S1) is opened, but its
  code is below Y7S1, so `isLegacyFormat` is false.

`legacyEraOf` (`legacy/eras.ts`) decides like this:

1. **Parsable season.** A season of Y11S3 or later is not legacy. A season older than Y7S1 is not legacy.
   Anything else is legacy, with the era taken from max(header code, the season's first code).
2. **No parsable season.** The code decides: legacy when below `LEGACY_CODE_LIMIT` (9,900,000), or when the
   container version is below 8.

The limit is a judgement: it lies between Y11S2_1 (9734089) and the lowest Y11S3 code seen (10030685).

## 2. Containers

### 2.1 Single stream, v4 and v7 (Y6S1, Y8S1 to Y8S3): measured for v7

The whole file is one run of zstd frames. r6-dissect detects the form by the zstd magic at byte 0
(`r6d/header.go:291` testFileCompression) and reads all of it (`r6d/reader.go:141` readNonChunkedData).
`legacy/zstdFrames.ts` walks the frame headers and block headers (RFC 8878), so frame ends are exact.

- **Frames.** The Y8 samples have 284 to 661 frames. Each holds 256 KiB raw, except the first, which is
  shorter. The 14.4 MB `ranked_1.rec` decompresses to 173 MB.
- **Trailer, measured on all 8 files.** After the last frame comes the frame size table:
  `[u32 n] n × ([u32 compressed][u32 raw]) [u64 offset of this table] [u64 magic 21A39CB7E55F886D]`. It is
  not a zstd frame. `isSeekTable` checks every row against the frames already read.
- **Decompressed data.** It starts with the same `dissect\0` prefix as v8 (§2.3). Then come the stream
  tables (`fork/dissect_container.go:62` parseSingleStream), all little-endian:
  1. `[u32 n] n × 20` aux rows.
  2. v7 only: `[u32 n] n × 24` history rows, then `[u32 n] n × ([u32 size][u32 id][size bytes])` history
     payloads.
  3. `[u32 n] n × 29` registry rows `{u64 key, u32 FFFFFFFF, u32 channel hash, u32 first frame, u32 last
     frame, u8, u32 stream id}`. Measured: 7 streams per Y8 file.
  4. `[u32 n]` openings `([u32 size][u32 stream id][size bytes])`. These are the baseline payloads, 7 per file.
  5. `[u64 n] n × 8` block index.
  6. `[u32 n]` block payloads `([u32 size][u32 id][size bytes])`. Each block is
     `[u32 first][u32 last][u64 streams]`, then per stream `[u32 id][u32 hash][u64 key][u8][u64 count]`,
     then `count × ([u32 tick][u64 len][len bytes])` (`fork/dissect_container.go:196` walkStreamBlock).
     Measured: about 10,000 to 21,800 entries per file (15,396 in `attacker_recorder_site_test`, 21,827 in `ranked_1`).
- **Last block size is clamped** to the data that is there. An earlier miscount made it look overstated.
  The clamp stays as a guard and is reported in the note.
- **v4 (Y6S1, layout).** The frame table is `[u64 n] n × ([f64 s][u32 frame])`. There is no history table.
  The label holds the season, and `version` holds the code (`fork/dissect_container.go:299` v4HeaderProps;
  `v4Keys` in `legacy/container.ts`).

### 2.2 Chunked, v8 (Y8S4 onwards): measured on Y9S1 Update 3

This is the same container as Y11S3 (rec-format.md §1): an uncompressed prefix, then `StreamInfo` rows,
`Locator` rows, static blobs and the frame-stream blob, each made of `CMPRV002` zstd chunks.
`legacy/container.ts` reads the tables with the core `readContainer` and `decompressBlob`.

The frame stream is read with the fork's block layout (`fork/dissect_channels.go:68` walkBlocks):

- `[u32 first][u32 last][u64 channel count]`;
- per channel `[u32 hash][u64 key][u8 flag][u64 count]`;
- per entry `[u32 tick][u64 len][len bytes]`.

Core `parseFrameStream`, which reads `[u32 frame][u32 len][u32]` rows, stops on Y9S1 at the `67425EBE`
section. The fork model reads `custom_1.rec` to the end: 8 static blobs, 8 channels, 16,150 entries.

If the v8 tables do not read, the fallback is r6-dissect's `readChunkedData` (`r6d/reader.go:76`): every
zstd frame after the header, in file order (`scanFrames`). This fallback has no channel framing, so times
come from the clock.

### 2.3 Prefix and frame time table

The prefix is `dissect\0`, `[u32 container version]`, `[u64 n]` label (`"UNKNOWN"`),
`[u32 first frame][u32 last frame]`, `[u64 count]` and count KV pairs `([u64 n][key][u64 n][value])`. The
frame time table follows (`fork/dissect_frametime.go:62` parseContainerPrefix):

- v7 and v8: `[u64 opaque][u32 n] n × ([u32 frame][f64 seconds])`;
- v4: see §2.1.

The table gives the time of every event (§5).

When the prefix does not parse strictly, the header is read by r6-dissect's pattern (`r6d/header.go:307`
readHeaderMagic and `:575` readHeaderString), implemented as `readHeaderHeuristic`.

## 3. Header keys

Measured on Y8S1, Y8S2 and Y9S1 Update 3. Compare with the 35 Y11S3 matches.

| Key                                                                                           | Y8S1–Y9S2                            | Y11S3                 |
| --------------------------------------------------------------------------------------------- | ------------------------------------ | --------------------- |
| version, code, datetime, matchtype, worldid                                                   | yes                                  | yes                   |
| recordingplayerid, recordingprofileid, additionaltags, gamemodeid                             | yes                                  | yes                   |
| roundspermatch(+overtime), roundnumber, overtimeroundnumber                                   | yes                                  | yes                   |
| teamname0/1, gmsetting (repeated), id, teamscore0/1                                           | yes                                  | yes                   |
| per player: playerid, playername, team, heroname, alliance, roleimage, rolename, roleportrait | yes                                  | yes, plus `profileid` |
| playlistcategory                                                                              | Y8 only                              | yes                   |
| startingteamscore0/1                                                                          | **no** (from Y9S4, `r6d/time.go:59`) | yes                   |
| maxnbplayersperteam, starttime, endtime                                                       | **no**                               | yes                   |

How the old headers differ:

- **The player block is after the match keys.** Y11S3 puts it first.
- **Only some players are listed.** All 9 samples list 5 players, one team. The other players come from
  body records (§4.1).
- **Names can be truncated.** In Y8S1, r6-dissect therefore matches body names by prefix up to Y7S2 and by
  dissect id from Y8S2 (`r6d/player.go:154-156`).
- **Header operators are empty before Y11S2.** The operator is the id in the body record. From Y11S2 the
  header `rolename` names the operator the player ended with. When it disagrees with the body record (a
  prep-phase swap), the header wins (fork `dissect_player.go:11`).

## 4. Body markers (r6-dissect listeners, `r6d/reader.go:60-72`)

r6-dissect searches the whole decompressed buffer for each marker. It then runs the readers in file order.
`Uint32()` and `Uint64()` skip one size byte; `String()` is `[u8 n][n bytes]`.

`LegacyScanner` (`legacy/scan.ts`) does the same, with these differences:

- markers are found by an exact search;
- a reader that runs out of data is counted in `failures` and skipped, instead of ending the read.

| Marker           | Reader                                 | Layout after the marker                                                                                                                                                                                                                                                                                                                                                             |
| ---------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `22 07 94 9B DC` | player (`r6d/player.go:10`)            | name; ≥Y7S4: seek `40 F2 15 04`, skip 8, byte ≠ `9D`; else seek `22 A9 26 0B E4`; `[u8][u64 op id]`, `22`; seek id marker (`33 D8 3D 4F 23`, ≤Y7S2 `E6 F9 7D 86`, ≥Y11S2_1 also `8C 61 1A 75 23`), 4-byte dissect id; seek `AF 98 99 CA`, spawn string; ≥Y9S3 seek `38 DF EE 88`, skip 13, uiID u64; seek `8A 50 9B D0`, profile id string, `22 EE D4 45 C8`, `[u8][u64 player id]` |
| `22 A9 26 0B E4` | attacker op swap (`r6d/player.go:173`) | `[u8][u64 op id]`; <Y9S3: skip 5, 4-byte dissect id; ≥Y9S3: skip 402, uiID u64                                                                                                                                                                                                                                                                                                      |
| `AF 98 99 CA`    | site (`r6d/site.go:12`)                | string with `<br/>` = site; skip 150; 5 bytes = `FC C6 A8 60 01` for the current site                                                                                                                                                                                                                                                                                               |
| `1F 07 EF C9`    | clock (`r6d/time.go:11`), ≥Y8S1        | `[u8][u32 seconds left]`                                                                                                                                                                                                                                                                                                                                                            |
| `1E F1 11 AB`    | clock (`r6d/time.go:21`), Y7           | string `"m:ss"` or `"s.s"`                                                                                                                                                                                                                                                                                                                                                          |
| `59 34 E5 8B 04` | kill feed (`r6d/feedback.go:60`)       | §4.2                                                                                                                                                                                                                                                                                                                                                                                |
| `22 A9 C8 58 D9` | defuser timer (`r6d/defuse.go:9`)      | timer string; <Y10S4: skip 34, 4-byte dissect id of the carrier; `"0.00"` = plant / defuse complete                                                                                                                                                                                                                                                                                 |
| `EC DA 4F 80`    | score (`r6d/scoreboard.go:70`)         | `[u8][u32]`, skip 13, dissect id                                                                                                                                                                                                                                                                                                                                                    |
| `4D 73 7F 9E`    | assists (`r6d/scoreboard.go:41`)       | `[u8][u32]`, skip 30, dissect id                                                                                                                                                                                                                                                                                                                                                    |
| `1C D2 B1 9D`    | kills (`r6d/scoreboard.go:17`)         | `[u8][u32]`, skip 30, dissect id                                                                                                                                                                                                                                                                                                                                                    |

### 4.1 Players, teams, operators

- **Order and teams (layout; measured on all 9 samples).** Body records come team by team. A record that
  matches no header player gets team 0 for the first 5 records read and team 1 after that.
- **Merging into header players.** A record is merged into a header player by name. It is also merged by
  player id before Y8S2, or by dissect id from Y8S2.
- **Operators** are resolved by id through `@r6/game-data` (`operatorById`). The ids are r6-dissect's
  property-tree ids (`r6d/header.go`), still valid in Y11S3.
- **Which team attacks.** Every player's operator side votes. A tie falls back to r6-dissect's first known
  side (`r6d/header.go:539` deriveTeamRoles).
- **Dropped players.** Before Y11S2, deriveTeamRoles also drops players that never got an operator
  (empty slots).
- **Unnamed header player (measured on Y11S3).** Some Y11S3 headers have one empty `playername`, and the body
  record names that player. The scanner then gives the name to the unnamed header player when the operators
  agree, instead of adding an 11th player. Feed rows with an empty name and a team set map to that player
  (`fork/dissect_deaths.go:145` hasUnnamedPlayer).

### 4.2 Kill feed by era (`r6d/feedback.go:60-140`)

1. **Before Y9S1.** Skip 1, seek `activity2` (`00 00 00 22 E3 09 00 79`), then `[u8 size]`.
   - Size 0 is a kill: kill indicator `22 D9 13 3C BA`, killer string, skip 15, victim string, skip 56,
     headshot byte. Measured on Y8.
   - Size n > 0 is a text message of n bytes ("… found the bomb", BattlEye, "… left").
2. **Y9S1.** Skip 9, a byte that must be 4, skip 24, then size and the kill as in 1.
3. **From Y9S1 Update 3.** Skip 38, then as in 1 (measured). The row is in fact a property list
   (`0x22 [u32 hash][u8 n][n bytes]` values). The fixed skips land on the killer name (`BA3C13D9`), the
   victim name (`700F19AC`) and the headshot (`4EA45BC3`). If the kill indicator is not at the fixed place,
   the scanner reads the property list instead.
4. **From Y11S2** (`fork/dissect_deaths.go:43` parseFeedRow, `:87` readY11S2FeedRow). The row is
   `0x23 [u64 row entity]`, then the marker, then `[u32]`. Then come values (`0x22`) and list elements
   (`0x26 [u32 hash][u32 index][u8 n][n bytes]`), which move the fixed offsets.
   - Properties: killer `BA3C13D9`, killer team `70DE98C1`, victim `700F19AC`, victim team `507B2E78`,
     headshot `4EA45BC3`, weapon `65DD6CF8`.
   - A row is sent again when it changes. The first appearance of an entity with a victim is the kill. If
     that appearance has no killer and a later one names one, the death becomes that kill.
   - A row with an empty killer and killer team 0 is a death with no killer (suicide or environment). It
     becomes a `kill` with no `killer`, as the full parser emits it.

### 4.3 Plant and defuse (layout only: no sample has a plant)

- Before Y10S4, each defuser timer packet names its carrier by dissect id. A packet whose timer is not
  `0.00` starts an attempt (plant, or defuse once planted). The `0.00` packet completes it.
- r6-dissect also emits a start for the `0.00` packet and for every repeated packet. Instead, the scanner
  skips the start on `0.00`, and `round.ts` merges starts by one player less than 2 s apart.
- A `0.00` packet with no attempt open (a repeat) completes nothing. In r6-dissect a repeat after the plant
  reads as a defuse.
- The carrier is forgotten after each completion. A defuse whose carrier is not named has no player,
  instead of crediting the planter, and roundEnd still gives that round to the defenders.
- From Y10S4 the packet has no carrier id. The fork's fallback names the only living player of the side
  (`fork/dissect_defuse.go:53`). Otherwise the event has no player, and the round warns.

## 5. Timing

- **With channel framing.** Every marker lies inside a channel entry. Its time is the frame time table at
  that entry's tick (`EntryIndex.find`, `FrameTimes.at`). Measured: Y8 action starts about 45 s after the
  recording start, as in the golden JSON's clock.
- **Without framing** (the v8 fallback, or tables that do not read). The timeline is rebuilt from the round
  clock samples, with each phase counting down from its first reading. This is about ±1 s, and the round
  warns.

## 6. Outcome

- **From Y9S4** the header has `startingteamscore0/1`. Assembly takes the winner from the score change, as
  in Y11S3.
- **Before Y9S4** the header has only `teamscore0/1`, the score **after** the round (measured on Y9S3: round 1
  reads 0–1 or 1–0). The winner comes from, in order (unit 142, `legacy/outcome.ts`):
  1. The team score in the body (§10): its first value is the score before the round, its last the score
     after. Used when the last values equal the header and exactly one team gained one point.
  2. The previous round's `teamscore` (`previousScores` option), with the same check.
  3. r6-dissect's roundEnd (`r6d/time.go:46`): a defuse complete, then a plant complete, then a team all
     dead, else time (defenders win). A team that has no point after the round cannot have won it: when
     `teamscore0 + teamscore1 = roundnumber + 1` and one team is on 0, the header overrides the events.
- `header.startingScores` is set from that, so `assembleRound` reaches the same outcome.
- The library summary reads headers only. Before Y9S4 it chains the scores across the match's rounds
  (`chainScores`): a round starts from the previous round's `teamscore` when the round numbers follow on and
  one team gained one point.
- A plant followed by the last defender's death before the defuser goes off (45 s) ends the round by
  **elimination**, not detonation. Measured on Y9S3: in 2 of the 3 such rounds the clock drops to 0 at that
  death.
- Measured: the winner matches the golden JSON on all 9 samples (all 9 now decided by the body's team score;
  `ranked_1` is a time-out, the others eliminations), and the header score chain on all 21 Y9S3 rounds (§10).

## 7. Not decoded: positions and the other channels

- Old files carry channels. Y8 has 7 streams; Y9S1 has 8 static blobs and 8 channels. Their payloads are the
  property trees and the pawn, weapon and device channels of rec-format.md.
- Their layouts before Y11S3 are not documented anywhere available. r6-dissect reads only markers.
- So tracks, weapons, devices, health, loadouts, misc and destruction stay empty. Each decoder report says
  `not decoded (legacy <era> format)`, and the round warns.

## 8. Differences from Y11S3 in short

| Topic             | Y11S3 (rec-format.md)              | Before                                                                       |
| ----------------- | ---------------------------------- | ---------------------------------------------------------------------------- |
| File start        | `dissect\0`                        | Y8S1–Y8S3: a zstd frame (the whole file is one stream; `readHeader` fails)   |
| Frame stream rows | `[u32 frame][u32 len][u32]` (core) | `[u32 tick][u64 len]` in blocks of channels (fork model; core stops on Y9S1) |
| Header players    | all 10, first, with operator names | 5, after the match keys, operator only from the body (before Y11S2)          |
| Starting scores   | in the header                      | from Y9S4 only                                                               |
| Kill feed         | property tree, unit 77             | marker readers (§4.2)                                                        |
| Positions         | decoded                            | not decoded                                                                  |

## 9. Cross-check on Y11S3 (Y11S2 code paths forced)

The Y11S2 feed-row reader was run on all 205 local Y11S3 rounds and compared with the full parser
(`%TEMP%\r6-e2e\79\crosscheck-y11s3-all.txt`):

- **Kills.** Full parser 1,411, legacy 1,411. 1,403 match by killer and victim name, all with the same
  headshot flag and a time within 0.5 s.
- **The other 8.** They are in match `2026-11-30_22-05-20`, whose header has one empty `playername`. The
  legacy scanner names that player from the body record; the full parser keeps the name
  empty. They are the same kills.
- **Winners.** 205/205 equal.
- **Players.** 197/205 equal: 6 rounds of that match (the name), plus 2 rounds whose header lists 9 players
  where the body has a 10th record (`2026-11-22_16-04-10` R01, `2026-11-30_20-04-31` R02).

## 10. Property-tree records before Y11S3 and the Y9S3 check (unit 142)

The body before Y11S3 is the same property tree as in Siege X (rec-format.md): `0x23 [u64 entity][u32 hash]
[u8 n][n]` sets a property on an entity, `0x22 [u32 hash][u8 n][n]` and `0x26 [u32 hash][u32 index][u8 n][n]`
continue on that entity, and `0x1b [u64 parent][u32 hash][u64 child]` links a child entity. r6-dissect reads
fixed offsets from markers; from Y9S3 those miss the stats rows (the entity id comes 9 bytes **before** the
counter, not 30 bytes after it) and the defuser carrier. `legacy/tree.ts` resolves the owner of each value
instead (measured on Y9S3; also present on the Y8S1, Y8S2 and Y9S1 Update 3 samples):

| Record                                  | Bytes                                                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Player record refs                      | `1b [player][27 C0 8D CA][defuser or 0]`, `22 DC C8 86 8D 01 01`, `22 95 1C 16 50 08 [team entity]`, then the name `22 07 94 9B DC` |
| Player → stats entity                   | `1b [player][EB 21 9B 38][stats]`; a reconnect links a new stats entity                                                             |
| Stats counters (match totals)           | kills `1C D2 B1 9D`, deaths `CD 9C 5D 72`, assists `4D 73 7F 9E`, score `EC DA 4F 80`, each `04 [i32]`                              |
| Team score                              | `23 [team entity] EC DA 4F 80 04 [i32]`: first value before the round, last value after                                             |
| Player → defuser entity                 | `1b [player][27 C0 8D CA][defuser]`, re-sent with new entities at each phase                                                        |
| Defuser timer (`22 A9 C8 58 D9 [text]`) | a property of the carrier's defuser entity (`23 [defuser] E9 A3 7F EB 04 [f32]` before it); every entity starts with an empty timer |

The team entity's team index is the team of the players whose record references it. The planter or defuser
is the player whose latest defuser link before the timer points at the timer's entity; the empty round-start
timers are not attempts.

**Check on the 21 local Y9S3 rounds** (4 matches, builds 8583286 and 8605680), against the header score chain
(each round one point for one team, from 0–0) and the patched r6-dissect of unit 109
(`third_party/r6-dissect/apply.sh`, run as a CLI):

| Check                                                    | Before (unit 79)        | Now                     | Patched r6-dissect           |
| -------------------------------------------------------- | ----------------------- | ----------------------- | ---------------------------- |
| Round winner = score chain                               | 21/21 (event heuristic) | 21/21 (body team score) | 18/21                        |
| Library round winner (header-only summary) = score chain | 13/21                   | 21/21                   | —                            |
| Rounds with a scoreboard (every player)                  | 0/21                    | 21/21                   | 21/21                        |
| Per-round kill rises = kill feed kills (player-rounds)   | —                       | 203/209                 | —                            |
| Per-round death rises = kill feed deaths                 | —                       | 206/209                 | —                            |
| Plant / defuse completes with the right player's side    | 0/5 named               | 5/5                     | 0/5 (player 0 or none named) |

r6-dissect's 3 wrong winners are plants it credits to the first player of the list (its Y9S3 carrier offset
reads junk), which gives the round to that player's team. The 6 kill rises that differ from the feed are
kills the game credits to whoever downed the victim, not who finished them (unit 109, kill credit).
`legacy.real.test.ts` checks all of this on every match before Y9S4 in the replay folder.
