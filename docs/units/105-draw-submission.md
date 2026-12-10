# Unit 105: draw submission

Unit 46 left the CPU as the limit in most views: `engine.profile`'s `scene` section (three's traversal and
draw submission through ANGLE) dominates the frame, and every draw pays three's whole per-draw path. This
unit cuts draws and per-draw CPU work in three places, each behind an `engine.experiment` switch:

| Switch         | Default | What                                                                                    |
| -------------- | ------- | --------------------------------------------------------------------------------------- |
| `prepassBatch` | on¹     | The opaque chunks' depth pre-pass in a few batch draws instead of one draw per chunk.   |
| `sideVariants` | on      | Transparent double-sided materials draw their two passes without re-deriving a program. |
| `deviceMerge`  | on      | A gadget model's static parts merged per material: a reinforcement in 2 draws, not 110. |

`engine.experiment({ reset: true })` turns all three back to their defaults. The state returned by
`engine.experiment` carries each one's stats (`prepassBatch`, `sideVariants`, `deviceMerge`).

In short (details under "Numbers"):

- Clubhouse and Villa at 90 s draw 1,110–1,190 fewer calls in first person and follow3p (about 2,800 →
  1,650); Chalet draws 150–430 fewer a view.
- The every-frame program re-derivations of transparent double-sided pairs are gone.
- The image is unchanged (specs 86, 91 and 36).
- The pre-pass batches cost 83–175 MB of GPU memory.
- Times were not resolved on the shared machine this ran on. The clearest case, Villa's first person, went
  from 47–48 to 35 ms of `scene` CPU. Nothing reached 60 fps here.

## What changed

### Chunk depth pre-pass in a few draws (`engine/map/depthBatch.ts`, switch `prepassBatch`)

