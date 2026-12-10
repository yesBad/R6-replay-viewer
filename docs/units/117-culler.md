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

Chalet R04 (`Match-2026-11-25_20-06-26-22976`), spec 46 `real round: per-pass`, `R6_46_PLAY=1`, 1600×900,
240 profiled frames per measurement, each view measured as shipped (both switches on), with both **off**, and as
shipped again (**on2**), in that order. The machine was shared with other workers between runs, so frame totals
swing by several ms; the `cull` section is the culler's own time (the pass plus any `prepareRender` finishes).

| View (time)     | `cull` ms/frame: on / off / on2 | CPU p50 ms: on / off / on2 | Picks left per pass (on) | Groups inside (on) |
| --------------- | ------------------------------- | -------------------------- | ------------------------ | ------------------ |
| fpv (30 s)      | 0.35 / 0.38 / 0.38              | 19.4 / 21.5 / 19.7         | 221                      | 4                  |
| follow3p (30 s) | 0.38 / 0.36 / 0.40              | 20.9 / 21.0 / 21.6         | 223                      | 4                  |
| overhead (30 s) | 0.32 / 0.34 / 0.38              | 18.2 / 19.4 / 21.4         | 0                        | 10                 |
| fpv (60 s)      | 0.47 / 0.43 / 0.46              | 28.0 / 25.3 / 25.4         | 130                      | 56                 |
| follow3p (60 s) | 0.51 / 0.40 / 0.45              | 25.3 / 22.7 / 23.2         | 116                      | 62                 |
| overhead (60 s) | 0.33 / 0.32 / 0.34              | 18.4 / 18.3 / 18.9         | 0                        | 10                 |

A second run (60 s, fpv and follow3p, with sampled CPU profiles) gave `cull` 0.49 / 0.42 / 0.42 (fpv) and
0.45 / 0.43 / 0.45 (follow3p).

**On real Chalet the switches do not measurably change the `cull` section.** It is 0.3–0.5 ms per frame with
or without them, within the on / on2 spread. The picks the pass leaves are real (116–223 of the drawn chunks per
pass in the player views; none in the overhead, whose ortho view holds the whole map), and other views finish
them rarely: 13–27 finishes per 240 frames (the minimap draws its cached tiles and hides the map in its live
pass). But while a round plays the camera moves little per frame, so unit 106's LOD slack already skips most
picks, and what is left of the pass is the visit of all 1,345 chunks and the per-instance work of visible
groups. In the sampled CPU profiles the culler does not reach the top functions in any variant (`applyGroup`
0.4–0.5 % self); the frame is the renderer's (`setProgram`, uniform `upload`, `projectObject`, the minimap).

The in-page cull check on the same map (copies of the culler, an 800-step random walk with jumps, as unit 106)
gives 0.097 ms per incremental pass against 0.134 for the full pass, 29 picks left per pass on average and 30
finishes at 0.39 ms in all.

What does hold on real data is the garbage: the pass allocates no numbers or lists any more (see the
synthetic heap profile above); the scavenges that cost lands in are spread over the frame and not attributed
to `cull`.

## Look parity

Every pass stays exact, by construction and by test:

- `engine.cullCheck` (A: the incremental culler with both switches, B: the full pass with `cullGrid` off) now
  compares A's own view after every pass, skipping only the index of chunks whose pick it left, and, at random
  (35 % of the passes), finishes A's left picks as another view would and compares the whole state, levels
  included. Mock map, stress scene and real Chalet R04 (800 steps): **0 mismatches** (spec 46).
- Unit tests on wide-cell synthetic maps (below) and the unit 106 walks with the switches on and off.

Spec 86 real, Chalet R04, `R6_86_INT=1 R6_86_EXT=1`,
`R6_86_EXP={"off":{"cullBins":false,"cullInside":false},"same":{}}`: each view shot as shipped (`after`),
with both switches off, and as shipped again (**repeat**). Pixel difference against `after` (8-bit RGB):

| View        | off: mean / max / share > 8 | repeat: mean / max / share > 8 |
| ----------- | --------------------------- | ------------------------------ |
| chalet-int1 | 0 / 0 / 0 %                 | 0 / 0 / 0 %                    |
| chalet-ext1 | 0.019 / 1 / 0 %             | 0.052 / 1 / 0 %                |

The off images differ from the shipped ones less than the repeat does, which is the condition for defaulting a
switch on. The images stay under `%TEMP%`.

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
no left picks as its chunks have no per-item LODs). Spec 86's mock test and spec 24's first three tests pass;
spec 24's stress fps check failed at 22.8 fps while another worker's real-data run held the GPU (the known
machine-load failure, see CLAUDE.md). Real data: spec 46 (cull check 0 mismatches), spec 86 and spec 91
pass. Spec 91 with `R6_91_EXP` on / off, Chalet R04 overhead per floor: the same draws and triangles on every
floor (B 1,038 / 6.29 M, 1F 1,572 / 9.26 M, 2F 1,698 / 9.25 M, R 1,431 / 6.35 M); the GPU-synced ms (on / off:
26.8 / 28.1, 58.4 / 53.6, 72.9 / 79.2, 78.5 / 75.9) swing both ways with the shared GPU.

## Switches

| Switch       | Default | What                                                                                                                    |
| ------------ | ------- | ----------------------------------------------------------------------------------------------------------------------- |
| `cullBins`   | on      | Merged chunks outside the view's frustum (by chunk bin or own sphere) leave their per-item LOD pick to `prepareRender`. |
| `cullInside` | on      | Instanced groups wholly inside the frustum skip the per-instance frustum test (needs `cullGrid`).                       |

`engine.experiment({ cullBins: false, cullInside: false })` restores unit 106's pass; `{ reset: true }` restores the
defaults. `engine.cullCheck` reports `meanChunksDeferred`, `finishes`, `finishMs` (the finishes' own time, not in
`gridMs`) and `meanGroupsInside`.

## Known gaps

- **No measurable gain in the live `cull` section on Chalet** (see "Real data"): the switches cut the
  synthetic pass by about 30 %, but while a round plays the LOD slack already skips most of the picks they
  leave. They stay on because they are exact and cost nothing measurable; the allocation fixes are the part
  that holds on real data. The culler is about 2 % of the frame's CPU there; the frame is the renderer's.
- **Every chunk is still visited** on Chalet's map-wide cell: the visibility test runs for all 1,345 chunks,
  only the LOD pick of the ones outside the frustum is left. Skipping the visit would leave `mesh.visible`
  stale for the RSM, picking and the caps.
- **Other views pay the left picks.** A render of the scene by another camera (the minimap when it draws the
  whole scene rather than its tiles, the sun-bounce RSM, a static shadow refresh) finishes them in its own
  frame. That frame costs what the pass used to cost; the others cost less.
- **`cullFastDist` off keeps a second copy of the per-item pick** (`chunkLevelsHypot`), to keep the default
  path free of `Math.hypot` and boxed numbers.
- **Groups partly in the frustum** still test every instance.
