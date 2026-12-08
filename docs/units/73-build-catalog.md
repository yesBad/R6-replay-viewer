# Unit 73: build catalog (`build-catalog`)

The catalog maps replay build codes, seasons and Steam depot manifests to each other. The research,
sources and per-patch procedure are in `docs/research/game-builds.md`.

## Headline findings

1. **The 10030685 manifests were found and verified.** They are 359551 **`531256703915714247`** (created
   2026-11-08 22:47:45 UTC, 474 files, 52,835,035,366 B) and 377237 **`5625441307329154784`** (created 22:50:32,
   26 files). Both were fetched with the real DepotDownloader (`-manifest-only -loginid 73`). This build was
   Steam's public build from 2026-11-12 14:13 to 2026-12-01 14:11 UTC (SteamDB depot history), and all 23
   replays of the code (2026-11-21 21:13 … 11-25 20:14 UTC) lie inside that window. Its content differs from the
   live manifest: 128 files added, 119 removed, 111 changed and 244 unchanged.
2. **The stub's pairing of 10048442 with the live build was wrong.** The live manifest 4626296325385318099 was
   created on 11-25 but only **became public on 2026-12-01**. It is **Y11S4** (Operation Vital Signal): it adds
   `videos\ui\y11s4_*` and `y11s4_battlepass.webm`, and `RainbowSix.exe` grows to 349 MB. The 12 replays of
   10048442 (2026-11-26 … 11-30, `Y11S3_Alpha04`) fall in the same public window as 10030685, and no Steam depot
   changed in between. **On Steam, both corpus codes are served by 531256703915714247 / 5625441307329154784.** No
   replay was recorded on the live build. This matches the user's "There has been already a new update".
3. **Steam serves old manifests to this account.** Every request that got past the login returned a manifest
   request code, for example `manifest 531256703915714247, result: 13745985206485734500`. That is 78 of 78: all
   70 from 2025-05-29 to 2026-12-01, 7 from 2025-02 to 2025-05, and Y9S1 (2024-03-12). A real 128 MB file
   (`RainbowSix.exe` of the 10030685 build) also downloaded.
4. **Steam rate-limits logins.** About 90 DepotDownloader runs in roughly 20 minutes produced
   `Unable to login to Steam3: RateLimitExceeded`. Retries after a 10-minute pause were still refused, so the
   nine 2023-09 … 2024-02 builds are unverified. The account is shared by every unit, so other units' runs
   around 20:40–21:00 local time may have hit the limit too. Units 72 and 75 should space out bulk runs and
   treat `RateLimitExceeded` as a retry-later error.
5. **The code cannot be read from the game files.** `RainbowSix.exe` is packed (`.UBX1`, entropy 8.0), its
   version resource is `1.0.0.0`, and neither code appears in it. Pairing a code with a manifest is done by date.

## What was built

`packages/game-data/src/builds.ts` (browser-safe, no Node imports). The stub's exports are kept; the rest is
added:

- **Data**
  - `STEAM_BUILDS` (new): every known public Steam build, oldest first. 67 builds from 2023-09-26 to
    2026-12-01, each with `manifests` (359551, plus 377237 where known), `from`, `until`, `gapAfter`, creation
    `date`, `season`, `patch` (`Y11S3.3`, `Y11S4.0` …), `codes`, `files`, `bytes`, `verified` and `sources`.
  - `GAME_BUILDS` (stub, now derived): replay codes, newest first. It holds the 2 corpus codes plus r6-dissect's
    24 season and patch codes from `Y7S1` (6884476) to `Y10S3_1` (9211553). Each code is linked to a Steam
    build where one is known. New optional fields: `label`, `seasonStart`, `public`.
  - `SEASONS` (new): Y8S2 … Y11S4 with operation names and Steam launch days.
  - `CATALOG_CHECKED` and `BUILD_SOURCES` (new).