Unit 46's depth pre-pass gives every opaque merged chunk a depth-only child, so each chunk in view costs a
second draw (200–600 a frame on real maps, each through three's whole per-draw path). Now:

- When the map has loaded (the chunk culler exists), the chunks' positions are copied once into one shared
  vertex buffer, and their indices into a few index buffers, one segment per chunk: a batch per side
  (front / double) and per kind (static chunks, and chunks with per-item LODs whose index the culler
  rewrites). Chalet: 4 batches for 412 chunks.
- Each render, a batch draws **exactly the chunks three draws in colour this render**: it reads the opaque
  render list (three's own visibility, layer, frustum and program-gate decisions) and draws those chunks'
  segments in one call (`WEBGL_multi_draw`; without it, a plain loop of `drawElements` with nothing
  re-bound). The first range goes through three's own draw; the rest run in the batch's `onAfterRender`,
  where three's program, vertex array and state are still bound.
- A segment holds the chunk's current index content: LOD0, or the culler's per-item LOD index, rewritten
  (a sub-range upload) when its version or draw range changes.
- Same material object as the per-chunk children (colour writes off, polygon offset 1 / 2), the same
  positions, the root's matrix: the same depth values. The batches sit at render order −1 on the pre-pass
  layer (main camera only), like the children.
- Built in the first render of a chunk in any view once the load has finished; the arrays captured at
  registration (the chunks' own are released on upload) are dropped then. Not built if `prepassBatch` is
  off at that moment: the children draw for that map.
- A chunk the batch cannot cover (its arrays already released, a transform of its own, an index that is
  neither LOD0 nor the culler's) keeps its child. A batch draws only in a render whose opaque list holds it
  (a nested render reads another list: no depth there rather than the wrong chunks). A chunk drawn in
  colour but missing from a batch just has no pre-pass: the pre-pass only saves shading, it never changes
  the image.
- `foliagePrepass` still decides which pre-pass kinds draw; `prepassBatch` only changes how chunk depth
  is submitted (the children come back when it is off). The switch API unit 102 uses is unchanged.

Cost: a second copy of the covered chunks' positions on the GPU (12 B a vertex) and their indices (4 B
each), and the per-item-LOD indices on the CPU. Chalet: 412 chunks, 5.35 M vertices, 4.75 M indices:
**83 MB of GPU memory and 17 MB of CPU memory** (`engine.experiment` → `prepassBatch.gpuBytes`, `cpuBytes`);
Clubhouse 175 MB and 33 MB, Villa 165 MB and 31 MB.
On a 5 GB card shared with other apps that is not nothing; the switch frees nothing once built (it only
hides the batches), so a memory-tight PC starts with it off: ¹ since the integration batch, off on the hardware
detection's low tier (unit 107) or with 8 GB of RAM or less (`engine/memoryDefaults.ts`).

### Transparent double-sided materials (`engine/EngineSideVariants.ts`, switch `sideVariants`)

three draws a transparent `DoubleSide` material in two passes, back faces then front faces. Before each pass
it writes `material.side` and sets `needsUpdate`, and the version bump makes `setProgram` re-derive the
program (parameters, cache key) on both passes of every such draw, every frame. On real rounds that is the
weapon attachments' glass (unit 46: about 6 derivations a frame).

Now each pass draws through a **side variant**: `Object.create(material)` with its own id, uuid and
listeners and a fixed `side`, so three keeps one program per variant. Everything else reads through the
prototype, live. The variant's version is the original's minus the pass bumps, so a real `needsUpdate`
still reaches it. Which draws: the render list is read when three finishes it (before any draw, while every
material still has its own side), and a draw of a listed transparent `DoubleSide` material (not
`forceSinglePass`, not a `ShaderMaterial`) arriving with `side` Back or Front is a pass of the pair. Same
object, same order (back, then front), same program (same cache key), one pair of variants per object kind
(plain, instanced, skinned, batched). Disposing the original disposes its variants.

### Device gadgets in fewer draws (`characters/deviceMerge.ts`, switch `deviceMerge`)

A gadget model is the game's GLB, cloned per device. A reinforcement is 110 part meshes over 2 materials,
so every reinforcement on screen cost 110 draws: 457 device draws in Chalet's overhead at 60 s.

Now a model's static parts are merged per material (and per everything else that picks a program or a pass:
shadows, render order, layers, attribute layout) into one mesh added to the loaded template, so every clone
carries it: a reinforcement draws in 2. The parts stay in the model, hidden while the switch is on:

- Raycasts (which ignore `visible`) still hit the parts; the merged mesh does not raycast, and bounds are
  unchanged.
- The destruction layers' material swaps (reinforcement cuts, barricade holes) visit every mesh of the
  model, the merged ones included.
- The merged copy has the parts' attributes, values and triangles in the same order. The game's GLBs share
  one interleaved buffer per model; the copy is de-interleaved. A part with a transform of its own is baked
  (positions and normals in float), and skipped when it is mirrored or has tangents.
- Skinned models (drones: bones move) and the subtrees of spinning nodes are left alone.

Instancing across devices was not needed: after the merge a reinforcement is 2 draws, and the 15 gadget
devices of Chalet's overhead cost 18–30 draws together (445–457 before).

The merge is done once per model on a copy of the loaded template (`mergedDeviceSource`); world devices
clone that copy. The shared template stays as loaded, because held gadgets (`fpItems.gadgetWeapon`) and
shields build their own meshes from every mesh in it.

## Numbers

Spec 46 (`real round: per-pass`), every time and view, one session per map, interleaved:
`R6_46_EXP={"old":{"prepassBatch":false,"sideVariants":false,"deviceMerge":false},"same":{}}`,
`R6_46_FRAMES=120`. "old → new" is everything off against the shipped state measured right after it; in
brackets the shipped state measured first (`base`, right after the seek).

**The machine was shared** with 10 other worktrees' Electron apps on one Quadro P2200 (5 GB, 3.8–4.4 GB in
use, GPU at 100 %), so frames ran at 2–33 fps instead of unit 46's 33–55, and the same state measured twice
moved by 2–5× (Chalet 90 s fpv: 13.5 and 4.6 fps). **Draws and program keys are exact; fps, GPU and CPU
times are mostly not resolved by these runs** and need an idle machine (see "What is left").

**Chalet R04:**

| Time  | View     | Draws       | fps                | GPU p10            | CPU p50            | `scene` CPU        | Keys every frame |
| ----- | -------- | ----------- | ------------------ | ------------------ | ------------------ | ------------------ | ---------------- |
| 30.04 | fpv      | 746 → 517   | 2.6 → 8.0 (2.7)    | 48.1 → 49.8 (53.0) | 25.7 → 29.2 (53.8) | 71.1 → 21.4 (35.9) | 0 → 0            |
| 30.04 | follow3p | 915 → 585   | 8.9 → 8.2 (6.7)    | 51.4 → 89.5 (60.8) | 41.5 → 45.1 (29.1) | 30.1 → 32.5 (23.6) | 0 → 0            |
| 30.04 | overhead | 1,317 → 888 | 10.7 → 10.9 (9.4)  | 53.9 → 53.6 (74.5) | 31.9 → 40.8 (41.6) | 27.9 → 34.4 (30.8) | 0 → 0            |
| 60    | fpv      | 1,174 → 906 | 9.6 → 8.6 (4.2)    | 53.0 → 54.4 (53.1) | 39.9 → 38.8 (39.4) | 29.3 → 27.8 (60.3) | 3 → 0            |
| 60    | follow3p | 1,268 → 940 | 8.2 → 7.8 (3.3)    | 86.0 → 94.7 (85.4) | 45.2 → 58.6 (41.0) | 31.7 → 39.0 (69.4) | 0 → 0            |
| 60    | overhead | 1,358 → 927 | 14.4 → 11.0 (12.2) | 48.0 → 48.2 (58.8) | 51.7 → 67.9 (70.0) | 40.1 → 55.4 (53.8) | 0 → 0            |
| 90    | fpv      | 543 → 395   | 21.1 → 4.6 (13.5)  | 30.5 → 35.8 (31.5) | 32.5 → 31.4 (33.6) | 24.9 → 20.9 (22.8) | 7 → 0            |
| 90    | follow3p | 650 → 422   | 23.6 → 10.3 (11.8) | 30.6 → 66.3 (32.2) | 35.8 → 38.5 (25.4) | 26.4 → 23.1 (16.6) | 0 → 0            |
| 90    | overhead | 1,382 → 949 | 10.1 → 8.2 (13.4)  | 35.4 → 31.8 (29.8) | 63.2 → 91.1 (46.7) | 51.7 → 72.8 (38.3) | 0 → 0            |

How to read these:

- **Draws: −148 to −433 per main view.** fpv and follow3p lose the chunk pre-pass draws (≈200 → 4) and
  the device parts; the overhead (no pre-pass there) loses the device parts: 445–457 gadget draws → 18–30.
- **Keys every frame** counts the program keys three re-derived in every profiled frame: the two passes of
  a transparent double-sided material (weapon attachment glass and tints in first person). They are gone
  in every new run. Keys that come and go (minimap tiles re-rendered with the map's materials, destruction
  variants compiling as holes appear) are left out: they depend on what happens during the 120 frames and
  show up in both states.
- Times: in the table no direction survives the noise; the alternating runs below look at it again.

**Alternating runs, Chalet at 60 s.** Three old / new pairs (old first) in the overhead and in first
person, then a first-person run in a drift-balanced order (new, old, old, new, new, old, old, new). Each
cell lists the runs in order:

| View           | State | `scene` CPU (ms)       | CPU p50 (ms)           |
| -------------- | ----- | ---------------------- | ---------------------- |
| overhead       | old   | 50.2, 61.0, 30.4       | 63.6, 68.9, 42.6       |
| overhead       | new   | 39.6, 40.0, 25.7       | 53.4, 52.5, 35.2       |
| fpv            | old   | 21.1, 21.3, 32.4       | 27.5, 27.7, 40.2       |
| fpv            | new   | 22.3, 25.2, 38.7       | 29.7, 33.1, 50.8       |
| fpv (balanced) | old   | 32.2, 38.1, 33.1, 35.1 | 42.1, 46.6, 42.3, 47.0 |
| fpv (balanced) | new   | 21.5, 35.1, 46.3, 42.7 | 26.3, 42.9, 58.1, 53.8 |

- Overhead: new is lower in every pair (−5 to −21 ms of `scene` CPU, −7 to −16 ms of CPU p50) although it
  always ran second. It is the Chalet view that lost the most draws (−431).
- First person: not resolved. The first three pairs favour old, but the load rose through that half of the
  run and new always ran second. In the balanced run the same state moves by 25 ms; the means are 36.4 ms
  (new) and 34.6 ms (old) of `scene` CPU.
- The every-frame program keys are gone in every new run (old: 3 keys ×240, the glass pair). Occasional
  keys remain in both states: minimap tiles re-rendered with the map's materials, and destruction variants.

**Clubhouse R03 and Villa R04 at 90 s** (one session per map, drift-balanced order old, new, new, old:
`R6_46_EXP={"old1":<all off>,"new1":{},"new2":{},"old2":<all off>}`). Each cell lists the two old runs, then
the two new ones.

Clubhouse R03:

| Time | View     | Draws                     | fps                     | GPU p10                 | CPU p50                 | `scene` CPU              | Keys every frame |
| ---- | -------- | ------------------------- | ----------------------- | ----------------------- | ----------------------- | ------------------------ | ---------------- |
| 90   | fpv      | 2,774/2,776 → 1,661       | 18.0, 7.7 → 20.7, 21.7  | 37.6, 43.1 → 32.4, 31.8 | 52.2, 64.3 → 44.7, 43.7 | 44.6, 105.5 → 37.2, 36.5 | 8 → 0            |
| 90   | follow3p | 2,961 → 1,805/1,807       | 14.8, 14.2 → 16.4, 16.9 | 40.4, 44.6 → 39.9, 44.2 | 61.6, 62.9 → 56.8, 55.2 | 55.1, 57.5 → 48.7, 47.1  | 2 → 0            |
| 90   | overhead | 1,825/1,827 → 1,825/1,827 | 20.4, 19.7 → 23.7, 18.9 | 39.0, 33.3 → 31.5, 33.2 | 42.0, 47.3 → 40.6, 48.8 | 36.2, 42.2 → 35.1, 43.7  | 0 → 0            |

Villa R04:

| Time | View     | Draws                     | fps                     | GPU p10                 | CPU p50                 | `scene` CPU             | Keys every frame |
| ---- | -------- | ------------------------- | ----------------------- | ----------------------- | ----------------------- | ----------------------- | ---------------- |
| 90   | fpv      | 2,809 → 1,621/1,623       | 16.5, 16.1 → 21.6, 21.7 | 37.5, 36.4 → 30.7, 33.9 | 56.4, 57.3 → 42.9, 43.3 | 47.4, 48.4 → 35.1, 35.4 | 0 → 0            |
| 90   | follow3p | 2,836/2,838 → 1,647/1,649 | 15.1, 19.9 → 17.8, 17.9 | 48.0, 35.1 → 44.2, 46.9 | 58.5, 47.0 → 49.3, 46.5 | 50.4, 38.6 → 40.5, 38.0 | 0 → 0            |
| 90   | overhead | 2,741/2,743 → 2,341/2,343 | 11.5, 13.8 → 14.1, 12.7 | 50.1, 55.4 → 58.5, 65.6 | 63.3, 64.5 → 62.8, 67.3 | 68.9, 59.2 → 54.7, 61.7 | 0 → 0            |

- **Draws: −1,110 to −1,190 in first person and follow3p on both maps.** Clubhouse first person: the
  pre-pass's 469 chunk draws become 4 batch draws, and the device draws go from 753 to 102. Villa first
  person: 437 chunk pre-pass draws → 4, devices 885 → 132. Villa's overhead: devices 542 → 142. Clubhouse's
  overhead at 90 s draws no reinforcements (71 device draws, none merged: projectiles, barricades, Black
  Eyes, drones), so it is unchanged.
- **Time:** in Villa's first person both new runs beat both old runs, with old measured first and last:
  `scene` CPU 47.4 / 48.4 → 35.1 / 35.4 ms, CPU p50 56.4 / 57.3 → 42.9 / 43.3 ms, fps 16.5 / 16.1 → 21.6 /
  21.7. Clubhouse's first person and follow3p read the same way (about −8 ms of `scene` CPU on average, one
  old outlier of 105 ms aside). Villa's follow3p and overhead and Clubhouse's overhead are mixed. These are
  the clearest time results here, but they come from a shared machine: an idle-machine run should confirm
  them.
