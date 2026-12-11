# Unit 109: r6-dissect patch series

A fork of [redraskal/r6-dissect](https://github.com/redraskal/r6-dissect) kept as a patch series in
[third_party/r6-dissect/](../../third_party/r6-dissect/README.md): 17 `git format-patch` patches on upstream `main` at
`e6c2ca80f7f895e320ca0f8ded0f30136888ffac`. `bash third_party/r6-dissect/apply.sh` clones upstream into
`.cache/r6-dissect/`, applies the series, builds the CLI and the shared library, and runs `go test ./...`. The upstream
source and the built binaries are never committed. It only replaces a clone it made itself and that has no commits or
changes of its own (`R6_DISSECT_FORCE=1` overrides).

The app does not use r6-dissect, so nothing in the app changes. Go is a local dev tool here (a portable toolchain in
`.cache/tools/go`, LLVM MinGW in `.cache/tools/llvm-mingw-*` for the DLL), not an app dependency.

## Results

The patched CLI against our own parser (`packages/rec-parser`) as ground truth, on the replay corpus: 58 matches, 335
rounds (Y9S3 21, Y10S4 63, Y11S1 18, Y11S3 205, Y11S4 28). "Siege X" is Y10S4 to Y11S4 (314 rounds). Counts only;
before = upstream at the pin.

| Check                                                     | Before, all      | After, all       | Before, Siege X  | After, Siege X   |
| --------------------------------------------------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| Rounds parsed without a panic                             | 246/335          | 335/335          | 225/314          | 314/314          |
| Winner = header score change                              | 215/244          | 329/332          | 197/223          | 311/311          |
| Rounds where both teams `won`                             | 26               | 0                | 26               | 0                |
| Win condition = ours                                      | 22/244           | 322/330          | 5/223            | 305/309          |
| Kill credit: per-player kills = scoreboard change         | 2170/2222        | 3043/3067        | 2170/2222        | 3043/3067        |
| Kill feed (shown killer, victim) pairs matched            | 1709 (1728/1731) | 2315 (2338/2347) | 1554 (1573/1576) | 2160 (2183/2192) |
| Plants: player right / time right (rounds with one plant) | 0/35, 25/35      | 56/60, 58/60     | 0/31, 23/31      | 56/56, 56/56     |
| Disables: player right / time right                       | 0/6, 6/6         | 12/13, 13/13     | 0/5, 5/5         | 12/12, 12/12     |
| End-of-round operator                                     | 2212/2430        | 3286/3286        | 2003/2221        | 3077/3077        |
| DBNO victims matched (ours/theirs)                        | no DBNO events   | 638 (640/641)    | —                | 638 (640/641)    |
| DBNO knocker right, where both name one                   | —                | 523/543          | —                | 523/543          |
| Revives matched (ours/theirs)                             | no revive events | 45 (45/50)       | —                | 45 (45/50)       |

"Before" counts only cover the rounds upstream parsed. Three first rounds (R01) whose header scores stay 0–0 have no
winner on either side. The code-review fixes (closest-first kill credit, team kills, revive timing, end of data,
scoreboard bounds) changed one number on this corpus: DBNO knocker 521 → 523.

What is left:

- **Y9S3** keeps upstream's logic for everything below except the panic fixes: its 3 wrong winners and 3 missing win
  conditions are upstream's pre-Y9S4 heuristics. Our legacy reader had no planter or scoreboard for Y9S3, so 4 plant
  players and 1 disable player are counted as misses there without being checkable. Unit 142 now reads both from the
  property tree: all 5 actors are named there, and r6-dissect names none of them right
  ([142-legacy-accuracy.md](142-legacy-accuracy.md)).
- **Win condition, 4 Siege X rounds.** Three rounds end with an attacker kill in the last half second; we call them
  `time`, r6-dissect `KilledOpponents` (attackers cannot win on time, so r6-dissect is likely right). One elimination with
  1.5 s left reads as `Time`: the clock showed 1 when the round end set it to 0.
- **Kill credit, 24 of 3067** player-rounds (in 22 rounds) differ from the scoreboard change; 8 of those rounds also
  have feed mismatches. The (killer, victim) feed pairs differ in 17 rounds. Not investigated further.
- **Revives: 5 extra** in r6-dissect, in 5 rounds; the cause is not investigated.

## How the fixes work

Upstream reads every event at a fixed byte offset from a marker. That broke with Siege X: the planter id, the
scoreboard id and the operator-swap id are no longer where it looks. The game state in a replay is a property tree
(`0x18` block, `0x22` property, `0x23` entity property, `0x1a` / `0x1b` child links, `0x26` / `0x1e` arrays), and the
per-player state lives on child entities of the player entity, which carries the header `playerid` (`0xC845D4EE`).
Patch 0008 adds a small resolver: listeners record entity → playerid and parent → child links (stats `0x389B21EB`,
defuser `0xCA8DC027`, health `0xC4DC5441`), and `playerIndexOfProperty(offset)` walks back to the token that set the
current entity. It resolves 3070 of 3085 Siege X players and the children of all of them.

- **Plants and disables (0009, #48, #102).** The defuser entity's state `0xE9068CE5` (0 planting, 1 disabling, 2 idle)
  starts an action; it completes if its own countdown `0xD958C8A9` reached ≤ 0.12 s, stamped with the clock at that
  record. The idle state arrives after a plant has reset the clock to the post-plant countdown, which is why every
  plant used to say 0:44. A countdown that reaches zero after the clock went to 0 does not count: the round was over
  and the game let the cut-off action run on.
- **Winner and win condition (0010, #130, #114).** Only the team whose header score went up wins. Then:
  `DisabledDefuser` if it disabled (or defended after a plant: attackers dead post-plant is not a win),
  `DefusedBomb` if it planted and the countdown ran out, `Time` if it defended and the clock ran out, else
  `KilledOpponents`. "Ran out" means the clock ticked from 1 to 0; the round end sets it to 0 from wherever it was.
- **Kill credit (0011, #115).** The stats entity's kills counter `0x9DB1D21C` rises for the player the game credits:
  whoever downed the victim. A rise comes a few hundred bytes before its feed row (p50 350 B, p99 2.3 KB, one rise per
  kill on a quarter of the corpus). Feed kills first take a rise of their feed killer within 16 KiB, then the remaining
  ones take a teammate's rise (never the victim's) and keep the finisher in the new `finishedBy` field. Both steps pair
  kills and rises closest first, not in feed order, so a finisher's own kill keeps the finisher's rise; team kills are
  left alone.
- **DBNO and Revive (0012).** Health state `0xA5F688E7`: 3 → `DBNO` (Username = the kill's credited player when the
  victim then died), 3 → 0..2 → `Revive`, unless the player dies within the next clock second. `Trades()` now pairs
  kills and deaths only, so a down or a plant between two kills neither breaks a trade nor makes one.
- **End of data (0016).** A listener that read past the end (`io.EOF`, which `Ok` accepts) made `Read` return before
  the round was finished: no winner, no credited kills. The scan now stops there and the round is finished.
- **Scoreboard rows (0017).** Assists or score records that came before the scoreboard rows exist (they are made with
  the team roles) indexed an empty slice and panicked.
- **Operator swaps (0015).** The operator property `0xE40B26A9` is on the player entity; upstream matched an id 402
  bytes further on, which misses most preparation-phase swaps in Siege X.

These patches apply to Siege X replays only (codes after `Y10S3_1`). On Y9S3 the same entity lookup put 11 operator
swaps on the wrong player (upstream's offset reader got all 209 right), so older replays keep upstream's heuristics.

## The open pull requests

- **#126** (DBNO, defuser detection, FortressY10 and more; large, includes an anticheat scanner and about a million
  lines of JSON): adopted the map names (FortressY10 and the other Siege X ids), the Noor and Solid Snake ids, the
  never-panic idea and the `finishedBy` field name. Not adopted: the planter as "the only attacker alive" (Y10S4), DBNO
  from feed rows seen twice (the feed re-sends rows, so it marks kills as downs; `0x7F29E296` is a float 5.0, not a
  flag), and the rest of the feature work.
- **#124** (defuser detection from a rising timer plus a disabling flag): replaced by the defuser state, which says
  directly what the player is doing. Kept its point that a completion needs a running action.
- **#105, #63, #46**: feature work, not trivial; skipped.

## Skipped issues

Out of scope as agreed: #132, #127, #85, #111, #69, #56, #42, #17, #9. Also not done: version constants for Y10S4 and
later (no gate needs them), the attacker-swap and win logic before Y9S4, and the extra 11th player some Y9S3 rounds
list (upstream behaviour, unchanged).

## Verification

- `go vet ./...` and `go test ./...` pass after every patch (checked with `git rebase --exec` over the series). New
  tests use synthetic token streams only: `entity_test.go`, `defuse_test.go`, `time_test.go`, `scoreboard_test.go`,
  `health_test.go`, `player_test.go`, `reader_match_test.go`, `operator_test.go`, `map_test.go`, `stats_test.go`.
- `apply.sh` into an empty directory applies all 17 patches, builds, tests, and gives the same tree as the development
  branch; a second run replaces its own clone. It refuses a directory without its marker, a file, and a clone with a
  local change.
- The Windows DLL (`-buildmode=c-shared`, LLVM MinGW) is a PE file exporting `dissect_read` and `dissect_free`, and
  reads a round and a match folder through `bun:ffi`. The release workflow change (0014) has not run.
- Corpus run: the patched CLI over every round, compared per round with `parseRound` (scratch scripts, outputs with
  names kept out of the repo).
