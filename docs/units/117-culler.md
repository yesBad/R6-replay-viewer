# Unit 117 — map culler cost

Branch `batch/117-culler`. Goal: cut the map culler's per-frame CPU (the `cull` section of `engine.profile`) on
maps where unit 106's incremental pass helps little, without changing what is drawn. The files are
`engine/map/{culling,cullGrid,cullCompare}.ts`. Two new `engine.experiment` switches, both **on** by default;
the allocation fixes have no switch (they change no result).

## Where the time went (before)

Unit 106 left three costs on Chalet (see its "Known gaps"):

- **Every merged chunk is visited every pass.** Chalet's merged items need more draw groups than the per-cell
  budget allows, so `chooseChunking` falls back to one map-wide cell that is always visible. All 1,345 chunks
  get the distance / clip test and, when drawn, the per-item LOD pick (or the slack check), including the ~half
  that are outside the main view's frustum and that three's own frustum test then skips.
- **Instanced groups in view are tested per instance**: distance, frustum, LOD and packing for every instance
  of every visible group, also when the group's sphere lies wholly inside the frustum.
- **Garbage.** A sampled heap profile of the pass (Node, `includeObjectsCollectedByMinorGC`) on a Chalet-sized
  synthetic map (217 groups, 1,345 chunks in one wide cell, a 3,000-step camera walk) gave **318 KB per pass**:
  boxed doubles from the distance function called through a variable (`len3`), from `Math.hypot` and parameter
  values merging with doubles, from small helpers returning numbers, `subarray` views in the chunk rebuild, and
  lists cleared with `length = 0` (which drops the backing store). At 60 fps that is about 19 MB/s for the
  scavenger.

## What changed

### Chunk LOD picks only where a view draws them (`cullBins`, `map/culling.ts`, `map/cullGrid.ts`)

- **Chunk bins.** Each culler builds spatial bins of its merged chunks from the chunks' own bounding spheres
  (`buildChunkBins`): a 2D grid over the 2nd–98th percentile of the chunk centres, at most 64 bins per axis and
  about eight chunks per bin. Each bin's box is the union of its members' sphere boxes. Chunks much larger
  than a bin (radius above 1.5 bins), chunks with no valid sphere and outliers go to a last "large" bin that is
  never culled as a whole.
- **Per pass** (incremental passes with LOD on, not the `all` pass): the bins are tested against the frustum
  with a small margin (`boxOutside`, p-vertex test, 1 mm). A drawn chunk whose bin is outside, or whose own
  sphere is outside, is not drawn by the main view: three's frustum test drops it. Its **visibility is still
  written** (other systems read `mesh.visible` outside renders: the sun-bounce RSM, `Engine.pick`, the overhead
  caps), but its per-item LOD pick is left for later (`chunksDeferred`).
- **Other views.** The minimap draws chunks at the main view's LOD levels, so the left picks must be done before
  any other view draws them. The engine's render wrapper calls `culler.prepareRender(camera, shadow)` before
  every render of the scene. It finishes the left picks (`finishDeferred`, with the parameters of the pass that
  left them, exactly what the full pass would have picked) unless the render shows the same frustum as the pass
  (`projection · view · root` equal to the pass's own) or the map root is hidden (the minimap's live pass over
  its tiles). A static shadow-map refresh (`needsUpdate`) always finishes them.
- The next pass starts by dropping the left list: every chunk it visits is classified again.
- Unit 106's cell member lists still decide which chunks a pass visits, so on maps whose chunks are culled by
  cell (the stress scene) the binned pass visits no more than before.

Why not skip the visit too: a chunk's visibility (cell, draw distance, floor clip, destruction state) is cheap
and must stay exact for the readers above, while the per-item pick (a distance per item, or the slack check)
is what costs. Bins outside the frustum are counted in `binsDeferred`.

### Groups wholly inside the frustum (`cullInside`)

- Each instanced group's **reach** (the largest distance from its sphere centre to any instance's far side:
  `max(|cᵢ − c| − rᵢ)`, computed once, lazily) bounds how far inside the frustum its instances lie. When the
  group sphere is inside every plane by more than its radius (`sphereSide` = 2, with a 1e-6 margin), no
  instance can fail the frustum test, and the per-instance `sphereIn` is skipped. Distance, clip, LOD and
  packing run as before.
- Only with `cullGrid` on, so the cull check's reference pass (grid off) stays the old code.

### Allocations and distances (no switch)

- The distances are written out at each use (`Math.sqrt(dx*dx + dy*dy + dz*dz)`, or `Math.hypot` when
  `cullFastDist` is off) in separate branches, so V8 keeps them unboxed. The per-item pick has a `Math.hypot`
  copy (`chunkLevelsHypot`) for `cullFastDist` off, and the pick parameters travel in the pass object
  (`pickK`, `pickO`), not as double arguments to a non-inlined function.
