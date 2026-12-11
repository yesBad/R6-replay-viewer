# Unit 144: cross-season e2e coverage (`seasons-e2e`)

Before this unit, no e2e spec opened a Y9S3, Y10S4 or Y11S1 round. `test-corpus.json` and `match/real.test.ts` only
covered Y11S3. This unit adds one reference match per season to the corpus, checks each one in the parser test with
format-aware assertions, and opens one round per season in the real app (`e2e/144-seasons.spec.ts`). It also fixes
one parser bug that the new checks found: the round winners in the library summary for Y9S3 matches.

## Reference matches (`seasons` in `docs/research/test-corpus.json`)

Each entry lists the match folder and round, with no player names. `seasonCorpus()` in `@r6/shared/node` reads them.
`mapInInstall` records whether the forge index of the installed game (Y11S3.3 and Y11S4 Steam files) holds the world
id. This was checked with `bun packages/forge/src/cli.ts read <worldId>`.

| Season | Build    | Match                             | e2e round | Map (world id)             | Format (profile) | Map in install |
| ------ | -------- | --------------------------------- | --------- | -------------------------- | ---------------- | -------------- |
| Y9S3   | 8605680  | `Match-2024-11-19_20-41-40-13396` | R04       | Clubhouse, old (837214085) | legacy (Y9S3)    | no             |
| Y9S3   | 8583286  | `Match-2024-11-06_22-08-55-6616`  | none      | Fortress (126196841359)    | legacy (Y9S3)    | no             |
| Y10S4  | 9429324  | `Match-2026-01-04_22-20-55-13344` | R03       | Clubhouse (407193663917)   | full (Y10S4)     | yes            |
| Y11S1  | 9636829  | `Match-2026-04-28_19-35-11-16108` | R01       | Coastline (436375283234)   | full (Y10S4)     | yes            |
| Y11S3  | 10030685 | `Match-2026-11-22_17-54-36-21624` | R02       | Clubhouse (407193663917)   | full (Y11S3)     | yes            |
| Y11S4  | 10050079 | `Match-2026-12-08_19-10-30-20168` | R03       | Oregon (434715462383)      | full (Y11S4)     | yes            |

Worlds that are not in the install were checked the same way. Y10S4 Coastline (42090092951), Kanal (1460220617),
House (237873412352), Oregon (231702797556) and Presidential Plane (2609218856) are missing. So are Y11S1 Outback
(362605108559) and every Y9S3 world (Clubhouse 837214085, Villa 88107330328, Fortress 126196841359, Emerald Plains
365284490964). The Y10S4 Bank, Border, Consulate, Nighthaven Labs and Skyscraper worlds are in it. No Y9S3 map can
load from this install, so the Y9S3 round checks the message instead.

## Parser checks (`packages/rec-parser/src/match/real.test.ts`)

The shared invariants moved into `checkMatch`: scores and winners, outcome, track and player alignment, decoder
reports, event order and plain data. Both the Y11S3 corpus and the season entries run through it. Per season,
format-aware (read from `diagnostics.format`, so the Y9S3 full profile being added in parallel keeps passing):

- every round: the header version starts with the season, the world id matches, the format is not `unsupported`
  (a `legacy` round carries a `formatReason`), every player has an operator, and there is at least one kill and a
  `roundEnd`;
- full layouts: every player has a moving track (more than 10 samples), and `actionStart` is set.

`actionStart` must be more than 30 s on the Y11S3 corpus (unchanged). On season entries the limit is 20 s, because one
Y9S3 Fortress round starts recording 29.9 s before action.

Result: `R6_REAL=1 bunx vitest run --project rec-parser src/match/real.test.ts` passes 13 of 13 (7 corpus matches,
6 season matches, the cache round trip).

## Bug fixed: Y9S3 round winners in the library summary

Headers before Y9S4 have no `startingteamscore0/1` keys. The legacy round reader already derives the starting score
from the round's events (`legacy/round.ts`). The KV-header summary (`summarizeMatch` → `headerFromKV`) read the
missing keys as 0-0, so every round winner after the first was computed from a 0-0 start. For Fortress, the summary
gave `1, 1, 1, –, 1`; the parsed rounds' `roundEnd` events and the score deltas give `1, 1, 0, 0, 1`. All four Y9S3
matches were affected: 1 or 2 wrong or missing winners each in the library's per-round results.

`chainStartingScores` (`core/summary.ts`) gives such a round the final score of the round before it, found by
`roundNumber - 1`, and recomputes the winner from that. Several cases are left as they are: rounds that have the
keys, rounds whose start the legacy reader already set (non-zero), the first round, and identity-only headers. When
the round before is missing (a gap in the folder, an unreadable header), the winner becomes unknown instead of wrong.
`summarizeMatch` and the desktop `fallbackSummary` (a match with a damaged round) both run it. Unit tests are in
`core/summary.test.ts`. Library summary caches are dropped on every app build id change, so no cache version bump
is needed.

