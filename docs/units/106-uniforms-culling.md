# Unit 106 — uniform uploads and culling cost

Branch `batch/106-uniforms-culling`. Goal: cut three CPU costs paid every frame (or every few frames) while a
real round plays, without changing what is drawn:

- the per-draw uploads of array uniforms (the light pool's leftovers);
- the map culler's full pass over every instanced group and merged chunk;
- the two timed scene walks (the lighting hook scan and the instancing-variant rescan).

Each change sits behind an `engine.experiment` switch that is **on** by default (see "Look parity").

## Where the time went (before)

Real Chalet R04 (`Match-2026-11-25_20-06-26-22976`), t = 60 s, playing, 1600×900 high, spec 46 with
`R6_46_PLAY=1`. The machine was loaded by other runs, so the absolute numbers are high; the shares are what
matter.

| Section         | fpv                                   | follow3p                      |
| --------------- | ------------------------------------- | ----------------------------- |
| `cull`          | 1.43 ms per frame (max 10.4)          | 2.95 ms per frame (max 110)   |
| `scan:variants` | 4.3 ms per run, every 500 ms (max 14) | 11.4 ms per run, every 500 ms |
| `scan:lit`      | 1.05 ms per run, every 100 ms         | 2.2 ms per run, every 100 ms  |

(`scan:variants` here is inflated by the profiler bug described under "Profiler: nested regions".)

In a sampled CPU profile of the same stretch, three's uniform `upload` was 9.9 % of the renderer's CPU; of
that, the array setters (`flatten`, `uniform4fv`, `uniformMatrix4fv`) were about 1 % of the renderer's own
CPU. Their cost is mostly elsewhere: every call is a command for Chromium's GPU process (512–576 bytes of
floats), and the measurements below count about 2,400 of them per frame.

**The light pool was already off the per-draw path.** Unit 65 moved the light records into the `r6LightTex`
data texture (`lightingClusters.ts`), so the 15 % of CPU unit 46 measured for `setValueV4fArray` + `flatten`
is gone. What is left of the light pool's uniforms is the effect-light slots (`r6FxLights`, 32 vec4, on every
hooked program) and, with the sun shadow, three's `directionalShadowMatrix`. three keeps a per-program value
cache for every single-value uniform but none for arrays, so these two arrays are sent on every material
switch (`refreshMaterial` in `setProgram`), a few hundred times per render, although they change at most once
per render.

## What changed

### Array uniforms sent only when they change (`lightUniformCache`, `engine/EngineUniformCache.ts`)

- three's pure-array uniform objects (`PureArrayUniform`) get the per-program cache three's single uniforms
  have: the setter compares the new values with the last ones sent to that program and skips the GL call when
  they are equal.
- GL keeps uniform values per program and three builds one uniform object per program and name, so the cache
  is exact: the program holds the same values either way.
- Only float, int and uint vectors and float matrices are cached. Sampler arrays are never skipped: three
  allocates texture units in upload order.
- Programs are caught as three creates them (the `push` of `renderer.info.programs`, three's program list, is
  wrapped; it is re-wrapped after a context restore) and patched on their first `getUniforms()`, after the link,
  so nothing waits for a link.
- Off: the setter clears its cache and sends every upload, as before. `engine.profile` reports
  `uniformCache: { skipped, sent }` per frame.

### Incremental map culling (`cullGrid`, `engine/map/cullGrid.ts`, `map/culling.ts`)

The culler re-ran its whole pass whenever the camera moved, which is every frame while a round plays: the
cell test, then every instanced group (per-instance distance, LOD and frustum test, packing) and every merged
chunk (per-item LOD pick). With the switch on, the pass gives the same result with less work:

- **Cell member lists.** Each culling cell lists its groups and chunks, built once per culler. After the cell
  test only members of visible cells, members with no cell, and members drawn after the last pass are visited.
  A member of a hidden cell fails the same test in the full pass, and a member that was drawn is visited so it
  gets hidden.
- **Hidden stays hidden.** A visited group or chunk that fails its test and was not drawn after the last pass
  is skipped: its state (LOD counts, mesh `count` / `visible`) is already what the full pass would write.
- **LOD slack.** Each merged chunk with per-item LODs remembers the camera position, LOD scale and ortho
  distance of its last pick, and the distance the camera can move before any item's effective distance could
  cross one of its switch distances (an item's distance to the camera changes by at most the camera's own move,
  so the bound is exact, with a small margin for rounding). Until the camera moves that far, the levels are the
  ones the pick would return, and the pick is skipped.
