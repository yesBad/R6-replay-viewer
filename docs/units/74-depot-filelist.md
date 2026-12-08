# Unit 74: depot-filelist

This unit parses DepotDownloader manifest listings, chooses the files that each download scope needs, writes
the `-filelist`, and compares two builds' listings. The code is in `packages/forge/src/depot/`. It is pure: no
file system or process access, except in the gated real-tool test.

## What was built

| File           | Exports                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `listing.ts`   | `parseManifestListing` (stub export), `DepotFile`, `DepotListing`, `DEPOT_FILE_FLAG`, `isDepotDirectory`, `isDepotInstallScript`, `depotPathKey` |
| `classify.ts`  | `classifyDepotPath`, `mapGroupOf`, `DepotFileClass`, `DepotFileRole`, `BankContent`                                                              |
| `maps.ts`      | `MAP_FORGE_KEYS` (32 map groups of the live listing), `resolveMapGroup`, `listMapGroups`, `MapForgeKey`, `MapGroupMatch`                         |
| `select.ts`    | `selectDepotFiles` (stub export), `DepotSelectOptions`, `DepotSelection`, `DEFAULT_TEXTURE_TIER` (2), `formatBytes`                              |
| `filelist.ts`  | `toFilelist` (stub export), `filelistLine`, `parseFilelist`, `filelistIncludes` (DepotDownloader's matching, for checks)                         |
| `diff.ts`      | `diffListings(a, b)` → `{ same, changed, added, removed, sameBytes, newBytes }`                                                                  |
| `streaming.ts` | `parseStreamingInstall`, `streamingMissionOf` (Ubisoft's `streaminginstall.ini`)                                                                 |

- **`parseManifestListing`**
  - Reads the header block: depot, manifest id and date, and the totals for files, chunks, bytes and
    compressed bytes.
  - Reads rows of `Size Chunks SHA Flags Name`.
  - Handles CRLF, LF and CR line ends, a BOM, and paths with spaces, including double spaces. The name is
    everything after the one space that follows the flags column.
  - Throws on an unreadable row, on a header without a manifest id, and on a truncated listing (row count ≠
    `Total number of files`).
  - Both real listings parse:
    - 359551: 483 entries, 15 of them directories, 285 forges. The sizes sum exactly to the header's
      52,963,963,405 bytes.
    - 377237: 21 entries.
- **The flags column is hexadecimal.** DepotDownloader prints `{(int)Flags,5:x}`, so `40` is 0x40 (directory)
  and `100` is 0x100 (install script). `DepotFile.flags` holds the real bit value: 64 for a directory, 256 for
  the install script. Test it with `isDepotDirectory` or `isDepotInstallScript`, not `=== 40`. See contract
  changes below.
- **`selectDepotFiles(listing, { scope, worldId, textureTier })`** returns `files`, `bytes`, `notes` (one line
  per rule with file count and bytes), and `map` (how the map was resolved). It never returns directories.
  Additive options:
  - `includeCore` (default true): a `map` selection includes core, so it can be used on its own.
  - `sound` (default true).
  - `languages` (default `['en-us']`).

  `worldId` also accepts a game-data map key (`clubhouse`), a code name (`italy`) or a group (`pvp04`).
- **`toFilelist`** writes one plain path per line, with `/` separators and duplicates removed ignoring case. It
  writes an anchored, escaped `regex:^…$` line only when a path cannot be written plainly: the path itself starts
  with `regex:`, is blank, or contains a line break. No real path needs one.

## Findings

### DepotDownloader `-filelist` semantics

From the public source of 3.4.0 (`Program.cs`, `ContentDownloader.cs`). I read it only; no code was copied.

- `File.ReadAllLines`; blank and whitespace-only lines are skipped. There are no comments, and lines are not
  trimmed.
- A line that starts with `regex:` (case-sensitive) is compiled with `RegexOptions.IgnoreCase` and tested
  unanchored (`Match`) against the manifest path with `\` → `/`. A pattern must therefore anchor itself.
- Any other line has `\` → `/` and goes into a `HashSet` with `StringComparer.OrdinalIgnoreCase`, tested
  against the manifest path with `\` → `/`. So **plain lines are case-insensitive and accept either separator.**
- Directories are filtered like files. Parent folders of listed files are created anyway; the real run below
  shows this.
- `-manifest-only` output is never filtered. With a filelist, the "delete files from the previous manifest"
  step also looks only at listed files. A second download into the same build folder with a different filelist
  therefore does not delete what the first one fetched (relevant to unit 75).

### Ubisoft's install grouping (`streaminginstall.ini`, support depot 377237)

I downloaded the file (40,239 B, SHA-1 `1158662a…` as listed). `[FileToChunk]` and `[MissionToChunk]` give the
game's own install stages:

| Mission | Chunks                       | Contents                                                                                                                                                                                             |
| ------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1       | 0 (+1–9 voice, 47 textures4) | exe, `datapc64.forge`, `ui_playgo`, `ondemand_playgo`, `mtx`, `mtx_playgo*`, `dmtx`, every `merged_playgo_bnk_*`, the menu world, the tutorials, every `.depgraphbin`, DLLs, hub and bootflow videos |
| 2       | 10 (+11–19, 48)              | `merged_set01_bnk_*`, `ondemand_set01`, `mtx_set01*`, **Clubhouse** (`pvp04_clubhouse_mod` + its set01 GI)                                                                                           |
| 5       | 22 (+23–31, 49)              | `merged_set02_bnk_*`, `ondemand_set02`                                                                                                                                                               |
| 11      | 37 (+38–46, 50)              | `merged_bnk_*`, `merged_events_bnk_*`, `mtx_bnk_*`, `dmtx_bnk_*`, `ondemand`, **every other map** and every other GI bank                                                                            |

`textures4` (chunks 47–50) is not in the Steam content depot; it is the HD pack. Of the voice languages, only
en-us is in depot 359551.

### Forge naming

The pattern is `datapc64[_<family>][_bnk_[<patch>_]<content>[<tier>][_<lang>]].forge`.

- Patch layers are `000000001`…`000000006` and `122675256`. The Y11S3 docs mention `117497391`, so these
  numbers change between builds and are matched as `\d{6,}`.
- Map groups are `datapc64_<pvp|tdm|onb|evn><NN>_…`.
- A map's GI banks are named after the merged bank set its lit geometry lives in: `…_mod_set01_bnk_gidata`,
  `…_set02_bnk_gidata`, or no set (the main bank).
- Geometry and textures are never inside a map group. They are in the shared `merged*` banks.

### What the app reads, and therefore what each scope selects

| Rule                                                                                                                                     | Why (code)                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| core: every non-bank forge that is not a map                                                                                             | `datapc64.forge` (`character/resolve.ts DATA_FORGE`, animation, weapon sets; also `isGameDir`'s marker, so the 349 MB exe is never needed); `ui_playgo` (`catalog DEFAULT_CATALOG_FORGES`, `fonts`); `ondemand*` (model containers, animations); `mtx`/`dmtx` (Ubisoft's play-go); `r6_menuworld_playgo` (`fx/library RESPONSE_FORGES`, `soundmap SURFACE_FORGES`) |
| core: mesh + textures ≤ tier of `*_playgo` and `dmtx` banks                                                                              | operator geometry is in `merged_playgo_bnk_mesh` (characters.md); `material/texture.ts` tolerates missing tiers                                                                                                                                                                                                                                                    |
| core: every `guitextures*` bank                                                                                                          | operator icon/portrait tiers are in `merged_playgo_bnk_guitextures0/1` (`operator/descriptor.ts`); GUI uids resolve through the global index                                                                                                                                                                                                                       |
| core: every `soundbank`/`soundmedia` bank (neutral + en-us) except cosmetics `mtx`                                                       | `SOUNDBANK_FORGE_RE` / `SOUNDMEDIA_FORGE_RE` read every one; weapon sounds are spread over `merged`, `merged_set01/02` (AK-12 in set02, sound.md) and `merged_playgo`                                                                                                                                                                                              |
| core: `videos\ui\*_hub_core_*.webm`, `streaminginstall.ini`                                                                              | `theme/index.ts` hub backgrounds (`r6asset://game/videos/…`)                                                                                                                                                                                                                                                                                                       |
| map: mesh + textures ≤ tier of `merged`, `merged_set01`, `merged_set02`, `merged_events`, `mtx_set01`, and any family a later build adds | `mesh/sweep.ts isMeshBankForge`, `world/source.ts`; which banks a map uses is only known from its `.depgraphbin` resolved against the banks' indexes, so it cannot be decided offline (see the cost below)                                                                                                                                                         |
| map: every map package forge (`pvpNN_*_mod.forge`, `pvp05_plane_v2`, `pvp11_university`, `tdm01_mtown`, `onb*`)                          | prefabs are shared between maps (map3d.md: Clubhouse wrappers come from its own forge, House's and Oregon's); `catalogueMapForges`, FX and surface scans read them all                                                                                                                                                                                             |
| map: GI banks of the map's group only                                                                                                    | `lighting/gi.ts` (`GI_BLOB_KIND`)                                                                                                                                                                                                                                                                                                                                  |
| never in core/map                                                                                                                        | `meshshape` (collision; no reader, 2.4 GB), `.depgraphbin` (no reader), exe and DLLs, other videos, other maps' GI, `r6_menuworld_playgo`/`lgm01_heroes` GI, cosmetics `mtx_bnk_*` (3.2 GB; the attachment builder skips charms whose forge is absent)                                                                                                             |
| all                                                                                                                                      | everything except directories, the install script (0x100), BattlEye, EasyAntiCheat, `Sentinel\`, `sen_client.dll`, the launchers (`RainbowSixLauncher`, `RainbowSix_BE`, `RainbowSix_EAC`, `sen_launcher`) and `Support\{Redist,FirewallHelper,Cleaner}`; `textureTier` is ignored                                                                                 |

### Sizes: live listing, depot 359551, manifest 4626296325385318099

Sizes are GB, with the file count in parentheses. Settings default to `textureTier` 2.

| Scope                                        | tier 0      | tier 1      | tier 2      | tier 3      |
| -------------------------------------------- | ----------- | ----------- | ----------- | ----------- |
| core                                         | 9.90 (90)   | 10.31 (94)  | 10.70 (98)  | 11.28 (102) |
| core, `sound: false`                         | 5.99 (39)   | 6.39 (43)   | 6.78 (47)   | 7.36 (51)   |
| map, shared part (same for every map, no GI) | 7.00        | 12.92       | 18.54       | 31.97       |
| map Clubhouse, without core                  | 7.04 (50)   | 12.96 (57)  | 18.58 (65)  | 32.01 (73)  |
| map Clubhouse, with core (default)           | 16.94 (140) | 23.27 (151) | 29.28 (163) | 43.28 (175) |
| all                                          | 52.82 (376) | 52.82       | 52.82       | 52.82       |
| whole depot (for reference)                  | 52.96 (483) |             |             |             |

Breakdown of the Clubhouse map scope at tier 2:

| Rule                 | Files | Size     |
| -------------------- | ----- | -------- |
| shared textures ≤ 2  | 24    | 16.08 GB |
| sound banks          | 51    | 3.91 GB  |
| GUI texture banks    | 16    | 3.29 GB  |
| shared mesh banks    | 9     | 1.90 GB  |
| core forges          | 12    | 1.71 GB  |
| play-go textures ≤ 2 | 13    | 1.60 GB  |
| map package forges   | 30    | 555.9 MB |
| play-go mesh         | 4     | 103.4 MB |
| hub videos           | 2     | 79.0 MB  |
| GI of pvp04          | 2     | 42.6 MB  |

Per map at tier 2, the scope without core is 18.54–18.74 GB and with core 29.24–29.44 GB. Once one map is on
disk, every further map costs only its GI banks:

| Map (key)          | Group | GI (extra per map) | Map (key)         | Group    | GI (extra per map) |
| ------------------ | ----- | ------------------ | ----------------- | -------- | ------------------ |
| house              | pvp01 | 58.4 MB            | theme_park        | pvp17    | 68.1 MB            |
| oregon             | pvp02 | 69.9 MB            | tower             | pvp19    | 162.2 MB           |
| clubhouse          | pvp04 | 42.6 MB            | villa             | pvp20    | 73.8 MB            |
| presidential_plane | pvp05 | 177.4 MB           | fortress          | pvp22    | 83.3 MB            |
| yacht              | pvp06 | 202.5 MB           | outback           | pvp23    | 69.2 MB            |
| consulate          | pvp07 | 154.4 MB           | emerald_plains    | pvp24    | 73.8 MB            |
| bank               | pvp08 | 23.8 MB            | nighthaven_labs   | pvp25    | 86.2 MB            |
| kanal              | pvp09 | 66.7 MB            | lair              | pvp26    | 73.3 MB            |
| chalet             | pvp10 | 59.7 MB            | stadium_alpha     | pvp27    | 179.6 MB           |
| bartlett           | pvp11 | 140.1 MB           | stadium_bravo     | pvp28    | 126.1 MB           |
| kafe               | pvp12 | 32.9 MB            | calypso_casino    | pvp29    | 18.3 MB            |
| border             | pvp13 | 21.5 MB            | close_quarter     | tdm01    | 9.9 MB             |
| favela             | pvp14 | 56.8 MB            | shooting_range    | onb00    | 36.0 MB            |
| skyscraper         | pvp15 | 72.9 MB            | tutorial_1 / _2   | onb01/02 | 41.7 / 46.4 MB     |
| coastline          | pvp16 | 182.3 MB           | (events) evn04/14 | evn04/14 | 2.4 / 27.9 MB      |

All 30 game-data maps that have a package resolve to their group, by worldid and by key. Hereford Base and
Stadium 2020 have no package and are not in the live build. Those, and unknown worldids, select every map's GI
(2.54 GB extra) and say so in `notes`.

**The cost of being conservative.** The main `merged` mesh and texture banks are 16.3 GB at tier 2. Every map
except Clubhouse needs them, because they are in the same install mission. Clubhouse might not: Ubisoft ships it
in mission 2 with `merged_set01`, it has no main-bank GI, and its GI banks are named only `set01`/`set02`. That
is evidence, not proof, because map3d.md saw Clubhouse wrappers in House and Oregon (mission 11) forges, which
may be byte-identical duplicates. Checking it needs Clubhouse's `.depgraphbin` decoded (Oodle) and resolved
against a forge index. Until then the main banks stay in every map scope.

### End-to-end run with the real tool

Real DepotDownloader 3.4.0, remembered login `<user>`, `-loginid 74`, stdin `/dev/null`, explicit
`-manifest 4626296325385318099`.

1. **Support depot.** The filelist `streaminginstall.ini` produced exactly that file: 40,239 B, SHA-1 matches the
   listing.
2. **Main e2e: 166,180,435 B, 11 files, about 5 s.**
   - The filelist came from `toFilelist` on a real selection: every `dmtx` and `mtx_set01` file of the
     Clubhouse map selection at tier 1, plus `videos\bootflow\y10s4_bootflow_logo.webm` from `all`.
   - Two probe lines were added by hand: `DATAPC64_MERGED_SET02_BNK_000000006_MESH.FORGE` (upper case) and
     `regex:^datapc64_mtx_playgo_bnk_textures0\.forge$`.
   - On disk: exactly those 11 files, with no extras apart from DepotDownloader's `.DepotDownloader` state folder.
     Every size and SHA-1 equals the listing. The nested `videos\bootflow\` folder was created without being
     listed.
   - The upper-case line matched, which confirms case-insensitive plain matching. `parseFilelist` and
     `filelistIncludes` predicted the same 11 files.
   - The downloaded forges begin with `scimitar\0` and version 0x22 (34).
3. **Gated test `depot.real.test.ts`.** 4 files, 1.24 MB, including the nested `Support\Benchmark\font1`; passed.
   A later rerun hit `Unable to login to Steam3: RateLimitExceeded`, because ten units share the account. The
   test now skips on that error and fails on any other.

In total I downloaded about 168 MB of real files, within the 500 MB budget. The username appears in no
committed file and in no log (logs replace it with `<user>`).

**There is no game install and no Oodle DLL on this machine,** so the downloaded forges could not be decoded or
indexed here. They were checked only by name, size, SHA-1 and header magic.

## E2E evidence

All under `%TEMP%\r6-e2e\74\`:

- `support\streaminginstall.ini`
- `e2e\filelist.txt`, `e2e\tool.log`, `e2e\report.json` (`allOk: true`, `predictedMatchesExpected: true`),
  `e2e\dl\` (the 11 files)
- `real-test\` (the gated test's filelist, log and files)
- `sizes.md` (the size tables above)

## Contract changes

- None under `packages/shared/src/contracts/**`.
- **Clarification of the stub's `DepotFile.flags`:** the stub's comment ("`40` = directory, `100` = install
  script") is the printed text. The parsed value is the hex bit value: 0x40 = 64 and 0x100 = 256. Use
  `isDepotDirectory` and `isDepotInstallScript`.
- Additive, in this unit's own files:
  - `DepotListing.totalChunks?` and `totalBytesCompressed?`;
  - `DepotSelectOptions.includeCore?`, `sound?` and `languages?`;
  - `DepotSelection.map?`;
  - `toFilelist` accepts `readonly Pick<DepotFile, 'path'>[]`.
- The stub's exports are unchanged: `parseManifestListing`, `selectDepotFiles`, `toFilelist` and the four types.

## Integration needs

- **Coordinator: `packages/forge/src/index.ts`.** This file is outside unit 74's paths and still re-exports only
  the stub's names. Unit 75 needs `diffListings`, `classifyDepotPath`, `resolveMapGroup`, `MAP_FORGE_KEYS`,
  `parseFilelist`/`filelistIncludes`, `isDepotDirectory` and `formatBytes` through `@r6/forge`. Replace the
  depot block with `export * from './depot';`. No name clashes: `formatBytes` and `DEFAULT_TEXTURE_TIER` are not
  exported elsewhere in `@r6/forge`.
- **Unit 75 (depot service):**
  1. Run `-manifest-only` for each depot.
  2. `parseManifestListing`.
  3. `selectDepotFiles(listing, { scope, worldId, textureTier: settings.assets.textureTier })`.
  4. Write `toFilelist(sel.files)`.
  5. Run with `-filelist` and `-manifest <id>`.
  6. Check that `sel.files` are on disk with the listed sizes. `diffListings(otherBuild, thisBuild).same` lists
     the files to copy or hard-link from another local build before downloading. Keep each build's listing
     next to it.

  Also:
  - `scope: 'map'` already includes core.
  - For depot 377237, `core` selects `streaminginstall.ini` only.
  - DepotDownloader does not delete earlier-downloaded files that are outside the filelist.
- **Unit 77:** a downloaded `map` build adds every map package forge. The FX and surface scans, and any cache key
  built from the forge list, see the build grow from core to map, so fold the forge list into the key, as
  `gameKey` and the character index already do.
- Coded against the stubs `packages/forge/src/depot/index.ts` (mine) and `@r6/game-data`
  `mapByWorldId`/`mapByKey`/`MAPS`.

## Dependencies needed

None.

## Known gaps

- Which shared banks a map really uses cannot be decided offline (see the cost above). Clubhouse might need only
  `merged_set01`/`set02`, which would save about 16.3 GB at tier 2.
- Core includes all sound (3.9 GB) and all GUI banks (3.3 GB, of which `merged_playgo_bnk_guitextures0/1` are
  2.8 GB). Files cannot be split, so this is the minimum for operator icons and the full sound engine. Pass
  `sound: false` to save 3.9 GB.
- `MAP_FORGE_KEYS` is the live build's table. `resolveMapGroup` works against any listing: first by the package's
  group number, then by code name for a renumbered build, else it selects every map's GI. Pre-Y10 builds may
  name things differently and were not checked; there are no older listings yet (unit 73 finds manifests).
- `diffListings` was checked on synthetic changes to the real support listing only. No second real build listing
  exists yet.
- The repo-wide `bun run lint` fails on `ownership.json` formatting. The coordinator's frozen file is that way at
  `phase5`, so this is not from this unit. `bun run format` rewrites the file; I reverted it.
