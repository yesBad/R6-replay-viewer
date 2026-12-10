# Game builds: replay codes, seasons and Steam manifests

Unit 73, checked 2026-12-08; older seasons (Y9S3, Y10S4, Y11S1) added by unit 141 on 2026-12-11
(`docs/units/141-old-builds.md`). Code: `packages/game-data/src/builds.ts`. Listings: `docs/research/depot/`.

## Summary

- A replay header carries `version` (`Y11S3_Alpha04`) and a build `code` (`10030685`). On Steam (app 359550) a
  build is the pair of manifests of depot **359551** (the game: `RainbowSix.exe` and every forge) and depot
  **377237** (`359550_install.vdf`, `defaultargs.dll`, `streaminginstall.ini`, readmes).
- **The 10030685 build is 359551 `531256703915714247` + 377237 `5625441307329154784`.** Both were fetched with
  the real DepotDownloader (`-manifest-only`). 359551 was created 2026-11-08 22:47:45 UTC, and it was Steam's
  public build from 2026-11-12 14:13 to 2026-12-01 14:11 UTC. All 23 replays with code 10030685 (2026-11-21
  21:13 … 11-25 20:14 UTC) fall inside that window. Its content differs from the live manifest: of 474 → 483
  files, 128 are added, 119 removed, 111 changed and 244 are the same.
- **Code 10048442 is not the live build.** Its 12 replays (2026-11-26 17:26 … 11-30 20:06 UTC) were recorded in
  the same public window, so on Steam they ran the same manifests as 10030685. No Steam depot changed between
  the two code groups. Both 359551 and 377237 have one public change in this period, on 2026-11-12, and the next
  is on 2026-12-01. The coordinator's stub paired 10048442 with the live manifest; that pairing was wrong.
- **The live build is Y11S4** (Operation Vital Signal): 359551 `4626296325385318099` + 377237
  `3411406870158493012`, public on **2026-12-01 14:11 UTC**, created 2026-11-25 22:52. Its listing adds
  `videos\ui\y11s4_*` and `videos\y11s4_battlepass.webm`. `RainbowSix.exe` grew from 128,456,256 to 349,163,072
  bytes. The 377237 change drops the `EasyAntiCheat\` folder. No replay in `MatchReplay/` was recorded on it,
  which matches the user's "There has been already a new update".
- **Steam serves old manifests to this account.** Every manifest request that got past the login returned
  `Got manifest request code … result: <non-zero>` and a listing. That is 78 of 78: 70 from 2025-05-29 …
  2026-12-01 (359551 and 377237), 7 from 2025-02-18 … 05-08, and the Y9S1 build of 2024-03-12. One was
  `-manifest 531256703915714247`, result `13745985206485734500`. A 128 MB file (`RainbowSix.exe` of
  531256703915714247) also downloaded. The 9 builds from 2023-09 … 2024-02 are not verified, because Steam
  rate-limited the logins (see "Old manifests").
- The version string does not change within a season (`Y11S3_Alpha04` for both codes), so builds are keyed by
  code and manifest. The code is not in `RainbowSix.exe`: the exe is packed (`.UBX1` section, entropy 8.0), its
  version resource says `1.0.0.0`, and neither code appears as ASCII, UTF-16 or a u32. Codes can only be paired
  with manifests by date.

## Method

1. **Replay codes and times.** `readHeader` (`@r6/rec-parser`) on the first `.rec` of each match. `datetime` is
   local time; it is UTC+2 for this corpus (`starttime` is epoch ms UTC: `2026-11-25-22-14-07` ↔
   `1795637647824` = 20:14:07Z).
2. **Steam's public history.** SteamDB's depot page (`/depot/<id>/`) lists the last 10 manifests that were
   Steam's public build, with the time each became public (UTC). steamdb.info refuses automated fetches (HTTP 403
   to curl and WebFetch). Its pages were read from the Wayback Machine (`web.archive.org/web/<ts>id_/…`; the
   bodies are gzip or zstd). Fresh copies were made with Save Page Now (`https://web.archive.org/save/<url>`,
   which SteamDB lets through). The history is stitched together from snapshots taken at different times.
