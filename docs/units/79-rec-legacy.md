# Unit 79: older replay formats (`rec-legacy`)

Replays from before Siege X Y11S3 now parse, or fail with a clear message. The parser takes the header,
the players (names, teams, operators), the kill feed with headshots, plant and defuse, operator swaps, the
round clock, the score and the outcome. It returns a normal `RoundData` built by `assembleRound`.

Tracks and the other channel decoders are not run on these formats. The round reports this in
`diagnostics`.

The format notes, per era, are in [docs/research/rec-legacy.md](../research/rec-legacy.md).

How well each era is verified:

- **Checked against r6-dissect's golden output:** Y8S1–Y8S3 and Y9S1 Update 3.
- **Cross-checked against the full parser:** the Y11S2 kill-feed reader, run on the Y11S3 rounds.
- **Byte layout and synthetic fixtures only:** every other era.

## What was built

All new code is in `packages/rec-parser/src/legacy/`.

| File            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eras.ts`       | Build codes Y7S1 to Y11S2_1 (r6-dissect plus the fork). `legacyEraOf(header)` returns `{legacy, reason, era, season, code, verified}`.                                                                                                                                                                                                                                                                                                          |
| `zstdFrames.ts` | Exact zstd frame walking (RFC 8878 frame and block headers). `decompressFrameRun` keeps the frames before a cut or a bad frame and recognises the frame size trailer. `scanFrames` is r6-dissect's chunked fallback.                                                                                                                                                                                                                            |
| `container.ts`  | Opens both forms:<br>- single stream (v4, v7): the whole file is zstd, then the fork's stream tables;<br>- chunked v8: the core tables, then the fork's block model of the frame stream.<br>Also the strict prefix and frame time table, the r6-dissect header heuristic, an `EntryIndex` (marker offset to channel tick), and `readLegacyHeaderBytes` (header only).                                                                           |
| `scan.ts`       | `LegacyScanner`: r6-dissect's marker readers in file order. They cover players, op swaps, site, clock (Y7 text and Y8+), the kill feed (four layouts), the defuser timer and the scoreboard. It also has the fork's Y11S2 feed rows and the Y11S2_1 id marker.                                                                                                                                                                                  |
| `round.ts`      | Scan to `RoundData`:<br>- players and operators through `@r6/game-data` ids; the header and the body are merged;<br>- event times from the frame table at the entry tick, else rebuilt from the clock;<br>- plant and defuse attempts, clock and phases, attacker team by side vote, scoreboard;<br>- the winner before Y9S4 by r6-dissect roundEnd (`header.startingScores` derived from it);<br>- reports and warnings, then `assembleRound`. |
| `index.ts`      | `isLegacyFormat(header)`, `parseLegacyRound(bytes, opts)` (both keep the stub signatures), `readLegacyHeader(bytes)`, plus re-exports `LEGACY_CODES`, `legacyEraOf`, `LegacyEra`, `LegacyEraId` and `LEGACY_FIRST_CODE`.                                                                                                                                                                                                                        |
| `fixtures.ts`   | Synthetic replays that follow r6-dissect's byte layouts: v7 stream (stored zstd frames plus the trailer), v8 chunked, the four kill-feed layouts, and the player, clock, site, swap, defuser and scoreboard records.                                                                                                                                                                                                                            |

How a parse ends:

- A file the legacy parser does not claim throws
  `UnsupportedReplayError("not an older replay format the legacy parser reads: <reason>", version, season)`.
  An example reason is "Y11S3 uses the current (Siege X) layout".
- An unreadable file throws `UnsupportedReplayError("unreadable older replay: …")`. Examples are text, a
  zstd stream without `dissect`, or a header that is cut.
- A cut body still parses what was decoded. In that case `diagnostics.decoders.container.ok` is false and
  its note says where the stream stopped.

### Tests

- **`legacy.test.ts`** (24 tests, no game data):
  - era classification, including the fallback to the code and the container version;
  - zstd frame runs: the trailer, a cut, the scan;
  - a full Y8S2 v7 round: players from the body with a 5-player header, the kill feed with headshots and
    frame-table times, a deduplicated re-sent row, a text message, the plant with one start per attempt,
    the operator swap, site, clock and phases, the winner without starting scores, the scoreboard, the
    diagnostics, and a cut file;
  - a Y9S2 v8 time-out round;
  - Y11S2 property-list rows: a re-sent row entity, an unnamed header player named by the body record,
    a death with no killer, and a header operator that overrides the record;
  - Y7 player records and clock strings;
  - defuser timer edge cases: a repeated `0.00` packet, and a defuse by an unnamed carrier (not credited
    to the planter, but still a defenders' win);
  - a Y11S2 row first sent without its killer;
  - rejection of non-replays and Y11S3.
- **`legacy.real.test.ts`** (gated on `R6_REAL=1`):
  - **MatchReplay.** `isLegacyFormat` and `readLegacyHeader(...).era.legacy` are false for every round
    header in all 35 matches (205 rounds).
  - **Golden.** On r6-dissect's 9 test replays, players, kills with headshots, and the winner equal
    r6-dissect's golden JSON. The replays are found under `R6_LEGACY_REPLAYS`, by default
    `%TEMP%\r6-e2e\79\replays\valid\<season>\*.rec` next to `*.rec.json`. The test skips when they are
    absent.

## Findings (numbers)

### Golden comparison, measured

r6-dissect's test replays from `test_reader_test.go`, with golden JSON. The output is in
`%TEMP%\r6-e2e\79\golden-compare.txt`.

| File                                   | Era | Players | Kills (hs equal) | Winner / reason | Op swaps | ms  |
| -------------------------------------- | --- | ------- | ---------------- | --------------- | -------- | --- |
| Y8S1 quick_1                           | v7  | 10/10   | 8/8              | 1 / elimination | 1/1      | 528 |
| Y8S1 ranked_1                          | v7  | 10/10   | 6/6              | 1 / time        | 2/2      | 674 |
| Y8S1 ranked_2                          | v7  | 10/10   | 7/7              | 0 / elimination | 0/0      | 563 |
| Y8S2 attacker_recorder_site_test       | v7  | 10/10   | 7/7              | 1 / elimination | 0/0      | 395 |
| Y8S2 defender_recorder_site_test_1     | v7  | 10/10   | 6/6              | 0 / elimination | 4/4      | 236 |
| Y8S2 defender_recorder_site_test_2     | v7  | 10/10   | 7/7              | 0 / elimination | 0/0      | 300 |
| Y8S2 spectator_recorder_site_test_1    | v7  | 10/10   | 6/6              | 1 / elimination | 3/3      | 565 |
| Y8S2 spectator_recorder_site_test_2    | v7  | 10/10   | 7/7              | 0 / elimination | 3/3      | 341 |
| Y9S1 custom_1 (code 8211379, Update 3) | v8  | 10/10   | 7/7              | 1 / elimination | 2/2      | 530 |

Across all nine:

- no extra kills;
- the site equals the golden site;
- action starts 45.1 to 45.2 s after the recording start (frame table).

Containers:

- **Y8 (v7).** 284 to 661 zstd frames plus the frame size trailer. 7 streams and 7 openings; about
  10,000 to 21,800 channel entries. Decompressed bodies are 74 to 173 MB.
- **Y9S1 (v8).** 8 static blobs, 8 channels, 16,150 entries. Core `parseFrameStream` stops on this file;
  the fork's block model reads it.

Invalid files:

- `corrupted.rec` breaks at byte 134 inside the first zstd frame, so no header reads and it throws
  `UnsupportedReplayError`.
- `not_zstd.rec` ("I AM INVALID") is rejected as not a `.rec`.

### Y11S3 cross-check (the Y11S2 kill-feed path forced), measured

All 205 rounds of the 35 matches, compared with the full parser (decoders other than matchEvents off).
The output is in `%TEMP%\r6-e2e\79\crosscheck-y11s3-all.txt`.

- **Kills.** Full parser 1,411, legacy 1,411.
  - 1,403 match by name, with headshot flags 1,403/1,403 equal and times within 0.5 s.
  - The other 8 are the same kills under another name. In match `2026-11-30_22-05-20` the header's
    playername is empty for one player. The legacy scanner names that player from the body record; the
    full parser leaves the name empty.
- **Winners.** 205/205.
- **Players.** 197/205. The 8 that differ:
  - 6 rounds of that match: the name above;
  - 2 rounds where the header lists 9 players and the body has a 10th record: `2026-11-22_16-04-10` R01
    and `2026-11-30_20-04-31` R02. The legacy parser keeps the 10th player.
- **Parse time.** 50 to 200 ms a round.

Two fixes came from this cross-check:

- A feed row with no killer is now a `kill` with no `killer`, as in the full parser. It was a `death`
  event, so 5 deaths were missing.
- A body record now fills the one empty header playername instead of adding an 11th player.

### Results for this round of work

| Gate                                             | Result                                                                                                                                                                                                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run typecheck`                              | ok                                                                                                                                                                                                                                                                        |
| `bun run lint`                                   | my files clean. Base `phase5` fails on `ownership.json` formatting (1 error) and has 3 warnings in apps/desktop; none are mine.                                                                                                                                           |
| `R6_WORKER=1 bun run test`                       | 183 files passed, 37 skipped; 1,873 tests passed                                                                                                                                                                                                                          |
| `bun run check-owned 79 --base phase5`           | ok (10 files)                                                                                                                                                                                                                                                             |
| `R6_REAL=1 bunx vitest run --project rec-parser` | 199 passed, 1 skipped, 1 failed. The failure is the known base one: `channels/destruction/melee.real.test.ts` hits "read past end" in `readContainer` on the truncated `Match-2026-11-30_21-40-24-4668-R05.rec`, which belongs to unit 78. The 10 legacy real tests pass. |

