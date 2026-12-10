# Unit 118: the overhead view

The orthographic overhead (`C`) is the heaviest view in triangles: 6.0–6.2 M on Chalet R04 while playing (889–954
draws, CPU p50 15.4–18.4 ms, GPU p50 17.6–19.3 ms), and on Clubhouse R03 earlier docs measured ~30 ms of CPU and of
GPU with 1,936 draws and 9.5–9.8 M triangles. This unit takes two costs out of it, each behind an
`engine.experiment` switch:

| Switch            | Default | What                                                                                                                   |
| ----------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `capMerge`        | off     | The section caps of the map's merged chunks drawn in a few merged draws over the depth batches, not one draw a cap.    |
| `overheadPrepass` | off     | The overhead camera lays down depth for the viewed floor's opaque chunks first, so the floors under it are not shaded. |

`engine.experiment({ reset: true })` turns both back to their defaults (`tactical/overheadFlags.ts`); the state
`engine.experiment` returns carries both.

In short:

- Both switches work and are pixel-identical on the mock map (overhead, both floors, every switch state against a
  repeat: 0 changed pixels). On the mock's 1F the overhead's cap draws fall from 6 to 3.
- **Real-data timing is pending a coordinator run.** This unit's real-data runs waited 2 h for the shared GPU lock
  and never got it, so there are no Chalet or Clubhouse numbers and no spec 91 image diff yet. Both switches
  therefore ship **off**; the commands to measure them and the rule for turning them on are under "Numbers".

## What changed

### Merged section caps (`tactical/caps.ts`, switch `capMerge`)

The overhead and the minimap cut the map at the viewed floor and close every cut solid with a "cap twin": a back-face
copy of each map mesh in one flat material (unit 27). Every twin whose geometry straddles the cut is a draw: 226 cap
draws on Chalet, 585 on Clubhouse and 509 on Villa (unit 105's count).

Most of those twins shadow the map's merged chunks, and unit 105's depth batches (`engine/map/depthBatch.ts`) already
hold every opaque chunk's positions in one vertex buffer and its triangles as one index segment per chunk. Now:

- `SectionCaps.show` decides, as before, which caps show (source visible, geometry straddling the cut). A cap whose
  source is a chunk the depth batches cover goes into that batch's **merged cap draw** instead of its twin: one mesh
  per depth batch, in the caps group, sharing the batch's `BufferGeometry` (so its GPU buffers and vertex array), in
  the cap material, at the map root's matrix relative to the world root (the twins' matrix for a chunk, which has no
  transform of its own).
- In its `onBeforeRender` the merged draw tests each member chunk's bounding sphere against the camera's frustum (the
  test three makes for each twin), syncs the chunk's segment with its current index (`DepthBatches.segmentFor`: the
  per-item-LOD chunks' segments are rewritten when the culler changed them, as for the pre-pass), and draws adjacent
  segments as one range: the first through three's own draw, the rest in one `WEBGL_multi_draw` call in
  `onAfterRender` (the depth batches' technique).
- Instanced props, breakable chunks (destruction variants), piece chunks and anything else the depth batches do not
  cover keep their twins. So do all caps when the batches were not built (`prepassBatch` off at load: memory-tight
  PCs) or the map is gone: `DepthBatches.live` checks the batches are still in their map, and a dispose listener on
  the batch geometry drops the merged draws when the map unloads.
- If a chunk's segment cannot mirror its index at render time after `show` accepted it (its index changed in between
  into one longer than the segment; not seen, the culler keeps a chunk within its segment), that cap is skipped for
  that frame and drawn by its twin from the next `show` on.