- **Functions**
  - Stub, kept: `seasonOfVersion`, which now also handles `Y8S1`, `y8s4`, `Y9S1Update3`, `Y10S2_1`, `Y10S2.1`,
    `Y5S3 Patch 2` and `Year 8 Season 4`, and rejects `S0`, `S5+` and `Y0`. Also kept: `compareSeasons`,
    `buildForCode`, `buildForManifest` (returns the newest code of a manifest) and `manifestsForCode`.
  - New:
    - `currentBuild()`: the latest known Steam build, the live Y11S4 one.
    - `classifyCode(code)`: returns `known`, `newer` (newer than every known code; carries `currentBuild()`),
      `older` or `unknown` (with its neighbours). This is the "newer vs unknown" distinction.
    - `steamBuildAt(time)`: the build that was public at a time; undefined inside gaps.
    - `steamBuildForReplay({ code, version, time })`: tries the paired code first, then the build public at
      `starttime`, then the current build for a newer code of the current season. It never crosses seasons.
    - `codesForManifest`, `steamBuildForManifest`, `seasonOfCode` (from r6-dissect's thresholds), `seasonAt`
      and `nextSeason`.
- **Tests:** `builds.test.ts` holds 39 tests: version forms, season order, table integrity (ordering,
  uniqueness, created ≤ public, `until` chaining, sources), the 10030685/10048442 pairing, the live build,
  gaps, `classifyCode`, `seasonOfCode` and `steamBuildForReplay`.
- **Research:** `docs/research/game-builds.md` gives the method, the sources (each Wayback snapshot), the replay
  table, the seasons, the Steam build table, the code table and the procedure for adding a build each patch.
- **Listings** in `docs/research/depot/`: `manifest_359551_531256703915714247.txt`,
  `manifest_377237_5625441307329154784.txt`, and `manifests.tsv` (every verified manifest: public time, ids,
  created, files, bytes).

## Evidence (`%TEMP%\r6-e2e\73\`)

- `verify\verify.tsv` and `verify\listings\<id>\`: 70 `-manifest-only` runs (logs with the username redacted)
  and their listings.
- `verify-extra.tsv`: the 2023–2025 results.
  - The 2025-02 … 05 rows were copied from the console output of their run. That run's listing folder was later
    deleted.
  - `old-6892428288436295143\` holds the Y9S1 listing.
  - `verify2\` holds the rate-limited retries.
- `531256703915714247.log`, `3972656483332677519.log`, `1045285420150667783.log`: the first candidate runs.
- `exe-531256703915714247\RainbowSix.exe`: a real 128,456,256 B download; its SHA-1
  `3d664f99ac454ff49e462e32824971f889e62652` matches the listing.
- `replay-codes.tsv` and `replays.md`: the version, code, `datetime` and `starttime` of all 35 matches.
- `web\`: the SteamDB snapshots (Wayback) and Steam news JSON used.

## Contract changes

None to `packages/shared`. `builds.ts` changes are additive: new exports, and new optional fields on
`GameBuildInfo`. **One behaviour change:** `GAME_BUILDS` no longer pairs 10048442 with the live manifest (see
finding 2). `buildForManifest('359551', '4626296325385318099')` is now `undefined`, because the live build's code
is unknown.

## Integration needs

- **Unit 76 (build resolution).** Do not assume the live install serves 10048442. Resolve with
  `steamBuildForReplay({ code, version, time: header.starttime })` or `manifestsForCode(code)`.
  - An install's `InstalledDepots` manifest → `codesForManifest()` lists every code it serves. 531256703915714247
    serves both corpus codes.
  - For a code the catalog does not know, `classifyCode` returns `newer` when the code is newer than every known
    one; the current build is the best guess, but only for the current season.
- **Unit 75 (depot service).** 10030685 and 10048442 share their files, so do not download them twice. Key the
  stored build by its 359551 manifest, or map both codes to one `GameBuildKey`. Space out logins (finding 4).
- **Unit 80/81 (UI).** `STEAM_BUILDS[i].season` / `patch` and `SEASONS[].name` give labels ("Y11S3.3 hotfix",
  "Vital Signal").
- **Coordinator.** `BRIEF-PHASE5.md` says the 10048442 replays "match the live build". That is wrong: see
  finding 2.

## Dependencies

None.

## Known gaps

- The live Y11S4 build's replay code is unknown, because there is no Y11S4 replay. When one appears, add a
  `CODE_ROWS` entry (procedure in the research doc).
- Why the code changed on 2026-11-26 without a Steam change is not known. It may be a server-side update, or the
  replays may come from a non-Steam install. Either way, Steam had only one build to offer.
- The history has gaps (2024-03-12 → 2025-02-18 and 2026-05-05 → 2026-07-02, which includes the Y11S2 launch).
  377237 is known only for parts of the history. SteamDB's pages before 2023-09 are not archived.
- The r6-dissect code ↔ manifest pairs (Y8S4 … Y10S3_1) are inferred from the patch day, with
  `verified: false`.
- There is no game install, Steam client or Oodle here, so no forge was decoded.