## Evidence

| What                               | Where                                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| r6-dissect source (commit e6c2ca8) | `%TEMP%\r6-e2e\79\src\r6d\*.go`, `src\r6-dissect.zip` (zip comment = full commit id)                                                       |
| Fork source (main at c65ca82)      | `%TEMP%\r6-e2e\79\src\fork\dissect_*.go`, `codex-docs_Y11S2_format_overhaul.md`                                                            |
| Test replays + golden JSON         | `%TEMP%\r6-e2e\79\replays\valid\{Y8S1,Y8S2,Y9S1}\*.rec(.json)`, `replays\invalid\*.rec` (downloaded from r6-dissect's repo, not committed) |
| Golden comparison                  | `%TEMP%\r6-e2e\79\golden-compare.txt`                                                                                                      |
| Y11S3 cross-check                  | `%TEMP%\r6-e2e\79\crosscheck-y11s3-all.txt` (all rounds), `crosscheck-y11s3-r01.txt` (R01 of each match)                                   |
| Test runs                          | `%TEMP%\r6-e2e\79\worker-test.txt`, `real-rec-parser.txt`                                                                                  |

## Contract changes

None in `packages/shared`.

`packages/rec-parser/src/legacy/index.ts` keeps the stub's `isLegacyFormat`, `LegacyParseOptions` and
`parseLegacyRound` signatures. These additions are new and additive:

- `readLegacyHeader`, with type `LegacyHeader`;
- `legacyEraOf`, with types `LegacyEra` and `LegacyEraId`;
- `LEGACY_CODES` and `LEGACY_FIRST_CODE`.

`packages/rec-parser/src/index.ts` still re-exports only the stub names.

## Integration needs

1. **Unit 78 (dispatch).** For a file that core `readHeader` cannot open, call `readLegacyHeader(bytes)`.
   - Y8S1–Y8S3 files start with a zstd frame, not `dissect\0`, so `readHeader` throws "bad magic".
   - Then dispatch to `parseLegacyRound` when `isLegacyFormat(...)` is true. Pass
     `{version, code, containerVersion}`.
   - `parseLegacyRound` throws `UnsupportedReplayError` with a reason for anything else. Its `format` is
     `'unsupported'`.
   - A round from `parseLegacyRound` should be shown with `ReplayFormatSupport = 'legacy'`.
2. **`packages/rec-parser/src/index.ts`** (coordinator or unit 78): add `readLegacyHeader`, `legacyEraOf`,
   `LEGACY_CODES` and the types `LegacyHeader`, `LegacyEra` and `LegacyEraId` to the package exports.
3. **Library summaries.**
   - Summaries of single-stream files need `readLegacyHeader`, because `openRecHeader` reads the file as
     `dissect\0`. It decompresses only the first frame, which is about 256 KiB.
   - Before Y9S4 the header has no `startingteamscore`. A summary taken from the header alone has no
     winner; the parsed `RoundData.header.startingScores` has one, derived from the round events.
4. **THIRD_PARTY_NOTICES.md** (coordinator): add these MIT entries.
   - **redraskal/r6-dissect**, MIT, Copyright (c) 2022 Benjamin Ryan, commit
     e6c2ca80f7f895e320ca0f8ded0f30136888ffac. Ported in `packages/rec-parser/src/legacy/` (`eras.ts`,
     `container.ts`, `scan.ts`, `round.ts`): the marker readers, the build codes, the header heuristic and
     roundEnd.
   - **nicktstewart/r6-dissect** (fork), MIT, Copyright (c) 2022 Benjamin Ryan, Copyright (c) 2026 Nick
     Stewart, main at c65ca82. Ported: the Y10S4–Y11S2 codes, the container prefix and stream tables, the
     block model, the Y11S2 feed rows, the player-record changes and the defuser fallback.
   - **SorrowXXX/r6-rec-reverse**, MIT. Credited by the fork for the container layouts. No code was taken
     from it directly.
   - No GPL code was used (R6-Extractor, Reliquary, ooz and DepotDownloader were not read for this unit).

## Dependencies

- `@r6/game-data`: `operatorById`, `findOperator`, `resolveOperator`, `operatorKeyFromName` (test only).
- Core rec-parser: `readContainer`, `decompressBlob`, `zstdDecompress`, `headerFromKV`, `parseGameVersion`,
  `UnsupportedReplayError`; and the match layer: `assembleRound`, `DECODER_ORDER`.
- No new packages.

## Known gaps

- **Verified on synthetic fixtures only:**
  - Y7S1–Y7S4: the container form is assumed to be one of the two read here;
  - Y8S4, Y9S1 before Update 3, Y9S4–Y10S3 and Y11S2.

  No replay from these eras was available. Y9S3, Y10S4 and Y11S1 replays have since been added to the
  corpus; they decode with full layouts, and this reader's kill feed and winners match the full decoders on
  them ([rec-y10s4.md](../research/rec-y10s4.md) §5, [unit 137](137-y9s3-full.md)). The Y11S2 kill-feed reader was cross-checked only on Y11S3
  rounds (§ Findings). Player records of the Y11S2 era (the Y11S2_1 id marker, `playerIdAfter`) are not
  checked on real data.
- **Plant and defuse are not verified on real older data.** No golden replay has a plant.
- **Defuser timer differences from r6-dissect:**
  - r6-dissect emits a start for every defuser timer packet, including the `0.00` one. Here the `0.00`
    packet only completes, and repeats within 2 s are merged. A `0.00` packet with no attempt open is
    ignored; in r6-dissect a repeat after the plant reads as a defuse.
  - From Y10S4 the actor is known only when one player of the side is alive (the fork's fallback). Otherwise
    the event has no player, and the round warns.
- **No tracks, weapons, devices, health, loadouts, misc or destruction.** The old channel layouts are not
  documented. Each decoder report says `not decoded (legacy <era> format)`.
- **The era limit `LEGACY_CODE_LIMIT` (9,900,000) is a judgement.** It lies between Y11S2_1 (9734089) and
  the lowest Y11S3 code seen (10030685). It is used only when `version` does not parse.
- **Fewer than 10 players.** When the header lists fewer than 10 players and the body has extra records (a
  player who left), the legacy parser keeps those players. The full Y11S3 parser drops them. This came up in
  2 Y11S3 rounds.
- **Text feed messages before Y9S1** (bomb found, BattlEye, left) become `message` events with r6-dissect's
  classification. Y9S1 and later have none.
