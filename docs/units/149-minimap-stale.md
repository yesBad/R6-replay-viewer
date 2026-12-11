# Unit 149: minimap tile staleness

Branch `fix/149-minimap-stale`. Three cases where the minimap's cached tiles (`tactical/minimapTiles.ts`) showed
something other than a fresh render, from units 101, 115 and 133:

1. After a discrete seek a tile could miss destruction (unit 101, "Minimap tiles after a discrete seek": the cause in
   the tile cache was not traced).
2. Destruction effects more than 4 m from a change stayed stale in the neighbouring tiles (unit 115).
3. The minimap's brightness lagged the main view by up to about 2 s while the adaptation moved (unit 133).

| Switch       | Default | What                                                                                                                                                 |
| ------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tileMotion` | on      | A tile with broken pieces flying, landing or shrinking away in it is drawn again once they settle (and once when playback stops while they move).    |
| `tileBounds` | on      | A local destruction change (unit 115's regions) re-draws the tiles its real reach touches: object box, pieces' landing spots, sun shadow sweep.      |
| `tileSplit`  | on      | Tiles keep their unlit part (section caps, dimmers) apart, so the rescale to the main view's adaptation is exact and a settled tile is not re-drawn. |

All three change only the minimap (`engine.experiment`, `tactical/minimapStaleFlags.ts`); `{ reset: true }` restores
them and under e2e `R6_EXPERIMENT='{"tileSplit":false}'` sets them at launch.

## 1. Pieces that land after the tile was drawn

The cause: broken pieces are animated on the GPU from the playback time. `DestructionRuntime.applyObject` writes a
piece once, at its break (`ELEM_MODE.flying`, its break time and motion), and the shader (`destruction/shader.ts`,
`r6DTime`) flies it, lands it after `tLand` and, for glass and barricades, shrinks it away. Nothing is written when a
piece lands, so neither `destructionEpoch` nor a region count changes. A tile drawn while the pieces were in the air
(above the floor cut, so not drawn at all) kept them missing after they landed. That is unit 101's finding: the
cabinet's landed pieces near 2F were missing after a seek or a drag without the throttle. A seek to the same time
writes nothing, so it does not re-draw the tile. A seek elsewhere and back rewrites the object, so it does.

The fix (`destruction/motion.ts`, `tactical/minimapMotion.ts`):

- The runtime logs, per map object with flying pieces, a **motion window**: the x / y box its pieces sweep (each
  piece's rest box and its landing point ± its half diagonal) and the time from its first break to its last piece at
  rest (`tLand`, or `fadeAt + fadeDur` when it shrinks away). Writing the object again replaces or drops it.
- The tactical system indexes the windows per tile (sorted end times; rebuilt only when the log changes) and adds a
  **phase** to each tile's epoch: `PHASE_STEP` × the windows that have ended by the playback time. A tile is drawn
  again once when the last piece of a break in it is at rest, not on every frame of the flight.
- While paused (not during a drag) inside a window, the time itself is part of the phase, so a paused minimap shows
  the pieces where they are now. A drag leaves it out: the held drag epoch (unit 101) already re-draws every tile
  after the drag.

A break also bumps the global epoch, so its tiles are drawn again anyway. The phase adds one more re-draw per tile
only when that re-draw came before the pieces were at rest.

## 2. The reach of a local change

Unit 115 logged a local change (small holes in a standing object) as the object's box plus a fixed 4 m. Now
(`destruction/regions.ts` `reachBox`) it is:

- the object's box and its motion window (pieces thrown further than 4 m are covered);
- swept away from the sun by the object's height plus a storey (`SHADOW_DROP_M`, 3 m), capped at `MAX_SHADOW_M`
  (48 m). Light through a hole, or a shadow no longer cast, lands that far on the ground. With a low sun this is
  well past 4 m; with the sun overhead, less;
- plus `BOUNDS_PAD_M` (1 m) for soft shadow edges and filtering.

Without a shadow-casting sun (Low, shadows off) only the pad is added. The sun direction comes from
`LightingRig.sunTowards()` (new, read-only).

## 3. Brightness: the unlit part of a tile

The minimap is lit for the main view's adaptation `a` and tone mapped at `orthoTarget / a`, so lit surfaces show at
the overhead view's exposure whatever the main view does. Unit 133's tiles keep the adaptation they were lit at and
their quads rescale them by `a / a_tile`. That is exact for lit surfaces (the rig folds `a` into every light, the
GI, the emissive scene term and the ambient floor). The section caps, the under-floor dimmer and the exterior sheet
are `MeshBasicMaterial`s (display-referred): a fresh render shows them at `orthoTarget / a`, but a rescaled tile
showed them at `orthoTarget / a_tile`. They kept the brightness of the adaptation the tile was drawn at until it was
drawn again: after 1.5 s settled, one tile per 500 ms, tile by tile. That is the lag of about 2 s.

The fix (`tileSplit`): each tile render also draws the caps group alone, over black and the depth the scene pass left
in the MSAA scratch target, with the same projection (`renderClipped` returns the near cut it used last). Only the
caps that showed pass the depth test. The result is resolved into a second texture per tile (sRGB 8-bit, 0.25 MB at
256 px). The quad shows `(tile − unlit) × a / a_tile + unlit`: the image a tile drawn at the current adaptation
gives, every frame, with no extra tile render. A split tile is drawn again for the adaptation only past
`SETTLE_RESCALE_STOPS` (3 stops; half-float range), not at the settled quarter stop.

Map emissive is the exception: its exposure-compensated term (`r6EmissiveGain.y`) does not follow `a` either, and
it is in the lit image. A tile whose render drew an emissive material (`drewEmissive`, from the tile's render list)
keeps unit 133's settled quarter-stop re-draw, as on master. Its caps are right meanwhile.

Cost: the unlit pass is the caps group's draws plus one copy per tile render (`displayDraws`, `renderedSplit`,
`renderedExact` on the `tactical` hook).

## Measurements

Spec 82 on the mock map and on real Chalet R04 (`Match-2026-11-25_20-06-26-22976`), spec 101 on mock, each under the
GPU lock.

- **Spec 101 with the tiles on** (the minimap no longer a live render): 4 of 5 runs pass (one run plus
  `--repeat-each=3`). The drag (throttle on and off) and the seek to 150 s give the same image (0 pixels over 8
  levels, max 1–2), and so does the same seek with every tile drawn again. The object broken near the followed player
  (break 143 s, at rest 144.1 s) is in the motion log. The first run failed: 62 pixels (19 × 14, max 94) right of
  the followed marker showed landed pieces in the drag images and not in the seek image. Not reproduced since; the
  cause is not traced (see Known gaps).
- **Tile renders per second while playing** (spec 82 `regionsCheck`, 15 s in first person, real): 0.93 with the
  three switches off, 1.0 with them on (17 vs 20 renders: one tile in noise). Mock: 0.4 / 0.4. After the pause, the
  kept minimap against a full re-draw: mean 0.021 / 0.009 levels, 0 % of pixels over 32 (both).
- **Tiles against the scene render** (spec 82, real): mean 2.19 levels, 1.56 % of pixels over 32 (unit 133:
  2.38 / 1.71 %). Minimap CPU per frame 0.56 ms from tiles, 14.7 ms as a scene render.
- **The unlit pass** draws the caps group again: 144 cap draws in the real tile render (841 draws per tile render on
  average over the run, including the first tiles' 1,307). That is the extra cost of each tile render with `tileSplit`.
- **Map emissive on real Chalet:** every real tile drew an emissive material (`renderedExact` 0 of 19). There the
  split keeps the caps right while the adaptation moves, but the settled quarter-stop re-draws stay as on master. On
  the mock map every tile was exact (7 of 7).
- **Seek check** (real): the longest motion window near a player was a barricade (3.4–23.6 s, glass-like fade).
  Kept vs re-drawn after it settled: mean 0.011 levels with `tileMotion` off, 0.011 with it on, 0 % over 32. This
  round and spot show no stale pieces either way, so the check does not show the fix on real data. Mock: 0 / 0.
- **Split check:** in this run the free camera was already at the adaptation the check flies to (0.001 stops), so
  `tileSplit` off vs on compared equal images (mean 0.017 vs 0.015, 0 % over 32): no change, and no measurement of
  the lag itself. The check now starts from first person; not re-run. The default rescale check moved the adaptation
  6.9 stops (past the rescale range: tiles drawn again, mean 0.63, 0.86 % over 32).

## Tests

- `destruction/motion.test.ts`: settle age (landing, fade), window union (rest box, landing ± half diagonal, first
  break to last settle), log versioning.
- `tactical/minimapMotion.test.ts`: phase steps per ended window, only in the tiles a window touches, the paused
  in-window fraction, re-indexing, `timeFraction`.
- `destruction/regions.test.ts`: `reachBox` with no sun, with pieces, the sun sweep, the low-sun cap, and
  `noteRegions` with and without a reach.
- `tactical/minimapTiles.test.ts`: the unlit target (sRGB 8-bit, tile size, only with an adaptation), no settled
  re-draw for a split tile, re-draw past the rescale range, the switch off, emissive tiles keeping the quarter-stop
  re-draw, a render without caps, a fractional per-tile epoch.
- `tactical/minimapStaleFlags.test.ts`: defaults, set / reset, launch options.
- `e2e/82-minimap-tiles.spec.ts`: `seekCheck` (seek into a break near the followed player, play until the pieces
  land, pause; kept vs re-drawn minimap, `tileMotion` off / on), `splitCheck` (the rescale check with `tileSplit` off /
  on at `R6_82_SPLIT_STOPS`, default 8), `regionsCheck` with the switches off / on (tile renders per second while
  playing).
- `e2e/101-scrub-systems.spec.ts`: compares the settled images with the minimap drawn from its tiles (before: as a
  live render); `R6_101_LIVE_MINIMAP=1` brings back the live render.

## Known gaps

- **One spec 101 failure not traced.** In 1 of 5 runs the seek image lacked landed pieces near the followed player
  that the drag images showed (62 pixels). With the pieces long at rest it is not the motion phase; it may be a
  tile drawn in a frame whose state the epoch does not tell apart. The spec now compares the tiles, so it will show
  again if it recurs.
- **The lag fix on real maps** is only the caps part: tiles with map emissive (all of real Chalet's) still re-draw
  at a settled quarter stop. The split check did not move the adaptation in the real run (above).

- **Pieces in flight while playing** are shown where they were when the tile was drawn until they land (one re-draw
  at rest, not one per frame). The live 3D pass draws characters and effects, not the map's pieces.
- **Shadow refresh lag.** While playing, the destruction shadow map refreshes at most once a second (unit 101). A
  tile re-drawn between a change and that refresh keeps the old shadow until its next re-draw.
- **Map emissive** tiles still re-draw at a settled quarter stop (above).
- **Transparent lit surfaces over the dimmer / exterior sheet** (rare: glass under a basement cut) are not exactly
  split; the rescale is off there by the sheet's share.
