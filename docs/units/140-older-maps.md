# Unit 140: older map layouts (`older-maps`)

Some replays were recorded on a map's **older layout**: a World uid the game later replaced (the second and later
entries of `worldIds` in `packages/game-data/src/maps.ts`). The installed game (Y11S4 here) has only the current
World, so these rounds cannot show their map from the install. This unit makes sure every older World in the corpus
resolves to the right map and gets floor bands, tells the user which map and season the round needs and how to get
it, and adds an opt-in view of the round on the map's current layout.

## Older Worlds in the corpus

`bun packages/game-data/src/learn.ts --older` over `MatchReplay/` (335 rounds, 58 matches; no player names in the
output). Every older World resolves to its map (`real.test.ts`, `R6_REAL=1`, already checks every corpus World).

| World          | Map                | Season | Rounds | Feet samples | Floors                                         |
| -------------- | ------------------ | ------ | -----: | -----------: | ---------------------------------------------- |
| `42090092951`  | Coastline          | Y10S4  |      3 |       44 459 | own levels: 1F 3.00, 2F 6.48, R 9.61           |
| `1460220617`   | Kanal              | Y10S4  |      4 |       89 682 | current layout's (Δ 0.02 m)                    |
| `237873412352` | House              | Y10S4  |      3 |       45 558 | own levels: B 0.52, 1F 3.44, 2F 7.00, (R 11.5) |
| `231702797556` | Oregon             | Y10S4  |      5 |       86 446 | current layout's (Δ 0.03 m)                    |
| `2609218856`   | Presidential Plane | Y10S4  |      3 |       57 505 | own levels: B −4.99, 1F 0.52, 2F 4.01, R 7.50  |
| `362605108559` | Outback            | Y11S1  |      6 |      112 467 | current layout's (Δ 0.02 m)                    |
| `837214085`    | Clubhouse          | Y9S3   |      6 |            – | current layout's (assumed, no tracks)          |
| `126196841359` | Fortress           | Y9S3   |      5 |            – | current layout's (assumed, no tracks)          |
| `365284490964` | Emerald Plains     | Y9S3   |      5 |            – | generic (no learned current levels either)     |
| `88107330328`  | Villa              | Y9S3   |      5 |            – | current layout's (assumed, no tracks)          |

Y10S4 Clubhouse, Border, Consulate, Skyscraper, Bank and Nighthaven Labs already use their current Worlds.

## Floors

Before, learned bands applied only to the World they were measured on, and every other World got generic storeys
on the guess that an older layout has another z-origin. The measurements say otherwise: for each map with learned
current levels, the older rounds' feet-height peaks sit on the same levels (`currentDelta`, the largest distance
from a current level with ≥ 1 % of samples to the nearest older peak: Kanal 0.02 m, Oregon 0.03 m, Outback
0.02 m). Coastline's older peaks (3.00, 6.48) also match its current rounds' (2.98, 6.50, from 16 Y11S1 rounds).

So `floorsOf(row, worldId)` now picks, in order:

1. the levels learned on that World (`learned.ts` for the current one);
2. an older World's own levels (`olderLayouts.ts`), learned from its tracks when the current layout has no learned
   levels or its levels do not match (more than 0.15 m off): Coastline, House, Presidential Plane;
3. the current layout's learned levels: measured older layouts, and Y9S3 ones, whose rounds have no tracks (the
   legacy reader gives scoreboard, kill feed and outcome only), so their bands cannot be measured;
4. generic storeys with the map's floor list.

Notes on the own levels:

- **House** (`learn.ts`'s floor plot, kept in `%TEMP%`): in the side view the 0.52 m level spans the house and
  continues outside down a slope, the 3.44 m level spans the house, and the 7.00 m level only part of it. That fits
  B / 1F / 2F with a sunken yard. No peak lies a ceiling height above 2F, so the roof level is put 4.5 m above it
  (the usual fallback).
- **Presidential Plane**: −4.99 m is the tarmac (it spans the whole plot), 0.52 the cargo deck, 4.01 the main deck
  and 7.50 the upper deck over the front of the fuselage. With the table's floor list (B, 1F, 2F) the tarmac counts
  as B and the upper deck as R. The band boundaries (−0.98, 2.51, 6.00 m) are 0.3 to 0.5 m above the generic ones.

The renderer used `floorsFor(mapKey)`, the current layout's bands, for every World of a map, so per-World bands never
reached the player floors or the overhead view. `floorsFor` / `floorForZ` now take the replay's `worldId` (optional;
a World of another map is ignored), and `playback/scene.ts` (`PlayerSnapshot.floor`, `roundFloors`) and
`tactical/floors.ts` (when there are no manifest floors) pass it. For current Worlds and the older Worlds that reuse
the current bands, the same `FloorInfo[]` object comes back, so nothing changes there.

`learn.ts` now keys floor histograms by World (`floorHistKey`: `kanal` for the current World, `kanal@1460220617`
for an older one). Before, all rounds of a map went into one histogram under the World of the first round read,
so regenerating `learned.ts` over this corpus (Y10S4 rounds sort first) would have tied Kanal's and Oregon's learned
levels to their older Worlds and left their current Worlds on generic storeys. Rounds the full decode cannot read
(legacy formats, `UnsupportedReplayError`) are counted from their header instead of stopping the run.

### Forge output

The map scene builder writes `mapByWorldId(worldId).floors` into the manifest. For the current Worlds the output is
byte-identical (their floors did not change). For an older World, built only from a downloaded older build, the
manifest now gets the bands above instead of generic storeys. The builder version is not bumped: that would rebuild
every map for every user to update about six rarely built scenes. A cached older-World scene keeps its generic floors
until it is rebuilt.

