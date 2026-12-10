# Unit 138: desktop format rules come from the parser

The library (`apps/desktop/src/main/library/format.ts`) had its own copy of the replay format rules, written "until
unit 78's detection lands": every season from Y10S1 on was `full`, older seasons `legacy` when the legacy reader
claimed them, else `unsupported`. The parser's rules (`packages/rec-parser/src/core/formatSupport.ts`, unit 78) have
moved on since: only the measured layouts (Y10S4 + Y11S1, Y11S3, Y11S4 and newer) are `full`, the legacy reader takes
the other seasons it claims (Y10S2, Y11S2, …), and an unknown container version is `unsupported`. So a summary whose
format the desktop filled in could disagree with the parser: `Y11S2_1` and `Y10S2` came out `full` in the desktop and
`legacy` in the parser, and an unknown container version came out `full`.

## What changed

- `formatOfVersion` and the `SIEGE_X` constant are gone. `formatOfIdent(identity)` returns the parser's
  `formatSupport(identity)` as library fields: `format` = `support`, `formatReason` = `reason`, `season` = `season`.
  Nothing is added on the desktop side.
- `readRecIdent` uses `openRecProbe` (header-only, never throws for file content), so the identity carries the
  container version, and a round in an unknown container layout still gives its version and code. A file that is
  not a replay (bad magic) throws, and `identifySummary` tries the next round.
- `identifySummary` reads the first readable round header when the summary lacks the code **or** the format (it
  used to read only for a missing code), and passes version, code and container version to `formatSupport`. A
  summary that already carries `format` (the parser's `summarizeMatch` always sets one) keeps it and its reason; a
  missing `season` is filled from the same profile.
- `fallbackSummary` (a match whose `summarizeMatch` failed) takes each readable round's own `profile` from
  `summarizeRound` and combines them with the parser's `matchProfile`, as `summarizeMatch` does. The failure is
  kept in the reason: a `full` match leads with `N of M round(s) unreadable: …` (then the profile's reason, if
  any); a `legacy` / `unsupported` match leads with the profile's reason, then the failure. No round header read
  → `unsupported` with the error, as before.

`MatchSummary` is unchanged (no contract edit).

## Tests

- `format.test.ts`: 21 header identities (Y9S3 builds 8583286 / 8605680, Y10S2, Y10S4 9429324, Y11S1 9636829,
  Y11S2, Y11S3 verified and unverified builds, Y11S4 10050079, Y12S1, empty version with and without a container
  version, a non-season version, Y8S4, Y5S1, container versions 7 and 9). For each, `formatOfIdent`,
  `identifySummary` and `fallbackSummary` must give the parser's `formatSupport` support, reason and season. The
  expected values come from the parser at test time, not a table of seasons, so a parser change to which seasons
  are full (another unit is adding a Y9S3 profile) needs no change here.
- `format.real.test.ts` (R6_REAL=1): every match folder under `R6_REPLAY_DIR`. The desktop paths
  (`identifySummary` on the parser's summary with format, season and code removed; `fallbackSummary` from the
  real round headers) must give the same format, season and code as `summarizeMatch`, and the same reason when the
  rounds share one profile.

## Measurements

Real corpus (`format.real.test.ts`, 2026-12-11, 58 match folders, header reads only, 0.9 s): the desktop paths
and `summarizeMatch` agree on every match.

| Season | Build    | Matches | Format |
| ------ | -------- | ------: | ------ |
| Y9S3   | 8583286  |       1 | legacy |
| Y9S3   | 8605680  |       3 | legacy |
| Y10S4  | 9429324  |      12 | full   |
| Y11S1  | 9636829  |       3 | full   |
| Y11S3  | 10030685 |      23 | full   |
| Y11S3  | 10048442 |      12 | full   |
| Y11S4  | 10050079 |       4 | full   |

The corpus holds no Y10S1–Y10S3 or Y11S2 replay, so it never showed the old disagreement. The old desktop rules
against the parser, on the identity table (container version 8 unless noted):

| Identity                         | Old desktop | Parser      |
| -------------------------------- | ----------- | ----------- |
| `Y10S2_1`                        | full        | legacy      |
| `Y11S2_1`                        | full        | legacy      |
| `Y12S2`, container version 9     | full        | unsupported |
| `Y11S3_Alpha04`, container 7     | full        | unsupported |
| Y9S3, Y10S4, Y11S1, Y11S3, Y11S4 | same        | same        |

## Limits

- `identifySummary` only fills a format the summary lacks. A summary cached on disk by an older build with a
  desktop-filled format keeps it until the match folder changes; `summarizeMatch` has set `format` itself since
  unit 78, so the summaries the app writes today never take the desktop path.

## Verification

- Gates: `bun run typecheck && bun run lint && R6_WORKER=1 bun run test`: 334 files, 3260 tests pass.
- `R6_REAL=1` desktop-main: `format.real.test.ts` passes on all 58 matches.
- e2e `76-build-resolution.spec.ts`: 2 passed. `18-library-main.spec.ts`: 2 passed. Its install check expects a
  Steam install (`source: 'steam'`), and this machine reaches the game only through `R6_GAME_DIR`, so that check
  fails here whether or not this change is applied. `builds.real.test.ts` still expects all 35 matches of the
  original corpus to be Y11S3; the corpus has since grown (Y11S4 matches), so it fails here whether or not this
  change is applied. Its seasons come from `summarizeMatch`, which this unit does not touch.
