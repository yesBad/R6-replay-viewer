# Unit 116: map chunk draw submission

Draw submission is the largest CPU cost of a played frame. The `scene` section takes about 14.5 ms of CPU on
Chalet R04, and each draw costs about 2–11 µs through three's `renderObject` / `setProgram`. Merged map chunks
are most of the first-person draws. Chalet falls back to one map-wide cell ('mixed' chunking): there is one
chunk per (material, category), except that the heaviest materials are split on a 48 m grid. Maps chunked by
cell (manifest or grid mode) have many chunks per material.

This unit draws the chunks of one material that three draws back to back as **one** item: three draws the first
chunk as always, and the rest go out in one `WEBGL_multi_draw` call. The image is the same: same program,
uniforms, vertex data, triangles and order.

| Switch                        | Default | What                                                                                              |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| `mapLoad: { chunkShare }`     | on      | A material's merged chunks share one vertex array (load time: takes effect on the next map load). |
| `chunkMultiDraw` (experiment) | on      | A run of a material's chunks in three's sorted opaque list is drawn by its first item.            |

`engine.experiment({ reset: true })` turns `chunkMultiDraw` back on. The state returned by `engine.experiment`
carries `chunkMultiDraw: { on, …chunkSubmitStats() }`.

## What was built

All files are in `apps/desktop/src/renderer/src/features/engine/`.

### Shared vertex arrays (`map/chunkShare.ts`, `map/prepare.ts`, `mapLoader.ts`)

After the merge (in the map worker), `shareChunkVertices` groups the merged chunks by material and vertex
paint, in chunk order, with at most 4 M vertices per group. Pieces, procedural, breakable and element chunks are
left out: their material changes with destruction. For every group of two chunks or more, it copies the chunks'
positions, normals, uvs and colours one after another into one set of arrays:

- each chunk's arrays become views of its range (so `data.positions` and the rest still hold just its
  vertices);
- its LOD0 index and its per-item LOD `fixed` / `ranges` are rebased onto the group's vertices;
- `data.share = { group, vbase, nv }` records where it sits.

The worker transfers each group's buffer once. `mapLoader` makes one set of `BufferAttribute`s per group and
gives them to every chunk of the group (`geometry.userData.r6Share`). Each chunk keeps its own index buffer, so it
draws exactly as before: same vertex values, same triangles in the same order. The culler, the shadow pass and
the destruction system see no difference.

`map/depthBatch.ts` (unit 105's pre-pass batches) captures a shared chunk's own range of the positions and
rebases its segments by `base - vbase` (an additive change).

### One multi-draw per run (`map/chunkSubmit.ts`, `Engine.ts`)

`buildChunkSubmit` (at load, after the culler exists) makes a **batch** per shared group. The batch is a GL
element buffer that this module owns; three never sees it. It holds a segment per member chunk:

- the chunk's LOD0 index as built;
- for a chunk with per-item LODs, a second region for the culler's dynamic index.

`installChunkSubmit` wraps the renderer's render lists, so every sorted list (main view, minimap, tiles,
overhead) gets `collapseOpaque` right after three's sort. Every run of consecutive opaque items that are chunks of
one batch drawn with the same material is collapsed like this:

- The first item stays in the list and three draws that chunk itself, as always. Its `group` carries the run:
  its own draw range, the members, and the other members' ranges.
- The other members' items leave the list.
- The member chunks' `onAfterRender` (installed at build) draws the run's other ranges in one
  `multiDrawElementsWEBGL` call (without the extension, a plain loop of `drawElements`). Three's program,
  uniforms, vertex array (the shared vertex buffers) and render state are still bound. The element buffer is
  the only binding it changes, and it is put back afterwards.
- Index ranges that continue each other are merged into one range.

Why the image is the same:

- **Program and uniforms.** Every member is a plain mesh under the map root with an identity matrix (checked at
  build), drawn with the same material, so per-object uniforms are equal. Runs only merge items whose object
  and material have the prototype `onBeforeRender` hooks.
- **Vertices.** The members share them.
- **Triangles.** A member's LOD0 region holds its index as built. Its dynamic region is rewritten
  (`bufferSubData`, before the next batch draw) when the culler's index version or draw range changes. A chunk
  on an index the batch does not hold keeps its own item and ends the run.
- **Order.** Members are drawn in three's list order.
- **Which chunks draw.** Three still decides: visibility, layers, frustum and the program gate run before the
  sort, so only items already in the sorted list are merged.

Other readers of the list:

- `map/depthBatch.ts` stamps the merged members through the first item's `group.r6Members`, so the depth
  pre-pass still covers them.
- The program gate and the side variants run at `finish`, before the sort.
- ClipUse sees the first chunk with its material, the same program key.

Robustness:

- The first draw of any batch uploads all of the map's batch indices, so no CPU copy waits for a batch's first
  run.
- A lost context (`webglcontextlost`) stops merging for batches whose buffer it took.
- Unloading the map frees the buffers and clears the pooled runs.

## Numbers

**Stress scene (mock, spec 46 `stress`, `R6_46_FRAMES=60`, `R6_46_EXP={"off":{"chunkMultiDraw":false},"on":{…true}}`;
shared machine, 13 workers).** The scene has 1,124 chunks (grid chunking). 225 of them are in 66 shared groups
of two or more; the rest are alone in their material.