- The incremental lists are `Int32Array`s with counts, the slack comes back in a reused `Float64Array(1)`, the
  frustum and the change test's scratch are per culler, and small chunk rebuilds copy with a loop instead of
  `subarray` + `set`.
- Each instance's distance is computed once (it was computed twice, for the draw distance and the LOD) and its
  LOD distance reuses it.

## Measurements

### Synthetic (Node, `node_modules/.cache/bench117`, not committed)

A Chalet-shaped map (217 instanced groups, 1,345 merged chunks with per-item LODs in one map-wide cell), a
3,000-step camera walk of the same kind as the cull check; three runs each, interleaved:

| Variant                        | ms per pass   | Chunks visited | LOD picks left | Groups inside | Allocated per pass |
| ------------------------------ | ------------- | -------------- | -------------- | ------------- | ------------------ |
| master                         | 0.425 – 0.452 | 1,345          | –              | –             | 317.6 KB           |
| this branch, both switches off | 0.347 – 0.396 | 1,345          | 0              | 0             | 8.7 KB             |
| this branch, `cullInside` only | 0.354 – 0.418 | 1,345          | 0              | 52            | –                  |
| this branch, default (both on) | 0.286 – 0.307 | 1,345          | 672            | 52            | 6.0 KB             |

The allocation column is a sampled heap profile including objects the scavenger already collected. What is
left (6 KB) is three's `addUpdateRange` objects for the instance and index uploads. The bench never renders,
so the left picks are never finished; in the app the minimap and other views finish them when they render
the map (`syncs`, `synced` in `CullStats.grid`).

### Real data

REAL_DATA_PLACEHOLDER

## Look parity

Every pass stays exact, by construction and by test:

- `engine.cullCheck` (A: the incremental culler with both switches, B: the full pass with `cullGrid` off) now
  compares A's own view after every pass, skipping only the index of chunks whose pick it left, and, at random
  (35 % of the passes), finishes A's left picks as another view would and compares the whole state, levels
  included. Mock map and stress scene: 0 mismatches (spec 46). Chalet: see "Real data".
- Unit tests on wide-cell synthetic maps (below) and the unit 106 walks with the switches on and off.

PARITY_PLACEHOLDER

## Tests

Unit tests (`map/cullGrid.test.ts`, new describe block `cullBins / cullInside (unit 117)`):

- `buildChunkBins`: every chunk in one bin, bin boxes hold their members, large chunks, invalid spheres and a
  3 km outlier go to the last bin, at most 64 bins per axis.
- `boxOutside` and `groupReach` (NaN spheres reach everywhere).
- Three wide-cell maps (all chunks in an appended map-wide cell, as Chalet): the 400-step random walk gives no
  difference against the full pass, with more than 10 chunk picks left per pass on average, more than 20
  finishes and groups found wholly inside.
- Both switches off: the unit 106 paths still match the full pass.
- `prepareRender`: false for the pass's own camera and for a hidden map root; true (and finished) for another
  camera and for a shadow refresh.
- The check catches a left pick that is never finished (a LOD scale change with `finishDeferred` stubbed out).

E2E (mock): spec 46 "stress scene: per-pass frame cost" and "incremental culling matches the full pass" pass
(mock map: 0 mismatches; stress scene: 0 mismatches over 600 steps, 8 groups wholly inside per pass on average,
no left picks as its chunks have no per-item LODs).

## Switches

| Switch       | Default | What                                                                                                                    |
| ------------ | ------- | ----------------------------------------------------------------------------------------------------------------------- |
| `cullBins`   | on      | Merged chunks outside the view's frustum (by chunk bin or own sphere) leave their per-item LOD pick to `prepareRender`. |
| `cullInside` | on      | Instanced groups wholly inside the frustum skip the per-instance frustum test (needs `cullGrid`).                       |

`engine.experiment({ cullBins: false, cullInside: false })` restores unit 106's pass; `{ reset: true }` restores the
defaults. `engine.cullCheck` reports `meanChunksDeferred`, `finishes`, `finishMs` (the finishes' own time, not in
`gridMs`) and `meanGroupsInside`.

## Known gaps

- **Every chunk is still visited** on Chalet's map-wide cell: the visibility test runs for all 1,345 chunks,
  only the LOD pick of the ones outside the frustum is left. Skipping the visit would leave `mesh.visible`
  stale for the RSM, picking and the caps.
- **Other views pay the left picks.** A render of the scene by another camera (the minimap when it draws the
  whole scene rather than its tiles, the sun-bounce RSM, a static shadow refresh) finishes them in its own
  frame. That frame costs what the pass used to cost; the others cost less.
- **`cullFastDist` off keeps a second copy of the per-item pick** (`chunkLevelsHypot`), to keep the default
  path free of `Math.hypot` and boxed numbers.
- **Groups partly in the frustum** still test every instance.
