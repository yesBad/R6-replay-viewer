# Unit 115: follow switches, seeks, drags and HUD re-renders

Branch `batch/115-follow-seek-ui` (from `master` d66d35b). Goal: no long frames when the followed player changes,
on a seek and during a timeline drag, on the way to 60 fps without freezes on the dev VM (Quadro P2200 shared by
13 workers, 2.2 GHz vCPU, display at about 55 Hz).

## Where the time went (before)

Spec 46 `real round: hitches`, Chalet `Match-2026-11-25_20-06-26-22976` R04, master d66d35b, flows `seek`, `drag`,
`follow` with the sampled CPU profile (`R6_46_HPROF=1`). Engine trace sections summed over each flow (seconds):

| Flow   | Frames | `scene` | `minimap` | `chars` | `chars:vm` | React (profile) |
| ------ | -----: | ------: | --------: | ------: | ---------: | --------------: |
| seek   |    343 |    28.9 |       7.5 |     2.9 |        0.3 |          0.06 s |
| drag   |     84 |    38.1 |      14.5 |     2.5 |        0.3 |          0.07 s |
| follow |    570 |    27.6 |      10.7 |     3.2 |        0.3 |          0.11 s |

- **The minimap is the follow switch's cost.** In the follow flow's long frames (over 150 ms) the `minimap`
  section is 89–152 ms of a 160–300 ms frame. That is the tile cache (`tactical/minimapTiles.ts`) drawing tiles:
  each tile is a top-down render of the whole map, 60–150 ms of main-thread time on this VM. A follow switch
  re-drew tiles three ways: a player on another floor changed the cache key, which dropped every tile; the
  lighting snap of the cut moved the adaptation, which made every kept tile stale (quarter-stop epochs); and
  `MAX_NEW_PER_FRAME` = 2 drew two new tiles in one refresh.
- **Stale tiles are drawn all the time while playing.** Spec 46 now counts tile renders per flow: 114–143 in the
  ~30 s follow flow, 55 in the seek flow, 23 in a 4 s drag, 75 in 30 s of plain play, almost all re-draws of
  stale tiles (2–26 new ones). At one stale tile per `STALE_REFRESH_MS` (200 ms) that is up to 5 whole-map
  renders a second.
- **The viewmodel** (`chars:vm`) costs 11 ms in the worst follow-switch frame: the arms rig and the weapons are
  rebuilt with cloned materials on every switch. Small next to the tiles.
- **React** (HUD, scoreboard, minimap, control bar): 60–110 ms over a whole flow, 0.2–0.4 % of the main thread.
  Not a cause of long frames.
- **The follow flow's median of 36 ms is steady cost, not the switch.** More than half of the flow's frames are over
  18 ms with no switch in them; the fpv / follow3p views cost 15–23 ms CPU and 18–22 ms GPU per frame on master
  (`real round: per-pass`), just over one display interval, so most frames take two. Switches add the long frames
  on top. That steady cost belongs to the draw-submission, culler, lighting and character units (116–121).
- **Seek's long frames** (up to 0.5–1.2 s) are `scene` time with texture and buffer uploads and the destruction
  variant programs after the jump (units 110, 112–114); the minimap adds 56–91 ms to them. Characters' `seeked`
  path is one re-drive of every player (`snap`, needed for an exact pose) and the audio discontinuity is
  under 5 ms: both left as they are.

## What changed

### Minimap tiles (`tactical/minimapTiles.ts`, `tactical/index.ts`, `destruction/regions.ts`)

- **Tiles per floor layer** (`tilePace`). The tile frame's identity is split into the `key` (map, round, mirror:
  a change still drops every tile) and the `layer` (floor, clip height, tile resolution). Each layer keeps its
  tiles under one LRU of `MAX_TILES` (64), so a follow switch to a player on another floor and back finds the
  tiles it drew. When a layer comes back while the map changed (destruction, a seek), its stale tiles in view are
  re-drawn at the new-tile pace (once each), as the dropped layer was before.
- **One new tile per refresh** (`tilePace`, `tileTuning.maxNew` = 1, was 2): a switch spreads its tiles over more,
  shorter frames.