- `invalidate()` (destruction, the shadow-map refresh), the `all` pass and passes with LOD off (`gameK <= 0`)
  run the full pass, which also rebuilds the "drawn after the last pass" lists.
- The per-instance logic of a group and the per-chunk state writes are the original code, moved into
  functions (`groupOk`, `applyGroup`, `chunkVisible`, `applyChunk`), so both paths write the same state.
- `engine.profile` now has a `cull` section, and `CullStats.grid` reports incremental / full passes, members
  visited and slack skips.

### Culler distances by `Math.sqrt` (`cullFastDist`, `map/cullGrid.ts` `sqrtLen`)

- The culler measured every distance (per group, per instance twice, per chunk and per chunk item) with
  `Math.hypot`. In V8 that is about ten times slower than `Math.sqrt(x*x + y*y + z*z)`: 50–60 ns a call
  against 5 (2 M calls in Node: 97–137 ms against 10–15 ms), because it rescales its arguments to avoid
  overflow and underflow, which distances in metres never reach.
- On Chalet the per-item LOD pick of the ~830 drawn merged chunks is most of the pass, one distance per item.
- The two differ at most in the last bits (unit test: within 4e-16 relative over 10,000 random vectors). A LOD
  pick or a draw-distance test could only differ for a distance within that of a switch distance.
- Its own switch, so the cull check (`cullGrid` on against off) compares passes with the same distance
  function and stays exact; off restores `Math.hypot`.

### Profiler: nested regions (`EngineProfile.ts`)

`profileMark` now returns what it interrupted and `profileResume(token)` restores both the open section and
the enclosing region's resume target. Before, the profiler kept one `prevLabel`: a mark nested in another
region (the variant rescan runs inside the minimap's `minimap` region, from the minimap's scene render) left
`prevLabel` pointing at itself, so the minimap's own `profileResume()` re-opened `scan:variants` and charged
the rest of `sys:tactical` to it. The baseline `scan:variants` times below are inflated by that; the A/B runs
use the fixed profiler.

### Event-driven scene scans (`scanEvents`, `engine/sceneScans.ts`)

Two scans walked the whole scene (about 7,900 objects on Chalet) on a timer:

- the lighting rig's hook scan (`lighting.ts` `scanObjects`, every 100 ms): lit materials of new objects
  outside the map get the lighting hook and receive the sun shadow;
- the instancing-variant rescan (`EngineVariants.ts`, every 500 ms): which materials are drawn by both
  instanced and plain meshes.

With the switch on:

- `Object3D.add` / `attach` / `remove` are wrapped once on the prototype and report to listeners (`clear` and
  `removeFromParent` go through them);
- the hook scan visits only the subtrees added since its last run, at the same 100 ms cadence. It marks every
  object it visits (`userData.r6Lit`) and never revisits a marked one, so a full walk would find nothing beyond
  those subtrees: the same objects get hooked at the same time;
- the variant rescan runs only when an instanced mesh, or a mesh using a material an instanced mesh uses, was
  added or removed, still at most every 500 ms;
- both still do a full walk every 2 s (`SAFETY_SCAN_MS`), for changes that are not add / remove events
  (a material swapped in place).

## Measurements

Spec 46 real round, `R6_46_PLAY=1 R6_46_TIMES=60 R6_46_BENCH=0`, 1600×900 high, 240 profiled frames per row,
each row played from t = 60 s. Per view, interleaved in one session: **default** (all on), **off**
(`lightUniformCache`, `cullGrid`, `cullFastDist`, `scanEvents` all off: the old paths) and **repeat** (all on
again, the noise floor).

**The machine was saturated** while these ran: a dozen other Electron instances from other work (CPU at
80–95 %), frames 100–1,000 ms apart. fps and frame intervals are noise here (default and repeat differ by up to
3×) and are not quoted. CPU sections are per-frame means in ms; where default and repeat agree and off is
outside both, the difference is taken as real.

### Chalet R04 (`Match-2026-11-25_20-06-26-22976`)

