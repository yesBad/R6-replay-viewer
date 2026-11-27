# Unit 06: Game data tables (`@r6/game-data`)

## What I built

All code is in `packages/game-data/src/`. The package is browser-safe; `learn.ts` and `learn/*` are Node-only and are not exported from `index.ts`.

| File                                        | Contents                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `operators.ts`                              | Table of 79 operators: key, in-game display name, side, squad, release season, and property-tree id (ported from r6-dissect, MIT). Learned header uids (`heroname`, `roleimage`, `roleportrait`) are merged in from `learned.ts`. Lookups: `operatorByKey`, `operatorById`, `operatorByUid` (any of the three header uids), `findOperator` (no side effects), `resolveOperator`, `operatorsBySide`, `tableSide`, `registerOperator`. |
| `maps.ts`                                   | 33 maps. Current world ids and package names were read from the installed forge trailers. Pre-rework world ids are ported from r6-dissect. Also: `forgeStem`, bomb-site names (3DHeat-Ext-R6, MIT), ranked flag, per-map floor list, `genericFloorsFor`, `floorLabel`, `MAP_FLOOR_KEYS`.                                                                                                                                             |
| `floors.ts`                                 | Floor derivation: `histPeaks`, `deriveFloorLevels`, `floorsFromLevels`, `FLOOR_LABELS`.                                                                                                                                                                                                                                                                                                                                              |
| `weapons.ts`                                | Weapon catalogue (`WEAPON_TYPES`: class and full-auto), operator `LOADOUTS`, `weaponCandidates`, and 55 kill-feed hash → name rows tagged `derived` or `likely`. Also `weaponByHash` (decimal or `0x` hex), `weaponType`, `normalizeWeaponHash`.                                                                                                                                                                                     |
| `misc.ts`                                   | `floorsFor`, `floorsForWorld`, `floorForZ`. Game modes (Bomb, Secure Area, Hostage, QM Bomb), match types (1/2/3/4/8/9), `PLAYLIST_CATEGORIES`. `TEAM_COLORS` (the game's 9 options), 6 `TEAM_COLOR_PRESETS`, `teamColorPreset`. Re-exports the weapon API.                                                                                                                                                                          |
| `svg.ts`                                    | Original placeholder glyphs: `operatorGlyphSvg` (square badge with initials, side marker and a per-operator hue bar) and `mapGlyphSvg` (16:9 blueprint seeded by the map key, with the name). Plus `svgDataUrl`, `initials`, `hashKey`.                                                                                                                                                                                              |
| `learned.ts`                                | **Generated** by `bun packages/game-data/src/learn.ts --write`. Holds operator uids, sides and ids, floor levels per map, and kill counts per weapon hash. It contains no player names.                                                                                                                                                                                                                                              |
| `learn.ts`, `learn/scan.ts`, `learn/png.ts` | The learning CLI, the replay scanner, and a minimal PNG writer for the debug plots.                                                                                                                                                                                                                                                                                                                                                  |

All existing exports are kept with the same signatures (`genericFloors`, `MAPS`, `mapByWorldId`, `mapByKey`, `mapName`, `OPERATORS`, `operatorKeyFromName`, `resolveOperator`, `floorsFor`, `floorForZ`, `GAME_MODES`, `MATCH_TYPES`, `gameModeName`, `matchTypeName`, `WeaponInfo`, `WEAPONS`, `weaponByHash`, `TeamColorPreset`, `TEAM_COLOR_PRESETS`, `DEFAULT_TEAM_COLORS`). `OperatorInfo` and `WeaponInfo` only gained optional fields.

### Behaviour changes callers should know about

- `resolveOperator` looks an operator up by property-tree id, then by any header uid, then by key, then by a key derived from `rolename`. So a localised or unexpected rolename still resolves through `heroname`. It now also fills in `heroName`, `roleImageUid` and `rolePortraitUid` from the table. For example, an operator-swap ref that only has an `id` gets the uids needed for its icon and 3D model.
- Learning from rolename still works. An unknown operator is registered at runtime, so uid-only refs resolve to the same key later. Its side stays `undefined` and is never guessed.
- `operatorKeyFromName` now folds Ø, Æ, Œ and ß: `NØKK` → `nokk`. It used to give `n_kk`.
- `weaponByHash` accepts a decimal U64, the contract format (`KillEvent.weaponHash`), or `0x` hex.
- Learned floor bands apply only to the map version (world id) they were measured on. A legacy world id resolves to the same map key with generic floors.

## Learning script

```
bun packages/game-data/src/learn.ts [--headers] [--write] [--weapons] [--plot <dir>] [--json <file>] [--clouds]
```

It reads `R6_REPLAY_DIR` only (read-only) and takes about 36 s for all 171 rounds.

- **Header KV:** all 171 rounds of the 30 matches are version `Y11S3_Alpha04`.
  - 78 distinct operators were seen. Each `rolename` maps to exactly one `(heroname, roleimage, roleportrait)` triple, with no conflicts.
  - Sides were inferred per round by team majority. All 78 agree with the hand table, and no round was undecided. Rauora is an attacker.
- **Operator ids:** taken from the property-tree round-start snapshot (`22 A9 26 0B E4 08`).
  - 74 table ids were confirmed. That includes Solid Snake 444310693746 and Noor 456757346397 from the research doc.
  - All 52 swap-free rounds verified fully, with 0 mismatches. The r6-dissect ids are still valid in Y11S3.
- **Maps:** 12 local world ids, all resolved: clubhouse, outback, villa, lair, border, kafe, calypso_casino, kanal, chalet, oregon, nighthaven_labs and fortress.
  - Every world id and package name in the table matches the installed forge trailers for all 30 map forges, including the shooting range, tutorials and TDM.
- **Modes:** only Bomb (327933806) and Ranked (matchtype 2) occur locally. Playlist category 245225348570 is seen with ranked matches.
- **Kill feed:** 1,189 de-duplicated kills and 98 weapon hashes; 55 hashes are named, covering 988 kills.
  - Y11S3 kill-feed hashes are their own id space (R4-C = `0x516BCCF4`, P90 = `0x516BCE2C`). They do **not** match the item ids in replay-tool's `names.go`, so I did not use that list.
  - Names were derived by intersecting the loadouts of the operators who killed with each hash.
  - `derived` means two or more operators share exactly one weapon after removing the other derived names. 26 hashes are `derived`, for example AK-12, G36C, 417, MP5, MPX and TCSG12.
  - `likely` means a single operator, picked by loadout and by which hash block the weapon falls in. 29 hashes are `likely`, 4 of them gadgets (EDD, gas grenade, nitro cell, impact grenade).
  - The other 43 hashes stay unnamed rather than guessed.
  - A test re-checks every named hash against the recorded killers.

## Floors

Floor levels are the strongest peaks of the pawn feet-height histogram, at least 2.4 m apart. They are named bottom-up from each map's real floor list. The roof is the strongest peak at least 2.8 m above the top floor. Each band starts 1.5 m below its level, or at the midpoint between levels if that is higher. Parked or dead pawns (z ≈ −100) are ignored.

| Map             | Levels (m), with share of samples                   |
| --------------- | --------------------------------------------------- |
| villa           | B 6.04 · 1F 10.22 · 2F **14.50** (60.8 %) · R 19.88 |
| clubhouse       | B −4.47 · 1F 0.47 · 2F 4.50 · R 7.99                |
| border          | 1F −0.02 · 2F 4.01 · R 9.47                         |
| oregon          | B −3.41 · 1F 0.45 · 2F 4.03 · 3F 7.48 · R 11.98     |
| chalet          | B −3.48 · 1F −0.01 · 2F 4.49 · R 7.58               |
| kafe            | 1F −0.16 · 2F 4.51 · 3F 9.01 · R 12.52              |
| kanal           | B 0.51 · 1F 3.99 · 2F 7.52 · 3F 10.93               |
| lair            | B 27.02 · 1F 31.02 · 2F 35.01 · R 39.96             |
| nighthaven_labs | B 28.01 · 1F 32.50 · 2F 36.51 · R 41.49             |
| calypso_casino  | B 27.02 · 1F 31.01 · 2F 35.50 · R 39.99             |
| outback         | 1F 31.46 · 2F 35.51 · R 39.95                       |
| fortress        | 1F 22.51 · 2F 27.00 · R 30.52                       |

- `floorForZ('villa', 14.6)` returns `2F`.
- Levels derived from the corpus `.fixtures/clouds` histograms match the committed ones within 0.35 m. This is a test.
- 3DHeat's site heights put Lair's and Nighthaven's basement one storey higher. The side-view plots contradict that: the 27 m and 28 m levels exist only inside the building footprint, so my labels stand.
- Maps not in the local replays get generic 3.6 m storeys with their real floor list. For example, House is B, 1F, 2F and Favela is 1F, 2F, 3F.

## E2E evidence (`%TEMP%\r6-e2e\06\`)

- `villa.png`, `clubhouse.png`, `border.png`, `oregon.png`, `chalet.png` and `kafe.png` are from `cli plot-tracks` (R01 of each corpus match). Each shows 10 pawns, 9 on Kafe, with plausible routes.
- `floors-<map>.png` (12 maps) comes from `learn.ts --plot`. The left half is top-down and the right half is a side view (x against z). Points are coloured by derived band: B purple, 1F blue, 2F orange, 3F yellow, R green. Dashed lines are band edges.
- I read these plots for villa, clubhouse, oregon, lair and kanal. Each floor level is a flat horizontal line in the side view, and stairs are diagonals that cross band edges. Basements are inside the building footprint only. Outdoor ground sits at different heights per map (Villa's south spawn is at 2F height and Lair's west spawn is at 2F height), and that outdoor ground takes the colour of the band at its height.
- Tests:
  - `R6_REAL=1 bunx vitest run --project game-data` passes. `real.test.ts` checks every operator and map of all 171 rounds resolves through `resolveOperator` and `mapByWorldId`. It also checks that each header uid alone resolves to the same operator, and that each team is all-attack or all-defence.
  - 20 unit tests also pass, in `gameData.test.ts`.

## Contract changes

None. `packages/shared` is untouched.

## Integration needs

- **Kill-feed decoder (`decodeMatchEvents`):**
  - Put the u64 at property `0x65DD6CF8` into `KillEvent.weaponHash` as a decimal string.
  - Fill `weaponName` with `weaponByHash(h)?.name`.
  - A hash of 0 means no weapon.
  - Kill-feed rows repeat in later records; de-duplicate them by killer and victim.
- **Operator swaps:** call `resolveOperator({ id })`. It returns the key, name, side and all three uids, so icons and 3D models switch too.
- **Sound units:**
  - The chain is `weaponByHash(hash)?.name` → `.toLowerCase()` → `weaponNameToKey`.
  - Use `weaponType(name).auto` to recognise automatic weapons.
  - For unnamed hashes, fall back to a sound for the weapon class or the operator: use `loadoutOf(operatorKey)`, which lists primaries then secondaries.
- **Tactical and floor UI:**
  - Use `floorsForWorld(header.worldId)`, or `floorForZ(mapKey, z, prev)` for hysteresis.
  - Labels come from `FloorInfo.label` or `floorLabel(key)`.
- **Library and HUD:** until the game art is extracted (unit 07), use `operatorGlyphSvg(ref, { color: teamColor, dim: dead })` and `mapGlyphSvg(worldIdOrKey)` with `svgDataUrl`.
- **Settings:** `TEAM_COLORS` (the in-game colour options) and `TEAM_COLOR_PRESETS`.
- **Forge and map units:** `MapInfo.package` and `forgeStem` give the map forge file for a world id. Both were verified against the installed trailers.

## Dependencies needed

None. `@zerobertoo/r6operators` (already declared) was used only as the MIT source for squads and seasons, copied into the table; it is not imported at runtime.

## Known gaps

- 43 kill-feed hashes are unnamed. Some are gadgets, and some are weapons of operators whose current loadout I don't know with confidence: Solid Snake, Noor, Rauora and the recruits. `likely` names are best guesses.
- Floors are z-bands only. On maps built into a slope, outdoor ground takes the label of the floor at the same height, for example Villa's south spawn shows as 2F.
- Kanal's 3F (0.3 % of samples) and every roof without a clear peak use the fallback level.
- `bun run lint` exits 1 because of a formatter error in `docs/units/BRIEF.md`. That file is coordinator-owned and the error was already in the base commit. `packages/game-data` is lint-clean.
- Licences and attribution:
  - r6-dissect (MIT): operator ids, old world ids, modes and match types.
  - 3DHeat-Ext-R6 (MIT): bomb-site names.
  - @zerobertoo/r6operators (MIT): squads and seasons.
  - Attribution headers are in `operators.ts`, `maps.ts` and `misc.ts`. No GPL or unlicensed code or data was copied.