- **Destruction per tile** (`tileRegions`). Every frame that wrote a destruction state change bumped
  `destructionEpoch`, which made every cached tile stale. Now, while playing, a change that is only small holes
  (bullets, pellets: the latest hole's radius under `BLAST_MIN`, 0.1 m) in objects that still stand logs the x / y
  box of those objects (`DestructionRuntime.written`: the subjects the last `update` wrote, widened by
  `REGION_MARGIN_M` = 4 m), and the tactical system adds a per-tile count to the tile epoch of every tile the box
  touches (`RegionTiles`). A break, a removed surface, a blast hole or a barricade change moves pieces and sun
  shadows further, so it bumps the global epoch as before, as do seeks, drags, round binds and an overflowing log
  (`MAX_REGIONS`).
- **Adaptation rescale** (`tileRescale`, **off**). A tile keeps the adaptation it was lit at, and its quad
  multiplies it by `current / drawn` (uniform `uScale`, clamped to the rescale range), so it is drawn again only
  when the adaptation moved more than `RESCALE_STOPS` (2) instead of at every quarter stop. The lit scene does
  scale with the adaptation (the rig folds it into the sun, the GI, the environment, the lamps and the overhead
  floor), but the half-float tile saturates (an exterior drawn at an interior adaptation is clipped white) and
  display-referred surfaces do not scale, so a rescaled tile is visibly different from a re-drawn one (spec 82
  below). Off by default for look parity; a lever for low-end machines.

### Viewmodel (`characters/viewmodel.ts`, `characters/character.ts`)

- **Kept rigs and weapons** (`vmCache`). The viewmodel keeps up to `VM_RIG_CACHE` (12) arms rigs and each of its
  three holders (weapon, left-hand item, shield) up to `VM_WEAPON_CACHE` (32) weapon builds, least recently used
  dropped. A switch back reattaches them: no material clones, no new meshes or skeletons, and the materials keep
  their programs and lit hooks. `WeaponHolder` takes a `keep` count (0 for the third-person holders: unchanged).
  A kept build is reused by its key (the key names the weapon model and its attachments), the kept weapons are dropped with each round (the
  replay weapons are composed per round) and the rigs when the loaded characters are released (another build).

### UI snapshot (`hud/HudLayer.tsx`, `scoreboard/Scoreboard.tsx`, `tactical/Minimap.tsx`)

The HUD, the scoreboard and the minimap's dot fallback take the control bar's memoised snapshot (`uiSceneAt`,
unit 100) instead of calling `getSceneAt` each: one scene sample per published time for the whole UI. Their
re-render pattern is otherwise unchanged (React is not a measurable cost, above).

### Measurement (`e2e/46-frame-cost.spec.ts`, `e2e/82-minimap-tiles.spec.ts`)

- Spec 46's hitch flows report `tileRenders`, `tileStats.fresh` (missing tiles drawn), `tileStats.why` (stale
  tiles by cause: `global` epoch, the tile's own part, the adaptation; and how often each part of the global epoch
  moved: `destruction`, `content`, `gate`, `experiment`, `adapt`) and `destructionChanges`. The `tactical` test
  hook carries the same counters.
- Spec 82 adds a rescale check: tiles drawn in first person, then the free camera high over the map (another
  adaptation) with the rescale on, against the same minimap after every tile is drawn again at that adaptation.

## Measurements

Spec 46 `real round: hitches` (same round), flows `play` (30 s), `seek`, `drag`, `follow`, A/B with
`R6_46_HEXP` in the order new / old / old / new under the GPU lock (13 workers share the GPU, so the absolute
numbers swing between sessions; compare within a table only). Frame gaps in ms; "tiles" is the number of tile
renders in the flow.

**ab2: all four switches on (`tileRescale` 2 stops) against all off.**

| Flow   | Measure       | new       | old       |
| ------ | ------------- | --------- | --------- |
| play   | frames > 50   | 72, 64    | 83, 98    |
| play   | frames > 100  | 12, 8     | 12, 22    |
| play   | tiles         | 42, 41    | 79, 79    |
| drag   | frames > 100  | 14, 14    | 17, 18    |
| drag   | max           | 253, 181  | 271, 258  |
| follow | max           | 165, 164  | 245, 219  |
| follow | frames > 100  | 17, 18    | 55, 33    |
| follow | p90           | 72, 73    | 108, 73   |
| follow | tiles (fresh) | 109 (26)  | 141 (73)  |
| seek   | all           | no change | no change |

The `minimap` section total fell by about 42 % in play, 37 % in drag and 43 % in follow. Most of that was the
rescale (61 fewer adaptation re-draws per follow flow).

**ab3: the shipped defaults (`tileRescale` off) against all off.**

| Flow   | Measure       | new                      | old                      |
| ------ | ------------- | ------------------------ | ------------------------ |
| play   | p50 / p90     | 18.5 / 37.6, 18.2 / 36.7 | 18.5 / 37.1, 18.1 / 36.6 |
| play   | frames > 100  | 21, 13                   | 12, 12                   |
| play   | tiles         | 78, 81                   | 80, 82                   |
| seek   | max           | 652, 629                 | 702, 636                 |
| drag   | max           | 354, 199                 | 271, 255                 |
| follow | max           | 187, 217                 | 219, 181                 |
| follow | frames > 100  | 30, 30                   | 49, 27                   |
| follow | p90           | 91, 90                   | 91, 74                   |
| follow | tiles (fresh) | 142 (26), 140 (26)       | 141 (72), 143 (74)       |