- **Memory:** the pre-pass batches take 175 MB of GPU memory and 33 MB of CPU memory on Clubhouse (629
  chunks), and 165 MB and 31 MB on Villa (656 chunks).

## Same look

- **Spec 86** (`R6_86_EXP={"off":<all three off>,"same":{}}`; Chalet R04, Clubhouse R02, Outback R02, 12
  views, clean frames): all three off against the shipped state differs by at most 1/255 in every view
  (mean ≤ 0.02), the same as the repeat run (max 1/255, mean ≤ 0.04). No pixel differs by more than 8.
- **Spec 46 screenshots** (`R6_46_SHOTS=1`, Chalet at 60 s): old against new differs by at most 3/255
  (first person 1, follow3p 3, overhead 0). The new state against its own repeat differed by more. The
  overhead holds the merged reinforcements. This run used a build from before the last review fixes;
  specs 86, 91 and 36 ran on the final one.
- **Spec 91** (Chalet R04, overhead per floor, `R6_91_EXP={"old":<all three off>,"same":{}}`): below the
  top HUD bar every floor is the same to 1/255. The only pixels that differ sit in the top bar, a pulsing
  highlight on one operator portrait caught at another phase. Draws per floor: B 1,469 → 1,038, 1F
  2,332 → 1,572, 2F 2,458 → 1,698, roof 2,191 → 1,431. B draws 30 k more triangles (6.26 → 6.29 M): a
  merged model is culled as a whole, where the parts were culled one by one.
