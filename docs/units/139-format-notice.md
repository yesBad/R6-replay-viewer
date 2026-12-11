# Unit 139: format notice in the UI (`format-notice`)

Since phase 5 the main process knows how well it reads each replay. It sets `MatchSummary.season`, `format`
(`full | legacy | unsupported`) and `formatReason`, and per round `diagnostics.format` / `formatReason`
(units 76, 78, 79). The renderer never read any of it. A legacy replay (Y9S3 and the other seasons before Y10S4)
was listed like any other match, and its detail showed only the raw version string. Its rounds opened to the map
with nobody moving and no word why.

This unit shows the season on every match and puts a badge on matches that will not play completely. The match
detail says what will be missing. The player shows a non-blocking notice when a round has no position tracks.
Renderer only: no contract, main-process or parser change.

## What a user sees

| Where               | Full, verified build | Full, unverified build    | Full, summary failed        | Legacy                                           | Unsupported                    |
| ------------------- | -------------------- | ------------------------- | --------------------------- | ------------------------------------------------ | ------------------------------ |
| Library row         | season chip          | season · **Unverified**   | season · **Read errors**    | season · **Partial**                             | season · **Unsupported**       |
| Match detail header | season chip          | season · **Unverified**   | season · **Read errors**    | season · **Partial**                             | season · **Unsupported**       |
| Match detail facts  | Season, Version      | Season, Version           | Season, Version             | Season, Version                                  | Season, Version                |
| Match detail notice | none                 | blue: unverified build    | red: some rounds unreadable | yellow: what plays, what the format lacks        | red: rounds will not open      |
| Player (no tracks)  | (has tracks)         | notice if nothing decoded | notice if nothing decoded   | notice: no player movement, feed etc. still work | load error (unit 78's message) |

- **Season chip** (slate): `MatchSummary.season`, else parsed from the header `version` (`Y11S3_Alpha04` →
  `Y11S3`). Caches written before phase 5 have no `season`. The chip's tooltip is the full version string.
- **Format badge**: `Partial` (yellow) for legacy, `Unverified` (info blue) and `Read errors` (accent red) for the
  two kinds of `full` with a `formatReason` (below), and `Unsupported` (accent red). The tooltip says what is
  missing, plus the reason.
- **Match-detail notice** (`format-notice`, `data-level`): a hard-edged callout between the facts and the rounds,
  with a 4 px left bar in the level's colour. It follows ux-style.md §2: no radius, an uppercase title in the
  display font, body text in `muted` and the reason in mono `slate`. The legacy text lists what plays (players,
  kill feed, plant / defuse, round clock, winner). It also lists what the format does not hold (player positions,
  weapons, devices, health, destruction). **Watch replay** stays enabled, because the feed, clock and timeline
  still play.
- **Player notice** (`round-notice`, `role="status"`): centred, at most 520 px wide, below the top bar and below
  `LoadingBackground`'s chip (top 152 px). It is shown when no track has a position sample. It says why: a legacy
  format, a header-only truncated file, an unsupported format, an unverified build with nothing decoded, or simply
  an empty round. It also says that the kill feed, timeline markers, scoreboard and round clock still work.
  - It does not block input: the hotkeys keep working, and its **Hide** button takes no focus.
  - It is hidden with the HUD (`H`), under the scoreboard (`Tab`) and the round menu (`U`), and while the loading
    screen is up.
  - **Hide** dismisses it for that round for the rest of the session. It is keyed by match, round index and file,
    so a retry, a reload or switching away and back keeps it hidden.
  - The round's own `diagnostics.format` wins. The match's format is the fallback for rounds cached before phase 5.

`format: 'full'` with a `formatReason` has two sources:

- rec-parser's `formatSupport` sets a reason when the build was not verified. That covers another build of a
  verified season, a season measured with an older layout (such as Y11S1), a season newer than the newest layout,
  and a version that is not a season string. Every one of these reasons contains "verified", which marks the
  **unverified** level.
- main's `fallbackSummary` (`apps/desktop/src/main/library/format.ts`) puts the error text there when a
  Siege X match's summary failed, for example `1 of 5 round(s) unreadable: …`. That marks the **damaged** level
  ("Read errors"). It is not called an unverified build.

## Privacy

The parser's reasons hold versions, build codes and layout names. A summary failure's reason is an error message,
and that can contain a file path. `cleanReason` reduces every path to the text after its last separator, so
`'C:\Users\<user>\Documents\My Games\…\R01.rec'` becomes `'R01.rec'`. It handles Windows paths with spaces (up to a
quote, comma, semicolon, `)` or the end of the line), UNC paths, `file://` URLs and POSIX paths. Every reason passes
through it before a badge tooltip, a notice or the player notice shows it.

Neither kind of reason holds a player name, and the notices add none. "Hide player names" therefore needs nothing
new. The component test checks that no player name appears in the notice or the badges with the setting on.

## Code

| File                                                             | What                                                                                            |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `apps/desktop/src/renderer/src/features/library/replayFormat.ts` | `formatLevel`, `seasonLabel`, `cleanReason`, `formatBadges`, `matchFormatNotice` (pure)         |
| `.../library/FormatNotice.tsx`                                   | the match-detail callout                                                                        |
| `.../library/MatchList.tsx`, `MatchDetailView.tsx`               | badges on the row and header (`Badge` gains `title` and the `accent` tone), Season fact, notice |
| `.../player/roundNoticeRule.ts`                                  | `hasPositions`, `roundFormat`, `roundNotice` (pure)                                             |
| `.../player/RoundNotice.tsx`, `PlayerScreen.tsx`                 | the player notice                                                                               |

Nothing here draws into the 3D view, so there is no `engine.experiment` switch. For a round with tracks the notice
renders `null`, and the image is unchanged.

## Tests

- `replayFormat.test.ts` (6): levels, the season fallback, badges and notice texts. Also: a damaged match against
  every unverified reason `formatSupport` gives, and paths cut out of reasons (quoted with spaces, unquoted, UNC,
  `file://`, POSIX, and text that only looks like a path).
- `roundNoticeRule.test.ts` (6): the positions check, the legacy / truncated / unsupported / unverified / empty
  levels, the match format fallback, and a path in a truncation reason.
- `FormatNotice.test.tsx` (3): the library with a legacy and an unverified match. It checks the row badges, the
  detail notice, the Season fact and switching matches. With "Hide player names" on, no player name appears.
- `RoundNotice.test.tsx` (4): shown only without positions and not while loading; the match fallback; hidden by `H`
  and under the scoreboard; **Hide** lasting through a new object and a remount of the same round, but not
  carrying over to the next round.
- e2e `139-format-notice.spec.ts` uses the mock library. The spec wraps the mock main process's `library:list` /
  `getMatch` / `getRound` handlers. It marks the Villa match legacy, with its rounds stripped to what the legacy
  parser returns (no tracks, weapons, devices or health), and the Clubhouse match unverified. It checks the badges
  and both detail notices. Then it opens a legacy round and checks that:
  - the notice is up;
  - a seek fills the kill feed;
  - `Space` still plays;
  - `H` and **Hide** work;
  - there is no console error.

## Measurements

Runs on 2026-12-11, on a machine shared with other workers:

| Check                                                           | Result                                                                                                           |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `bun run typecheck && bun run lint && R6_WORKER=1 bun run test` | pass: 338 files, 3256 tests (195 skipped); lint: the 4 warnings master already has (rec-parser)                  |
| New renderer tests (4 files)                                    | 19 tests, pass                                                                                                   |
| e2e `139-format-notice`                                         | pass, 21.2 s (34.3 s on the first, cold run)                                                                     |
| e2e `21-library-ui`                                             | pass, 6.4 s + 3.2 s (the real-data case is skipped without `R6_REAL`)                                            |
| e2e `22-playback`                                               | pass, 27.6 s                                                                                                     |
| Frame cost                                                      | not measured: DOM only, nothing is drawn into the 3D view, and the notice renders `null` when a round has tracks |

In one full-suite run, `desktop-main` `roundProgress.test.ts` failed: it got a `cache` step where it expected
`decode`. That run overlapped other load on the machine. The test passed alone (5/5) and in the next full run. This
unit does not touch it.

The screenshots (legacy detail, unverified detail, legacy player with the notice under the top bar, kill feed at
84 s) were checked by eye. They stay under `e2e/artifacts/`, which git ignores.
