# Unit 35 — destruction-render

Renders destruction exactly as the replay says at the playhead: holes cut in soft walls and floors, objects
swapped for their pre-fractured pieces with deterministic falling debris, repairs, hatches, map barricades
as replay entities with a pluggable model provider, and raycasts that see broken objects as gone and holes
as open. Everything is a fold of `destruction` events with `t <= now` (contracts/destruction.ts), so playing
forward and seeking either way land on the same frame.

Real rounds have **no destruction or melee events yet** (decoders: units 33/34 have not landed). Real
Outback runs exercise the per-object breakables, the toggle, the barricades from unit 04's misc entries
(`data.despawn` = broken) and the frame rate. The mock map/round exercise every visual path.

## What was built

### Loader: per-object breakables (`engine/map/batchingBreakables.ts`, `mapLoader.ts`, `batching.ts`, `culling.ts`)

- **Elements.** Every (placement, instance) pair a breakable references becomes an _element_ with a dense
  id. Objects come from `manifest.breakables`, and each element maps back to its object and piece. Bad,
  duplicate and orphan pairs are counted and never drawn. A fragment placement never renders as ordinary
  geometry.
- **Derived objects.** Scenes without a breakables table (every current cache; unit 34 has not landed)
  derive objects from the `breakable` placements: one object per entity uid, else per `breakableGroup`,
  else per instance. The kind is a geometric guess (thin vertical slab → wall, thin horizontal → floor,
  glass hint → glass, else prop). It is flagged `derived` and used only to decide whether holes can be cut.
- **Merged breakable chunks** carry a per-vertex `r6Elem` attribute (element id + 1). Each chunk keeps its
  plain base material until a round needs more (see _Material modes_).
- **Instanced breakable elements** are hidden per instance by the CPU culler (`elemVisible`).
- **Pieces** go into their own piece chunks: grid cells of 32 m, with bounds widened for debris flight
  (5 m sideways, 8 m down). Hidden until something breaks; a chunk with no shown piece is not drawn at all.
- **`render.showBreakables`** is kept: it hides breakables, pieces and barricades.

### Destruction system (`features/destruction/**`)