- **Spec 36 gadget close-ups** (Chalet R04 at 20, 40, 60 and 90 s, 28 close-ups of gadgets, drones,
  barricades and a projectile; `R6_36_EXP={"off":<all three off>,"same":{}}`): all three off against the
  shipped state shot right after it is the same to 1–3/255 in the 3D view of every gadget close-up (three
  wall reinforcements, a hatch reinforcement, a Shock Wire, a Claymore, a Zoto canister). The few pixels
  that differ elsewhere are in the corner minimap and on name tags, which redraw on their own timers.

- **Integration batch, quiet machine (2026-12-10).** Spec 86 with the three switches off (`old105`, same rounds
  and views): mean ≤ 0.02/255, no pixel over 8 levels, as the repeat. Spec 46 player views (Chalet R04 and
  Clubhouse R03 at 60 s, names hidden): off against the repeat is identical to 1–3/255 in first person,
  follow3p and overhead.

All three switches are on by default.

## Tests

- `engine/map/depthBatch.test.ts`: the build waits for the culler, then covers every chunk with one
  segment (shared positions, rebased indices, layer, render order −1); each render draws exactly the chunks
  in the opaque list, contiguous segments as one range, the rest by multi-draw or a plain loop; per-item LOD
  segments follow the culler's index, its version and draw range; the switches bring the children back;
  one batch per side; chunks with released arrays or a transform of their own keep their children.