| Section (ms per frame)        | fpv: default / repeat / off | follow3p: default / repeat / off | overhead: default / repeat / off |
| ----------------------------- | --------------------------- | -------------------------------- | -------------------------------- |
| `scene`                       | 133.7 / 130.9 / **367.3**   | 106.0 / 41.7 / 136.4             | 52.9 / 53.0 / **319.4**          |
| `minimap`                     | 83.4 / 17.7 / **208.8**     | 45.5 / 56.2 / **124.0**          | –                                |
| `cull`                        | 1.63 / 0.34 / 2.05          | 1.28 / 0.85 / 1.92               | 0.71 / 0.60 / 0.55               |
| `scan:variants`               | 1.61 / 1.55 / 3.20          | 1.03 / 0.33 / 1.60               | 0.74 / 1.06 / 2.26               |
| `scan:variants` runs (of 240) | 83 / 97 / 136               | 65 / 39 / 81                     | 56 / 83 / 154                    |
| `scan:lit`                    | 0.42 / 0.67 / 1.83          | 0.46 / 0.16 / 1.20               | 0.31 / 0.48 / 1.43               |
| `scan:lit` per run            | 0.4 / 0.7 / 1.9             | 0.5 / 0.2 / 1.7                  | 0.3 / 0.5 / 1.5                  |
| array uniforms skipped / sent | 2,507 / 16                  | 2,533 / 15                       | 1,363 / 8                        |
| array uniforms sent (off)     | 2,419                       | 2,323                            | 1,332                            |

- **Array uniforms.** About 2,400 `uniform4fv` / `uniformMatrix4fv` calls per frame in first and third person
  (1,300 in the overhead), and 99.4 % of them repeat the values the program already holds. With the cache, 8–16
  per frame remain. The counts are exact (not timing).
- **`scene` and `minimap`.** Where default and repeat agree (fpv and overhead `scene`), off is 2.7× and 6×
  slower; the minimap, which draws the map again, follows. On this machine Chromium's GPU process is the
  bottleneck (one core at 100 %, the GPU's 3D engine idle), so 1.2 MB per frame of uniform commands less is
  worth more than their renderer-side cost; on an idle machine the gain will be smaller. Clubhouse's overhead
  shows no drop for the same cut in calls (below), so take these factors as "under this load", not as a
  speed-up to expect. Per-switch attribution
  was not measured (see "Known gaps"); the cache is the only change on that path.
- **`cull`.** Default and repeat average 0.99 (fpv) and 1.07 ms (follow3p) against 2.05 and 1.92 ms off, about
  half. In the last profiled fpv pass the incremental culler visited 103 of 217 instanced groups, and 399 of the
  834 drawn chunks kept their LOD levels by the slack. The overhead (game LODs off in ortho) always runs the
  full pass: no change. The cull check on copies of this map's culler, 800 random steps: full pass 0.318 ms per
  step with `Math.hypot`, 0.153–0.17 ms with `Math.sqrt`, 0.126–0.15 ms incremental; 0 mismatches.
- **Scans.** The lighting hook scan costs about a quarter per run (0.2–0.7 ms against 1.5–1.9 ms). The variant
  rescan runs a third to a half less often and per frame costs about half. It still runs about once a second
  while playing: something adds or removes instanced meshes (or meshes with their materials) that often.

### Clubhouse R03 (`Match-2026-11-22_17-54-36-21624`)

Same method, a later session, the machine even busier (single frames up to 24 s; means swing with them).

| Section (ms per frame)        | fpv: default / repeat / off | follow3p: default / repeat / off | overhead: default / repeat / off |
| ----------------------------- | --------------------------- | -------------------------------- | -------------------------------- |
| `scene`                       | 225.7 / 83.1 / **396.7**    | 69.0 / 72.0 / **152.1**          | 56.1 / 61.9 / 49.5               |
| `minimap`                     | 26.6 / 53.9 / **86.3**      | 25.5 / 23.4 / **51.0**           | –                                |
| `cull`                        | 0.13 / 1.63 / 0.30          | 1.42 / 1.21 / 2.18               | 1.38 / 1.56 / 1.36               |
| `scan:variants`               | 0.82 / 0.28 / 1.33          | 0.20 / 0.23 / **1.05**           | 0.35 / 0.32 / 0.59               |
| `scan:variants` runs (of 240) | 77 / 21 / 75                | 17 / 20 / 75                     | 21 / 20 / 53                     |
| `scan:lit` per run            | 0.2 / 0.1 / 1.6             | 0.1 / 0.1 / 1.1                  | 0.1 / 0.1 / 1.0                  |
| array uniforms skipped / sent | 2,228 / 4                   | 3,211 / 25                       | 1,952 / 26                       |
| array uniforms sent (off)     | 1,964                       | 3,365                            | 1,964                            |

- **Array uniforms**: the same picture as Chalet. 99 % or more of the calls are repeats, and 4–44 per frame
  remain.
- **`scene` and `minimap`.** In follow3p, default and repeat agree, and off is 2.1× (`scene`) and 2.1×
  (`minimap`) slower. In fpv, off is above both, but default and repeat are 2.7× apart. **In the overhead there
  is no difference**: the cache removes the same 1,950 calls per frame, but `scene` stays the same. So the
  uniform calls are not always what holds the frame back. The large `scene` drops are real where they show,
  but under this load they depend on what else the GPU process is waiting on; an idle-machine A/B is still
  owed (see "Known gaps").
- **`cull`**: follow3p 1.2–1.4 ms against 2.2 ms off. fpv is noise (0.13 against a repeat of 1.63). Overhead
  is the same: it is the full pass, as on Chalet. The cull check on this map's culler (106 cells), 800 random
  steps:
  - 549 steps ran incrementally;
  - they visited 95 of 245 instanced groups and 1,403 of 1,572 chunks on average;
  - about 220 chunks per step kept their LOD levels by the slack;
  - 0.24 ms per step against 0.32 ms for the full pass (both with `Math.sqrt`);
  - 0 mismatches.
- **Scans.** The variant rescan runs about 20 times in 240 frames with events on, about every 2 s here: the
  safety walk. Without events it runs 53–75 times (every 500 ms). The fpv default row's 77 runs are a period of
  scene changes; the repeat shows 21. The lighting hook scan costs 0.1–0.2 ms per run against 1.0–1.6 ms.

## Look parity (spec 86)

Spec 86 real, `R6_86_INT=1 R6_86_EXT=1`, Chalet R04 and Clubhouse R02 (the spec's views come from player eye
poses; this Clubhouse round gave no exterior pose), each view shot as shipped (`after`), with all four
switches **off**, and as shipped again (**repeat**), in one session after the eye adaptation settled. Pixel
difference against `after` (8-bit RGB, 960 × 540):

| View           | off: mean / max / share > 8 | repeat: mean / max / share > 8 |
| -------------- | --------------------------- | ------------------------------ |
| chalet-int1    | 0 / 0 / 0 %                 | 0 / 0 / 0 %                    |
| chalet-ext1    | 0.007 / 1 / 0 %             | 0.047 / 1 / 0 %                |
| clubhouse-int1 | 0.000 / 1 / 0 %             | 0.000 / 1 / 0 %                |

The off images differ from the shipped ones by no more than the repeat does: at most one level in a channel,
and on Chalet's exterior less often than the repeat (something in that view changes between shots, with or
without the switches). The metered and adapted EV are equal across the three. The luminance stats are equal on
the interiors; on Chalet's exterior they differ in the fourth digit, and off is closer to shipped than the
repeat is. That is the
condition for defaulting a switch on, so all four are on. An earlier exterior-only run on Chalet gave the
same picture. The images were looked at (no names or HUD in the clean frames) and stay under `%TEMP%`.