## E2E (`apps/desktop/e2e/144-seasons.spec.ts`)

The spec runs one serial test per `e2eRound`. Each test uses a fresh user-data dir in `%TEMP%` and launches the app
with `R6_OPEN_REPLAY`. It waits for the loading screen to finish (a degraded load continues by itself), then checks:

- **Load:** no fatal error, and the round's version and world match the corpus entry.
- **Map:** when `mapInInstall`, the map stage is `done`, `mapLoaded` is true and no build or map stage is degraded.
  Otherwise, either the map loaded or the loading screen gave a degraded message.
- **Kill feed:** a seek to 0.3 s after the first kill shows at least one `killfeed-row`.
- **Clock and timeline:** the scrubber is visible, a seek to action + 5 s lands, 3 s of playing advances time by more
  than 1 s, and the `round-clock` text changes.
- **Full layouts only:** every player moves more than 1 m in the app's scene, sampled every 2 s over the round. In
  the overhead view, the character count equals the player count, visible characters are at least the alive
  players, and operator models loaded (or, for failures, stand-in mannequins).
- **Console:** no console errors or uncaught exceptions.

It skips without `R6_REAL=1`, the replays or an Oodle DLL. `R6_144_SEASONS=Y10S4,Y11S1` runs a subset. It logs
counts and map names, never player names. Screenshots go to `%TEMP%\r6-e2e\144` and stay local, because real rounds
show names.

```
R6_REAL=1 R6_SHOTS_CACHE=<asset cache copy> bun run --cwd apps/desktop e2e 144-seasons.spec.ts --retries=0
```

### Results

Run on 2026-12-11 under the shared GPU lock, with a copy of the dev asset cache (`R6_SHOTS_CACHE`). Coastline and
Oregon map scenes were not in the cache, so they were built during the run. All 5 pass with 0 console errors.

| Season | Round         | Format (profile)     | Load  | Map                                       | Moving | Characters (visible / alive, models, failures) | Kills, feed rows | Clock (3 s play) |
| ------ | ------------- | -------------------- | ----- | ----------------------------------------- | ------ | ---------------------------------------------- | ---------------- | ---------------- |
| Y9S3   | Clubhouse R04 | legacy (legacy:Y9S3) | 29 s  | not loaded: degraded build stage, message | –      | –                                              | 5, 1             | 2:54 → 2:51      |
| Y10S4  | Clubhouse R03 | full (Y10S4)         | 154 s | loaded                                    | 10/10  | 10 (10/10, 10, 0)                              | 9, 1             | 2:55 → 2:52      |
| Y11S1  | Coastline R01 | full (Y10S4)         | 138 s | loaded                                    | 10/10  | 10 (10/10, 10, 0)                              | 7, 1             | 2:55 → 2:52      |
| Y11S3  | Clubhouse R02 | full (Y11S3)         | 108 s | loaded                                    | 10/10  | 10 (10/10, 10, 0)                              | 7, 1             | 2:55 → 2:52      |
| Y11S4  | Oregon R03    | full (Y11S4)         | 131 s | loaded                                    | 10/10  | 10 (10/10, 10, 0)                              | 6, 1             | 2:55 → 2:52      |

The Y9S3 loading screen says: "Map build failed: This replay's older layout of Clubhouse (world 837214085) is not in
the game files of Game folder (R6_GAME_DIR)". It continues without the map by itself, and the HUD, kill feed and clock
work. Every round reports `build.available: false`: `missing: 'manifest'` for Y9S3 and `missing: 'login'` for the
others, because the test install comes from `R6_GAME_DIR` and carries no build code. The rounds still play from the
installed files (unit 76's fallback), which is what this spec checks.

The first run failed after all of Y9S3's checks had passed: deleting the temp user-data dir in `finally` threw
`EPERM` (a file still locked on Windows). That exception also hid the console-error result, and serial mode then
skipped the other seasons. The cleanup now ignores locked files, and the tests are independent.

`smoke.spec.ts`: 2 of 3 pass. "audio: mock media decodes and cues schedule during playback" fails with
`cuesScheduled` 0. It fails the same way with master's `apps/desktop/src`, so this branch does not cause it. The
only app change here is `main/library/format.ts`, which mock mode does not use.

## Left for the coordinator

- No renderer crashes on older seasons: no unknown operators, missing weapons or null tracks in these five rounds,
  so the renderer was not changed.
- `smoke.spec.ts` mock audio cue scheduling fails on master too (see above). It needs an owner.
- Y9S3 maps can only render from a downloaded Y9S3 build, and SteamDB has no manifests for late 2024
  (`missing: 'manifest'`). When the parallel Y9S3 full profile lands, this spec checks moving players and
  characters on the Y9S3 round automatically, but the map stays unavailable.
- With `R6_GAME_DIR` installs, `build.available` is false even for the installed season (no acf, so no build
  code). That is expected under unit 76, but a Y11S4 round on the live install could show the "replay build"
  hint without need. Worth checking on a real Steam install.