- `engine/EngineSideVariants.test.ts`: the two passes draw through two stable variants in the same order and
  sides, with a version that moves only on a real `needsUpdate`; renders of a root object (the minimap's
  tiles) are covered too; one pair per object kind; materials not listed as double-sided, single-pass and
  shader materials, shadow passes and the switch off are left alone; disposing the original disposes the
  variants.
- `characters/deviceMerge.test.ts`: parts merged per material (same triangles and order), clones carry the
  merge, the merged copy never raycasts and bounds are unchanged, the switch flips templates and live
  instances, skinned models, spinning subtrees, mirrored, hidden and transparent parts are left alone,
  transforms are baked, Uint32 indices past 65,535 vertices, interleaved parts copied as plain attributes;
  `mergedDeviceSource` merges a cached copy and leaves the template as loaded.
- e2e (real data with the reference rounds above, on the shared machine): `46-frame-cost` real round
  (Chalet, Clubhouse, Villa, all A/B runs above) ✓, `86-look-parity` ✓, `91-overhead-floors` ✓,
  `36-gadgets` mock and real (with `R6_36_EXP`) ✓, `46-frame-cost` stress scene (mock, `R6_46_FRAMES=40`)
  ✓, `24-engine`: 3 of 4 ✓. The stress scene's fps check fails under this machine's load: 28.1 and 29.5
  fps against 58, and master's build failed the same check back to back (20.4 and 28.2 fps).

