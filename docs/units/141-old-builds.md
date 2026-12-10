# Unit 141 — Old-season build catalog and resolution

Build resolution (`apps/desktop/src/main/install/builds.ts`) checks, in order: an install of the same build, an
install of the same season, a downloaded build, and then `missing: manifest|tool|login|build|map`. Until now it was
tested only with the Y11S3 and Y11S4 codes. This unit checks the catalog entries for the corpus's older seasons
(Y9S3, Y10S4, Y11S1), gives `missing: 'manifest'` a reason that says why, and tests every season of the corpus in
the unit, real-data and e2e tests. Ground truth: `docs/research/game-builds.md` § "Older seasons in the corpus".

## What changed

- **Catalog** (`packages/game-data/src/builds.ts`)
  - Y10S4 `9429324` → 359551 `8940650768731128085` + 377237 `4803266074711338548` and Y11S1 `9636829` → 359551
    `1467679724586919633` are now `verified: true` (evidence below). The notes give the exact UTC start times,
    the window and its neighbours, and the DepotDownloader check. New source `BUILD_SOURCES.depotListings`.
  - Y11S1 has no 377237 manifest. The note says why and that downloads need only 359551.
  - Y9S3 `8583286` / `8605680` (already listed with no manifests): `seen` now holds UTC days (`8605680`
    2024-11-14 … 11-27; it held the local folder days 11-15 … 11-28), and the notes give the times.
  - The stale note on `10050079` ("Decoded with the Y11S3 profile") now says the Y11S4 profile.
  - New `steamHistoryGapAt(time)`: the gap of the known Steam history that contains `time` (before 2023-09-26,
    2024-03-12 … 2025-02-18, 2026-05-05 … 2026-07-02).
  - New `whyNoManifests(code)`: why `manifestsForCode(code)` is empty, for the UI. Each case has its own text:
    - recorded inside a history gap (Y9S3, by its first replay). r6-dissect season codes go by their launch day
      (Y9S4); r6-dissect patch codes by any gap that overlaps their season (Y9S1Update3 8211379);
    - before the history starts (Y8S2);
    - seen in replays but not paired with a Steam build yet (no catalog row has this today);
    - known only from r6-dissect (Y10S2_5, Y8S1);
    - newer than the catalog ("update the app");
    - older than every known code;
    - not in the catalog. An unknown code between two known builds that ran in the same gap gets the gap reason
      (8590000, between the two Y9S3 builds).
- **Resolver** (`install/builds.ts`): `missing: 'manifest'` for a code now gives
  `<what the install is>; <whyNoManifests(code)>` instead of "the depot manifests of build N are not known yet".
  Nothing else changes.
- **`coverage.real.test.ts`** (unit 129) can be pointed at old codes. `selectCoverageWeapons` in
  `packages/forge/src/attachment/coverage.ts` reads `R6_COVERAGE_CODES` and is unit-tested:
  - codes are separated by commas or spaces; `all` takes every code; unset or blank means the Y11S3 codes;
  - an entry that is not a build code throws;
  - any requested code with no weapon in the parts file throws, naming it and the codes the file has, also when
    the other codes match. Before, such a code was skipped silently (a run with no match passed with nothing
    checked), and a code with a typo became `NaN`.
  - The parts come from the forges of the build they were recorded on. For `9429324` / `9636829`, also set
    `R6_GAME_DIR` and `R6_FORGE_INDEX` to a downloaded build of that code (unit 75, `<builds>\m<manifest>`) and
    its index. Y9S3 replays are legacy and have no loadouts, so they have no weapons.
- **Tests**: `builds.test.ts` (game-data, 46 tests: +8), `install/builds.test.ts` (+2), `builds.real.test.ts`
  (rewritten for the whole corpus), e2e `76-build-resolution.spec.ts` (+1 test, two tests extended),
  `coverage.test.ts` (+2).
- **Docs**: `docs/research/game-builds.md` (older seasons, replay codes, gaps), `docs/DEVELOPMENT.md` (corpus
  table, `R6_COVERAGE_CODES`), `docs/USER_GUIDE.md` (which builds cannot be downloaded). Two depot listings were
  added: `docs/research/depot/manifest_359551_8940650768731128085.txt` and `…_1467679724586919633.txt`.

## Evidence

Replay start times come from the header `starttime` of every match in `MatchReplay/` (58 matches). The Steam
windows come from the catalog (SteamDB snapshots, unit 73).

| Code    | Matches | First … last start (UTC)            | Public window of the paired build (UTC)                           | Margin (after open / before close) |
| ------- | ------: | ----------------------------------- | ----------------------------------------------------------------- | ---------------------------------- |
| 9429324 |      12 | 2026-01-03 20:43 … 2026-01-06 20:55 | `8940650768731128085`: 2025-12-18 14:05 … 2026-01-13 14:03        | 16.3 d / 6.7 d                     |
| 9636829 |       3 | 2026-04-28 15:55 … 16:35            | `1467679724586919633`: 2026-04-23 13:04 … 2026-05-05 13:04        | 5.1 d / 6.9 d                      |
| 8605680 |       3 | 2024-11-14 22:07 … 2024-11-27 22:20 | none: no 359551 history from 2024-03-12 14:43 to 2025-02-18 14:04 | —                                  |
| 8583286 |       1 | 2024-11-06 20:08                    | none (same gap)                                                   | —                                  |

