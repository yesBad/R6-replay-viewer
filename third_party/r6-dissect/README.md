# r6-dissect patches

A patch series on top of [redraskal/r6-dissect](https://github.com/redraskal/r6-dissect) (MIT, see [LICENSE](LICENSE)),
the Go replay parser for Rainbow Six Siege. It fixes the open bugs that matter for Siege X replays and adopts the parts
of the open pull requests that hold up. Only the patches live here: [apply.sh](apply.sh) clones upstream at the pinned
commit into `.cache/r6-dissect/` (gitignored), applies them and builds.

- Upstream: `https://github.com/redraskal/r6-dissect`, branch `main`
- Pinned commit: [`UPSTREAM`](UPSTREAM) (`e6c2ca80f7f895e320ca0f8ded0f30136888ffac`, the merge of PR #122)
- Measurements, method and what was skipped: [docs/units/109-r6-dissect-patches.md](../../docs/units/109-r6-dissect-patches.md)

The app does not use r6-dissect: it has its own parser (`packages/rec-parser`). Go is a local dev tool here, not an app
dependency.

## Apply, build, test

```sh
bash third_party/r6-dissect/apply.sh
```

It needs git and Go 1.23 or newer (`go` on `PATH`, `$GO`, or unpacked to `.cache/tools/go`), and network access for
the clone and the Go modules. It then:

1. fetches upstream at the pinned commit into `.cache/r6-dissect/` and runs `git am` on `patches/*.patch`. It
   replaces an earlier clone only if `apply.sh` made it and it has no commits or changes of its own; otherwise it stops
   (`R6_DISSECT_FORCE=1` replaces it anyway)
2. runs `go build ./...` and builds the CLI (`r6-dissect`, `r6-dissect.exe` on Windows)
3. builds the shared library (`libr6dissect.dll` / `.so` / `.dylib`) with cgo. On Windows this needs a MinGW-w64 C
   compiler: `$CC`, `x86_64-w64-mingw32-gcc` or `-clang` on `PATH`, or LLVM MinGW unpacked to
   `.cache/tools/llvm-mingw-*`; without one this step is skipped
4. runs `go test ./...`

`R6_DISSECT_DIR` sets another target directory.

## The patches

Each patch is one fix and builds and passes `go test ./...` on its own. Issue and PR numbers are upstream's.

| #    | Patch                                                                   | Fixes                                                                                                                                                                                                   |
| ---- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0001 | test: make `go test ./...` pass offline and on current Go               | The operator-roles test failed on current Go (`package "strings" without types`); the Ubisoft-website test runs only with `R6_DISSECT_UBI_TESTS=1`.                                                     |
| 0002 | operators: add Solid Snake (Y11S1) and Noor (Y11S3)                     | #130: `role unknown for operator ID 444310693746` (Solid Snake, attack); Noor (456757346397, defense) panicked the same way.                                                                            |
| 0003 | operators: never panic on an unknown operator id                        | #130: an unknown id now logs once and falls back to the team's role; team roles come from the players with known operators.                                                                             |
| 0004 | maps: add the Siege X world ids missing from the table                  | 17 Siege X world ids (reworked maps, Calypso Casino, Stadium Alpha) printed as numbers. Map names partly from PR #126.                                                                                  |
| 0005 | reader: don't panic on players missing from the player list             | Index -1 / out of range panics on rounds with a missing or cut-off player list.                                                                                                                         |
| 0006 | reader: find every pattern match, run each listener once                | `Listen` ran a second listener on the same bytes twice; the matcher missed a pattern after a half match and across worker blocks.                                                                       |
| 0007 | players: keep the 10th header player, read Siege X player ids           | The header dropped the last player; players added later got a garbage id in Siege X replays.                                                                                                            |
| 0008 | dissect: map property-tree entities to players                          | Infrastructure: maps per-player entities (stats, defuser, health) to players through the `playerid` property. Siege X replays only.                                                                     |
| 0009 | defuser: read plants and disables from the defuser state (#48, #102)    | #48: plant/disable mixed up and credited to the wrong player; #102: every plant at 0:44. PR #124 and the defuser part of PR #126 are replaced by this.                                                  |
| 0010 | round end: one winner from the header scores, set the win condition     | #130: both teams `won: true`; #114: no `winCondition` since Y9S4 (now `KilledOpponents`, `Time`, `DefusedBomb` or `DisabledDefuser`).                                                                   |
| 0011 | kills: credit kills from the scoreboard counters, add finishedBy (#115) | #115: a downed enemy finished by a teammate was credited to the finisher. New `finishedBy` field (name from PR #126) keeps the feed's player. Team kills are left alone.                                |
| 0012 | health: add DBNO and Revive events                                      | New `DBNO` and `Revive` feed types from the players' health state (PR #126 guessed downs from repeated feed rows, which marks plain kills as downs). `Trades()` skips rows other than kills and deaths. |
| 0013 | exports: free returned strings, never panic, read whole matches (#67)   | Adds `dissect_free`; a parser panic returns `{"error": ...}` instead of killing the host; a match folder no longer stops at a round ending in EOF.                                                      |
| 0014 | release: build the shared library per target with cgo (#67)             | #67: the released "DLL" was a Linux ELF file. The workflow now builds the library per target with cgo (not run here; the Windows build was checked locally).                                            |
| 0015 | operators: read swaps from the player entity                            | Attacker operator swaps during preparation were missed in Siege X replays (284 of 3286 players ended on a stale operator).                                                                              |
| 0016 | reader: finish the round when a listener runs into the end of the data  | A listener reading past the end (`io.EOF`, accepted by `Ok`) made `Read` return before the winner, kill credit and defuser actions were set.                                                            |
| 0017 | scoreboard: don't panic on assists or scores before the rows exist      | Assists or score records read before the scoreboard rows exist (they are made with the team roles) indexed an empty slice.                                                                              |

Patches 0008, 0009, 0011, 0012 and 0015 read the game's property tree and apply to Siege X replays only (codes after
`Y10S3_1`, checked on Y10S4 to Y11S4). Older replays keep upstream's byte-offset heuristics: on Y9S3 the same lookups put
some operator swaps on the wrong player.

## Updating the series

Work in a clone of the patched tree, then export it again. A separate directory keeps the work out of the way of
later `apply.sh` runs (which also refuse to replace a clone with commits or changes of its own):

```sh
R6_DISSECT_DIR="$PWD/.cache/r6-dissect-dev" bash third_party/r6-dissect/apply.sh
cd .cache/r6-dissect-dev
# edit, commit (one fix per commit, message referencing the upstream issue/PR)
rm ../../third_party/r6-dissect/patches/*.patch   # file names follow the subjects
git format-patch -q --zero-commit --no-signature -o ../../third_party/r6-dissect/patches "$(cat ../../third_party/r6-dissect/UPSTREAM)"..HEAD
```

To move the pin, change `UPSTREAM`, run `apply.sh`, and fix the patches that no longer apply. Never commit replays,
r6-dissect output with player names, or the built library.