## What is left

- **Times on a quiet machine (measured in the integration batch, 2026-12-10).** Spec 46 on the integration
  branch at 60 s, paused, with the three switches off (`old`) between the shipped state (`new`) and a repeat
  (`same`), nothing else on the P2200. CPU / GPU p50 per frame (ms) and draws:

  | Round         | View     | `new`              | `old`              | `same`      |
  | ------------- | -------- | ------------------ | ------------------ | ----------- |
  | Chalet R04    | fpv      | 17.3 / 16.9 · 908  | 19.9 / 18.4 · 1176 | 17.3 / 16.8 |
  | Chalet R04    | follow3p | 18.4 / 17.3 · 942  | 18.8 / 17.3 · 1270 | 18.5 / 17.1 |
  | Chalet R04    | overhead | 14.2 / 17.5 · 927  | 18.7 / 19.0 · 1358 | 15.6 / 17.7 |
  | Clubhouse R03 | fpv      | 19.6 / 19.8 · 768  | 20.3 / 20.1 · 1025 | 19.4 / 19.8 |
  | Clubhouse R03 | follow3p | 19.4 / 17.8 · 822  | 21.1 / 19.1 · 1093 | 19.9 / 18.5 |
  | Clubhouse R03 | overhead | 29.9 / 30.2 · 1936 | 28.7 / 29.0 · 1934 | 32.5 / 31.4 |

  Where draws fall (250–430 fewer), CPU falls 0.4–4.5 ms; Clubhouse's overhead draws the same either way and
  moves only within the repeat's noise. That is 2–11 µs a draw, the low end of the earlier estimate.
- **The pre-pass batch's memory** (83–175 MB of GPU memory on Chalet, Villa and Clubhouse; the positions
  are about three quarters of it). The chunks keep their own buffers for colour. Sharing one position
  buffer between colour and depth would need the chunks built into shared buffers at map load. Turning the
  switch off after the build only hides the batches; it frees nothing. Memory-tight PCs start with it off
  (`engine/memoryDefaults.ts`).
- **What still costs draws** (Chalet at 60 s, new state):
  - Map chunks in colour: most of what is left (about 700 of fpv's 906). Fewer draws there means
    per-material multi-draw over shared chunk buffers (a map-load change; unit 106 owns culling and
    uniforms).
  - Tactical caps in the overhead: 226 draws on Chalet (193 geometry × material pairs,
    `tactical/caps.ts`), 585 on Clubhouse and 509 on Villa at 90 s, one mesh per cap. They could be merged
    per material like the device parts.
  - Characters: 20–34 draws a pawn (about 146 in the overhead), skinned, one per part material.
  - Drones: 18–20 draws for 11–13 drones, skinned, left out of the device merge.
  - The cut-out (alpha-tested) pre-pass: about 113 draws, mostly instanced already.
- **One unexplained crash.** One early A/B run threw inside three's texture upload during the shadow
  pass (`Cannot read properties of undefined (reading 'width')`): a compressed texture whose mip data had
  been released after upload was uploaded again (the case `map/textures.ts` describes). A debug run that
  toggled every switch of this unit, with a check for textures due for a re-upload, did not reproduce it,
  and none of the later runs hit it. The cause is not found.