- **DepotDownloader, 2026-12-11.** A remembered login, no prompt (`< /dev/null`), one login a minute:
  - `-app 359550 -depot 359551 -manifest-only` for both manifests, into `%TEMP%\r6-e2e\141\`. Nothing was
    written to the game install. Output was filtered; the username is never printed.
  - Each run printed `Got manifest request code … result: <non-zero>`.
  - `Manifest 8940650768731128085 (12/15/2025 19:52:07)`: 783 files, 48,769,993,070 bytes.
  - `Manifest 1467679724586919633 (04/17/2026 18:19:51)`: 547 files, 51,040,809,928 bytes.
  - Both match `docs/research/depot/manifests.tsv` (2026-12-08). The two listings differ in 550 file names.
- **Why `verified`.** This is the rule unit 73 used for 10030685: every replay of the code lies inside one public
  window, and the manifest was fetched. Both windows have days to spare on each side. Each window's neighbours
  come from the same SteamDB snapshot (`20260303004833` / `20260507103255`), so no build is missing in between.
  The code is not in `RainbowSix.exe`, so no download can show the pairing beyond the dates.
- **Not verified, and what would verify it.**
  - The Y11S1 **377237** manifest is unknown. SteamDB's 377237 history is missing from 2026-02-14 to
    2026-08-10, and the Wayback Machine answered "Temporarily Offline" on 2026-12-11. DepotDownloader needs the
    id, so it cannot find it. What would fill it: a SteamDB 377237 history snapshot covering 2026-04-23, or
    `InstalledDepots` from an `appmanifest_359550.acf` last updated between 2026-04-23 and 2026-05-05, then
    `-manifest-only -depot 377237 -manifest <id>`. It blocks nothing. 377237 has no forge or exe, the depot
    service downloads only the listed depots, and `identityCheck` compares 377237 only when the catalog has it.
  - The **Y9S3** builds would need a SteamDB 359551 snapshot covering November 2024. Then add the rows, link the
    codes, and fetch the manifests. 8583286 (11-06) and 8605680 (11-14 …) may be two builds.

### What each code resolves to

`builds.real.test.ts` covers all 58 matches. With no install (this machine) and unit 75's depot stub (no tool,
no login):

| Code(s)                    | No install              | Fake Y11S3.3 install    | Fake Y11S1 install      | Fake Y10S4 install      |
| -------------------------- | ----------------------- | ----------------------- | ----------------------- | ----------------------- |
| 10050079 (Y11S4)           | `login`                 | `login`                 | —                       | —                       |
| 10030685, 10048442 (Y11S3) | `login`                 | **available** (`live`)  | `login`                 | `login`                 |
| 9636829 (Y11S1)            | `login`                 | `login`                 | **available** (`live`)  | `login`                 |
| 9429324 (Y10S4)            | `login`                 | `login`                 | `login`                 | **available** (`live`)  |
| 8583286, 8605680 (Y9S3)    | `manifest` + gap reason | `manifest` + gap reason | `manifest` + gap reason | `manifest` + gap reason |

For example, the Y9S3 reason with no install reads: `no game install found; build 8605680 (Y9S3) was recorded
2024-11-14 … 2024-11-27, when the Steam depot history this app knows has a gap (no public manifest known from
2024-03-12 to 2025-02-18), so its game files cannot be downloaded`. With a tool and a login, Y10S4 and Y11S1
become `missing: 'build'` (`… build 9429324 can be downloaded`). Y9S3 stays `manifest` (unit test).

The fake installs go through the real discovery (`R6_GAME_DIR` → appmanifest) and identity. The catalog gives
`code` 9636829 / 9429324 from the content manifest (`codeFrom: 'catalog'`).

## Runs

- `bunx vitest run --project game-data src/builds.test.ts`: 46 passed.
- `bunx vitest run --project desktop-main src/main/install/builds.test.ts`: 11 passed.
- `bunx vitest run --project forge src/attachment/coverage.test.ts`: 11 passed.
- `R6_REAL=1 … builds.real.test.ts`: 4 passed in 20.5 s, on all 58 matches.
  - Counts by code: 8583286 ×1, 8605680 ×3, 9429324 ×12, 9636829 ×3, 10030685 ×23, 10048442 ×12, 10050079 ×4.
  - Formats: Y9S3 `legacy`, every other season `full`.
  - On master this test failed: it expected every match to be Y11S3, and the corpus has had more seasons since
    2026-12-08.
- e2e `76-build-resolution.spec.ts --retries=0`: 3 passed (33 s), none skipped. In the app, the first round of an
  older-season match resolved as in the table: fake Y11S4 install, no install, and the new fake Y10S4 install,
  where 9429324 is `live`.
- e2e `80-builds-ui.spec.ts --retries=0`: 2 passed.