## Tests

Unit tests (colocated):

- `map/cullGrid.test.ts`: cell member lists; slack semantics; on six synthetic maps (6 × 6 cells, 220 groups,
  160 chunks, half with per-item LODs, breakables, backdrop, items without a cell or with a missing cell), a
  400-step random camera walk with jumps, FOV changes, ortho views, clip height, breakables / backdrop
  toggles, LOD scale changes, `all` passes, `invalidate()` and destruction flips gives **no difference** between
  the incremental pass and the full pass in any drawn state (per LOD instance count, packed matrices and upload
  signature, mesh `count` / `visible`, chunk visibility, levels, index and draw range, dynamic index content,
  stats), with more than 80 incremental passes, slack skips, and fewer members visited than the full pass; the
  same with `cullFastDist` off; `sqrtLen` against `Math.hypot`; a culled cell's drawn groups get hidden; turning
  `cullGrid` off and on again re-picks LOD levels (this caught a stale-slack bug). Mutating the culler (a
  dropped hide, a stale slack) makes the check fail.
- `EngineUniformCache.test.ts`: three's own `WebGLUniforms` on a fake GL context: repeated equal arrays reach GL
  once, changed ones every time, structured uniforms, samplers untouched, the switch off sends everything,
  programs caught from the renderer's list and patched on first use.
- `sceneScans.test.ts`: add / attach / remove / clear notify once each; `AddedRoots` (first and safety walks, the
  added subtrees still in the scene, overflow, switch off, after dispose); `InstancedChangeWatch` (instanced
  meshes, meshes sharing their materials, other scenes ignored, recorded with the switch off).