| Pose        | Draws off → on | CPU p50 off → on (ms) | `scene` CPU mean off → on (ms) |
| ----------- | -------------- | --------------------- | ------------------------------ |
| aerialOrbit | 1,230 → 1,145  | 100.4 → 35.9          | 72.9 → 34.7                    |
| street      | 1,275 → 1,195  | 47.7 → 30.2           | 39.9 → 32.5                    |
| inside      | 868 → 841      | 20.7 → 19.0           | 19.3 → 16.9                    |

- **Draws.** The draw counts are exact: 27–85 fewer per pose, 19–23 runs per render merging 116–124 chunk
  items.
- **Times.** These come from a machine shared with a dozen Electron apps and are not resolved: off always ran
  first.

**Real round (Chalet R04): real-data timing pending coordinator run.** No real run could take the shared GPU lock
within two hours, so the per-pass numbers are not in. The planned run is spec 46 `real round: per-pass` with
`R6_46_PLAY=1 R6_46_TIMES=60 R6_46_FRAMES=120`. It uses drift-balanced `R6_46_EXP`:
`{"old1":{"chunkMultiDraw":false},"new1":{"chunkMultiDraw":true},"new2":{"chunkMultiDraw":true},"old2":{"chunkMultiDraw":false}}`.
Read the draws, CPU p50 and `scene` CPU per view, and `chunkMultiDraw` in the experiment state (batches,
members, runs, merged). Chalet's 'mixed' chunking has one chunk per material except the heaviest materials, so
fewer chunks merge there than on maps chunked by cell (Clubhouse, Villa).

## Same look

- **Exact by construction.**
  - Shared vertices hold the same values (a copy) and every chunk keeps its own triangles in order.
  - A merged run is drawn with the program, uniforms and state three set for its first member. The other
    members are drawn after it in list order, from a copy of their current indices.
- **Spec 86 pending.** The spec 86 A/B (`R6_86_EXP={"off":{"chunkMultiDraw":false},"same":{}}`, Chalet R04) has
  not run (GPU lock; see Numbers). Spec 83's new `chunkOld` variant is old chunks in a separate launch:
  `mapLoad.chunkShare` off, `chunkMultiDraw` off. It gives the cross-launch image diff and the memory A/B of
  the whole unit: `R6_83_VARIANTS=chunkOld,mem`.

Both switches are on by default. If spec 86 shows a visible difference against its repeat, turn
`chunkMultiDraw` off by default in `map/chunkSubmit.ts` (`chunkSubmitFlags`).

## Memory

- **Vertex arrays: nothing added.** The shared arrays replace the chunks' own.
- **Indices.**
  - Groups past 65,535 vertices turn their chunks' 16-bit indices into 32-bit (`widenedBytes`).
  - The batch index adds a second GPU copy of every member's LOD0 indices, plus a dynamic region per
    per-item-LOD chunk (`gpuBytes`).
  - The batch index's CPU copy is dropped at the first batch draw (`cpuBytes`).
- **Stress scene.** 4.63 M batch indices, 10.1 MB of GPU memory (16-bit), 1.0 M shared vertices.
- **Chalet.** Spec 83 (`chunkOld` against `mem`) is pending with the other real runs.

## Tests

- `map/chunkShare.test.ts`:
  - a material's chunks become views of one set of arrays with the same content;
  - LOD0 and per-item LOD indices are rebased, and indices widen to 32-bit past 65,535 vertices;
  - groups are keyed on vertex paint; ineligible and element chunks are skipped; the vertex cap is respected;
  - a lone chunk is left alone.
- `map/chunkSubmit.test.ts`:
  - one batch per shared group;
  - runs draw through their first item in list order, with contiguous ranges merged and the multi-draw byte
    offsets as expected; the element buffer is put back; without the extension, a plain loop of draws;
  - left alone: other materials, chunks with hooks, and everything with the switch off;
  - a chunk on an index the batch does not hold keeps its item and starts the next run;
  - per-item LOD regions follow the culler's index, and LOD0 is never rewritten;
  - the depth pre-pass batch stamps every merged member and captures the shared positions' own range;
  - the list hook installs and uninstalls, and a lost context stops merging;
  - dispose clears the pooled runs.

## Known gaps

- **Draw attribution.** `engine.drawStats` (`R6_46_DRAWS=1`) wraps `renderBufferDirect`, so a run's extra
  ranges (drawn in `onAfterRender`) fall outside its per-draw counters and GPU queries. `renderer.info` counts
  them: one call per run.
- **CPU memory of always-merged members.** Three releases a chunk's own index array when it uploads it, which
  happens on the chunk's first draw by three: the shadow pass, or any render where it is alone or first in a
  run. A chunk that only ever draws merged and casts no shadow keeps its array (`heldIndexBytes` in the stats).
- **Chalet's chunking.** With multi-draw, splitting a material into more cells no longer costs draws when the
  cells are adjacent in the sorted list. A higher merged draw budget (finer culling, fewer triangles) is a
  follow-up.