3. **Verification.** Each manifest was fetched with DepotDownloader 3.4.0:
   `"$R6_DEPOT_TOOL" -app 359550 -depot <depot> -manifest <id> -username "$R6_DEPOT_USERNAME" -remember-password
   -manifest-only -loginid 73 -dir "$TEMP/r6-e2e/73/…" < /dev/null`. The listing gives the creation date (UTC;
   it equals SteamDB's "dated"), the file count and the bytes on disk.
4. **Pairing.** A code is paired with the Steam build that was public when its replays were recorded. This is
   `verified` only when every replay of the code lies inside one public window and the manifest was fetched.
5. **Seasons and patches.** Steam news (`ISteamNews/GetNewsForApp/v2/?appid=359550`) gives each season's launch
   ("… is live", "Y… PATCH NOTES ADDENDUM") and each numbered patch ("Y11S3.1 PATCH NOTES"). A Steam build that
   went public on the day of a patch gets that patch label. The others are hotfixes.
6. **Older codes.** r6-dissect's `dissect/version.go` (MIT) names codes `Y7S1` (6884476) … `Y10S3_1` (9211553).
   Where the constant names a numbered patch and one Steam build went public that day, the pair is recorded
   with `verified: false`.

## Sources

- SteamDB depot pages, via the Wayback Machine:
  - 359551: `20250821111417`, `20251009234225`, `20251230234936` and `20260303004833` (`/manifests/`);
    `20240324212128`, `20250719051937`, `20260507103255` and `20261208182402` (root);
    `20261011180458` (`/history/`); `20250617050822` (`/history/?changeid=M:133280937611742404`).
  - 377237: `20260214043624` (`/history/`) and `20261208182451` (root).
  - 377240 (Banks): `20261208182707`. Its last change was in 2021.
  - URL form: `https://web.archive.org/web/<ts>/https://steamdb.info/depot/<id>/`.
- SteamDB app pages: `/app/359550/depots/` (`20261102160544`) lists the branches (only `public` is listed,
  `privatebranches 1`); `/app/359550/` (`20261116220917`); `/app/359550/info/` (`20261207084551`).
- Steam news for app 359550: `https://store.steampowered.com/news/app/359550`. The dates below come from
  `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=359550&feeds=steam_community_announcements`.
- r6-dissect: `https://github.com/redraskal/r6-dissect/blob/main/dissect/version.go` (season constants) and
  `header.go` (`version` is stored as is; `code` is parsed as an integer).
- DepotDownloader 3.4.0 runs on 2026-12-08 (`%TEMP%\r6-e2e\73\verify\`, `docs/research/depot/manifests.tsv`).

## Replay corpus (`MatchReplay/`, 35 matches)

<!-- replay-table -->

| Match folder (local time, UTC+2) | version       |     code | rounds | start (UTC, header `starttime`) | Steam public build then |
| -------------------------------- | ------------- | -------: | -----: | ------------------------------- | ----------------------- |
| Match-2026-11-21_23-12-43-23924  | Y11S3_Alpha04 | 10030685 |      6 | 2026-11-21 21:13                | `531256703915714247`    |
| Match-2026-11-22_15-47-23-21624  | Y11S3_Alpha04 | 10030685 |      4 | 2026-11-22 13:48                | `531256703915714247`    |
| Match-2026-11-22_16-04-10-21624  | Y11S3_Alpha04 | 10030685 |      1 | 2026-11-22 14:05                | `531256703915714247`    |
| Match-2026-11-22_16-09-54-21624  | Y11S3_Alpha04 | 10030685 |      8 | 2026-11-22 14:11                | `531256703915714247`    |
| Match-2026-11-22_16-44-50-21624  | Y11S3_Alpha04 | 10030685 |      4 | 2026-11-22 14:45                | `531256703915714247`    |
| Match-2026-11-22_17-04-03-21624  | Y11S3_Alpha04 | 10030685 |      5 | 2026-11-22 15:05                | `531256703915714247`    |
| Match-2026-11-22_17-26-34-21624  | Y11S3_Alpha04 | 10030685 |      5 | 2026-11-22 15:27                | `531256703915714247`    |
| Match-2026-11-22_17-54-36-21624  | Y11S3_Alpha04 | 10030685 |      5 | 2026-11-22 15:55                | `531256703915714247`    |
| Match-2026-11-22_18-18-26-21624  | Y11S3_Alpha04 | 10030685 |      9 | 2026-11-22 16:19                | `531256703915714247`    |
| Match-2026-11-22_19-05-45-21624  | Y11S3_Alpha04 | 10030685 |      8 | 2026-11-22 17:07                | `531256703915714247`    |
| Match-2026-11-22_19-43-57-21624  | Y11S3_Alpha04 | 10030685 |      5 | 2026-11-22 17:45                | `531256703915714247`    |
| Match-2026-11-22_20-08-23-21624  | Y11S3_Alpha04 | 10030685 |      5 | 2026-11-22 18:09                | `531256703915714247`    |
| Match-2026-11-24_19-09-07-8824   | Y11S3_Alpha04 | 10030685 |      6 | 2026-11-24 17:10                | `531256703915714247`    |
| Match-2026-11-24_19-34-47-8824   | Y11S3_Alpha04 | 10030685 |      8 | 2026-11-24 17:36                | `531256703915714247`    |
| Match-2026-11-24_20-11-53-8824   | Y11S3_Alpha04 | 10030685 |      5 | 2026-11-24 18:12                | `531256703915714247`    |
| Match-2026-11-24_20-36-13-8824   | Y11S3_Alpha04 | 10030685 |      5 | 2026-11-24 18:37                | `531256703915714247`    |
| Match-2026-11-24_20-59-10-8824   | Y11S3_Alpha04 | 10030685 |      8 | 2026-11-24 19:00                | `531256703915714247`    |
| Match-2026-11-24_21-34-14-8824   | Y11S3_Alpha04 | 10030685 |      8 | 2026-11-24 19:35                | `531256703915714247`    |
| Match-2026-11-25_20-06-26-22976  | Y11S3_Alpha04 | 10030685 |      8 | 2026-11-25 18:07                | `531256703915714247`    |
| Match-2026-11-25_20-45-00-22976  | Y11S3_Alpha04 | 10030685 |      6 | 2026-11-25 18:46                | `531256703915714247`    |
| Match-2026-11-25_21-22-21-22976  | Y11S3_Alpha04 | 10030685 |      5 | 2026-11-25 19:23                | `531256703915714247`    |
| Match-2026-11-25_21-44-36-22976  | Y11S3_Alpha04 | 10030685 |      6 | 2026-11-25 19:45                | `531256703915714247`    |
| Match-2026-11-25_22-12-52-22976  | Y11S3_Alpha04 | 10030685 |      9 | 2026-11-25 20:14                | `531256703915714247`    |
| Match-2026-11-26_19-25-38-3440   | Y11S3_Alpha04 | 10048442 |      1 | 2026-11-26 17:26                | `531256703915714247`    |
| Match-2026-11-26_19-40-42-3440   | Y11S3_Alpha04 | 10048442 |      1 | 2026-11-26 17:41                | `531256703915714247`    |
| Match-2026-11-26_19-44-10-3440   | Y11S3_Alpha04 | 10048442 |      5 | 2026-11-26 17:45                | `531256703915714247`    |
| Match-2026-11-26_20-04-49-3440   | Y11S3_Alpha04 | 10048442 |      4 | 2026-11-26 18:05                | `531256703915714247`    |
| Match-2026-11-26_20-22-36-3440   | Y11S3_Alpha04 | 10048442 |      8 | 2026-11-26 18:23                | `531256703915714247`    |
| Match-2026-11-26_20-57-31-3440   | Y11S3_Alpha04 | 10048442 |      5 | 2026-11-26 18:59                | `531256703915714247`    |
| Match-2026-11-26_21-21-48-3440   | Y11S3_Alpha04 | 10048442 |      8 | 2026-11-26 19:22                | `531256703915714247`    |
| Match-2026-11-30_20-04-31-4668   | Y11S3_Alpha04 | 10048442 |      6 | 2026-11-30 18:05                | `531256703915714247`    |
| Match-2026-11-30_20-36-00-4668   | Y11S3_Alpha04 | 10048442 |      6 | 2026-11-30 18:37                | `531256703915714247`    |
| Match-2026-11-30_21-03-46-4668   | Y11S3_Alpha04 | 10048442 |      9 | 2026-11-30 19:04                | `531256703915714247`    |
| Match-2026-11-30_21-40-24-4668   | Y11S3_Alpha04 | 10048442 |      5 | 2026-11-30 19:41                | `531256703915714247`    |
| Match-2026-11-30_22-05-20-4668   | Y11S3_Alpha04 | 10048442 |      8 | 2026-11-30 20:06                | `531256703915714247`    |

<!-- /replay-table -->

Code 10030685: 23 matches, 2026-11-21 21:13 … 11-25 20:14 UTC. Code 10048442: 12 matches, 2026-11-26 17:26 …
11-30 20:06 UTC. The game was restarted between the two groups (process id `22976` → `3440` in the folder names).
Every match is `Y11S3_Alpha04`, container version 8.

## Older seasons in the corpus (unit 141)

Header `starttime` (UTC) of every match of the older codes, against the Steam build public at that time:

| Code    | version         | matches | first … last start (UTC)            | Steam public build then (window, UTC)                                                 | Verified                 |
| ------- | --------------- | ------: | ----------------------------------- | ------------------------------------------------------------------------------------- | ------------------------ |
| 9636829 | `Y11S1_Alpha03` |       3 | 2026-04-28 15:55 … 16:35            | `1467679724586919633` (2026-04-23 13:04 … 2026-05-05 13:04)                           | yes (359551 only)        |
| 9429324 | `Y10S4_01`      |      12 | 2026-01-03 20:43 … 2026-01-06 20:55 | `8940650768731128085` + 377237 `4803266074711338548` (2025-12-18 14:05 … 01-13 14:03) | yes                      |
| 8605680 | `Y9S3`          |       3 | 2024-11-14 22:07 … 2024-11-27 22:20 | unknown: no 359551 history from 2024-03-12 to 2025-02-18                              | no (`missing: manifest`) |
| 8583286 | `Y9S3`          |       1 | 2024-11-06 20:08                    | unknown (same gap)                                                                    | no (`missing: manifest`) |

- **Why 9429324 and 9636829 are now `verified`.** Method step 4: every replay of each code lies inside one public
  window, with days to spare on both sides (Y10S4: 16 days after the window opens, 6.7 days before it closes;
  Y11S1: 5 and 6.9 days), and the window's neighbours come from one SteamDB snapshot (`20260303004833` for Y10S4,
  `20260507103255` for Y11S1), so no public build is missing in between. Both 359551 manifests were fetched again
  with DepotDownloader `-manifest-only` on 2026-12-11 (a remembered login, no prompt): `Got manifest request code
  … result: <non-zero>`, `Manifest 8940650768731128085 (12/15/2025 19:52:07)`, 783 files, 48,769,993,070 bytes;
  `Manifest 1467679724586919633 (04/17/2026 18:19:51)`, 547 files, 51,040,809,928 bytes. Both match
  `depot/manifests.tsv`. Listings: `depot/manifest_359551_8940650768731128085.txt` and
  `depot/manifest_359551_1467679724586919633.txt`. The pairing is by date, as for 10030685: the code is not in
  `RainbowSix.exe`, so no download can show it.
- **Y11S1 has no 377237 manifest.** SteamDB's 377237 history is missing from 2026-02-14 to 2026-08-10 (the
  Wayback Machine was offline on 2026-12-11, so no new snapshot could be looked for). DepotDownloader only fetches
  a manifest whose id is given (or the current one), so it cannot recover the id. This does not block anything:
  377237 holds no forge and no exe, the depot service downloads only the depots listed, and the install check
  (`identityCheck.ts`) compares 377237 only when the catalog has it. What would fill it: a SteamDB 377237
  history snapshot that covers 2026-04-23, or `InstalledDepots` from the `appmanifest_359550.acf` of an install
  last updated between 2026-04-23 and 2026-05-05; then `-manifest-only -depot 377237 -manifest <id>`.
- **Y9S3 cannot be downloaded.** Its matches were recorded inside the 2024-03-12 … 2025-02-18 gap, so the build
  is unknown. `whyNoManifests(code)` gives the reason the app shows (`build 8605680 (Y9S3) was recorded
  2024-11-14 … 2024-11-27, when the Steam depot history this app knows has a gap (no public manifest known from
  2024-03-12 to 2025-02-18), so its game files cannot be downloaded`). What would fill it: a SteamDB 359551
  snapshot that covers November 2024. Then add the rows, link the codes with `steam:`, and fetch the manifest.
  A replay code and the season only pair by date, so 8583286 (11-06) and 8605680 (11-14 … 11-27) may be two
  builds.

## Seasons

| Season | Operation       | Launch on Steam (UTC day) |
| ------ | --------------- | ------------------------- |
| Y8S2   | Dread Factor    | 2023-05-31                |
| Y8S3   | Heavy Mettle    | 2023-08-29                |
| Y8S4   | Deep Freeze     | 2023-12-06                |
| Y9S1   | Deadly Omen     | 2024-03-12                |
| Y9S2   | New Blood       | 2024-06-11                |
| Y9S3   | Twin Shells     | 2024-09-10                |
| Y9S4   | Collision Point | 2024-12-04                |
| Y10S1  | Prep Phase      | 2025-03-04                |
| Y10S2  | Siege X         | 2025-06-10                |
| Y10S3  | High Stakes     | 2025-09-02                |
| Y10S4  | Tenfold Pursuit | 2025-12-02                |
| Y11S1  | Silent Hunt     | 2026-03-03                |
| Y11S2  | System Override | 2026-06-02                |
| Y11S3  | Split Fire      | 2026-09-01                |
| Y11S4  | Vital Signal    | 2026-12-01                |

These dates come from the launch announcement or the "patch notes addendum" on Steam news. Y11S3's numbered
patches: Y11S3.1 on 2026-09-22/23, Y11S3.2 on 10-15 and Y11S3.3 on 11-03. The 11-12 build is a Y11S3.3 hotfix.

## Steam public builds (359551 + 377237)

`tool` = fetched with DepotDownloader `-manifest-only`. The 377237 column is blank where its history is not
known. Gaps: nothing is known between 2024-03-12 and 2025-02-18, or between 2026-05-05 and 2026-07-02 (that gap
includes the Y11S2 launch).

<!-- steam-table -->

| Public on Steam (UTC) | Patch   | 359551 manifest       | created (UTC)    | files |  bytes on disk | 377237 manifest       | tool |
| --------------------- | ------- | --------------------- | ---------------- | ----: | -------------: | --------------------- | ---- |
| 2023-09-26 14:14      |         | `4687217675313436213` |                  |       |                | —                     | no   |
| 2023-10-10 13:55      |         | `3005637025719884427` |                  |       |                | —                     | no   |
| 2023-11-02 14:08      |         | `7834975795756188323` |                  |       |                | —                     | no   |
| 2023-11-14 15:37      |         | `8261172581406753170` |                  |       |                | —                     | no   |
| 2023-12-06 15:02      | Y8S4.0  | `4120012700594876112` |                  |       |                | —                     | no   |
| 2023-12-12 14:34      |         | `2864858815171190508` |                  |       |                | —                     | no   |
| 2023-12-14 14:04      |         | `7924714545170578579` |                  |       |                | —                     | no   |
| 2024-01-23 14:27      | Y8S4.2  | `4574383586964654724` |                  |       |                | —                     | no   |
| 2024-02-15 14:40      |         | `4957295777170965935` |                  |       |                | —                     | no   |
| 2024-03-12 14:43      | Y9S1.0  | `6892428288436295143` | 2024-03-06 20:29 |   517 | 58,432,961,634 | —                     | yes  |
| 2025-02-18 14:04      |         | `4642385321366227870` | 2025-02-12 18:36 |   485 | 55,316,615,874 | —                     | yes  |
| 2025-03-04 14:42      | Y10S1.0 | `8542711540144632540` | 2025-02-26 19:48 |   531 | 56,749,537,216 | —                     | yes  |
| 2025-03-24 13:04      | Y10S1.1 | `1124664615834747603` | 2025-03-17 23:47 |   433 | 54,934,116,851 | —                     | yes  |
| 2025-04-01 13:05      | Y10S1.2 | `1501131478465634136` | 2025-03-26 18:33 |   442 | 54,949,456,303 | —                     | yes  |
| 2025-04-15 13:07      | Y10S1.3 | `4314737994484415168` | 2025-04-08 18:36 |   451 | 54,981,226,155 | —                     | yes  |
| 2025-04-16 15:02      |         | `2619322944995294928` | 2025-04-15 20:21 |   451 | 54,984,718,138 | —                     | yes  |
| 2025-05-08 14:49      |         | `8316097480525415272` | 2025-05-05 18:06 |   452 | 55,001,307,198 | —                     | yes  |
| 2025-05-29 14:43      |         | `4662921505265408209` | 2025-05-27 13:20 |   452 | 55,023,056,291 | —                     | yes  |
| 2025-06-10 14:56      | Y10S2.0 | `6611725107569708134` | 2025-05-27 20:33 |   368 | 60,098,530,194 | —                     | yes  |
| 2025-06-12 13:05      | Y10S2.1 | `1394312621187819939` | 2025-06-05 20:47 |   403 | 60,275,453,276 | —                     | yes  |
| 2025-06-25 13:06      |         | `6061565907083200123` | 2025-06-17 19:27 |   407 | 60,274,034,767 | —                     | yes  |
| 2025-07-02 13:04      | Y10S2.2 | `6925472623971451658` | 2025-06-27 00:14 |   442 | 60,342,177,117 | —                     | yes  |
| 2025-07-09 13:03      |         | `3493423824299973982` | 2025-07-07 18:14 |   442 | 60,346,859,379 | —                     | yes  |
| 2025-07-15 13:04      | Y10S2.3 | `2653837703293034776` | 2025-07-09 20:13 |   464 | 60,392,158,645 | —                     | yes  |
| 2025-07-16 20:01      |         | `7392890007335688523` | 2025-07-16 20:01 |   464 | 60,401,983,022 | —                     | yes  |
| 2025-07-29 13:04      |         | `1059787441176623001` | 2025-07-22 17:37 |   467 | 60,477,906,182 | —                     | yes  |
| 2025-08-12 13:06      |         | `2774763980088642828` | 2025-08-06 20:47 |   467 | 60,477,824,807 | —                     | yes  |
| 2025-09-02 13:11      | Y10S3.0 | `3386993545255462336` | 2025-08-27 20:55 |   585 | 66,714,272,676 | —                     | yes  |
| 2025-09-10 14:27      |         | `4641606602631653188` | 2025-09-03 18:19 |   587 | 66,713,554,332 | —                     | yes  |
| 2025-09-16 13:05      | Y10S3.1 | `5441402203099330374` | 2025-09-12 23:15 |   616 | 66,902,631,312 | —                     | yes  |
| 2025-09-30 13:06      | Y10S3.2 | `2430560996011850105` | 2025-09-23 17:25 |   647 | 67,072,783,166 | —                     | yes  |
| 2025-10-14 13:11      | Y10S3.3 | `5014823195679765998` | 2025-10-08 20:32 |   669 | 67,258,625,259 | —                     | yes  |
| 2025-10-22 13:05      |         | `3156665915772117329` | 2025-10-16 19:39 |   670 | 67,259,908,531 | `2961997611191221459` | yes  |
| 2025-10-28 13:04      |         | `7939666325985818807` | 2025-10-23 20:08 |   670 | 67,260,906,183 | `1299767624497710375` | yes  |
| 2025-11-05 14:05      |         | `2991287519065391053` | 2025-10-30 19:21 |   671 | 67,263,499,719 | `6414584647978564432` | yes  |
| 2025-12-02 14:15      | Y10S4.0 | `1069953442002204021` | 2025-11-26 21:48 |   746 | 48,734,608,108 | `2828733550292999297` | yes  |
| 2025-12-11 14:06      | Y10S4.1 | `196387384873644358`  | 2025-12-05 22:27 |   779 | 48,782,167,223 | `4931715142639389411` | yes  |
| 2025-12-18 14:05      |         | `8940650768731128085` | 2025-12-15 19:52 |   783 | 48,769,993,070 | `4803266074711338548` | yes  |
| 2026-01-13 14:03      |         | `4048375438599312392` | 2026-01-07 18:52 |   783 | 48,776,331,133 | `4220154634969299124` | yes  |
| 2026-01-20 14:10      | Y10S4.2 | `4662717791508703860` | 2026-01-14 19:47 |   647 | 48,249,594,971 | `5312359447964179543` | yes  |
| 2026-01-27 14:04      |         | `4354596692821223216` | 2026-01-21 19:41 |   647 | 48,248,295,172 | `4482889201267895411` | yes  |
| 2026-02-03 14:04      |         | `7977340388054196499` | 2026-01-28 23:32 |   647 | 48,243,622,661 | `6762993637571164138` | yes  |
| 2026-02-12 14:07      |         | `886557985338550839`  | 2026-02-06 19:14 |   647 | 48,232,915,310 | —                     | yes  |
| 2026-03-03 14:21      | Y11S1.0 | `2578046229664310133` | 2026-02-25 22:10 |   488 | 50,472,815,665 | —                     | yes  |
| 2026-03-10 13:06      |         | `6395622724833294577` | 2026-03-04 21:57 |   488 | 50,473,091,333 | —                     | yes  |
| 2026-03-12 13:04      |         | `9100500991213818344` | 2026-03-10 19:39 |   490 | 50,469,199,609 | —                     | yes  |
| 2026-03-24 13:20      | Y11S1.1 | `3603372525240993888` | 2026-03-17 20:37 |   526 | 50,852,268,260 | —                     | yes  |
| 2026-04-01 12:05      |         | `2579071229822720685` | 2026-03-26 21:36 |   526 | 50,859,059,806 | —                     | yes  |
| 2026-04-14 13:04      | Y11S1.2 | `4818476420317968027` | 2026-04-03 09:14 |   547 | 51,008,371,009 | —                     | yes  |
| 2026-04-16 13:04      |         | `53023140557088173`   | 2026-04-13 17:59 |   547 | 51,007,922,914 | —                     | yes  |
| 2026-04-23 13:04      |         | `1467679724586919633` | 2026-04-17 18:19 |   547 | 51,040,809,928 | —                     | yes  |
| 2026-05-05 13:04      | Y11S1.3 | `8196236656723257761` | 2026-04-28 17:29 |   561 | 51,097,181,230 | —                     | yes  |
| 2026-07-02 13:04      |         | `1815831298979953973` | 2026-06-26 12:01 |   531 | 49,768,106,335 | —                     | yes  |
| 2026-07-14 13:04      | Y11S2.2 | `5779881817483877754` | 2026-07-07 18:14 |   477 | 48,870,801,970 | —                     | yes  |
| 2026-07-23 13:05      |         | `5418371405848127675` | 2026-07-17 16:57 |   478 | 48,874,149,425 | —                     | yes  |
| 2026-08-04 13:05      | Y11S2.3 | `2974559585626797490` | 2026-07-28 19:03 |   492 | 48,934,066,165 | —                     | yes  |
| 2026-08-10 17:49      |         | `8562525939111846234` | 2026-08-06 22:33 |   492 | 48,933,493,153 | `3438364557114734245` | yes  |
| 2026-09-01 13:12      | Y11S3.0 | `988949771011175541`  | 2026-08-26 17:42 |   394 | 49,989,740,777 | `7037534592044766912` | yes  |
| 2026-09-02 19:32      |         | `8842837532710448149` | 2026-09-02 11:39 |   394 | 49,993,029,681 | `2596889043830139563` | yes  |
| 2026-09-09 13:05      |         | `6221322461607165703` | 2026-09-04 02:08 |   394 | 50,002,225,815 | —                     | yes  |
| 2026-09-22 13:04      | Y11S3.1 | `6030979266584029903` | 2026-09-15 20:30 |   430 | 51,716,847,891 | `1106696668516871752` | yes  |
| 2026-09-29 13:04      |         | `1045285420150667783` | 2026-09-23 19:04 |   434 | 51,722,734,215 | `2588001433951973149` | yes  |
| 2026-10-15 13:13      | Y11S3.2 | `4418122303792612371` | 2026-10-09 19:20 |   462 | 52,813,061,480 | `3653770337927476377` | yes  |
| 2026-10-22 13:12      |         | `641247853806955505`  | 2026-10-19 19:55 |   462 | 52,811,070,751 | `1012175776231488665` | yes  |
| 2026-11-03 14:04      | Y11S3.3 | `3972656483332677519` | 2026-10-27 21:32 |   479 | 52,820,399,790 | `3206460468946714970` | yes  |
| 2026-11-12 14:13      |         | `531256703915714247`  | 2026-11-08 22:47 |   474 | 52,835,035,366 | `5625441307329154784` | yes  |
| 2026-12-01 14:11      | Y11S4.0 | `4626296325385318099` | 2026-11-25 22:52 |   483 | 52,963,963,405 | `3411406870158493012` | yes  |

<!-- /steam-table -->

## Replay codes

| Code     | Version / label | Season | Steam build (359551) | Verified | Source                                       |
| -------- | --------------- | ------ | -------------------- | -------- | -------------------------------------------- |
| 10050079 | Y11S4_Alpha05   | Y11S4  | 4626296325385318099  | yes      | replay dates inside its public window + tool |
| 10048442 | Y11S3_Alpha04   | Y11S3  | 531256703915714247   | yes      | replay dates inside its public window        |
| 10030685 | Y11S3_Alpha04   | Y11S3  | 531256703915714247   | yes      | replay dates inside its public window + tool |
| 9636829  | Y11S1_Alpha03   | Y11S1  | 1467679724586919633  | yes      | replay dates inside its window + tool (141)  |
| 9429324  | Y10S4_01        | Y10S4  | 8940650768731128085  | yes      | replay dates inside its window + tool (141)  |
| 9211553  | Y10S3_1         | Y10S3  | 5441402203099330374  | no       | r6-dissect; Y10S3.1 patch day 2025-09-16     |
| 9199003  | Y10S3           | Y10S3  | 3386993545255462336  | no       | r6-dissect; launch 2025-09-02                |
| 9158643  | Y10S2_5         | Y10S2  | —                    | no       | r6-dissect                                   |
| 9124272  | Y10S2_4         | Y10S2  | —                    | no       | r6-dissect                                   |
| 9098584  | Y10S2_3         | Y10S2  | 2653837703293034776  | no       | r6-dissect; Y10S2.3 on 2025-07-15            |
| 9077538  | Y10S2_2         | Y10S2  | 6925472623971451658  | no       | r6-dissect; Y10S2.2 on 2025-07-02            |
| 9058361  | Y10S2_1_1       | Y10S2  | —                    | no       | r6-dissect                                   |
| 9034019  | Y10S2_1         | Y10S2  | 1394312621187819939  | no       | r6-dissect; Y10S2.1 on 2025-06-12            |
| 8908078  | Y10S1_3         | Y10S1  | 4314737994484415168  | no       | r6-dissect; Y10S1.3 on 2025-04-15            |
| 8882422  | Y10S1_2         | Y10S1  | 1501131478465634136  | no       | r6-dissect; Y10S1.2 on 2025-04-01            |
| 8863180  | Y10S1_1         | Y10S1  | 1124664615834747603  | no       | r6-dissect; Y10S1.1 on 2025-03-24            |
| 8825661  | Y10S1           | Y10S1  | 8542711540144632540  | no       | r6-dissect; launch 2025-03-04                |
| 8673114  | Y9S4            | Y9S4   | —                    | no       | r6-dissect                                   |
| 8605680  | Y9S3            | Y9S3   | — (history gap)      | no       | replays 2024-11-14 … 11-27                   |
| 8583286  | Y9S3            | Y9S3   | — (history gap)      | no       | replay 2024-11-06                            |
| 8506016  | Y9S3            | Y9S3   | —                    | no       | r6-dissect                                   |
| 8303162  | Y9S2            | Y9S2   | —                    | no       | r6-dissect                                   |
| 8211379  | Y9S1Update3     | Y9S1   | —                    | no       | r6-dissect                                   |
| 8111697  | Y9S1            | Y9S1   | 6892428288436295143  | no       | r6-dissect; launch 2024-03-12                |
| 7921866  | Y8S4            | Y8S4   | 4120012700594876112  | no       | r6-dissect; launch 2023-12-06                |
| 7762708  | Y8S3            | Y8S3   | —                    | no       | r6-dissect                                   |
| 7601998  | Y8S2            | Y8S2   | —                    | no       | r6-dissect                                   |
| 7408213  | Y8S1            | Y8S1   | —                    | no       | r6-dissect                                   |
| 7338571  | Y7S4            | Y7S4   | —                    | no       | r6-dissect                                   |
| 7040830  | Y7S2            | Y7S2   | —                    | no       | r6-dissect                                   |
| 6884476  | Y7S1            | Y7S1   | —                    | no       | r6-dissect                                   |

The bare r6-dissect names (`Y8S1`) are season thresholds: r6-dissect tests `code >= Y8S1`. `seasonOfCode` uses
them. A code between two thresholds belongs to the lower season only when the upper threshold starts the very
next season. There is no `Y7S3` threshold, and Y10S2 has no launch threshold, so those ranges stay unknown.

## Version strings

r6-dissect stores `version` as is (`h.GameVersion = props["version"]`). Its README shows the bare form `Y8S1`.
The Siege X corpus uses `Y11S3_Alpha04`. `seasonOfVersion` accepts `Y<year>S<1-4>` followed by anything that
is not a digit, in any case, with optional `_`, `-` or space separators and the long form `Year 8 Season 4`.
That covers `Y8S1`, `y8s4`, `Y9S1Update3`, `Y10S2_1`, `Y10S2.1`, `Y5S3 Patch 2` and `Y11S3_Alpha04`. Anything
else returns `undefined`; then use `seasonOfCode(code)`.

## Old manifests

- Steam gives this account (the free licence, a remembered QR login) a manifest request code for old
  manifests. Old manifests are not blocked.
- All 70 manifests of the 2025-05-29 … 2026-12-01 history succeeded (`%TEMP%\r6-e2e\73\verify\verify.tsv`).
  So did 2025-02-18 … 05-08 and 6892428288436295143 (2024-03-12; created 2024-03-06 20:29:45, 517 files).
- About 90 logins in roughly 20 minutes triggered Steam's `Unable to login to Steam3: RateLimitExceeded`. Retries
  one a minute, after a 10-minute pause, were still refused, so they were stopped. The nine 2023-09 … 2024-02
  rows are therefore `tool: no`. **Do not log in more than about once a minute in bulk.** Each DepotDownloader
  run is one login, and the account is shared by every unit.

## Adding a build (every patch)

Do this when Steam updates the game. Since 2025, builds have gone public at 12:05–15:02 UTC, except for a few
hotfixes. Season launches come every three months: early March, June, September and December.

1. **New manifest ids.** Fetch SteamDB's depot pages through Save Page Now and read the newest rows:

   ```
   curl -s -o /dev/null -w "%{redirect_url}\n" https://web.archive.org/save/https://steamdb.info/depot/359551/
   curl -s -o /dev/null -w "%{redirect_url}\n" https://web.archive.org/save/https://steamdb.info/depot/377237/
   curl -s "<redirect_url with the timestamp followed by id_>" | zstd -d   # or gzip -d; Python 3.14+: compression.zstd
   ```

   Each row is `<td class="timeago" data-time="<public UTC>">` followed by
   `<a href="/depot/<depot>/history/?changeid=M:<manifest>">`. The two depots change together, with the same
   public time. With Steam installed, `appmanifest_359550.acf` `InstalledDepots` gives the same ids.

2. **Verify with the real tool**, one depot at a time, and keep the listing:

   ```
   "$R6_DEPOT_TOOL" -app 359550 -depot 359551 -manifest <id> -username "$R6_DEPOT_USERNAME" -remember-password \
     -manifest-only -loginid 73 -dir "$TEMP/r6-e2e/73/<id>" < /dev/null
   ```

   Check that `Manifest <id> (<date>)` was printed and that the date is before the public time. Copy
   `manifest_<depot>_<id>.txt` into `docs/research/depot/` when the build is paired with replays. Add a row to
   `docs/research/depot/manifests.tsv`.

3. **Add the Steam build.** Append a `row(from, m359551, m377237, created, files, bytes, verified, patch?)` line
   at the end of the `<steam-builds>` block in `builds.ts`, oldest first. The previous build's `until` becomes
   the new `from` automatically. When the new build starts a season, add the season to `SEASONS`.

4. **Pair replay codes.** Read the codes of new replays:

   ```
   bun run --cwd packages/rec-parser cli match <MatchReplay folder>   # or readHeader(): version, code, starttime
   ```

   A code whose replays (`starttime`, UTC) all lie in one build's public window `[from, until)` is that build's
   code. Add a `CODE_ROWS` entry with `steam: <359551 manifest>`, `seen`, `versions` and `verified: true`. A code
   seen on both sides of a manifest change is a contradiction; record it in `notes` and leave it unverified.
   A new code can appear without any Steam change, as 10030685 → 10048442 did on 2026-11-26. It then pairs with
   the same build.

5. **Update `CATALOG_CHECKED`**, run `bunx vitest run --project game-data`, and add the new rows to the tables
   above. The test that checks `currentBuild()` names the live manifest, so update it too.

Until a new build is added, `classifyCode` reports its replays as `newer` and `steamBuildForReplay` serves them
with the current build. It does so only when the header season matches the current build's season (`how:
'newer'`, `verified: false`). A replay that fits no known build returns `how: 'none'`.

## Known gaps

- Code ↔ manifest pairs are known only for the corpus: 10050079 → 4626296325385318099, 10030685 and 10048442 →
  531256703915714247, 9636829 → 1467679724586919633 and 9429324 → 8940650768731128085. Y9S3 has none (above).
- Why the code changed on 2026-11-26 without a Steam depot change is not known. One explanation is a
  server-delivered update; the other is that the replays came from a non-Steam install of the same build. Either
  way, Steam had only the 531256703915714247 build to offer in that window.
- The Steam history has gaps: before 2023-09-26, from 2024-03-12 to 2025-02-18, and from 2026-05-05 to 2026-07-02.
  377237 is known only from 2025-10-22 to 2026-02-12 and from 2026-08-10 onwards (so the Y11S1 build has no 377237
  manifest). A Wayback snapshot of
  `steamdb.info/depot/359551/` from those periods, if one appears, would fill them in.
- Season launch days before Y8S2 are not recorded; the Steam news API returned no launch post for them.