- With the rescale off, the layers turn 46–48 new tiles per follow flow into re-draws of kept ones (fresh 26
  against 72–74), but the total stays at about 140: the adaptation epoch moved 44–48 times in the flow and every
  move makes the kept tiles stale. In this session a tile cost 17–46 ms (89–152 ms in the baseline session), and
  the follow flow's long frames were mostly outside the engine tick (GPU / compositor wait: a 187 ms gap with a
  51 ms tick). The difference between new and old is within the run-to-run spread. The 150 ms target for follow
  is not met in either.
- `tileRegions` rarely applies on this round: the destruction epoch moved 19 times in play with it on and 21–22
  times with it off. Most changes here include a break, a removed surface or a barricade, which stay global.
- `vmCache`: `chars:vm` under 1 ms in total per flow in both (it was the 11 ms worst frame in the baseline).

**Look checks.** Spec 82 on the real round:

- Regions: tiles kept through 15 s of play against a forced re-draw: mean difference 0.86, no pixel over the
  threshold. The same check on the mock passes with 0 / 0.0096.
- Rescale: at 8 stops, an overhead adaptation 7 stops from the first-person one gave a mean difference of 13.4
  and 14.5 % of pixels over the threshold. That is why `tileRescale` is off. At the 2-stop default the tiles
  are re-drawn (difference 0.05).

Mock e2e: specs 25, 46 (stress), 82, 100 and 101 pass. Unit tests pass (2865), and typecheck and lint are clean.

## Switches

`engine.experiment({ … })` (`engine/followSwitches.ts`); `{ reset: true }` restores the defaults.

| Switch        | Default | Other state                                                                                 |
| ------------- | ------- | ------------------------------------------------------------------------------------------- |
| `tilePace`    | on      | Off: a new floor layer drops every tile; two new tiles per refresh.                         |
| `tileRegions` | on      | Off: any destruction change makes every tile stale.                                         |
| `vmCache`     | on      | Off: the viewmodel rebuilds the arms and the weapons (cloned materials) on every change.    |
| `tileRescale` | off     | On (or a number of stops): tiles rescaled to the adaptation, drawn again only past 2 stops. |

## Tests

- `tactical/minimapTiles.test.ts`: one new tile per refresh (two with the switch off); layers kept across a floor
  switch and back, dropped with a new key, dropped per floor without `layers`; the catch-up pace on a returning
  layer, bounded to the tiles in view; the rescale (scale = ratio, drawn again past `RESCALE_STOPS`, scale 1
  without it) and `tileStale`; no adaptation staleness during a drag.
- `destruction/regions.test.ts`: boxes of small holes in standing objects; a break, a removed surface, a blast
  hole, a fresh object and a barricade go global; overflow; per-tile counts.
- `characters/viewmodelCache.test.ts`: a switch back reattaches the kept weapon build (nothing disposed), another
  source object with the same key reuses it, the LRU limit runs the decoration undo and disposes, `keep` 0 is the old behaviour,
  `'none'` and back; arms rigs reused, rebuilt with the switch off, at most `VM_RIG_CACHE` kept.

## Known gaps

- **Targets not met.** Follow and seek still have frames over 150 ms, and play's p90 is about 37 ms on this VM
  (target 20). The follow frames are the steady view cost plus one tile or a GPU wait. The seek frames are uploads.
- **Adaptation re-draws remain.** With `tileRescale` off, a quarter-stop move of the main view's adaptation still
  makes the kept tiles stale: about 60 of the follow flow's tile renders are adaptation re-draws (one per
  `STALE_REFRESH_MS`). Rescaling is not exact (half-float saturation, display-referred surfaces); a minimap lit at
  its own fixed exposure would remove the cause, but it changes the look (left for a later unit).
- **Effects of destruction outside the 4 m margin** (unit 149, `tileBounds`: now the change's real reach) (a long shadow, a piece thrown further) stay in the
  neighbouring tiles until the next global epoch (a seek, a drag, the program gate, the map streaming).
- **A tile is still a whole-map render.** One new tile is 60–150 ms on this VM, so the first view of a part of
  the map still costs one long frame per tile. Pre-drawing tiles around other players was not done: every
  pre-drawn tile would cost the same long frame during play.
- **Seek frames** are dominated by uploads and programs outside this unit (units 110, 112–114).
