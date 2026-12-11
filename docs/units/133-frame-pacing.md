# Unit 133: free-camera frame pacing on the Low preset

Branch `fix/133-frame-pacing`. Feedback: on the lowest settings the free camera runs at about 35 fps, and worse, it
is uneven (stutter); dragging the timeline feels fine. The goal: find what makes free-camera frames uneven while a
round plays, remove the biggest sources first, then lift the frame rate.

| Switch        | Default      | What                                                                                                                                                                                                                       |
| ------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tileSettle`  | on (1500 ms) | While the main view's adaptation moves, minimap tiles keep the adaptation they were lit at and their quads rescale it (at most 3 stops). They are drawn again once it has held its quarter stop for 1.5 s, one per 500 ms. |
| `clipUseAuto` | on           | Minimap tiles finish the clipped programs (`ClipUse`) only when the overhead view cuts with the clipping plane (`overheadNearCut` off). With the near-plane cut (the default) no view draws the clipped programs.          |

Both are `engine.experiment` switches (`engine/pacingFlags.ts`); `{ reset: true }` restores them, and under e2e
`R6_EXPERIMENT='{"clipUseAuto":false,"tileSettle":false}'` sets them at launch. `tileSettle` also takes the settle
time in ms (0 = off, the old behaviour). `tileRescale` (unit 115) still wins when it is on.

## Measuring

Spec 46 has a new `freecam` hitch flow (`R6_46_FLOWS=freecam`). It seeks to `R6_46_FREECAM_T` (30 s), follows
player 0, switches to the free camera, plays, and after 2.5 s flies a 27 s tour the way a user does: real key
presses (W / A / S / D, Shift, X / Z) and a left-button mouse drag on the 3D view every 16 ms, through and around
the building. `R6_46_FREECAM_X` stretches the tour; `R6_46_LONG_MS` (28 ms) is the long-frame threshold of
`engine.trace`.

Every hitch flow now also reports:

- **pacing**: gap p99, the share of gaps over 1.5× the median, the gaps' standard deviation, the gaps in whole
  display intervals (`vsyncs`: 1 = on time, 2 = one missed vsync, …) and the ten longest gaps;
- **tileCost**: the flow's minimap tile renders, their mean CPU ms and draws, and the last one's draws by subtree
  (the tactical hook's `minimapTiles.cost`);
- the performance overlay's numbers (`perf`).

Runs: real Chalet R04 (`Match-2026-11-25_20-06-26-22976`) and Clubhouse R02 (`Match-2026-11-22_17-54-36-21624`),
`R6_46_SETTINGS='{"render":{"quality":"low"}}'`, each under the GPU lock. The display runs at about 55 Hz
(18.2 ms).

## Low in the free camera

Low does what it should in the free camera: render scale 1, no MSAA, SSAO or bloom, edge AA, capsule characters.
On this machine the free camera at Low costs about 5 ms of CPU per frame (tick p50) and 2–4.5 ms of GPU (the
performance overlay), so it runs at the display's 55 Hz. The frame rate is not where the stutter comes from: it is
a few dozen long frames on top of that (below), and the preset does not change them: a minimap tile is a
fixed-size target without MSAA that draws the whole static map at every preset.

## Cause

Base, Chalet R04, freecam at Low (`fc-base1`): gap p50 / p90 / p99 / max 18 / 18.6 / 55 / 127 ms, 3.5 % of gaps
over 1.5× the median, sd 7.3 ms, 30 gaps over 50 ms; display intervals `{1: 1384, 2: 20, 3: 22, 4: 3, 5: 4, 7: 1}`.
GC is negligible (43 ms over 28 s in the CPU profile), and so are cull and LOD changes, shadows, the adaptive
quality and audio. **Every long frame was a minimap tile render**: a minimap section of 30–77 ms inside the tick
(tick 50–94 ms), and then a 54–97 ms gap outside the tick while the GPU caught up. Over 27 s the minimap drew
92 tiles. 12 more long frames came from the next-round destruction variants (unit 101's `nextRoundWarm`, 7–53 ms
each), a few from destruction itself.

Two things made the tiles both frequent and expensive:

1. **The adaptation drew them again.** A tile is the whole static map drawn top-down and lit at the main view's
   adaptation. That adaptation is part of the tile epoch in quarter stops (unit 115's `tileRescale`, which would
   rescale instead, is off because it is visibly different where a tile saturates). A free camera flying in and out
   of a building moves the adaptation all the time, so every quarter stop made every visible tile stale, and they
   were drawn again one per 200 ms: 33 of the 92 renders were adaptation epochs, and 79 were global (epoch) stale
   tiles.
2. **Every tile render was clipped.** After the main view, `ClipUse` (`EngineClipWarm.ts`) asks the next other
   view's render to use the floor's clipping plane, so that the clipped programs the overhead needs are finished.
   The minimap tile render was that other view. A clipped render skips the aux cull and draws every map instance
   (about 1,000–1,100 draws instead of about 370), and moves every map material to its clipped program; the main
   view's next render moves them back (about 1,000 program-key re-derivations per tile, reason `clip`). The CPU
   profile of the tile renders is three's `getParameters`, `setProgram`, `getProgram` and uniform uploads. Since
   unit 46 the overhead cuts with the near plane (`overheadNearCut`, on), so no view draws the clipped programs:
   the work had no use.

## What changed

- **`tileSettle`** (`tactical/minimapTiles.ts`, `tactical/index.ts`). The tiles keep the adaptation they were drawn
  at and their quad's `uScale` rescales it to the current one. This is exact for the lit scene, since the lighting
  rig folds the adaptation into every light, as long as the tile does not saturate. `AdaptSettle` marks the frame
  `settled` once the adaptation has held its quarter stop for 1.5 s. Only then does a tile lit at another quarter
  stop go stale (`tileStaleWhy` → `adapt`), and such tiles are drawn one per `SETTLED_REFRESH_MS` (500 ms). A tile
  whose content is stale (destruction, gate, experiment) still goes first, at the old 200 ms pace. A tile more
  than `SETTLE_RESCALE_STOPS` (3) off is drawn again at once, settled or not. A settled minimap is the same image
  as before: every tile is drawn at the same quarter stop as before.
- **`clipUseAuto`** (`engine/pacingFlags.ts`, `Engine.ts`, `tactical/minimapRender.ts`). `ClipUse` and the
  minimap's clipped render (`renderClipped`) run only while `overheadNearCut` is off. With it on (the default), a
  tile render keeps the aux cull and the materials' main programs. The overhead and tile cameras look straight down, so the near-plane cut
  applies; where it does not (`nearPlaneCut` returns null, e.g. the cut beyond the camera's far plane), the view
  falls back to the clipping plane, and its clipped programs then compile behind the program gate (objects held
  back for a few frames, no stall) instead of having been compiled by a tile render.
- **Spec 46**: the `freecam` flow, the pacing numbers, the tile cost (above).

## Results

Drift-balanced A/B (old, new, new, old) under the GPU lock, freecam at Low. "off" = the switch(es) off through
`R6_46_HEXP`. Gaps in ms; "> 1.5×" is the share of gaps over 1.5× the median; "tiles" is the number of tile renders
in the flow (mean CPU ms of one).

### `tileSettle` alone (`clipUseAuto` not yet in the build)

| Run         | frames | gap p50 | p90  | p99  | > 1.5× | sd   | > 50 ms | longest       | tick p50 / p99 | tiles     |
| ----------- | ------ | ------- | ---- | ---- | ------ | ---- | ------- | ------------- | -------------- | --------- |
| Chalet off  | 1470   | 18      | 18.6 | 54.1 | 2.3 %  | 5.5  | 23      | 108, 91, 57   | 5.7 / 54       | 92        |
| Chalet on   | 1484   | 18      | 18.6 | 53.8 | 1.5 %  | 4.9  | 15      | 110, 90, 73   | 5.4 / 43.1     | 52        |
| Chalet on2  | 1477   | 18      | 18.6 | 37.4 | 1.6 %  | 4.8  | 14      | 109, 90, 73   | 5.2 / 40.9     | 54        |
| Chalet off2 | 1462   | 18      | 18.6 | 54.6 | 2.7 %  | 5.8  | 21      | 109, 94, 90   | 4.9 / 57.6     | 93        |
| Club off    | 1376   | 18.1    | 19   | 90.4 | 7.1 %  | 10.8 | 34      | 145, 110, 109 | 8.7 / 91.7     | 72        |
| Club on     | 1411   | 18.1    | 19   | 72.1 | 5.4 %  | 8.7  | 26      | 113, 109, 109 | 9.2 / 67.7     | 66 (27.6) |
| Club on2    | 1425   | 18      | 18.6 | 72.1 | 4.4 %  | 8.1  | 25      | 110, 108, 92  | 7.3 / 72.5     | 66 (26.3) |
| Club off2   | 1384   | 18      | 18.7 | 90   | 6.3 %  | 9.9  | 32      | 110, 109, 109 | 7.6 / 87.6     | 72 (30.8) |

Chalet draws 40 % fewer tiles (92–93 → 52–54) and has a third fewer gaps over 50 ms. On Clubhouse the tour
crosses 27 destruction epochs (a wall breached while the tour runs), which keep most of the tile renders.

### Both switches (the defaults)

"off" = `{"clipUseAuto":false,"tileSettle":false}` (master's behaviour). "tiles" adds the mean draws of one.

| Run         | frames | gap p50 | p90  | p99  | > 1.5× | sd  | > 50 ms | longest     | tick p50 / p99 | tiles              |
| ----------- | ------ | ------- | ---- | ---- | ------ | --- | ------- | ----------- | -------------- | ------------------ |
| Chalet off  | 1470   | 18      | 18.6 | 53.8 | 2.5 %  | 5.2 | 15      | 110, 91, 73 | 4.6 / 50.5     | 93 (19.2 ms, 757)  |
| Chalet on   | 1516   | 18      | 18.5 | 19   | 0.3 %  | 2.5 | 1       | 109, 38, 37 | 4.7 / 22.9     | 54 (10.1 ms, 490)  |
| Chalet on2  | 1510   | 18      | 18.5 | 19   | 0.1 %  | 2.4 | 1       | 108, 36, 20 | 4.8 / 21.7     | 52 (9.1 ms, 484)   |
| Chalet off2 | 1480   | 18      | 18.5 | 38.4 | 2.3 %  | 5.6 | 14      | 163, 76, 57 | 4.8 / 50.7     | 94 (18.9 ms, 779)  |
| Club off    | 1428   | 18      | 18.6 | 72.5 | 4.1 %  | 8   | 26      | 94, 93, 93  | 6.8 / 74.1     | 70 (28.4 ms, 1159) |
| Club on     | 1502   | 18      | 18.6 | 36.1 | 2.5 %  | 3   | 2       | 55, 54, 37  | 6.7 / 29.4     | 66 (13 ms, 699)    |
| Club on2    | 1491   | 18      | 18.6 | 36.5 | 2.8 %  | 3.5 | 3       | 72, 55, 54  | 6.3 / 29.7     | 65 (13.3 ms, 710)  |
| Club off2   | 1413   | 18      | 18.6 | 72.9 | 4.8 %  | 8.7 | 30      | 109, 91, 91 | 6.9 / 75.7     | 70 (28.1 ms, 1145) |

Display intervals (1 = on time):

| Run | Chalet                                  | Clubhouse                         |
| --- | --------------------------------------- | --------------------------------- |
| off | 1: 1432, 2: 22, 3: 12, 4: 1, 5: 1, 6: 1 | 1: 1368, 2: 33, 3: 5, 4: 16, 5: 5 |
| on2 | 1: 1507, 2: 1, 6: 1                     | 1: 1449, 2: 38, 3: 2, 4: 1        |

- **Chalet is even now**: 0.1–0.3 % of gaps over 1.5× the median (2.3–2.5 % off), p99 19 ms (38–54), one gap
  over 50 ms (14–15), sd 2.4–2.5 ms (5.2–5.6). A tile render costs half (9–10 ms against 19 ms, 487 draws against
  768) and the tour draws 52–54 tiles instead of 93–94. The frames stay at the display's 55 Hz.
- **Clubhouse**: gaps over 50 ms 26–30 → 2–3, p99 72.5 → 36 ms, sd 8–8.7 → 3–3.5 ms; the 3–5-vsync gaps are
  gone. Its 28 destruction epochs (a wall breached during the tour) still draw 65–66 tiles, each 13 ms of CPU, and
  a tile frame (minimap about 20 ms plus scene 15 ms) still misses one vsync: the 35–38 two-vsync gaps left.
- **The one 108–110 ms gap on Chalet** is in every run, on and off: a gap outside the tick (a 129 ms
  long animation frame with no script) while the next-round destruction variants compile (`mat180+destrS`,
  `mat839+destrS`), unit 101's `nextRoundWarm`.

**`clipUseAuto` alone** (Chalet, paused at 30 s, the tile epoch bumped every 250 ms so that tiles are drawn again):
off, 93 program-key re-derivations per frame (reason `clip`), 20 clipped renders, a tile 17.6 ms of CPU on average
(40 ms max); on, none, 0 clipped renders, a tile 5.8 ms (13.6 ms max).

## Image checks

Spec 82 (`82-minimap-tiles`, real Chalet R04), with the defaults ("on") and with both switches off at launch
through `R6_EXPERIMENT` ("off"). Spec 82 passes in every run, mock and real. Its paused minimap is drawn from the
tiles (`tiles`) and by a full scene render (`scene`). Its tile renders are those of the whole spec. The image
differences are the mean level difference and the share of pixels more than 32 levels apart, on the 220 × 220
minimap. `off` and `off2` ran on a build whose switch-off path left out the old second, clipped draw in the same
frame; `off3` is the final build, master's behaviour (its tiles against the scene give unit 115's figure exactly).

| Run  | tile renders | max draws | tiles vs scene | `tiles` vs on  | `scene` vs on  |
| ---- | ------------ | --------- | -------------- | -------------- | -------------- |
| on   | 14           | 874       | 2.38 / 1.71 %  |                |                |
| on2  | 14           | 874       | 2.38 / 1.71 %  | 0.002 / 0 %    | 0.002 / 0 %    |
| on3  | 15           | 874       | 2.38 / 1.71 %  | 0.000 / 0 %    | 0.000 / 0 %    |
| on4  | 14           | 874       | 2.38 / 1.71 %  | 0.000 / 0 %    | 0.002 / 0 %    |
| off  | 77           | 1,148     | 2.50 / 1.87 %  | 0.246 / 0.13 % | 0.443 / 0.38 % |
| off2 | 56           | 1,148     | 2.67 / 2.05 %  | 0.244 / 0.13 % | 0.441 / 0.38 % |
| off3 | 54           | 1,987     | 2.67 / 2.04 %  | 0.303 / 0.16 % | 0.441 / 0.38 % |

- **`clipUseAuto` changes a few pixels.** Repeat runs with the defaults give the same minimap (0 % of pixels over
  32 levels). Against the switches off, 0.13–0.16 % of the tile pixels and 0.38 % of the scene render's pixels
  differ by more than 32 levels. These are single pixels scattered over the exterior, not shapes. Side by side the images
  look the same. The cause is what a clipped render draws: no aux cull, so every map instance at its own LOD. With
  the switch off, it depended on timing whether a tile was drawn clipped (only when `ClipUse` was pending). With it
  on, every tile is drawn the way an unclipped tile was drawn before. The tiles also agree a little better with the
  scene render (2.38 / 1.71 % against 2.50–2.67 / 1.87–2.05 %; unit 115: 2.67 / 2.04 %). The switch is on by default on
  that basis. `R6_EXPERIMENT='{"clipUseAuto":false}'` brings back the old behaviour.
- **`tileSettle` changes no settled image.** A settled tile is drawn at the same quarter stop as before. While the
  adaptation moves, a tile is shown rescaled (at most 3 stops) for up to 1.5 s plus its 500 ms turn. Before, a
  stale tile was shown unscaled at its old adaptation until its 200 ms turn came, so the minimap was already off
  while the adaptation moved; now it is closer. With both switches on, the spec's tile renders fall from 54–77 to 14–15.

## What is still not like the game

- **A tile is still one whole-map render in one frame.** Where destruction keeps tiles stale (Clubhouse: 65 tiles in
  27 s), each costs about 13 ms of CPU, and its frame misses one vsync. Rendering a tile in slices over several
  frames would spread that: a tile target keeps its contents between renders (no MSAA to resolve, and three never
  invalidates a framebuffer here), so a tile could take its opaque objects over a few frames and its transparent
  ones in the last, skipping frames with a shadow refresh. Not done.
- **Destruction variants compile during play** (unit 101's next-round warm-up: 12 programs at 7–53 ms each on
  Chalet, and the one 108–110 ms gap). They are the other long frames left in the free camera.
- **The minimap's brightness lags the main view by up to about 2 s** while the adaptation moves (above). Fixed in
  unit 149 (`tileSplit`): the unlit caps are kept apart, so the rescale is exact.
- The game's free camera does not stutter. The viewer's p99 is now one vsync on Chalet (19 ms) and two on
  Clubhouse (36 ms).
- The 35 fps of the feedback was not reproduced: this machine holds the display's 55 Hz at Low in the free camera
  (tick p50 5–7 ms). On a slower CPU every cost above scales up, and so do the tile renders this unit removes or
  halves.

## Tests

- `tactical/minimapTiles.test.ts` ("unit 133"): the defaults and `quarterStop`; a moving adaptation draws no tile;
  a settled adaptation at another quarter stop draws them again at 500 ms; a tile past 3 stops is drawn at once;
  content-stale tiles go first at 200 ms; `tileStaleWhy`.
- `engine/pacingFlags.test.ts`: `clipWarmNeeded`, `tileSettle` as a boolean or ms, reset, and the launch options.