## The loading screen

The map scene job of an older World fails in main's pre-check with "This replay's older layout of Coastline (world
…) is not in the game files of …" (unit 108), and the build stage turns the round degraded. When the failing World is
an older layout (`olderLayout(worldId)` in `@r6/game-data`), the panel now reads (`olderLayoutFailure`,
`features/loading/mapFailure.ts`):

- title **Older map layout**;
- "This round was played on the Y10S4 layout of Coastline. The game files on this PC only have Coastline's current
  layout." The season comes from `RoundData.build.season`, else the header version;
- a hint and actions from `RoundData.build` (unit 76's resolution, which knows the catalog in `builds.ts`):

| `build.missing`        | Hint and action                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`                | **Download Y10S4 map files**: queues `depot:download` `{ code, season, scope: 'core' }` then `{ …, scope: 'map', worldId }` (the requests of `autoDownload`).       |
| `map`                  | The same button, map only (the build's core files are there).                                                                                                       |
| `login`                | **Sign in and download Y10S4 map files**: `requestDepotLogin()` (the QR dialog) first; a cancelled sign-in leaves the panel as it was.                              |
| `manifest`             | "No download is known for Y9S3 (build 8605680): the app does not know where to get this build's game files, so Clubhouse's Y9S3 layout cannot be shown." No button. |
| `tool`                 | "Game downloads are unavailable right now (Settings › Game files)."                                                                                                 |
| `jobId` set            | "… are downloading (Settings › Game files); open the round again when they are done", and **Show downloads**.                                                       |
| no `build` / available | "Its own game files are needed to show the map it was played on."                                                                                                   |

Pressing download holds the screen (no auto-continue), from the press on, because the Steam QR sign-in can outlast
the countdown; a cancelled sign-in leaves the screen held and **Watch without map** still continues. Once queued, the
button becomes **Show downloads** (`openBuildsPanel()`). The panel does not follow the job: its progress, errors and
retry live in Settings › Game files. After a sign-in (`login`) the core files are queued too, because the resolver
could not tell whether they are there; DepotDownloader skips the files that are. The download only needs the round
reopened afterwards: unit 76 then resolves the downloaded build and unit 77 builds the map from it. `depot:download`
was added to the builds transport's channel list.

### Show current layout (opt-in)

**Show current layout (geometry may differ)** draws the round on the map's current World:

- `data/currentLayout.ts` keeps the choice per older World for the session (never persisted, never on by default).
- `loadMapScene(worldId)` still asks the round's own build first when it is here (`RoundData.build.available`, e.g.
  downloaded after the choice), so the replay's real layout wins as soon as it exists. Otherwise it ensures the
  current World from the live install and returns it with `layoutOf`. Either way the load is tracked under the
  replay's World, so the loading stages and the map system key on the same id as before.
- The map system adds `>currentWorldId` to its load key and reloads when the choice changes. A load that used the
  current World records a fallback ("older layout (world …) → current layout (world …)"), so the F3 overlay, the
  loading screen count and diagnostics reports show it.
- The other rounds of the match load the same way without asking again.

Why this is safe enough to offer: the measured older layouts share the current z-origin and floor levels, the
replay's tracks are untouched, and destruction events bind to the map's breakables by uid and else by hit position
(unit 35), so a wall the rework removed just gets no hole. What can be wrong is what the label says: walls, doors and
hatches the rework moved. It costs one map build of the current World (usually cached already) and no new image code,
so it needs no `engine.experiment` switch: nothing changes unless the user presses the button.

## Tests

- `gameData.test.ts`: older Worlds use their own levels, else the current layout's (Villa Y9S3, Kanal Y10S4,
  Coastline Y10S4), `floorsFor` / `floorForZ` with a World, `olderLayout` over every committed row,
  `floorHistKey` / `levelDelta` / `learnOlderLayouts` on synthetic histograms.
- `mapFailure.test.ts`: the panel words and download requests for `build`, `map`, `login`, `manifest`, `tool`, a
  running job and no build answer.
- `currentLayout.test.ts`: off by default, only for older layouts, the current World, change notifications.
- e2e `108-world-not-found.spec.ts`, new real-data test (`R6_REAL=1`, `R6_108_OLD_ROUND`, `R6_SHOTS_CACHE`; not a
  gate): a Y10S4 Coastline round on the Y11S4 install shows **Older map layout** with the season and the download
  button or the no-download text, then **Show current layout** loads the current Coastline.

## Results

- Gates: `bun run typecheck && bun run lint && R6_WORKER=1 bun run test` pass (335 files, 3245 tests).
- `learn.ts --older` over the corpus: the table above. Per World, the learned current levels did not change: Kanal
  B 0.51 / 1F 3.99 / 2F 7.52, Oregon B −3.41 / 1F 0.43 / 2F 4.03, Outback 1F 31.46 / 2F 35.51. Coastline's current
  World now learns 1F 2.98 / 2F 6.50 / R 10.03 from its 16 Y11S1 rounds; `learned.ts` was not regenerated here.
- e2e, real Y10S4 Coastline R01 on this PC's install: `RoundData.build` is `{ season: 'Y10S4', code: 9429324,
  missing: 'login' }`, and the build stage fails with "This replay's older layout of Coastline (world 42090092951)
  is not in the game files of …", as expected. The first run of the new test looked for the panel before the round
  was `ready`; the overlay shows degraded panels only once the round is ready, so the test now waits for
  `ready && degraded`. **The rerun with that fix had not run when this was written**: it was queued behind other
  workers on the shared GPU lock for over 90 minutes. The panel words and download requests are covered by
  `mapFailure.test.ts`; the panel itself and the current-layout load have not been checked in the app yet.
