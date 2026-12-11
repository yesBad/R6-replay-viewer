# Unit 142: legacy reader accuracy on Y9S3

The legacy reader (unit 79) now takes the round winner, the scoreboard and the planter / defuser of replays before Y9S4
from the game's property tree instead of r6-dissect's fixed offsets and guesses. The library's round strip for those
matches follows the match's score chain. Checked on the 21 local Y9S3 rounds (4 matches, builds 8583286 and 8605680)
against their header scores and against the patched r6-dissect of unit 109.

Format details: [docs/research/rec-legacy.md](../research/rec-legacy.md) §6 and §10.

## What changed

| File                                  | Change                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rec-parser/src/legacy/tree.ts` (new) | Property-tree reader: owner entity of a value (`0x23` token, or the `0x22` / `0x26` chain it is part of), stats and defuser links, kills / deaths / assists / score counters per entity, player and team entity of a player record.                                                                                                    |
| `rec-parser/src/legacy/outcome.ts`    | Winner from the team scores in the body, from the previous round's score, or from the events checked against the header (`constrainWinner`); `treeScoreboard`; `chainStartingScores` for a match.                                                                                                                                      |
| `rec-parser/src/legacy/scan.ts`       | Player records keep their player and team entity (`LPlayer.entity`, `teamEntity`). In Y9S3 (up to Y10S4) the defuser timer names its carrier through the defuser link first (the old id slot is the fallback), and empty round-start timers are not attempts. `findAll` moved to `bytes.ts` and is re-exported.                        |
| `rec-parser/src/legacy/previous.ts`   | `previousRoundScores(file, kv)`: 0–0 for round 0, else the `teamscore` of the previous file in the match folder when it is the round before (reads its first MiB).                                                                                                                                                                     |
| `rec-parser/src/legacy/round.ts`      | Uses the above; the scoreboard takes each player's stats entity, else r6-dissect's offset row; the round ends by elimination when the last defender dies after the plant and more than 2 s before the defuser goes off; the decoder note says where the winner and the scoreboard came from. `BuildOptions.previousScores` (optional). |
| `rec-parser/src/legacy/index.ts`      | `LegacyParseOptions.previousScores` (optional); re-exports `chainStartingScores`, `scoreWinner`, `ChainRound`.                                                                                                                                                                                                                         |
| `rec-parser/src/legacy/eras.ts`       | Verification level `real` (Y9S3): the round warning says "checked on real replays against the header scores and the patched r6-dissect" instead of "not checked on a real replay".                                                                                                                                                     |
| `rec-parser/src/core/summary.ts`      | `summarizeMatch` calls `chainScores`: rounds without `startingteamscore` start from the previous round's `teamscore` where the chain holds (round numbers follow on, scores add up to the rounds played, one point gained), which fixes the library's round winners.                                                                   |
| `rec-parser/src/match/index.ts`       | `parseRound(file)` passes `previousRoundScores` to the legacy reader, so an opened round and the library agree even when the body's team score is unusable.                                                                                                                                                                            |
| `desktop/src/main/library/format.ts`  | `fallbackSummary` (a match with an unreadable round) also chains the readable rounds' scores.                                                                                                                                                                                                                                          |
| `shared/src/contracts/replay.ts`      | `ScoreboardRow.deaths?` (additive, optional).                                                                                                                                                                                                                                                                                          |
| Tests                                 | `legacy/tree.test.ts` (synthetic tree records, outcome rules, a synthetic Y9S3 round, the score chain); `legacy.real.test.ts` checks every pre-Y9S4 match in the replay folder; `fixtures.ts` gains Y9S3 tree records and `y9s3Round()`.                                                                                               |

Existing exports keep their signatures; only optional fields and new exports were added.

## Winner before Y9S4

The header has `teamscore0/1` after the round and no starting scores. In order:

1. **Team score in the body.** The team entity's score `0x804FDAEC`: first value before the round, last value after.
   Used when the last values equal the header and exactly one team gained one point.
2. **Previous round's score** (`previousScores`; `parseRound(file)` reads it from the previous round file), with the
   same check.
3. **r6-dissect roundEnd** from the events. A team with no point after the round cannot have won it: when
   `teamscore0 + teamscore1 = roundnumber + 1` and one team is on 0, the header overrides the events (with a warning).

Option 1 decided all 21 Y9S3 rounds and all 9 of r6-dissect's golden samples (Y8S1, Y8S2, Y9S1 Update 3).

## Results

Ground truth: the header score chain (every round gives one team one point, from 0–0; the last round's score is the
match result). r6-dissect: unit 109's patched CLI built with `third_party/r6-dissect/apply.sh`, outputs kept outside
the repo.

| Check (21 Y9S3 rounds)                                | Before                  | After                   | Patched r6-dissect |
| ----------------------------------------------------- | ----------------------- | ----------------------- | ------------------ |
| Round winner = score chain                            | 21/21 (event heuristic) | 21/21 (body team score) | 18/21              |
| Library round winner = score chain                    | 13/21                   | 21/21                   | —                  |
| Rounds with a scoreboard for every player             | 0/21                    | 21/21                   | 21/21              |
| Per-round kill rise = kill feed kills (player-rounds) | —                       | 203/209                 | —                  |
| Per-round death rise = kill feed deaths               | —                       | 206/209                 | —                  |
| Plant / defuse completes naming a player of that side | 0/5                     | 5/5                     | 0/5                |
| Post-plant rounds won by eliminating the defenders    | `detonate` (3)          | `elimination` (3)       | —                  |

- **r6-dissect's 3 wrong winners** come from plants it credits to the first listed player (its Y9S3 carrier offset reads
  junk), which hands the round to that player's team. Our reader before this unit got all 21 right with r6-dissect's
  rules because it fell back to the attacking side for an unnamed planter. Now the body says it directly.
- **Library winners before**: the header-only summary used starting scores 0–0, so a 1–2 round counted for team 1 and
  a 2–2 round had no winner.
- **Kills off by one in 6 player-rounds**: the stats credit whoever downed the victim, the feed shows who finished
  them (unit 109, kill credit). Deaths: 3 player-rounds.
- **Elimination after a plant**: in 2 of the 3 rounds the clock drops to 0 at the last defender's death, which the game
  does when a round ends early. Before, `assembleRound` called every attacker win after a plant a detonation.
- **Golden samples** (Y8S1, Y8S2, Y9S1 Update 3) still match r6-dissect's golden JSON on players, kills, headshots and
  winners. The tree scoreboard has all 10 players there, where r6-dissect's offsets gave 4 to 7 rows. The tree
  scoreboard is now used first in every era, and the offsets are the fallback.
- **Cost**: reading the tree takes a median of 57 ms (max 80 ms) per round, on a median 75 MB body. A whole round parses
  in a median of 372 ms.

## Verification

- `bun run typecheck`, `bun run lint`, `R6_WORKER=1 bun run test`.
- `R6_REAL=1 R6_WORKER=1 bunx vitest run --project rec-parser src/legacy`: classification, the 9 golden samples, and the
  4 Y9S3 matches (winner chain, library winners, scoreboard coverage, kill and death rises ≥ 90 %, plant and defuse
  sides). With `R6_DISSECT_OUT=<folder of r6-dissect round JSON>` the test also logs r6-dissect's winners per match.
- `bun run --cwd packages/rec-parser cli versions "$R6_REPLAY_DIR" --parse`: every match parses, no failures.
- No Electron e2e: parser-only change (the renderer reads the same `RoundData` fields).

## Open

- The tree records are measured on Y9S3 and seen on Y8S1 to Y9S1 Update 3. Y9S4 to Y11S2 have no local replays. The
  readers run there too, but they are used only when consistent (team scores must match the header).
- A Y9S3 full-decode profile (another unit) gets its winner from the header with starting scores 0–0. It can take
  `chainStartingScores` or the tree team scores from `legacy/`.
- `ScoreboardRow.deaths` is not shown anywhere yet. The HUD and the scoreboard count deaths from the kill feed.