Exactness: the merged draw rasterises the same triangles (the segment holds the chunk's current index content), from
positions copied bit for bit from the chunk's, under the same model matrix, in the same material and program, with
the same clipping. Only the order of the cap triangles among themselves changes (three sorted twins front to back
within the material; a merged draw goes in segment order). The cap colour depends on the fragment's map position
alone (wall tone inside the building footprint, ground tone outside), so even two exactly coincident caps paint the
same colour whichever wins. The image diff below checks it.

The per-frame allocation in `show` is gone as well: the twins were iterated as `Map` entries (a fresh `[src, twin]`
array per twin per call, 1,717 on Chalet: unit 104 measured 61 KB a frame), and an unbounded map allocated its
default extent. The twins now live in an array of records that also carries the z range (no second map).

### Slab depth pre-pass for the overhead camera (`engine/map/depthBatch.ts`, `tactical/index.ts`, switch `overheadPrepass`)

Unit 46's depth pre-pass is for the main perspective camera only (`PREPASS_LAYER`): a full pre-pass in the overhead
measured a net loss (1.5 ms on Chalet, before unit 105 put the chunk pre-pass into a few batch draws). Looking down
on a cut floor, the surfaces that cover others are the viewed floor's own slabs and walls; the floors underneath are
covered, not covering. Now:

- The depth batch meshes are also on a new layer, `SLAB_PREPASS_LAYER` (6), which only the overhead camera enables
  (the per-chunk pre-pass children and the cut-out cards stay on `PREPASS_LAYER` alone; the minimap cameras get
  neither).
- `setDepthSlab(camera, { near, far })` gives a camera a view-depth slab: in its renders a batch draws depth only for
  the drawn chunks whose bounding box reaches into the slab. The overhead sets it every frame to the viewed floor,
  from the cut down to 0.3 m under the floor base (`slabOf(eyeZ, clipZ, dimZForFloor(…))`, the minimap tiles' slab):
  chunks wholly under the floor (or wholly above the cut) get no pre-pass. The test is the box's centre and
  half-extents along the camera-space z row of the root's matrix (`boxInSlab`), a dozen flops a chunk.
- Deactivating the overhead clears the slab and the layer.

Pixel-identical by construction, like the main camera's pre-pass: the pre-pass draws a subset of the chunks three
draws in colour this render, with depth pushed back by a polygon offset, so the real draw of the same surface still
passes and only surfaces behind it fail before shading. Leaving chunks out only costs shading.

### Rescans of the instancing variants (unit 106's question)

Unit 106 suspected the cap twins of triggering the instancing-variant rescan about once a second on Chalet
(`engine/EngineVariants.ts`: an instanced mesh, or a mesh in a material instanced meshes use, added or removed). The
caps add or remove a twin only when a rescan of the map tree finds a source mesh appear or go, and the tactical hook
now counts it (`tactical().caps.added` / `removed`). By construction a twin comes or goes only when its source mesh
was itself added to or removed from the map tree, and that change marks the watch dirty on its own (instanced
sources always, plain ones whenever their material is also used by instanced meshes). So the caps do not cause
rescans that would not happen anyway, and merging (which keeps the twins and adds the merged meshes once per map)
neither starts nor stops any. On the mock round the counters stay at 11 added and 0 removed over the session. The
Chalet answer needs the real run: spec 46 prints the `tactical` hook (with `caps`) at each overhead time, and
growing `added` / `removed` counts between 30 s and 60 s would point at the map tree changing, not at the caps.

## Numbers

Mock round (`mock:1`, overhead, paused at 60 s; `engine.profile` draw calls, `tactical().caps`):

| Floor | Switches | Caps shown | Merged | Cap draws | Frame draws |
| ----- | -------- | ---------: | -----: | --------: | ----------: |
| 1F    | off      |          6 |      0 |         6 |         126 |
| 1F    | both on  |          6 |      4 |         3 |         124 |
| 2F    | off      |          3 |      0 |         3 |         135 |
| 2F    | both on  |          3 |      2 |         2 |         136 |

With both on the frame adds one draw for the overhead pre-pass batch (one depth batch on the mock map). The mock map
is small (5 batched chunks), so it shows the mechanism, not the gain. On a real map the chunk caps among the 226
(Chalet) to 585 (Clubhouse) cap draws fall to one draw per depth batch holding a shown cap (Chalet has 4 batches);
how many of the cap draws are chunk caps rather than instanced props is not measured yet (`tactical().caps.merged`
against `capsShown` in the real run).

**Real data: pending a coordinator run.** The runs this unit queued (spec 46 per pass on Chalet R04 and Clubhouse R03,
spec 91 on Chalet) waited the 2 h limit for the shared GPU lock and were stopped. To measure, from `apps/desktop`
after `npx electron-vite build`, under the GPU lock, with `source .cache/realenv.sh` and `R6_SHOTS_CACHE` set:

```
# per round (R6_SHOTS_ROUND = Chalet R04, then Clubhouse R03); base = shipped (both off), drift-balanced
R6_46_TAG=u118 R6_46_VIEWS=overhead R6_46_TIMES=30.04,60 R6_46_PLAY=1 R6_46_BENCH=0 \
R6_46_EXP='{"on":{"capMerge":true,"overheadPrepass":true},"merge":{"capMerge":true},"prepass":{"overheadPrepass":true},"on2":{"capMerge":true,"overheadPrepass":true},"off2":{}}' \
  npx playwright test 46-frame-cost.spec.ts -g "real round: per-pass" --retries=0

# look: every floor, screenshots per variant (R6_SHOTS_OUT/overhead-<floor>-<variant>.png) and synced bench
R6_OVH_PICKS=0 R6_91_EXP='{"off":{},"on":{"capMerge":true,"overheadPrepass":true},"same":{}}' \
  npx playwright test 91-overhead-floors.spec.ts --retries=0
```

Turn `capMerge` on when spec 91 shows `on` no further from `off` than `same` is, and the draw count falls; turn
`overheadPrepass` on only if, in addition, it lowers the overhead's GPU p10 / p50 on both Chalet and Clubhouse
(`tactical/overheadFlags.ts` `OVERHEAD_FLAGS`, this table, the switch table in `docs/DEVELOPMENT.md`).

## Look

Mock overhead, 1F and 2F, canvas screenshots: off against both on, off against a repeat of off, on against a repeat
of on: 0 changed pixels in all six pairs. Real maps (spec 91): pending, see above.

## Known gaps

- Instanced props keep one twin draw each (their instances live in per-placement buffers; merging them would mean a
  second copy of their vertices per instance).
- The merged draws need the depth batches: with `prepassBatch` off at load (memory-tight PCs) every cap is a twin.
- The overhead pre-pass covers the batched chunks only; cut-out cards and instanced props get none in the overhead.
- `depthBatchStats().rewrites` also counts the segment syncs the merged caps make.