| File                          | Role                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fold.ts`                     | Pure fold of resolved events into per-subject state. Stable sort; forward = incremental; backward re-folds only the subjects whose events lie between the two times. Holes accumulate; a covering hole removes the surface; partial `pieces` breaks; `repair` resets; `damage` counts hits.                                                                                                                                     |
| `holes.ts`                    | Surface frames (walls / floors / hatches), the hole **atlas** (RG8 2048², signed-distance band in R, radius scale in G for the ragged amplitude), CPU sampling for raycasts and coverage. **Planned per round**: every surface the round holes gets its tile at bind time, with one texel multiplier for all (1×…8×), so tile sizes never depend on the seek path.                                                              |
| `shader.ts`                   | `onBeforeCompile` composition over any material (no edits to unit 37's files). Per-element / per-object RGBA32F state textures. The vertex stage runs the debris formula from `r6DTime` and hides elements; the fragment stage discards holes with a ragged edge (two noise octaves, amplitude from G), shades the rim and the cavity (wall thickness seen through the hole, double-sided), and has depth variants for shadows. |
| `debris.ts`                   | Deterministic piece motion: pure function of (now − tBreak) and a seed from (object, piece). Push away from the blast or hit direction or normal, ±35° spread, spin, land on the floor below (no bounce). Glass/window shards fade 0.6 s after landing; barricade planks after 5 s (2 s fade); prop debris stays.                                                                                                               |
| `runtime.ts`                  | Resolves events to subjects: map entity uid, replay `entityId`, else the smallest procedural/breakable box containing `pos`. Adds synthetic breaks from barricade `despawn`. Pushes fold changes to the state textures, atlas, culler and raycaster. Assigns chunk material modes per round.                                                                                                                                    |
| `barricades.ts`               | Replay-entity barricades (misc `barricade`): doorway fit from the static map (floor; jambs over 12 directions × 3 heights; header), provider interface `setBarricadeModelProvider`, **PLACEHOLDER** planks (flat untextured boards), debris on break. A misc barricade inside a map barricade object aliases that object, so the map's own visual is what breaks.                                                               |
| `index.ts`                    | Engine system (order 10): binds the round, folds to `ctx.time`, sets `r6DTime`, refreshes static shadows on change (at once on seek / pause, at most 1 s apart while playing). Test hooks.                                                                                                                                                                                                                                      |
| `testing/stressBreakables.ts` | **Test only**: synthetic breakables table and events for the stress scene.                                                                                                                                                                                                                                                                                                                                                      |

**Material modes (per round).** Only chunks holding an object the round touches pay for the destruction
shader. Modes are fixed per round, so playback never swaps programs:

- `holes`: a procedural object in the chunk gets holes. Double-sided; front-face-only surface plus cavity
  shading on back faces.
- `solid`: objects only break or get repaired. `R6D_NO_HOLES` compiles the hole test and `discard` out,
  so early-z stays on.
- plain base material: everything else, which on today's real data is every chunk.

**Raycasts** (`engine/map/raycast.ts`): hidden elements are skipped. A hit on a holed surface whose point
lies inside a hole (atlas R > 0.5) continues past it. `engine.raycast` therefore goes through holes and
through broken or removed objects. The barricade fitter casts against the map as it stands.

**Test hooks.**

- `__r6test.call('destruction')` returns the state summary: counts per state, events, melee counts,
  pieces shown/flying/landed, atlas tiles/overflow/scale, chunk modes, patch result, per-subject list,
  barricades.
- `__r6test.hooks['destruction.stress']({ t, breakEvery, holeEvery })` (test only).
- `engine.loadStress({ breakables: 1, objects, pieces })` (test only; 3 lines in `mapSystem.ts`).

### Mocks (`packages/shared/src/mock/**`)

- **`createMockMapScene`** gains a breakables table with 5 objects:
  - soft wall (procedural, 0.3 m)
  - floor (procedural, 0.3 m)
  - hatch (procedural)
  - map barricade with 6 fragment planks
  - cabinet prop with 12 fragment pieces (2 × 2 × 3)

  Fragment placements are flagged.
- **`createMockRound`** gains 27 destruction events and 10 melee events. They cover:
  - bullet, shotgun, melee and breach holes in the wall
  - melee holes in the floor
  - the hatch being breached
  - barricade A (map object, aliased by a misc barricade) and barricade B (replay-only entity, with
    `despawn`) melee'd and broken
  - the cabinet blown up by an explosion
  - a repair

## Findings and numbers

**Real Outback** (R02 of `Match-2026-11-26_20-04-49-3440`, cache copy `%TEMP%\r6-e2e\35\assets`):

- **Scene.** No breakables table yet, so objects are derived: 1,429 objects (218 procedural surfaces),
  1,481 elements, all merged, in 262 destruction chunks. There are 0 pieces, because the cache has no
  fragment placements. No bad, duplicate or orphan pairs. The map has 11,828 placement instances.
- **Events.** The round has 0 destruction and 0 melee events. All 21 misc barricades become replay
  barricades. None aliases a map object, because derived objects never have the barricade kind. One
  barricade has `despawn` during the preparation phase, which gives 1 synthetic break.
- **Material modes.** All 262 chunks stay on the plain map material, because the round cuts no holes.
  `patch` is `null`: no destruction program is compiled at all.
- **Seeking.** The end of the round shows 1 broken barricade; seeking back to 1 s makes everything intact.
- **Barricade doorway fit** (12 directions × 3 heights, against the map as it stands):

  | found      | barricades                   |
  | ---------- | ---------------------------- |
  | floor      | 21 / 21                      |
  | both jambs | 13 / 21 (widths 0.60–1.95 m) |
  | header     | 6 / 21                       |
  | all three  | 4 / 21                       |

  Widths below 0.8 m are probably mis-fits (pillars or furniture). The rest use the default 1 m × 2.1 m
  opening facing +Y.
- **Console.** No errors. The only warnings come from code this unit does not touch (CJK font parsing,
  the preload's `assets:progress` listener count).

**Frame rate on Outback, A/B against `phase4`** (same round, same views, interleaved runs, 1600×900):

Every probe run:

- loads the round with my cache copy
- seeks to 60 s
- per view, plays 6 s (`fpsAvg`, rAF-paced), then runs a 240-frame `engine.bench` at 63 s

The baseline was a detached `phase4` worktree.

**Before the fix**, every breakable chunk used the destruction shader. That cost: follow3p 24.7 → 11.0 fps,
overhead 43 → 25, fpv 39 → 16. Draw calls were about equal, so the cost was the shader (DoubleSide,
per-fragment hole test, and no early-z because of `discard`).

**Fix:** per-round material modes, and the intact placeholder planks merged into one mesh.

After the fix, 4 interleaved pairs. Medians, and the range over runs:

| view     | fps base     | fps branch   | bench ms base | bench ms branch | bench draws base → branch |
| -------- | ------------ | ------------ | ------------- | --------------- | ------------------------- |
| follow3p | 23.5 (21–39) | 28.8 (24–32) | 16.5 (13–18)  | 15.4 (14–21)    | 1292 → 1297               |
| overhead | 55.8 (38–73) | 49.2 (37–64) | 16.2 (12–19)  | 16.3 (13–30)    | 1998 → 2038               |
| fpv      | 30.4 (26–49) | 29.6 (22–36) | 13.4 (11–15)  | 15.1 (14–18)    | 1191 → 1196               |

- **Within noise.** Another unit's Electron instance was busy the whole time, so the same build varies
  ±40 % run to run. The last interleaved pair (after the plank merge) had the branch at or below base in
  follow3p (14.8 vs 17.7 ms) and overhead (14.4 vs 15.5 ms), and +1 ms in fpv.
- **Draw calls** +0.4–2 % (replay barricades: one draw each).
- **Triangles** +2–3 %: procedural surfaces are always merged at LOD0, so holes can be cut in them. Base
  instanced some with LOD switching.

**Stress** (`engine.loadStress` scene, about 10 M triangles and about 20k instances, plus a test-only
breakables table). Its numbers exceed the brief's budget:

- 2,500 objects: 685 procedural, 1,815 props broken into 47,190 pieces (49,690 elements).
- 148 destruction chunks and 428 piece chunks.
- `destruction.stress` breaks every prop with an explosion and puts 3 holes in every second procedural
  surface (342). That is 2,841 events.

| state                                                         | inside: synced bench ms (uncapped fps) | aerial: synced bench ms (uncapped fps) | draw calls inside / aerial |
| ------------------------------------------------------------- | -------------------------------------- | -------------------------------------- | -------------------------- |
| intact                                                        | 9.0 (111)                              | 14.6 (68)                              | 858 / 1190                 |
| mid-flight (0.3 s after the breaks; 32,886 pieces in the air) | 12.1 (83)                              | 16.4 (61)                              | 994 / 1531                 |
| settled (47,190 pieces on the floor)                          | 11.7 (85)                              | 25.1 (40)                              | 1014 / 1566                |

- The atlas holds all 342 holed surfaces at texel ×1.5, with no overflow. Before planning, 152
  overflowed because tiles were allocated first-come at full resolution.
- Measurements ran with another unit's Electron instance busy on the same machine (about 40 % CPU).
  Single numbers vary ±30 % run to run. An earlier run of the same settled aerial view gave 15.3 ms.
- Synced bench = full tick plus `readPixels` per frame. `fpsAvg` under vsync is lower and quantized.

**Seek-exactness.**

- Fold unit test: any seek path, forward or back, equals a fresh fold at that time, and only the changed
  subjects are reported.
- Runtime test over the mock scene: the soft wall is exact on seek back (hole counts 6 / 15 / 18 / 19 at
  56.5 / 58.1 / 62 / 67 s, intact again at 40 s, 15 holes again at 58.1 s). Rebinding resets
  everything.
- The e2e seeks back to 40 s and gets the intact screenshots (18, 19). Live play from 55.9 to about
  57.5 s matches a fresh seek to the same time.
- Debris is a pure function of time, so mid-flight frames are identical either way.

## E2E evidence

`apps/desktop/e2e/35-destruction-render.spec.ts`. Screenshots in `%TEMP%\r6-e2e\35\` (copies in
`apps/desktop/e2e/artifacts/35-destruction-render/`). I read all of them.

| #      | file                                                                                                 | what it shows                                                                                              |
| ------ | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 01     | `01-wall-55-intact.png`                                                                              | soft wall intact                                                                                           |
| 02     | `02-wall-59-bullets-shotgun.png`                                                                     | 15 holes: bullet pinholes and a shotgun cluster, ragged and dark inside                                    |
| 03     | `03-wall-62-melee-rotation.png`                                                                      | melee rotation hole (scalloped, overlapping discs) showing the brick wall behind through the cavity        |
| 04–05  | `04-wall-67-breach.png`, `05-wall-67-breach-angle.png`                                               | breach hole, 1.5 m across (radius 0.75 m); at an angle the 0.3 m wall thickness shows as a dark ragged rim |
| 06–08  | `06-barricadeB-50-intact.png`, `07-barricadeB-50.8-breaking.png`, `08-barricadeB-55-settled.png`     | replay barricade (PLACEHOLDER planks fitted to the doorway) intact → planks flying → on the floor          |
| 09–11  | `09-barricadeA-63.9-intact.png`, `10-barricadeA-64.25-mid-fall.png`, `11-barricadeA-70.5-fading.png` | map barricade (fragment planks) intact → falling → fading                                                  |
| 12–13  | `12-hatch-89-intact.png`, `13-hatch-91-open.png`                                                     | hatch breached: removed, 1F visible below                                                                  |
| 14     | `14-floor-93-melee-holes.png`                                                                        | melee holes in the floor                                                                                   |
| 15–17  | `15-cabinet-142.9-intact.png`, `16-cabinet-143.2-mid-fall.png`, `17-cabinet-147-settled.png`         | cabinet explodes into 12 pieces, which settle                                                              |
| 18–19  | `18-wall-40-seek-back-intact.png`, `19-cabinet-40-seek-back-intact.png`                              | seek back to 40 s: wall and cabinet intact again                                                           |
| stress | `stress-{1-intact,2-mid-flight,3-settled}-{inside,aerial}.png`                                       | stress scene before, during and after                                                                      |
| real   | `real\*.png`                                                                                         | Outback at 60 s, barricades before / after `despawn`                                                       |

- **Raycast** (`evidence.json`): `engine.raycast` from (−2, 5.3, 1.1) along +X.
  - Blocked at 1.85 m at 55 s.
  - At 67 s it returns `null` through the breach.
  - A ray beside the hole (1 m over, 1.7 m up) still hits the wall at 1.85 m.
- **Data files:**
  - mock: `%TEMP%\r6-e2e\35\evidence.json`
  - stress: `stress.json`
  - real: `real\evidence.json`
- **Unit tests** (renderer `features/destruction/*.test.ts`, `engine/map/batchingBreakables.test.ts`,
  `engine/mapLoader.test.ts`):
  - fold: accumulation, partial breaks, repair, seek path = fresh fold, changed sets
  - hole shader inputs: surface frames, atlas stamp/sample/band/coverage, packing, planning, fallback,
    overflow; ShaderLib patching for standard/physical/basic/lambert/depth, record layouts, variant cache
    keys/defines
  - pair mapping: manifest and derived objects, bad/duplicate/orphan pairs
  - debris: determinism, landing, blast direction, fades
  - doorway fit
  - runtime over the mock scene: holes, raycasts, hatch, pieces, barricades, chunk modes, rebind reset
  - stress generator

## Contract changes

None. `contracts/destruction.ts` is used as is.

## Integration needs

- **Units 33/34: event shapes.**
  - Holes need `pos` and `radius`. Surfaces with a `surface` frame from unit 34 are cut in that plane; else
    the frame comes from the bounds.
  - Breaks may carry `pieces` (indices into `MapBreakable.pieces`) for partial breaks.
  - Events with neither `target` nor `entityId` are resolved by `pos`: the smallest procedural (for holes)
    or breakable box containing it within 5 cm.
  - `MeleeEvent` alone cuts nothing; the decoder should emit the hole or break.
  - The counts of unresolved / by-position / synthetic events are in the summary.
- **Unit 34: breakables table.** When `manifest.breakables` lands, objects stop being derived. Pieces an object
  references are always pieces. Fragment placements that nothing references must be flagged
  `fragment: true`, or they draw as ordinary geometry.
- **Unit 36:** `setBarricadeModelProvider({ name, create(req) })` from `features/destruction`. `req.frame`
  gives the fitted doorway, `req.assetUid` the misc asset. Return `{ object, pieces?, dispose }`. Without a
  provider the PLACEHOLDER planks stay.
- **Unit 37:** the shader patch is an `onBeforeCompile` composition. It needs these standard anchors:
  - vertex: `#include <common>`, `void main() {`, `<begin_vertex>`, `<project_vertex>`, and
    `<beginnormal_vertex>` for normals
  - fragment: `<common>`, `<clipping_planes_fragment>` (the hole test), and `<color_fragment>` (rim
    and cavity colour)

  `patchResult` reports `vertex` / `fragment` false if a replacement shader drops them. An existing `onBeforeCompile` and `customProgramCacheKey` are chained, not
  replaced.
- **Unit 04 (follow-up):** barricade `data.yaw` (radians about +Z, 0 = facing +Y) would replace the
  doorway fit. The placeholder currently fits the doorway from the map.
- **Coordinator:** `engine/mapSystem.ts` (shared with unit 32) has a 3-line test-only addition in the
  `engine.loadStress` hook (`breakables: 1`). Unit 41 decals on a holed or broken surface should check
  `destruction` state (not wired; decals belong to 41).

## Dependencies needed

None.

## Decisions and guesses (flagged)

- **Fade times** (glass/window 0.6 + 0.8 s, barricade planks 5 + 2 s, props never) and **debris speeds**
  are guesses at Siege's look. The replay does not record debris.
- **Rim and cavity colours** (plaster/wood mix, cavity darkened 45 %) are guesses until unit 37 knows the
  layered wall materials.
- **Doorway fitting** for barricades uses the static map, because the replay gives a position only.
- **Barricade `despawn` = broken** (synthetic break), unless a decoded break lies within 1 s of it.
- **A hole covering ≥ 98.5 % of a surface removes it.** A single disc covering all four corners removes it
  at once.
- **Chunk material modes are per round.** A round with many holed surfaces costs more than one with none.

## Known gaps

- **No real destruction data yet**, so the visuals are verified on mocks only. On real Outback only the
  barricade `despawn` breaks show.
- **Holes need the merged path.** Procedural surfaces are therefore always merged at LOD0 (the +2–3 %
  triangles above). Instanced elements can break or be removed, but cannot show holes.
- **Pieces cast no shadows.** The static shadow map is refreshed on change, but piece chunks are excluded
  to keep the refresh cheap.
- **Debris does not collide** with walls or other pieces. Each piece lands on the floor under its object,
  refined by one downward ray at its landing point (so it can drop off a ledge), and does not bounce.
- **Barricade doorway fit on Outback:** both jambs for 13 of 21, all three of floor, jambs and header for
  4 of 21. Unfitted barricades fall back to a 1 m × 2.1 m opening facing +Y. The despawned one found a
  3.9 m "header" (the ceiling), so its placeholder is too tall (`real\barricade0-before.png`). A decoded
  yaw or a real model (units 04 and 36) would fix this.
- **Atlas resolution drops** for rounds with many holed surfaces (texel ×1.25…8). Overflow past ×8 means no
  holes on those surfaces (counted in the summary).
- **The Outback baseline itself runs at about 25 fps** in follow3p on this machine. The 60 fps goal is
  about the destruction overhead, which is in the A/B above.