- `EngineProfile.test.ts`: nested profile regions charge each section its own time.

E2E (mock): spec 46 "stress scene: incremental culling matches the full pass" (the cull check on the stress
scene), spec 38, spec 70's mock test and spec 24's first three tests pass. Spec 24's stress fps check times out
on this machine on master too, run back to back. Spec 65 has only a real-data test. Real data: spec 46 with
the cull check (0 mismatches on both maps) and spec 86, see "Measurements" and "Look parity".

## Switches

| Switch              | Default | What                                                                                            |
| ------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `lightUniformCache` | on      | Per-program cache for array uniforms (`r6FxLights`, `directionalShadowMatrix`, …).              |
| `cullGrid`          | on      | Incremental map culling: cell member lists, hidden-stays-hidden, per-chunk LOD slack.           |
| `cullFastDist`      | on      | The culler's distances by `Math.sqrt` instead of `Math.hypot` (about 10× cheaper in V8).        |
| `scanEvents`        | on      | Lighting hook scan and instancing-variant rescan driven by scene add / remove events (2 s net). |

`engine.experiment({ lightUniformCache: false, cullGrid: false, cullFastDist: false, scanEvents: false })` restores
the old paths;
`{ reset: true }` restores the defaults.

Test hooks: `engine.cullCheck({ steps, seed })` runs the incremental culler and the full pass side by side on
copies of the loaded map's culler over a random camera walk and returns the differences
(`map/cullCompare.ts`). Spec 46: `R6_46_PLAY=1` measures each real view while playing from its time (each
variant from the same time); with `R6_46_CPUPROF=1` and `R6_46_EXP` it takes one CPU profile per variant.

## Known gaps

- **Merged chunks are not culled by cell on maps with many materials.** Chalet's merged items need more draw
  groups than the 700-draw budget allows per cell, so `chooseChunking` falls back to one map-wide cell
  (`CELL_SIZES` ends in Infinity) that is always visible: every one of its 1,345 chunks is visited every pass
  (the cull check: 1,345 of 1,345 on average, against 73 of 217 instanced groups). Only the LOD slack and the
  cheaper distances help there. Skipping the per-item pick for chunks outside the main frustum would not be
  exact: the minimap draws them with the main view's levels.
- **The LOD slack is per chunk**: the smallest margin over all its items, so a chunk with many items holds its
  levels only for small camera moves. Per-item slack would cost about as much as the pick it saves.
- **Instanced groups in view are re-tested per instance every pass** (distance, frustum, LOD, packing). Only
  hidden groups are skipped.
- **The safety walks.** A material swapped in place on an object already in the scene (not an add / remove)
  is seen by the next full walk, at most 2 s later, where the timers saw it within 100 / 500 ms. The lighting
  hook never re-hooks an object it marked, with or without events, so this only matters for the variant
  rescan (programs, not the image).
- **Per-switch attribution.** The A/B turns all four switches off together. The `scene` / `minimap` drop follows
  the uniform counts on Chalet (fpv, overhead) and Clubhouse (follow3p). Clubhouse's overhead removes as many
  calls and shows no drop. It was not measured per switch. On a quiet machine (integration batch, spec 46 at
  60 s, paused, all four off against the shipped state and a repeat), the four save 0–1.6 ms of CPU p50:
  Chalet fpv 18.6 → 17.3 ms (repeat 17.3), follow3p 19.7 → 18.4 (18.5), overhead 14.1 → 14.2 (15.6); Clubhouse
  fpv 20.2 → 19.6 (19.4), follow3p 21.0 → 19.4 (19.9), overhead 30.6 → 29.9 (32.5). The overheads are within the
  repeat's noise.
- **On Chalet the variant rescan still runs about once a second while playing** with `scanEvents`, against
  every 500 ms without; on Clubhouse it runs only at the 2 s safety walk. Something in the Chalet round adds or
  removes instanced meshes, or meshes with their materials, that often. Probably the overhead / minimap cap twins (`tactical/caps.ts`: twins come and go with the drawables
  they shadow, and instanced and plain twins share one material, which makes it mixed) and decal batches; those
  changes do need a rescan, so cutting the rest means changing those paths, not the watch.
- **Characters.** In the playing profiles, `computeBoundingSphere` / `applyBoneTransform` are about 4 % of CPU:
  character work, left to unit 103.
- **Machine load.** All real-data numbers come from a machine running a dozen other Electron instances (CPU at
  90 %+): frame intervals are long and noisy, and only interleaved comparisons in one session are meaningful.
