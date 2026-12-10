# Unit 116: map chunk draw submission

Draw submission is the largest CPU cost of a played frame. The `scene` section takes about 14.5 ms of CPU on
Chalet R04, and each draw costs about 2–11 µs through three's `renderObject` / `setProgram`. Merged map chunks
are most of the first-person draws. Chalet's 806 (material, category) keys are over the merged draw budget
(700), so its chunking is one map-wide cell (`grid` with no cell size): one chunk per (material, category). Maps
chunked by cell (manifest or a finite grid) have many chunks per material.

This unit draws the chunks of one material that three draws back to back as **one** item: three draws the first
chunk as always, and the rest go out in one `WEBGL_multi_draw` call. The image is the same: same program,
uniforms, vertex data, triangles and order.

| Switch                        | Default | What                                                                                              |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| `mapLoad: { chunkShare }`     | on      | A material's merged chunks share one vertex array (load time: takes effect on the next map load). |
| `chunkMultiDraw` (experiment) | on      | A run of a material's chunks in three's sorted opaque list is drawn by its first item.            |

`engine.experiment({ reset: true })` turns `chunkMultiDraw` back on. The state returned by `engine.experiment`
carries `chunkMultiDraw: { on, …chunkSubmitStats() }`. In e2e runs, `R6_EXPERIMENT` at launch sets both switches
before the first map load (`applyLaunchChunk`, as spec 83's `chunkOld` variant does).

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

**Real round (Chalet R04, spec 46 `real round: per-pass`, `R6_46_PLAY=1 R6_46_TIMES=60 R6_46_FRAMES=120`,
drift-balanced `R6_46_EXP` old1 / new1 / new2 / old2).** `engine.cullCheck` found no mismatch. Chalet has
little to merge: 7 shared groups of 2 chunks (14 members), 82,884 shared
vertices, 271,503 batch indices, 0.54 MB of GPU memory. Each render merges 4–5 runs of 2 (8–10 chunk items), so
about 5 draws a render are saved.

| View     | Draws old1 / new1 / new2 / old2 | CPU p50 (ms)              | `scene` CPU mean (ms)     |
| -------- | ------------------------------- | ------------------------- | ------------------------- |
| fpv      | 983 / 1,035 / 1,001 / 621       | 30.8 / 28.8 / 28.8 / 25.4 | 21.1 / 19.4 / 19.2 / 17.6 |
| follow3p | 697 / 999 / 1,011 / 1,011       | 25.5 / 31.4 / 29.4 / 30.9 | 17.3 / 21.3 / 20.9 / 21.1 |
| overhead | 957 / 955 / 957 / 955           | 23.6 / 21.8 / 21.8 / 22.0 | 18.0 / 16.5 / 16.6 / 16.8 |

The round plays during the measurement, so the views' content (and draw count) moves between variants by far more
than 5 draws. The A/B does not resolve a change on Chalet, in either direction. The gain is on maps chunked by
cell (the stress scene above), and it is what makes a finer chunking affordable on Chalet (see Known gaps).

## Same look

- **Exact by construction.**
  - Shared vertices hold the same values (a copy) and every chunk keeps its own triangles in order.
  - A merged run is drawn with the program, uniforms and state three set for its first member. The other
    members are drawn after it in list order, from a copy of their current indices.
- **Spec 86 (Chalet R04: three interior views and one exterior view).** `R6_86_EXP={"off":{"chunkMultiDraw":false},"same":{}}`
  against the shipped `after`. Pixels differing from `after` (of 518,400; none by more than 8 levels):

  | View | off    | same (repeat) |
  | ---- | ------ | ------------- |
  | int1 | 0      | 0             |
  | int2 | 23,266 | 32,845        |
  | int3 | 1      | 2             |
  | ext1 | 26,960 | 6,109         |

  `off` against `same` differs by 54,618 and 21,174 pixels on int2 and ext1: the repeat's own spread (exposure
  adaptation, `adapt` 90.26 / 90.35 / 90.40). Within the repeat's noise; no visible difference.
- **Spec 83 (`chunkOld` in a separate launch).** See Memory.

Both switches stay on by default.

## Load time

Spec 90 (Chalet R04, `R6_ML_EXP={"noShare":{"mapLoad":{"chunkShare":false}},"share":{"mapLoad":{"chunkShare":true}}}`,
one reload each after the first load). The sharing pass runs in the worker's prepare step and the batch build in
`buildChunks`:

| Phase (ms)      | noShare reload | share reload | first load (share) |
| --------------- | -------------- | ------------ | ------------------ |
| `workerPrepare` | 2,295          | 2,298        | 2,352              |
| `workerTotal`   | 3,840          | 3,792        | 3,872              |
| `merge`         | 2,092          | 2,029        | 2,163              |
| `buildChunks`   | 60             | 57           | 32                 |

Load time does not grow. The reloads' totals (24.7 s, then 15.1 s) differ by their program compile wait
(11.2 s, then 1.3 s): the first reload compiles what the second finds cached.

## Memory

- **Vertex arrays: nothing added.** The shared arrays replace the chunks' own.
- **Indices.**
  - Groups past 65,535 vertices turn their chunks' 16-bit indices into 32-bit (`widenedBytes`).
  - The batch index adds a second GPU copy of every member's LOD0 indices, plus a dynamic region per
    per-item-LOD chunk (`gpuBytes`).
  - The batch index's CPU copy is dropped at the first batch draw (`cpuBytes`).
- **Stress scene.** 4.63 M batch indices, 10.1 MB of GPU memory (16-bit), 1.0 M shared vertices.
- **Chalet (spec 83, `R6_83_VARIANTS=chunkOld,mem`, separate launches).**

  | Variant                  | GL buffers | GL buffer bytes | Map geometry CPU bytes | JS heap used (B) |
  | ------------------------ | ---------- | --------------- | ---------------------- | ---------------- |
  | `chunkOld` (both off)    | 8,271      | 565,050,440     | 20,769,782             | 165,192,964      |
  | `mem` (shipped: both on) | 8,256      | 565,629,902     | 20,769,782             | 164,432,356      |

  15 fewer GL buffers (the shared vertex arrays) and 0.58 MB more buffer memory (the batch indices: 0.54 MB).
  Map geometry CPU memory is unchanged. Process private bytes move within launch-to-launch noise. Screenshots
  across the two launches: mean difference 0, no pixel off by more than 8 levels (max 5; within one launch, max 1).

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
  - dispose clears the pooled runs;
  - launch options set both switches in e2e runs only.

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
