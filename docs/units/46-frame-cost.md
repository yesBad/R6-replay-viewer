# Unit 46 — frame cost

After unit 38 (lighting), the stress scene on the high preset no longer held 60 fps. The coordinator
measured 26.5 fps and 20.9 ms per synced frame on merged main. On this machine the base (`phase4-frame`)
measured 35–54 fps and 13.6–17.3 ms, depending on machine load. The e2e
`24-engine.spec.ts` › "stress scene (~20k instances / ~11M tris) holds 60 fps" failed.

It passes again with its thresholds unchanged. Final run: aerial 66.3 fps / 12.7 ms, street
71.0 / 12.3, inside 92.2 / 9.8. Real maps look the same: the main view draws the same objects with the
same programs and uniforms. On real Outback, settled screenshots differ by a mean of 0.3 levels or less.
The differences are isolated speckles along the minimap's floor cut, plus 1–3 single edge pixels from
draw order (see "Same look").

The time was not in shading. It was in three's per-draw CPU path:

- **Program re-derivation.** Every material used by both an instanced and a plain mesh had its program
  re-derived (`getProgram`: parameters, cache key, uniform list) at every switch, about 1,000 times a
  frame on the stress scene.
- **The minimap.** It drew the whole scene a second time, about 15 times a second. It drew it with a
  clipping plane, which is another program key, so it flipped every material to its clipped program
  and back each time.

## What was built

All files are in `apps/desktop/src/renderer/src/features/`.

### Per-pass profiler and switches (`engine/EngineProfile.ts`, `engine/Engine.ts`)

- **`FrameProfiler`** splits real rAF frames into labelled sections. Each section gets CPU ms, and GPU ms
  from one `EXT_disjoint_timer_query_webgl2` query per section. The sections are:
  - `snapshot` and `sys:<id>`
  - `minimap`, nested in `sys:tactical`
  - `camera`, `frame-event`, `lighting`
  - `scene` and `post:meter|ssao|bloom|composite`
- `profileMark` / `profileResume` let code outside the loop (the minimap) open a nested section.
- **Test hook `engine.profile({frames})`.** It returns the sections plus draw calls, triangles,
  program-key derivations per frame (with the top materials), and the aux-cull and clip-warm stats.
  `lightingShader.ts` only gained the `programKeyCalls` counter, bumped in the hooked materials'
  `customProgramCacheKey`.
- **Test hook `engine.experiment({...})`.** It switches the pieces below off and on for interleaved A/B
  runs in one session:
  - `variants`, `aux`, `nearCut`, `clipUse`
  - `minimap` (refresh interval; 0 = off), `post`, `env`, `shadows`
  - `lighting {gi, lights}`
  - `reset`
- **Test hook `engine.variants`** lists the mixed materials.
- **`MINIMAP_TUNING` / `minimapTuning`** hold the minimap knobs: interval 66 ms (as before), `nearCut`,
  `clipNext`. `minimapRender.ts` reads them and the engine sets them.
- **`post/PostPipeline.ts`** only gained the profile marks (an optional `prof` argument to `render`).

### Instancing variants (`engine/EngineVariants.ts`)

During a scene render, the instanced users of "mixed" materials draw through a **variant**. Mixed means
the material is also used by a plain mesh: map materials shared by instanced placements and merged
chunks, and the tactical cap twins.

- A variant is `Object.create(material)` with its own `id`, `uuid` and listeners. Every property, map,
  uniform value and `version` bump stays live.
- three sees two materials, each with a stable program. They share one program (same cache key), so
  nothing extra compiles and the uniforms are the same.
- The two properties three writes while drawing are handled:
  - `side` writes through, for transparent double-sided materials drawn back then front;
  - `version` is the original's plus the variant's own bumps.
- Disposing the original disposes the variant.
- Variants exist only inside `renderer.render(scene)`: they are swapped in before and restored in a
  `finally`. Every other system sees the originals.
- The scene is rescanned every 500 ms. ShaderMaterials are left alone.

### Culling for the minimap (`engine/EngineAuxCull.ts`)

The map culler packs the instances the main camera sees into instanced meshes with
`frustumCulled = false`, so the minimap drew every one of them again, cap twins included.

During other-camera scene renders, instanced groups whose bounding sphere is entirely outside that
view's frustum are hidden, with every mesh drawing from their instance buffers (LOD submeshes, cap
twins). Merged chunks keep three's own frustum test.

The aux cull is skipped:

- for renders with clipping planes;
- while a static shadow-map refresh is pending (shadow maps are drawn by the same render call).

Nothing hidden can reach a pixel of that view.

### Floor cut by the near plane (`tactical/minimapRender.ts`)

The minimap's floor cut is one horizontal plane under a top-down camera, so `nearPlaneCut` turns it into
the camera's near distance. With no clipping plane, the minimap uses the same programs as the main view,
and no program flips twice per render. This is the largest single gain on the minimap (17.2 → 9.5 ms
per render on the stress scene).

The cut falls back to the clipping plane when the plane is not a near cut: tilted, eye on the kept side,
or beyond far.

### Clip programs compiled ahead and first-drawn where they were (`engine/EngineClipWarm.ts`)

Drawing everything clipped did one useful thing: it compiled and _first-used_ the clipped programs of
characters, weapons, decals and effects, a few at a time. Once that stopped, they all hit the first
switch to the overhead view at once. On real Outback that was one 6.6 s frame, compiling 38 programs.
Two pieces put the cost back where it was:

- **`ClipWarm`** visits visible objects under the world, map excluded, every 500 ms after a frame and
  again before minimap renders. For each new program input (materials, object type including
  instanced / batched, geometry attributes), it calls `renderer.compileAsync`. That goes through the
  Engine's existing wrapper, which links both keys in parallel: HDR target with no plane, and linear
  target with one plane. Nothing waits on it.
- **`ClipUse`** remembers which materials (per instanced / not) another view has drawn clipped. A
  program is only finished on its first draw (ANGLE), so after a minimap render that showed something
  never drawn clipped, the minimap draws that scene pass again, clipped, in the same frame. "Showed"
  includes groups the aux cull left out only for being outside its frustum. It happens a few times after
  a load or seek: 7–13 renders after load, then 2–5 per measured view in the runs below, against 15
  renders a second before. The overhead switch on real Outback is back to base: 137 ms against
  140 ms.
  - The "same frame" part was added after `27-tactical` failed. Entering first person, the sky (hidden
    in overhead) asked for a clipped render. Done on the _next_ render, the viewmodel's clipped programs
    (about 0.5 s, the same cost base pays) landed after the HUD minimap had shown its first frame,
    inside the test's 500 ms window. Base pays it on its second render; now so does this code. Every
    stall of the switch in mock now matches base (frame 0: 389 ms, base 920 ms; hook recompile: 496 ms,
    base 498 ms; clipped viewmodel: 629 ms, base 606 ms).
- `engine.stats().clipWarm` = `{compiled, keys, clippedRenders, lastNew}`. `lastNew` is what last asked
  for a clipped render.

### Smaller

- **`engine/lighting.ts`.** `world.updateMatrixWorld()` → `world.updateWorldMatrix(true, false)`. The
  rig needs the world root's matrix only, and `render()` updates the subtree anyway. The `lighting`
  section went from 0.37 to 0.01 ms.

### Tried and reverted

- **Light-pool arrays in a uniform buffer** (`setValueV4fArray` / `flatten` are about 15 % of CPU). In
  interleaved A/B it was within noise (aerial 11.82 vs 12.34 ms, street 13.00 vs 12.28 ms), so it is not
  committed. Since then unit 65 moved the light records into a data texture (`r6LightTex`), and unit 106
  caches the remaining array uniforms per program (`lightUniformCache`,
  [unit 106](106-uniforms-culling.md)).
- **Clipped minimap every 4th render** instead of ClipUse: 7–10 % fps on the stress scene.

## Findings (numbers)

All stress numbers are 1600×900 on the high preset, from the `46-frame-cost.spec.ts` stress test. fps
is the mean over 240 real frames; the display is 360 Hz, so rAF intervals come in multiples of 2.78 ms.
"bench" is `engine.bench` msPerFrameSynced (120 frames with a GPU sync each). Section times are CPU ms,
with GPU timer ms almost the same: the frame is CPU-bound in three's draw path.

### Where the time went (base)

CPU profile, stress aerial, 5 s, inclusive % of wall time:

| Function            | Share |
| ------------------- | ----- |
| `setProgram`        | 68 %  |
| `getProgram`        | 36 %  |
| `getParameters`     | 26 %  |
| `renderMinimap`     | 26 %  |
| `upload` (uniforms) | 19 %  |
| `updateMatrixWorld` | 5 %   |

Per pass (base run): scene 16.3 ms per frame, minimap 20.4 ms per render (89 renders over 240 frames),
fps 35.2, bench 17.3 ms. With the minimap off: 61 fps.

### Each change on the stress scene

Interleaved A/B in one session for each row; X = the change switched off.

| Change                     | Row | fps  | bench ms | scene ms | minimap ms per render | minimap draws |
| -------------------------- | --- | ---- | -------- | -------- | --------------------- | ------------- |
| variants                   | on  | 48.8 | 15.4     | 13.1     | 14.6                  |               |
|                            | X   | 39.0 | 19.0     | 16.8     | 19.0                  |               |
| aux cull                   | on  | 80.8 | 10.7     | 8.9      | 8.6                   | 1518          |
|                            | X   | 74.5 | 10.8     | 9.6      | 11.2                  | 1963          |
| near-plane cut             | on  | 73.3 | 11.1     | 9.5      | 9.5                   |               |
|                            | X   | 56.4 | 11.1     | 11.7     | 17.2                  |               |
| ClipUse (vs never clipped) | on  | 67.1 | 11.7     | 10.3     | 10.0                  |               |
|                            | X   | 74.3 | 11.7     | 10.0     | 9.7                   |               |

The ClipUse rows differ within run-to-run noise; its renders are rare (`clippedRenders` 4–6).
Program-key derivations per frame, this vs base-like: aerial 64 vs 928, street 68 vs 949, inside
33 vs 602.

### Final, against everything off (one session, interleaved)

"base-like" = `{variants: false, aux: false, nearCut: false, clipUse: false}`. That is the base minus
the lighting.ts matrix change and plus the profiler hooks.

| Pose        | fps (this / base-like) | bench ms    | scene ms    | minimap ms per render | minimap draws |
| ----------- | ---------------------- | ----------- | ----------- | --------------------- | ------------- |
| aerialOrbit | 67.8 / 45.4            | 12.1 / 16.0 | 10.2 / 14.6 | 9.9 / 17.8            | 1516 / 1990   |
| street      | 72.4 / 44.5            | 12.2 / 15.9 | 10.5 / 14.9 | 10.1 / 18.3           | 1548 / 2066   |
| inside      | 96.8 / 54.6            | 9.5 / 13.2  | 7.8 / 12.3  | 8.6 / 17.3            | 1385 / 1563   |

### Where the time goes now

CPU profile, stress aerial, inclusive:

| Function            | Share | Notes                                                                                                          |
| ------------------- | ----- | -------------------------------------------------------------------------------------------------------------- |
| `setProgram`        | 58 %  | `refreshMaterialUniforms` 15 %, `refreshUniformsCommon` 11 %, light arrays `setValueV4fArray` + `flatten` 15 % |
| `upload`            | 23 %  |                                                                                                                |
| `renderMinimap`     | 16 %  |                                                                                                                |
| `getProgram`        | 5.6 % |                                                                                                                |
| `projectObject`     | 5 %   |                                                                                                                |
| `updateMatrixWorld` | 4.8 % |                                                                                                                |
| `applyCameraPose`   | 3.1 % | context.ts: a full `world.updateMatrixWorld()`, not owned (integration need 3)                                 |

What is left is three's per-draw uniform upload: about 1,200 draws, each re-uploading the light-pool
arrays for its program.

### Real Outback (R02, 1600×900, high)

These come from the `46-frame-cost.spec.ts` real-round test.

- Each view is measured 2.5 s after a seek and view switch, then again with everything off
  ("base-like"), interleaved in one session.
- Cells are this / base-like.
- Minimap columns are CPU ms per render (at 15 Hz) and draws per render.
- Overhead has no minimap.
- The free-camera poses were skipped: the map hook gave no bounds.

| View            | fps         | bench ms    | scene ms    | minimap ms per render | minimap draws | program keys per frame |
| --------------- | ----------- | ----------- | ----------- | --------------------- | ------------- | ---------------------- |
| t30.04 fpv      | 23.2 / 18.8 | 23.5 / 24.2 | 20.2 / 26.4 | 36.8 / 44.8           | 3933 / 4307   | 84 / 1319              |
| t30.04 follow3p | 21.6 / 16.5 | 28.1 / 30.3 | 21.9 / 28.5 | 32.6 / 46.3           | 4059 / 4427   | 66 / 1414              |
| t30.04 overhead | 27.3 / 25.1 | 37.2 / 39.6 | 34.9 / 37.9 | —                     | —             | 50 / 296               |
| t60 fpv         | 17.4 / 13.0 | 37.0 / 38.0 | 31.4 / 40.5 | 37.9 / 56.6           | 4281 / 4830   | 81 / 1741              |
| t60 follow3p    | 16.1 / 12.4 | 43.9 / 42.1 | 32.5 / 41.2 | 39.1 / 57.1           | 4383 / 4927   | 81 / 1785              |
| t60 overhead    | 24.6 / 23.5 | 39.2 / 40.4 | 38.5 / 40.4 | —                     | —             | 50 / 296               |
| t90 fpv         | 16.7 / 12.1 | 41.0 / 40.5 | 36.7 / 48.1 | 36.0 / 57.3           | 4176 / 4767   | 82 / 2052              |
| t90 follow3p    | 20.5 / 15.7 | 27.6 / 29.4 | 21.9 / 28.7 | 34.5 / 48.1           | 3880 / 4306   | 62 / 1280              |
| t90 overhead    | 26.5 / 25.3 | 37.8 / 39.5 | 35.7 / 37.6 | —                     | —             | 50 / 286               |

On the real map, fps rises 23–38 % in first and third person and 5–9 % in overhead.

Draw calls are identical in the main view: 1,801–3,549 in first and third person, 4,249–4,557 in
overhead. The gain is:

- the minimap: no program flips; 8–12 % fewer draws from the aux cull;
- the main view no longer re-deriving every program after each clipped minimap render.

`engine.bench` barely moves on the real map (±2 ms) because it measures the main view alone. Inside its
synchronous loop the minimap's asynchronous read-back never completes, so the minimap does not render
again. On the stress scene the bench does show the variants' gain, because there most mixed materials
switch on every frame.

The `t30.04 fpv` row's minimap max was 595 ms. That was one same-frame clipped render after the seek
(`lastNew`: an instanced decal material), the first-use cost base pays on its first clipped render.
In this session base-like was measured second, when those programs were already finished.

## Same look

Screenshots: `real-shots.spec.ts` on Outback R02.

- Times 30.04, 60 and 90; views follow3p, fpv and overhead; follow player 0.
- Asset cache copy: `%TEMP%\r6-e2e\46\assets`.
- Folders are in `%TEMP%\r6-e2e\46\` (not in the repo: the HUD shows player names).

| Folder                                       | Code                                                                         |
| -------------------------------------------- | ---------------------------------------------------------------------------- |
| `before`, `before2`                          | base `phase4-frame` (pixel-identical to each other)                          |
| `after`, `after2`, `after-settled`, `after3` | earlier states of this code (`after3`: before the same-frame clipped render) |
| `after4`                                     | final code                                                                   |
| `before-settled`, `after4-settled`           | 8 s settle instead of 2.5 s (`R6_SHOTS_WAIT=8000`)                           |
| `diff-*`                                     | per-pixel max-channel difference ×4, with stats                              |

**Settled (8 s), `before-settled` vs `after4-settled`.** Mean absolute difference 0.000–0.303 levels.
Pixels off by more than 32 levels: ≤ 0.007 %.

- **Minimap.** Almost all of them are isolated speckles in the HUD minimap (top-left, about
  220×90 px), along walls cut by the floor plane. The near plane and the clipping plane cut those
  triangles at slightly different depths and MSAA coverage. This is the one quality trade, and it is
  invisible at the minimap's size (there are 64–95 such pixels in follow3p, 0 in overhead).
- **Overhead.** 3 single pixels at geometry edges differ (a cut-wall corner, the rim of a floor
  marking). The same pixels differ in the 2.5 s shots. That fits draw order among equal-depth
  fragments: three sorts opaque draws by material id, and an instancing variant has its own id.
- **follow3p.** 1 pixel at `t60`.

**2.5 s after each switch, `before2` vs `after4`.** fpv and overhead match as above:

- fpv: mean 0.4–1.5 levels, from the minimap;
- overhead: ≤ 0.06 levels.

`t30.04` and `t60` follow3p differ over the whole frame (mean 21–24 levels), and so does `after3` vs
`after4`. That difference is exposure adaptation, not rendering:

- Adaptation advances at most 0.25 s per frame.
- A shot taken 2.5 s after a switch therefore depends on how long the frames after the switch stalled
  on first-use compiles.
- These follow3p shots are the first after load and after the seek, and stall 1.4–2.7 s in both
  builds.
- Settled, they match (mean 0.06 and 0.30 levels).

The switch probe measures this directly. It counts each frame's wall time over the 2.5 s after the
seek, view switch and follow, and the programs compiled in that window:

| Shot            | longest frame ms (this / base) | frames in 2.5 s | programs compiled |
| --------------- | ------------------------------ | --------------- | ----------------- |
| t30.04 follow3p | 1990 / 2731                    | 2 / 2           | 12 / 21           |
| t30.04 fpv      | 750 / 2114                     | 23 / 2          | 2 / 6             |
| t30.04 overhead | 137 / 140                      | 68 / 65         | 14 / 11           |
| t60 follow3p    | 1447 / 1986                    | 15 / 7          | 10 / 4            |
| t60 fpv         | 80 / 618                       | 46 / 30         | 0 / 2             |
| t60 overhead    | 64 / 56                        | 65 / 66         | 0 / 0             |
| t90 follow3p    | 445 / 330                      | 41 / 33         | 2 / −1            |
| t90 fpv         | 83 / 113                       | 42 / 34         | 0 / 0             |
| t90 overhead    | 69 / 58                        | 68 / 68         | 0 / 0             |

Data: `%TEMP%\r6-e2e\46\probe-mine-final.json` and `probe-base-final.json`, same session. The probe is
a scratch spec, not committed.

Every switch stalls less than base, or the same. Overhead is unchanged (137 vs 140 ms). Before ClipWarm
and ClipUse it was one 6.6 s frame.

## Load time

Real Outback R02, from `real-shots` `console.txt`. "Load waits" = the sum of the load screenshots'
`frame wait`.

| Run                      | map ready | frame0 + frame1 | programs | load waits (max) |
| ------------------------ | --------- | --------------- | -------- | ---------------- |
| base `before`            | 40.9 s    | 0.5 + 4.4 s     | 367      | 21.8 s (6.4 s)   |
| base `before2`           | 41.4 s    | 4.1 + 1.6 s     | 381      | 26.2 s (7.4 s)   |
| base `before-settled`    | 38.1 s    | 3.8 + 1.5 s     | 366      | 21.1 s (7.1 s)   |
| this `after4`            | 40.1 s    | 4.0 + 1.6 s     | 370      | 18.6 s (7.3 s)   |
| this `after4-settled`    | 38.4 s    | 3.9 + 1.6 s     | 376      | 23.1 s (6.7 s)   |
| this, 46 real-round test | 33.3 s    | 4.8 + 1.5 s     | —        | —                |

No regression. Nothing new is compiled at load:

- The variants share their originals' programs.
- The near-plane cut uses the main view's programs.
- ClipWarm runs after the map is shown, and only on objects outside the map, through the Engine's
  existing two-key `compileAsync`. It compiles in parallel and never waits.

## E2E evidence

| Spec                                                     | Result                         |
| -------------------------------------------------------- | ------------------------------ |
| `24-engine.spec.ts`                                      | 3/3 passed (58 s)              |
| `27-tactical.spec.ts`                                    | passed 3/3 (`--repeat-each=3`) |
| `46-frame-cost.spec.ts`                                  | stress per-pass test passed    |
| `46-frame-cost.spec.ts`, real round (`R6_REAL=1`)        | passed (8.2 min); table above  |
| `46-frame-cost.spec.ts`, CPU profile (`R6_46_CPUPROF=1`) | ran for the profiles above     |

`24-engine` stress results, base and this branch measured at the same machine state:

| Run                 | aerialOrbit fps / bench ms | street       | inside      |
| ------------------- | -------------------------- | ------------ | ----------- |
| base `phase4-frame` | **53.8** / 13.64 (failed)  | 56.8 / 13.34 | 82.5 / 9.84 |
| this branch, run 1  | 68.8 / 11.80               | 74.4 / 11.60 | 95.5 / 9.32 |
| run 2               | 66.9 / 12.55               | 72.1 / 11.91 | 94.4 / 9.49 |
| final               | 66.3 / 12.72               | 71.0 / 12.29 | 92.2 / 9.85 |

Draw calls are the same in all runs (about 1,218 / 1,272 / 880).

- **`27-tactical`, first run of this branch:** failed with "expect(st.minimapFrames).toBeGreaterThan(3) —
  Received: 2". That was the next-render timing described under ClipUse, fixed by the same-frame
  clipped render. Base passed the same spec at the same time.
- **The 46 spec's stress test** writes `%TEMP%\r6-e2e\46\<R6_46_TAG>-stress.json`.
- **The real-round test** writes `<tag>-real.json`. Run it with `R6_REAL=1`, `R6_SHOTS_ROUND`,
  `R6_SHOTS_CACHE` and `R6_46_EXP` (experiments to interleave).

Gates:

- `bun run typecheck`: passed.
- `bun run lint`: 0 errors, 3 warnings, all already on base (`data/index.ts`, `Viewport3D.tsx`).
- `R6_WORKER=1 bun run test`: 148 files / 1,546 tests passed, 31 / 136 skipped.
- `node scripts/check-owned.mjs 46 --base phase4-frame`: ok.

## Real-replay pass (minimap markers, characters, draw order, read-backs)

A second pass on real rounds (Chalet R04 and Villa R04, 1600×900, high). On Chalet, first and third
person spent 4.7–8.2 ms per frame on the minimap. It drew 1,000–1,300 dynamic objects (characters,
gadgets, effects) over its tiles and read the result back to the CPU. On top of that came the exposure
meter's synchronous `getBufferSubData` (3–22 % of wall time), and two to three draws per character
part. Every change is a switch on `engine.experiment(...)`, all on by default, and `reset` restores
them.

| Switch           | Where                                     | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `minimapIcons`   | `tactical/index.ts`, `minimapRender.ts`   | As in the game, the minimap shows players, drones, cameras and projectiles as marker icons only (`world/tactical-markers`). There is no live 3D pass over the tiles. Placed gadgets that are part of the map's look (reinforcements, barricades, traps: the devices layer's `device-gadget` and `barricades`) are baked into the tiles. A per-tile hash of what is placed in each tile (`fixtureEpochs`) re-renders only the tile that changed.                                                                                                              |
| `minimapDraw`    | `tactical/minimapRender.ts` `drawToSink`  | The finished minimap reaches the HUD canvas as a GPU copy instead of a pixel read-back. It is drawn into a corner of the WebGL canvas, then `drawImage`'d (canvas → 2D canvas) in the same task. That corner is drawn over by the next frame, before it is presented.                                                                                                                                                                                                                                                                                        |
| `tileAdapt`      | `tactical/index.ts` `adaptEpoch`          | A tile is lit at the main view's adaptation when it is drawn, but the resolve rescales by the current one. Tiles drawn while the adaptation settled after a seek or view switch therefore stayed dark (in first person, often half the map) until the map changed. This predates this pass; master shows it too. The tile epoch now includes the adaptation in quarter stops, so tiles re-render (one per 200 ms) as it moves. A flat gain (`now / then`) was tried and dropped: unlit materials (terrain) do not follow the adaptation, so it painted them. |
| `auxView`        | `engine/Engine.ts` render wrapper         | Other cameras (the minimap tiles) get their own `r6ViewToReplay`. Before, they looked up GI with the main camera's transform, at the wrong positions.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `charCull`       | `characters/cull.ts`                      | Each character is frustum-tested as one sphere (2.4 m around the hips), not part by part from each part's bind-pose bounds, which were wrong for skinned parts.                                                                                                                                                                                                                                                                                                                                                                                              |
| `outlineMerge`   | `characters/character.ts`, `rigSkin.ts`   | The hull and x-ray outline are one skinned mesh per character (all parts' geometry, bone indices offset, `MergedRigSkeleton` copying each part's bone matrices), not one per part: 70–130 fewer draws.                                                                                                                                                                                                                                                                                                                                                       |
| `programSort`    | `engine/EngineSort.ts`                    | Opaque draws are sorted by program before material (`renderer.setOpaqueSort`), so materials sharing a program are drawn together. Otherwise the order is three's painter sort.                                                                                                                                                                                                                                                                                                                                                                               |
| `frameReadback`  | `engine/frameReadback.ts`, `PostPipeline` | The exposure meter's read-back is a PBO plus a fence. It is read at the start of a later frame once the fence has signalled, not as a synchronous `getBufferSubData` (Chrome's GPU-process round trip).                                                                                                                                                                                                                                                                                                                                                      |
| `cameraRootOnly` | `engine/context.ts`, `matrixUpdates.ts`   | `applyCameraPose` updates the world root's matrix, not the whole world (integration need 3).                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

`engine.profile()` now also returns `drawNames` (draws per scene subtree, with object and
geometry × material counts, the devices layer one level deeper) and `programSwitchesPerFrame`.
`e2e/46-frame-cost.spec.ts` with `R6_46_SHOTS=1` saves the minimap and the view after each measurement.
They go to `%TEMP%/r6-e2e/46`; they show real player names, so they are never committed.

### Numbers (Chalet R04: every switch above on vs all off, one session, interleaved)

| View         | fps new / old | CPU p50 ms new / old | GPU p50 ms new / old | Draws new / old | Minimap ms new / old |
| ------------ | ------------- | -------------------- | -------------------- | --------------- | -------------------- |
| t30 fpv      | 52.7 / 38.2   | 16.6 / 24.6          | 17.2 / 25.2          | 540 / 682       | 0.5 / 5.1            |
| t30 follow3p | 46.4 / 34.8   | 19.2 / 26.3          | 20.0 / 28.5          | 696 / 839       | 0.4 / 4.7            |
| t30 overhead | 55.0 / 54.9   | 12.1 / 12.5          | 15.4 / 13.0          | 1018 / 1077     | –                    |
| t60 fpv \*   | 14.5 / 26.2   | 22.9 / 34.6          | 68.6 / 30.7          | 841 / 1176      | 1.1 / 5.9            |
| t60 follow3p | 28.6 / 26.3   | 25.0 / 38.5          | 34.2 / 39.4          | 936 / 1274      | 0.7 / 7.5            |
| t60 overhead | 54.2 / 54.9   | 15.6 / 16.0          | 13.9 / 11.8          | 1151 / 1297     | –                    |
| t90 fpv      | 51.7 / 32.6   | 14.4 / 20.3          | 17.7 / 30.2          | 412 / 818       | 0.7 / 2.5            |
| t90 follow3p | 39.1 / 28.2   | 17.0 / 35.1          | 24.2 / 34.9          | 520 / 928       | 0.6 / 8.2            |
| t90 overhead | 52.4 / 53.7   | 16.0 / 17.4          | 17.6 / 15.8          | 1162 / 1308     | –                    |

\* t60 fpv is GPU-bound and is the first measurement after the seek. Re-measured as new, old, new again
in one session: 13.5 / 14.9 / 17.1 fps, CPU 26.9 / 28.1 / 22.6 ms, GPU 76 / 67 / 55 ms. The other
workers' GPU load moved GPU p50 by ±20 ms between runs. CPU p50 is the number this pass changes.

Villa R04 (the second map) is GPU-bound in every view on this machine: GPU 38–101 ms, 800–3,700 draws.
CPU p50 new / old was:

| View     | t30         | t60         | t90         |
| -------- | ----------- | ----------- | ----------- |
| fpv      | 27.6 / 38.2 | 34.5 / 39.3 | 47.4 / 58.8 |
| follow3p | 27.4 / 32.2 | 36.7 / 41.3 | 69.4 / 62.1 |
| overhead | 45.7 / 74.8 | 96.4 / 79.8 | 49.2 / 50.5 |

The two cells where new is slower were noise. Re-measured as new, old, new again, t60 overhead was
54.3 / 95.1 / 72.6 ms CPU. Villa's cost is in the main view's draws (2,300–3,600 in fpv at t90 and in
overhead), which is the LOD and simplification work's area.

### Same look

- **Minimap.** With fresh tiles, the minimap with markers only and the minimap with the live 3D pass
  differ by a mean of 0.03–0.9 levels. The 3D characters and gadgets under the markers were hidden by
  the icons anyway; placed gadgets are in the tiles.
- **Main view.** Unchanged: the same objects with the same programs. The sort changes only the order of
  opaque draws with depth test on, and a check of the main view's corner shows no leak from the
  minimap's GPU copy.
- **fpv minimap.** On master it could be half black after a seek (see `tileAdapt`, `auxView`). It now
  re-renders to the overhead look within a few hundred ms. Chalet t60 fpv, the first view after the seek,
  now matches follow3p's minimap. The cost is the minimap's 1.2 vs 0.9 ms while tiles re-render, and
  equal once the adaptation settles.
- **Stress scene (mock).** No switch costs there. Everything on vs everything off: aerial 22.8 vs
  20.7 ms bench (the first, warm-up measurement), street 20.8 vs 21.8, inside 16.1 vs 16.5. Each
  switch alone is within 1.5 ms of everything on.

### Where the time goes now (Chalet t90 fpv)

- `setProgram`: (program) 11 % self, the uniform refresh of about 400 draws.
- Character animation (`emit` → `applyPose`, `tpAimLayer`): 13 %. Characters off screen are still
  animated. Skipping them is the next candidate, but tags, aim lines and flashes read the pose.
- Matrix multiply and `updateMatrixWorld`: 8 %.

## Integration needs

1. **None blocking.** Only owned files changed. New files:
   - `engine/EngineVariants.ts`, `EngineAuxCull.ts`, `EngineClipWarm.ts`, `EngineProfile.ts`
   - `EngineFrameCost.test.ts`
   - `e2e/46-frame-cost.spec.ts`
2. **Systems that render the scene from another camera** go through the Engine's `renderer.render`
   wrapper. Any `renderer.render(scene, cam)` with a camera that is not `ctx.activeCamera` gets:
   - the aux cull (unless clipped);
   - ClipUse tracking (sets `minimapTuning.clipNext`).

   Today that is only the minimap. A new such view (a picture-in-picture, a second minimap) should
   either honour `minimapTuning.clipNext` the way `minimapRender.ts` does, or pass a camera the wrapper
   can tell apart.

3. ~~**`engine/context.ts` `applyCameraPose`** runs a full `world.updateMatrixWorld()` every frame.~~
   Done in the real-replay pass below: it updates the world root only (`cameraRootOnly`).
4. **Materials changed after their first draw** (`needsUpdate`, the lighting hook) keep counting as
   "drawn clipped" in ClipUse, which tracks material identity, not version. It only matters if such a
   material is later drawn clipped for the first time in the overhead view; it then pays the first-use
   cost there, as everything did in base before the minimap ran.

## Known gaps

- **Margin on a loaded machine.** On this machine the stress scene now has about 10 % fps headroom
  (66–69 against 58) and 4–5 ms of bench headroom. The coordinator's run of base on merged main was
  much slower (26.5 fps / 20.9 ms) than mine (35–54 fps). If that machine state repeats, the bench
  (12–13 ms here) is the safer number to compare.
- **Real maps stay far from 60 fps on high.** Outback R02 runs at 16–27 fps on this machine. It is
  CPU-bound in three's per-draw path: 1,800–4,500 draws in the main view, and 3,900–4,400 per minimap
  render. Candidates, none done here:
  - **The minimap.** Now 32–39 ms per render at 15 Hz, the largest single cost in first and third
    person. It draws a cap twin for every map drawable and everything below the cut down to the far
    plane. Fewer cap twins (only drawables crossing the cut), a tighter far plane, or a lower refresh
    while the player stands still would all cut it.
  - **Transparent double-sided materials** (glass, some decals) are drawn back faces then front, and
    three sets `needsUpdate` around each pass. That re-derives their program twice per draw and is the
    50–80 program keys per frame that remain (all glass and decal materials in `keyNames`). A variant
    per side would remove it, but it changes how three orders those two passes, so it needs its own
    visual check.
  - **Light-pool uniform uploads** per draw (see "Tried and reverted"). Done: the light records are in a
    data texture (unit 65) and the remaining array uniforms are cached per program (unit 106).
- **The first switch into a view still stalls on first-use compiles**, as in base:
  - follow3p, the first view after load: longest frame 2.0 s (base 2.7 s);
  - entering fpv on the mock map: three stalls of 0.4–0.6 s each.

  Some of these programs are created only when the view first draws: the viewmodel recompiles once the
  lighting hook reaches it, about 0.1 s after it appears.

- **Near-plane cut vs clipping plane at the cut line.** The minimap's depth and MSAA at walls cut by the
  floor plane differ by isolated pixels (see "Same look").
- **Exposure adaptation and stalls.** Adaptation steps are clamped to 0.25 s per frame, so a shot taken
  2.5 s after a view switch depends on how long that switch stalled. With fewer and shorter stalls,
  this code's follow3p shots at 2.5 s are further adapted than base's. Settled, they match.

## GPU frame time on real replays (follow-up)

> **What was merged (PR after #30):** only the attribution tooling: the `engine.drawStats` hook, the profiler's 10th percentile, and `R6_46_DRAWS` / `R6_46_SHOTS` in spec 46.
>
> **What was not merged, and why:**
>
> - **`pawnCull`:** master's `charCull` (#30) already culls each character as one sphere, per view, including the shadow and minimap views.
> - **`prepass`, `opaqueSort`, `chunkLod`, `lodScale`:** none of these beat the noise, so they stay on branch `t3/bcdbda98` for reference.
>
>   The attribution and the "what reaching 16 ms would take" list below still apply.

Goal: bring real-replay GPU frame time toward 16 ms on the shared Quadro P2200 (about GTX 1060 class)
without visible change. Base on Chalet R04 at 60 s in first person: 23 fps, 41 ms GPU, 1,178 draws,
6.2 M triangles.

### Tools (`engine/EngineDrawStats.ts`, `46-frame-cost.spec.ts`)

- **Test hook `engine.drawStats({frames, gpu})`.** It patches `renderer.renderBufferDirect` for N frames
  and tallies draws and triangles per `<target>|<subtree>`:
  - target: `shadow`, `prepass`, `pass`, `canvas`, `hdr`, `rt:WxH`;
  - subtree: the `world` child, with `mapscene` split into instanced groups by game LOD (`inst:lN`),
    merged chunks (`chunk`) and pieces, characters split by part, and `+destr` for breakable parts.

  With `gpu`, it times each run of same-key draws with a timer query (mean and p10 per frame).

- **`46-frame-cost.spec.ts` environment switches:**
  - `R6_46_DRAWS=1` adds this attribution to every measurement.
  - `R6_46_SHOTS=1` takes a screenshot per measurement into `%TEMP%/r6-e2e/46`. These show real player
    names, so never commit them.
  - `R6_46_TIMES`, `R6_46_VIEWS` and `R6_46_EXP` choose the run (interleaved A/B in one session).
- **`engine.profile`** sections now report p10 as well as the mean. Timer queries on a shared GPU are
  bimodal (clock and contention states), so compare p10 from interleaved runs.

### Where the triangles and the time go

Main view of Chalet R04 at 60 s in first person (before the change below), all in the HDR scene pass:

| Subtree                                          | Triangles | Draws |
| ------------------------------------------------ | --------- | ----- |
| Merged map chunks (LOD0 only)                    | 2.09 M    | 373   |
| Instanced map props at game LOD0 (219 instances) | 1.93 M    | 124   |
| Player models (all 10, never frustum-culled)     | 1.26 M    | 421   |
| Breakable pieces                                 | 0.38 M    | —     |
| Instanced props at LOD1                          | 0.22 M    | —     |
| Breakable chunks                                 | 0.20 M    | —     |
| Overlays                                         | 0.12 M    | —     |
| Viewmodel                                        | 0.03 M    | —     |

The rest of the frame:

- The minimap's 220×220 render draws another 0.7–0.9 M triangles, 0.67 M of them player models.
- The sun shadow pass is static (about 1 k triangles when it refreshes).
- SSAO costs about 1 ms, bloom 0.2–1 ms and the composite 0.1 ms.

Between 30 s and 60 s the first-person camera moves into the basement among props: instanced LOD0 grows
by 1.8 M triangles and player models by 0.8 M. Clubhouse R03 is chunk-heavy: merged chunks are 3.5–4.4 M
of 4.8–7.7 M main-view triangles.

**The scene pass is bound by triangle count, not by pixels.** Scene p10 on Chalet at 60 s, measured with
the `experiment` switches below:

| Change                                         | Scene p10   |
| ---------------------------------------------- | ----------- |
| Base                                           | about 29 ms |
| One plain material for everything (`override`) | about 9 ms  |
| GI off (`lighting {gi: 0}`)                    | 16–19 ms    |
| Half the pixels (`dpr: 0.5`)                   | no change   |
| MSAA off, clustered lights off, or shadows off | no change   |

Most map triangles cover less than a pixel. Each still runs at least one 2×2 quad of the full lit shader,
including DDGI sampling: up to 2 volumes × 8 probes with Chebyshev tests per fragment. So cost scales with
triangles × fragment cost, whatever the resolution. Hidden overdraw is not the issue: a depth pre-pass
did not change the scene time.

### What changed

**Player models are frustum-culled** (`engine/EnginePawnCull.ts`, switch `pawnCull`, on by default).

- Every pawn mesh has `frustumCulled = false`, because skinned bounds follow the bind pose. So all ten
  players were drawn by every scene render, including those behind the camera.
- Now each pawn root is tested once per scene render (main view, minimap, pick) against that render's
  camera frustum. The test is a sphere of 2.5 m around a point 1 m above the feet, scaled with the world
  root. Pawns entirely outside are hidden for that render only.
- The cull skips while the static shadow map refreshes.
- Before and after screenshots are **pixel-identical** in all 18 shots: Chalet R04 and Clubhouse R03, at
  30.04, 60 and 90 s, in fpv, follow3p and overhead.

### Before and after

Each pair was measured in one session, interleaved: `R6_46_EXP={"before":{"pawnCull":false},"after":{}}`,
1600×900, high preset. In the tables:

- **GPU p50** is the frame's GPU time from the profiler.
- **GPU p10** is its 10th percentile, the less noisy number on this shared GPU.
- Times are in ms; triangles (M) and draws are the main view only.

**Chalet R04:**

| Time  | View     | fps         | GPU p50     | GPU p10     | Triangles (M) | Draws         |
| ----- | -------- | ----------- | ----------- | ----------- | ------------- | ------------- |
| 30.04 | fpv      | 38.6 → 48.8 | 23.2 → 19.2 | 21.1 → 14.1 | 3.21 → 2.91   | 682 → 572     |
| 30.04 | follow3p | 30.3 → 34.0 | 33.4 → 27.2 | 21.5 → 24.3 | 3.39 → 3.24   | 839 → 788     |
| 30.04 | overhead | 55.0 → 55.1 | 11.4 → 11.3 | 9.8 → 9.2   | 0.78 → 0.78   | 1,079 → 1,077 |
| 60    | fpv      | 21.2 → 21.5 | 46.5 → 48.3 | 41.2 → 37.3 | 6.24 → 5.46   | 1,176 → 921   |
| 60    | follow3p | 20.7 → 20.9 | 49.0 → 49.3 | 39.0 → 39.7 | 6.31 → 5.69   | 1,272 → 1,066 |
| 60    | overhead | 52.0 → 53.3 | 12.4 → 11.7 | 11.4 → 10.7 | 1.36 → 1.22   | 1,297 → 1,257 |
| 90    | fpv      | 30.4 → 32.2 | 31.9 → 30.2 | 27.8 → 25.4 | 3.78 → 2.66   | 816 → 434     |
| 90    | follow3p | 29.0 → 34.6 | 33.5 → 27.6 | 28.8 → 22.4 | 3.91 → 2.91   | 928 → 588     |
| 90    | overhead | 55.0 → 54.6 | 16.5 → 14.1 | 12.9 → 11.1 | 1.38 → 1.25   | 1,308 → 1,268 |

**Clubhouse R03** (`Match-2026-11-22_17-54-36-21624`):

| Time  | View     | fps         | GPU p50     | GPU p10     | Triangles (M) | Draws         |
| ----- | -------- | ----------- | ----------- | ----------- | ------------- | ------------- |
| 30.04 | fpv      | 25.7 → 25.5 | 38.4 → 38.7 | 38.2 → 37.9 | 6.05 → 5.73   | 1,231 → 1,118 |
| 30.04 | follow3p | 24.9 → 22.2 | 39.8 → 47.2 | 38.0 → 37.8 | 6.16 → 5.98   | 1,277 → 1,215 |
| 30.04 | overhead | 23.0 → 20.4 | 42.7 → 45.1 | 40.4 → 41.2 | 11.91 → 11.91 | 2,849 → 2,851 |
| 60    | fpv      | 24.6 → 31.1 | 40.7 → 31.5 | 34.9 → 31.3 | 5.97 → 4.83   | 1,133 → 734   |
| 60    | follow3p | 23.2 → 32.7 | 44.1 → 30.4 | 33.7 → 29.4 | 6.28 → 5.27   | 1,208 → 851   |
| 60    | overhead | 21.4 → 23.0 | 43.6 → 41.8 | 40.2 → 38.9 | 11.56 → 11.38 | 3,027 → 2,950 |
| 90    | fpv      | 15.0 → 15.7 | 63.2 → 69.1 | 46.6 → 41.9 | 7.73 → 7.73   | 2,495 → 2,495 |
| 90    | follow3p | 14.8 → 11.5 | 64.4 → 84.6 | 42.4 → 60.7 | 8.06 → 8.06   | 2,664 → 2,664 |
| 90    | overhead | 16.3 → 16.2 | 60.4 → 64.7 | 47.0 → 46.1 | 11.46 → 11.29 | 3,115 → 3,036 |

How to read these:

- Where players are behind the camera, the cull removes 0.3–1.1 M triangles and 100–400 draws. GPU p10
  drops by 2–7 ms, for example Chalet 90 s follow3p 28.8 → 22.4 ms.
- Where every player is in view (Clubhouse at 90 s), it changes nothing. The 90 s follow3p swing on
  Clubhouse is GPU contention: it draws the identical set.
- Single p50 values swing by ±10 ms between identical runs on this machine.

### Tried, kept off (switches stay for A/B)

None of these gave a GPU gain outside the noise:

- **`prepass`** (`engine/EngineDepthPrepass.ts`). Depth-only pre-pass of opaque map occluders through
  `PostPipeline.beforeScene`. It costs about 1 ms GPU and 3 ms CPU, and the scene time did not change.
- **`opaqueSort: 'bucket' | 'program'`**. Front-to-back by half-octave distance bucket, or by program
  before material.
- **`chunkLod`** with `mapLoad: { chunkLodLevels: 3 }`. Merged chunks also bake coarser index buffers
  from the game LODs of their items, picked per chunk by distance (`map/batching.ts` `mergeItems`
  `lodLevels`, `map/culling.ts`). On Chalet it cut chunk triangles only from 3.18 to 3.07 M, because
  chunk items are mostly near or have no LODs, and it added 0.6 s to the merge. The build is off by
  default (`MAP_LOAD_TUNING.chunkLodLevels: 0`), so the map output is unchanged.
- **`lodScale: 0.75 | 0.5`**. More aggressive game LODs for instanced props: 6.19 → 5.85 / 5.37 M
  triangles. This is a visible change, so it stays at 1.
- **Diagnostics only:** `dpr` (pixel ratio) and `override` (one plain material).

### What would reach 16 ms (not done here)

The remaining cost is the lit forward shader run on sub-pixel triangles. These would address it:

- **Shade fewer fragments per triangle.** A depth or visibility pre-pass does not help forward shading of
  micro-triangles (see `prepass`). Deferred shading or a visibility buffer would shade each pixel once,
  with GI sampled per pixel instead of per 2×2 quad of each tiny triangle. That is an architecture change.
- **Cheaper GI per fragment.** Bake DDGI irradiance to a per-cluster or per-vertex term, or limit the
  volume count per cluster. GI off saves about 11 ms of the 29.
- **Coarser geometry where it is sub-pixel.**
  - ~~Character LODs: forge extracts LOD0 only (`extractLod0`). A visible player model is 30–90 k
    triangles at any distance.~~ Done: see "Character LODs" below.
  - ~~Merged chunks dominate Clubhouse (3.5–4.4 M). Per-item LOD inside chunks would save about
    0.3–0.5 M on Chalet (offline estimate), so a different chunk scheme would be needed: split by distance
    band, or keep far items instanced.~~ Done with the game's own distances: per-item LODs in merged chunks
    cut chunk triangles by 33–42 %; see "The game's own LOD distances" below.

## Character LODs

### Where the LODs come from

The game ships them. Every third-person character mesh resource (CompiledMesh `0xFC9E1595`, header
`f13` = LOD count) holds 6 levels in its island table; later levels index the same vertex buffer, and
island `rec[6]` is the level's vertex count. Forge decoded them already (`decodeMesh` → `lods[k]`) but
the character builder kept only `lods[0]`. Measured with `decodeMesh` on the real install:

| Mesh (Thermite)            | Triangles per level (LOD0 → LOD5)             |
| -------------------------- | --------------------------------------------- |
| body (103 joints)          | 34,767 / 17,382 / 8,691 / 4,345 / 1,736 / 868 |
| head (34 joints)           | 3,958 / 1,978 / 988 / 494 / 196 / 98          |
| gear (1 joint)             | 1,010 / 505 / 252 / 125 / 50 / 24             |
| primary weapon             | 13,201 / 8,580 / 4,620 / 856                  |
| first-person arms (fparms) | one level only                                |

Two other operators probed (heronames 350237835, 153816115804) have the same structure.

No switch distances were found:

- **Mesh header.** `f17`/`f18` are floats, but they track neither size nor level count. First-person
  meshes with one level carry them too.
- **Model containers `0x590E73FB`.** A scan for plausible distance floats found only 1, 32 and 64.5,
  the same in containers with and without LODs.

So the renderer picks the level by projected size.

### What changed

- **Forge** (`character/glb.ts` `extractLod`, `character/index.ts`, `CHARACTER_BUILD_VERSION` 8): body
  and head also write `<part>_lods.glb` with LOD 1…5 of every mesh, skinned and bind-pose baked like
  LOD0. It has the same rig and the same skin joints per binding. Each node is `<lod0 node>_lod<k>` with
  extras `r6lod: { level, node }`. Materials carry the LOD0 names and no textures (2.4 MB + 0.8 MB for
  Thermite). `CharacterPart.lods = { url, triangles[] }` is additive. `body.glb`, `head.glb` and
  `fparms.glb` are byte-identical to master's build (checked on Thermite, tier 2).
- **Renderer** (`characters/lod.ts`, `character.ts` `SkinnedRig.addLods` / `setLod`, `assets.ts`):
  - Each LOD mesh is a `RigSkinnedMesh` on the **same `RigFrameSkeleton`** as its LOD0 node's entry,
    because a binding's joints are identical across levels. It uses the part's LOD0 materials, matched
    by name.
  - A node with fewer levels keeps its last one.
  - The merged outline hull and x-ray (`outlineMerge`) swap to a merged geometry of the drawn level,
    built on first use, with the same `MergedRigSkeleton`. With per-part outlines (`outlineMerge` off)
    the rig stays at LOD0.
  - Level = first k with projected height ≥ `px[k]`: the screen height of 1.8 m at the hips' view depth,
    in drawing-buffer pixels. `px = [400, 200, 120, 64, 32]` (merge: was `[480, 320, 200, 64, 32]`, tightened so the ~230 px Clubhouse character stays at LOD1); behind the camera (shadows only) it uses
    the distance.
  - The followed player and the first-person viewmodel always draw LOD0.
- **Switch:** `engine.experiment({ charLod: false })`, or `{ charLod: { px: [...] } }`. On by default.
  `__r6test.call('characters').lods` gives each player's level, and spec 46 logs it as `charLods`.

### Before and after

Same session, interleaved: `R6_46_EXP={"lodoff":{"charLod":false},"same":{"charLod":true}}`, with
`R6_46_DRAWS=1 R6_46_SHOTS=1`, 1600×900, high. Before = `lodoff`, after = default. `same` repeats the
default after a reset, which shows the noise. The GPU was shared with another worker's runs the whole
time: Chalet t60 fpv measured 34–76 ms GPU p50 across runs of the same build, so only large GPU deltas
mean anything. Triangles are deterministic. "Player tris" counts the main view's (`hdr`) player meshes:
body, head, outline hull and x-ray, weapons.

**Chalet R04:**

Each cell is before → after (`same`).

| Time  | View     | fps                | GPU p50             | GPU p10            | Triangles (M) | Player tris (M) |
| ----- | -------- | ------------------ | ------------------- | ------------------ | ------------- | --------------- |
| 30.04 | fpv      | 17.0 → 16.5 (16.5) | 56.5 → 58.0 (57.4)  | 49.5 → 52.4 (52.1) | 2.91 → 2.91   | 0.188 → 0.188   |
| 30.04 | follow3p | 12.2 → 12.4 (19.3) | 77.9 → 77.0 (50.8)  | 70.9 → 69.4 (27.7) | 3.24 → 3.24   | 0.466 → 0.466   |
| 30.04 | overhead | 40.7 → 43.0 (24.6) | 23.2 → 20.6 (26.2)  | 20.7 → 18.6 (22.6) | 6.36 → 6.09   | 0.437 → 0.167   |
| 60    | fpv      | 12.4 → 20.5 (11.3) | 76.2 → 34.8 (75.0)  | 61.1 → 33.7 (56.4) | 5.46 → 5.16   | 0.475 → 0.183   |
| 60    | follow3p | 14.1 → 8.5 (14.4)  | 74.4 → 121.8 (66.8) | 54.2 → 78.5 (62.2) | 5.69 → 5.27   | 0.785 → 0.368   |
| 60    | overhead | 19.9 → 22.5 (18.8) | 49.0 → 44.5 (52.9)  | 45.7 → 34.6 (46.4) | 6.95 → 6.35   | 0.859 → 0.265   |
| 90    | fpv      | 35.7 → 36.1 (36.3) | 27.7 → 27.4 (27.1)  | 24.3 → 23.0 (24.0) | 2.66 → 2.66   | 0.165 → 0.165   |
| 90    | follow3p | 38.0 → 38.0 (38.3) | 25.4 → 25.9 (25.5)  | 22.4 → 23.0 (22.5) | 2.91 → 2.77   | 0.435 → 0.295   |
| 90    | overhead | 16.8 → 20.8 (18.9) | 59.1 → 48.0 (51.6)  | 52.7 → 34.7 (46.1) | 6.95 → 6.35   | 0.892 → 0.299   |

**Clubhouse R03:**

(`Match-2026-11-22_17-54-36-21624`)

| Time  | View     | fps                | GPU p50            | GPU p10            | Triangles (M) | Player tris (M) |
| ----- | -------- | ------------------ | ------------------ | ------------------ | ------------- | --------------- |
| 30.04 | fpv      | 15.8 → 13.9 (11.4) | 42.2 → 71.8 (96.3) | 40.3 → 69.1 (64.8) | 5.73 → 5.57   | 0.262 → 0.102   |
| 30.04 | follow3p | 12.2 → 11.3 (14.0) | 75.8 → 94.8 (70.8) | 72.4 → 63.7 (61.5) | 5.98 → 5.68   | 0.556 → 0.257   |
| 30.04 | overhead | 27.0 → 14.2 (21.7) | 36.5 → 69.9 (44.5) | 36.2 → 67.5 (40.7) | 10.11 → 9.77  | 0.512 → 0.172   |
| 60    | fpv      | 31.0 → 32.6 (24.4) | 31.7 → 30.0 (31.2) | 30.1 → 29.7 (29.6) | 4.83 → 4.76   | 0.165 → 0.093   |
| 60    | follow3p | 34.3 → 19.3 (32.0) | 28.6 → 62.4 (29.0) | 28.4 → 28.3 (28.3) | 5.27 → 5.05   | 0.439 → 0.218   |
| 60    | overhead | 16.0 → 20.5 (17.0) | 70.4 → 44.3 (64.3) | 42.4 → 39.7 (40.9) | 10.52 → 9.90  | 0.864 → 0.252   |
| 90    | fpv      | 11.1 → 12.1 (12.9) | 93.8 → 87.8 (79.7) | 74.3 → 61.5 (61.3) | 7.73 → 6.67   | 1.333 → 0.274   |
| 90    | follow3p | 12.8 → 12.8 (10.7) | 82.7 → 81.2 (93.6) | 65.6 → 66.0 (86.8) | 8.06 → 6.99   | 1.478 → 0.408   |
| 90    | overhead | 19.1 → 19.8 (18.5) | 51.8 → 49.8 (55.4) | 39.9 → 37.7 (40.5) | 10.42 → 9.81  | 0.891 → 0.280   |

- **Triangles.** These are deterministic.
  - Player models in the main view drop by 50–80 % wherever characters are seen at a distance.
  - Clubhouse t90 fpv: 1.33 → 0.27 M of 7.73 → 6.67 M.
  - Overhead (everyone at LOD4): 0.86–0.89 → 0.25–0.30 M.
  - Views where the visible characters are close, like the Chalet spawn at t30, are unchanged.
- **GPU.** Only one pair is outside the noise: Clubhouse t90 fpv, where p10 goes from 74.3 ms off to
  61.5 ms on, and `same` reads 61.3. That fits the 14 % of the frame's triangles removed. In the other
  pairs, `same` differs from the default by as much as default differs from `lodoff`, so they show no
  measurable change in either direction.

### Same look

`R6_46_SHOTS` view screenshots, LOD on vs off, diffed per pixel against the `same` pair as noise floor:

- **Silhouettes are unchanged everywhere.** Every difference is inside a character.
- **Chalet.** All shots are at their noise floor (the minimap corner, muzzle flashes), except two
  characters seen through a wall at t60, about 70–80 px tall. There the shading inside the x-ray moves
  by up to 111 levels on a few pixels: 0.26 % of the frame, invisible at 1×.
- **First tuning.** `px = [480, 320, 200, 120, 64]` drew those two at LOD4 and changed them more (0.34 %,
  max 125). LOD3 → LOD5 only saves about 3.5 k triangles per character, so LOD4 and LOD5 now start under
  64 and 32 px.
- **Clubhouse.** Follow3p and fpv shots differ by 0.4–1.3 % of pixels, against a noise floor of
  0–0.23 %. The changes are interior:
  - the x-ray's layered shading;
  - which interior lines of the outline hull poke through the body. This is clearest on a character
    about 230 px tall at LOD2, whose backpack shows a few different short orange lines.
- **Overhead.** Shots differ by at most 17 levels on under 0.1 % of pixels.
- **Tuning.** The thresholds are a choice. `engine.experiment({ charLod: { px } })` moves them without a
  rebuild: for example `[480, 320, 160, 64, 32]` keeps 160–200 px characters at LOD1.

Screenshots stay in `%TEMP%/r6-e2e/46` (`chalet2-*`, `club-*`; they show player names).

### Not done

- **Weapons** have 4 game levels too (13.2 k → 0.9 k for a rifle). Third-person weapons are
  0.02–0.05 M of the main view, so they still draw LOD0.
- **The game's own switch distances** were not found. The thresholds come from the screenshots above.

## The game's own LOD distances, the overhead's near cut, GI volume bounds (follow-up 2)

Goal as above: less GPU time on real replays without visible change. Measured with spec 46 "real round",
`R6_46_DRAWS=1 R6_46_SHOTS=1`, 1600×900, high preset, on a MapScene build at version 10 in a separate cache.
The numbers were taken before "Character LODs" (above) was merged, so player models are still at LOD0 in
them.

### Why props and chunks drew at full detail

- **Instanced props.** The builder's LOD distances were a heuristic, `max(10·(k+1), radius·12·2^k)` m.
  That keeps LOD0 to about 12 bounding radii, and LOD1 to 24. The game switches much earlier. On Chalet
  at 60 s in first person, 1.93 M of the instanced-prop triangles were at LOD0.
- **Merged chunks.** The earlier `chunkLod` attempt (branch `t3/bcdbda98`) cut only 3.18 → 3.07 M, for
  three reasons:
  - Most multi-LOD meshes are in chunks only because the 900 instanced-draw budget (`planBatches`)
    demotes small groups into chunks, and a merged item lost its LODs there.
  - Its distances used the same generous heuristic.
  - It switched whole chunks. A chunk is about a 32 m cell, so it always holds a near item, and its
    switch distance was set by that item.

### What changed

- **The game's LOD selector is read** (forge, unit 09):
  - The wrapper's u64 at `+12` points to a record of kind `0x150C9436` that gives each LOD's end
    distance in bounding radii.
  - Chalet examples: trees 4 / 8 / 16, props 3 / 6 / 10 / 15.
  - The MapScene builder maps those onto the kept LODs as `lodDistances` (version 10, unit 12). That covers
    1,110 of Chalet's 7,338 placement groups and 1,323 of Clubhouse's 6,920. The build reports instances of
    one group that disagree on the selector (`gameLodConflicts`); there are none on either map.
- **Instanced groups** (`map/culling.ts`, switch `gameLod`, scale, default 1):
  - Each instance picks the LOD from its distance divided by its own bounding radius (scaled half diagonal).
  - The distance is scaled by the FOV (`cameraLodScale`) and the quality LOD bias, like before.
- **Merged chunks keep their items' LODs** (`map/batching.ts` `mergeItems(…, itemLods)`,
  `MAP_LOAD_TUNING.chunkItemLods`, on):
  - Coarser LOD ranges are baked after all LOD0 vertices, so the LOD0 vertex and index buffers are unchanged.
  - Per frame, the culler picks a level per item and, only when a level changed, rewrites a dynamic index
    (items without LODs first, then each item's chosen range).
  - The static-shadow pass (`all`) and `gameLod: 0` swap back to the chunk's own LOD0 index.
  - Chalet: chunk triangles in the main view drop from 1.99–2.10 M to 1.12–1.35 M. Clubhouse: from
    3.4–4.2 M to 1.95–2.4 M.
- **Overhead and minimap** (ortho, switch `gameLodOrtho`, default 0 = off):
  - An ortho view picks LOD by on-screen size: its view height as the distance of a 70° camera that shows
    the same height.
  - It stays off because the game's coarse LODs are made for the side view. From straight above they look
    different even at 8× the distance:
    - tree cards thin out;
    - grates turn into solid hatching;
    - some props change colour with their LOD's vertex paint.
  - The overhead therefore keeps the builder's distances and every chunk's LOD0. Factor 4: mean difference
    0.36, −0.47 M triangles. Factor 8: 0.2, −0.23 M.
- **GI volume bounds** (`lightingShader.ts`, `lightingClusters.ts`, switch `giBounds`, **off**):
  - Every DDGI volume's world AABB of its blend region is packed into the light texture (texels 192–255).
  - With the switch on, `r6SampleGI` skips a volume when the fragment is outside that box, before the 5 row
    fetches of its transform.
  - Spec 46 shots are pixel-identical with it on (max difference ≤ 2), as are 6 of spec 86's 8 views.
  - Two Chalet exterior views of spec 86 (`chalet-ext1`, `chalet-int2`) come out different over the whole
    frame, sky included (mean 10–16). A repeat of the shipped state in the same run is identical (max 1),
    so the difference is real, not noise.
  - The box matches the sampler's blend region on paper, so the cause is still open. A likely chain is a
    small GI change that moves the exposure meter, which then shifts every pixel.
  - The GPU saving is within noise (±1 ms): fragments that reach the probe sampling are the cost, and this
    only trims the volume loop. Not worth shipping until the difference is explained.
- **Overhead floor cut by the near plane** (`tactical/index.ts`, `MINIMAP_TUNING.overheadNearCut`, on):
  - The overhead cut the floor with `renderer.clippingPlanes`, a fragment `discard` that disables early-z
    and draws everything above the cut. It now moves the ortho camera's near plane to the cut, like the
    minimap already did.
  - Everything above the cut is frustum-culled: 100–900 fewer draws.
  - On Clubhouse, GPU p10 drops 7–8 ms at 60 s and 90 s.
  - The image differs slightly along foliage and rock edges: mean 0.13–0.29 on Chalet, 0.04–0.06 on
    Clubhouse. This is likely the different depth range (precision in SSAO), not geometry.
  - Per floor (spec 91 with `R6_91_EXP`, synced ms, best of 3, interleaved; near cut → clip plane → all
    off). The roof (R) has no cut.

    | Map       | B                  | 1F                 | 2F                 | R                   |
    | --------- | ------------------ | ------------------ | ------------------ | ------------------- |
    | Chalet    | 44.3 / 44.7 / 50.1 | 80.1 / 89.3 / 92.2 | 97.7 / 97.4 / 99.0 | 85.5 / 87.9 / 101.1 |
    | Clubhouse | 24.9 / 32.7 / 32.9 | 41.1 / 51.5 / 51.1 | 53.1 / 57.0 / 58.5 | 56.2 / 55.6 / 56.1  |

### Before and after

Each map in one session, interleaved: `R6_46_EXP={"old":{"gameLod":0,"giBounds":false,"overheadNearCut":false},
"lod0":{"gameLod":0},"nogib":{"giBounds":false},"clip":{"overheadNearCut":false}}`.

- "Before" is `old` (all off).
- `giBounds` was still on in these runs (it was turned off afterwards, see above). Its own A/B, `nogib`, was
  within ±1 ms, so the tables stand.
- "After" is the shipped state. For the overhead that is the `lod0` variant, since `gameLodOrtho` is 0 there.

Main view only. Chalet's GPU numbers swing with other load on the shared GPU (for example, follow3p at 60 s);
Clubhouse ran quiet.

**Chalet R04:**

| Time  | View     | fps         | GPU p50     | GPU p10     | Triangles (M) | Draws         |
| ----- | -------- | ----------- | ----------- | ----------- | ------------- | ------------- |
| 30.04 | fpv      | 44.3 → 44.1 | 22.0 → 21.9 | 19.9 → 19.9 | 2.91 → 2.21   | 540 → 540     |
| 30.04 | follow3p | 34.8 → 30.6 | 30.4 → 31.8 | 17.8 → 28.1 | 3.24 → 2.51   | 696 → 696     |
| 30.04 | overhead | 29.4 → 29.2 | 36.1 → 33.6 | 19.3 → 31.1 | 6.36 → 6.21   | 1,687 → 1,320 |
| 60    | fpv      | 14.4 → 19.6 | 68.2 → 54.0 | 65.8 → 34.8 | 5.46 → 3.35   | 841 → 859     |
| 60    | follow3p | 28.3 → 19.0 | 34.7 → 54.7 | 34.0 → 41.4 | 5.69 → 3.62   | 936 → 954     |
| 60    | overhead | 36.0 → 44.3 | 28.1 → 21.4 | 23.3 → 20.4 | 6.95 → 6.63   | 1,771 → 1,361 |
| 90    | fpv      | 54.6 → 51.6 | 17.6 → 17.4 | 15.6 → 15.4 | 2.66 → 2.06   | 412 → 412     |
| 90    | follow3p | 51.4 → 54.7 | 17.4 → 16.9 | 16.4 → 15.5 | 2.91 → 2.32   | 520 → 518     |
| 90    | overhead | 39.7 → 41.3 | 23.6 → 22.3 | 23.5 → 21.4 | 6.95 → 6.72   | 1,772 → 1,385 |

**Clubhouse R03:**

| Time  | View     | fps         | GPU p50     | GPU p10     | Triangles (M) | Draws         |
| ----- | -------- | ----------- | ----------- | ----------- | ------------- | ------------- |
| 30.04 | fpv      | 24.6 → 23.9 | 40.6 → 37.5 | 39.6 → 37.2 | 5.73 → 3.80   | 1,078 → 1,064 |
| 30.04 | follow3p | 24.0 → 26.1 | 41.1 → 37.8 | 40.5 → 37.6 | 5.98 → 4.07   | 1,121 → 1,104 |
| 30.04 | overhead | 26.8 → 26.4 | 36.1 → 36.9 | 34.1 → 35.6 | 10.11 → 10.10 | 2,303 → 2,200 |
| 60    | fpv      | 33.0 → 36.2 | 29.9 → 26.7 | 29.6 → 26.5 | 4.83 → 3.18   | 710 → 716     |
| 60    | follow3p | 34.4 → 34.5 | 28.8 → 27.2 | 28.6 → 26.7 | 5.27 → 3.53   | 775 → 768     |
| 60    | overhead | 24.0 → 29.0 | 40.5 → 32.7 | 39.0 → 32.1 | 10.52 → 10.08 | 2,614 → 1,936 |
| 90    | fpv      | 20.7 → 20.9 | 46.7 → 46.1 | 45.1 → 44.1 | 7.73 → 5.66   | 2,285 → 2,237 |
| 90    | follow3p | 19.7 → 19.9 | 49.3 → 45.9 | 46.7 → 45.0 | 8.06 → 5.86   | 2,426 → 2,372 |
| 90    | overhead | 23.2 → 31.2 | 41.2 → 30.3 | 37.9 → 29.7 | 10.42 → 9.62  | 2,704 → 1,825 |

How to read these:

- **Perspective views.** The game's distances cut main-view triangles by 20–40 % (0.6–2.2 M). On quiet
  Clubhouse that buys 1–3 ms of GPU p10, about 5–10 %. The scene pass is not bound by triangles alone: the
  lit shader on the remaining sub-pixel triangles still dominates (see "What would reach 16 ms").
- **Overhead.** The near cut is the win: 7–8 ms GPU p10 on Clubhouse at 60 s and 90 s.

### Same look

Image diffs of the `-view.png` screenshots (`%TEMP%/r6-e2e/46/ab2-*`; they show player names, never commit
them). Mean absolute difference, 0–255:

- **`gameLod` in perspective:** 0.01–0.15 against a noise floor of 0.00–0.07 between identical renders.
  The differences are faint edges of props switching LOD. No popping or holes are visible at normal size.
- **`giBounds`:** pixel-identical (max ≤ 2) in every spec 46 shot where nothing animates, but not in two
  spec 86 views (above), so it ships off.
- **`overheadNearCut`:** see above.

### Tests and switches

- Unit tests:
  - `packages/forge/src/mapscene/gameLod.test.ts`: the selector parsed from real bytes, the mapping onto
    pruned LODs, and a chunk's factor.
  - `engine/map/gameLod.test.ts`:
    - `validLodDistances`;
    - per-instance selection in perspective and ortho, and the `gameLodOrtho` scale;
    - chunk items' LOD ranges, including two instances of one mesh, each with its own vertices;
    - the dynamic index swapping against LOD0 in the `all` pass and with `gameLod` 0;
    - the GI volume box holding the blend region.
- A/B switches: `engine.experiment({ gameLod, gameLodOrtho, giBounds, overheadNearCut })`. `reset` restores
  the defaults.
- `R6_46_DRAWS` also logs the 12 costliest instanced groups (`engine.lodTop`: per-LOD counts and triangles).
- Spec 91 takes `R6_91_EXP` for a per-floor A/B. Spec 86 takes `R6_86_EXP` to shoot other switches against
  the shipped look.

## Overhead ground caps (follow-up 3)

Unit 27's ground caps (`docs/units/27-tactical.md`, "Ground caps and the basement exterior") change only the
overhead's `tactical-caps` subtree:

- **Wall vs ground tone.** The cap material picks the tone per fragment from a building-footprint mask: one
  varying and one texture fetch. The twin set and the draw count are unchanged.
- **Basement sheet.** On basement floors one translucent quad dims the outdoor ground under the cut.
- **Cost.** Chalet R04 overhead (auto floor B), `R6_46_VIEWS=overhead R6_46_DRAWS=1`, interleaved
  new / old / new:
  - caps draws 238 / 237 at t30;
  - caps triangles +2;
  - caps GPU p10 0.63–0.69 ms against 0.57–0.63 ms, about +0.06 ms.
- **The 46 knob.** Spec 46's `R6_46_EXP` variants take a `caps` key (`{ground, exterior, groundColor}`), sent to
  the `tactical.capStyle` hook, so the cap look can be A/B'd against the engine switches.

## CPU frame time and hitches

Goal: smooth 60 fps playback of real rounds, with CPU per frame well under 16.7 ms and no hitches. On
this machine the GPU (Quadro P2200) was shared with another worker for every run here; `nvidia-smi`
showed it at 100 %. GPU time swings by tens of ms between runs, and the CPU sections of a GPU-bound
frame include back-pressure: `scene` waits in draw calls and `readback` waits in `getBufferSubData`. So
the numbers below are interleaved A/B runs in one session (CPU) or back-to-back runs (hitches). The
sections that do no GL work (`camera`, `chars`, `audio`) are the clean CPU signal.

### Tools

- **`engine.trace` hook** (`engine/EngineFrameTrace.ts`). `start({ longMs })` / `stop()` record, for
  every frame: the rAF gap, the tick time, the profiler sections (no timer queries), and the time spent
  in GL calls by kind:
  - `shader`: compile, link and program queries;
  - `texture`: uploads, storage and mipmaps;
  - `buffer`: `bufferData` / `bufferSubData`;
  - `readback`: `readPixels`, `getBufferSubData`, `clientWaitSync`, `finish`.

  It also counts programs, textures and geometries created per frame. Frames over `longMs` are kept
  with all of that, and `stop()` returns gap and tick p50/p90/p99/max plus counts over 50, 100 and
  250 ms.

- **Section marks** in the frame listener: `chars`, `chars:vm`, `fx`, `audio` (which used to be one
  `frame-event`), and `readback` for the start-of-frame read-back poll.
- **Compile log** (`engine.compileLog`):
  - It counts `rebuilt` programs: a cache key built before, destroyed with its last material, then
    built again.
  - It labels an unnamed program by its shader id and the start of its fragment `main`. For example,
    `?:39:() { gl_FragColor = texture2D(tTile, vUv); }` is a minimap tile.
- **Spec 46 › "real round: hitches"** (`R6_REAL=1`, `R6_SHOTS_ROUND`). Flows, picked with
  `R6_46_FLOWS`:
  - `play`: the whole round at 1× from 0 (`R6_46_PLAY_S` caps it);
  - `seek`: eight jumps backwards and forwards while playing;
  - `camera`: fpv / follow3p / free / overhead switches;
  - `follow`: every player in fpv, then in follow3p;
  - `round`: next round from the round menu.

  Each flow records the trace, rAF gaps, long animation frames and the compile log. It labels every
  long frame by cause: `gl:<kind>` when GL time is most of it, `section:<name>`, or `outside tick`
  (the wait between frames: GPU process or present). `R6_46_HPROF=1` adds a sampled CPU profile per
  flow, in ms by category. Output: `%TEMP%/r6-e2e/46/<tag>-hitches.json`, with a summary row per flow
  in the log.

### Where the hitches came from (Chalet R04, base)

Almost every frame over 250 ms that was not a GPU wait was **a shader program built during play**.
On D3D, ANGLE translates a lit program for 0.1–3 s in the GPU process. `compileAsync` and the program
gate keep the main thread free, but every frame after that waits for the GPU process, so the stall
shows up as long `outside tick`, `scene` or `readback` frames.

- **Follow switches in first person: 2.2–7.7 s per switch.** The viewmodel is a scene child, not under
  the world, so the gate never held it. The first fpv frame of a newly followed operator built 3–7
  arms, weapon and sight programs inside the render, blocking. It built them twice: the first draw
  used the unhooked programs, and the lighting rig's scan (every 0.1 s) then hooked the materials and
  built the lit ones.
- **The same programs, built again and again.** `WeaponHolder.clear()` disposes the holder's cloned
  materials on every weapon swap. three destroys a program with its last material, so a player
  switching primary ↔ secondary rebuilt the same lit programs. One played round built 138 programs;
  the same weapon and gadget programs appeared 6–10 times.
- **First decal / gadget of a kind mid-round.** A 3.0 s frame for the first tinted decal
  (`decal:tint-luma[lit]`), and 0.1–0.9 s for gadget models.
- **First overhead frame: six programs, 510–630 ms.** The overhead view keeps
  `renderer.clippingPlanes = [floor]` for the whole frame, and three applies global planes to every
  material, including the post chain's full-screen passes. So SSAO, blur, bloom and composite each
  built a second, clipped program.
- **Round change: 11–14 destruction variant programs** (`mat…+destrS/H/HF`), 0.9–1.1 s frames.

### What changed

All are on by default. Each has an `engine.experiment` switch.

| Switch        | Where                                          | What                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `raycastMemo` | `engine/Engine.ts` `raycast`                   | Every raycast (camera collision, aim indicators, audio occlusion, fx: dozens a frame) ran `world.updateMatrixWorld()` over 6,000+ objects. Now the world root and the targets' subtrees are brought up to date once per frame, by the first raycast after the tick starts or after a target is added. The ray vectors and target list are reused. The matrices are the same.           |
| `vmGate`      | `engine/Engine.ts` gate predicate              | The program gate also holds the first-person viewmodel's draws (except its depth-clear / projection hook pair) until their programs are linked. An already-linked program (cached) marks the object ready synchronously, so it draws in the same frame.                                                                                                                                |
| `vmWarm`      | `characters/vmWarm.ts`                         | Once the round's characters and replay weapons have loaded, every player's arms and weapons are built the way the viewmodel builds them, in groups that are never drawn, and compiled one group per 150 ms with `compilePrograms` (main-view key). `litNow` hooks the real viewmodel's materials as soon as they exist, and a changed material set is compiled before the frame draws. |
| `programKeep` | `engine/EngineProgramKeep.ts`                  | Every new program gets one extra reference: a keeper material that lists it and is released through three's own material dispose path. So a program outlives its materials. Programs only the keeper holds are released oldest-idle first beyond 160 (a map switch leaves the old map's programs idle).                                                                                |
| `decalWarm`   | `decals/system.ts` `warmStep`                  | The round's decal definitions are known when the round loads. Their materials (textures loaded) are compiled ahead as the flat batch's `InstancedMesh` and the conformed `Mesh`, under the loading screen.                                                                                                                                                                             |
| `gadgetWarm`  | `characters/devices.ts`, `characters/index.ts` | Each gadget model the round's devices use is compiled when it loads (its template, whose materials the instances share).                                                                                                                                                                                                                                                               |
| `postNoClip`  | `engine/post/PostPipeline.ts` `draw`           | Full-screen passes draw with `renderer.clippingPlanes` cleared, so the scene's floor clip no longer applies to them.                                                                                                                                                                                                                                                                   |

`compilePrograms` takes `clipped: 'never'` (main-view key only). `optics` exposes `playerWeapons(player)`
and `ready`.

### Hitches before and after (Chalet R04, spec 46 › hitches, back to back)

`hbase2` is base `d1f92cd`, the trace tooling only, with the same spec. `hafter2` is this branch. The
GPU was shared with another worker in both runs.

| Flow   | Run   | Frames | Gap p50 | Gap p90 | Max ms |  >50 | >100 | >250 | Tick p50 / p90 | Programs built | Compile frames >250 ms | Longest compile frame (ms) |
| ------ | ----- | -----: | ------: | ------: | -----: | ---: | ---: | ---: | -------------: | -------------: | ---------------------: | -------------------------: |
| play   | base  |   4367 |    36.6 |    90.6 |   7772 | 1793 |  253 |   35 |    35.6 / 67.9 |            138 |                     19 |                       7752 |
| play   | after |   4290 |    36.8 |   109.3 |    444 | 1898 |  541 |   29 |    27.9 / 67.5 |             40 |                      0 |                        201 |
| seek   | base  |    198 |    71.9 |   149.5 |   1115 |  150 |   44 |    4 |   53.1 / 134.1 |             15 |                      0 |                        219 |
| seek   | after |    305 |    36.9 |    91.1 |    413 |  137 |   27 |    4 |    27.3 / 71.9 |              2 |                      0 |                          — |
| camera | base  |    277 |    54.9 |    90.1 |    633 |  181 |   14 |    1 |    46.7 / 72.7 |             29 |                      1 |                        621 |
| camera | after |    271 |    55.0 |    92.6 |    382 |  165 |   21 |    3 |    36.7 / 67.1 |              3 |                      0 |                          — |
| follow | base  |    236 |    72.6 |   146.2 |   4863 |  193 |   58 |   11 |   57.3 / 135.5 |             67 |                     10 |                       4861 |
| follow | after |    292 |    74.5 |   166.7 |    542 |  253 |   85 |   12 |   51.9 / 134.5 |              9 |                      1 |                        267 |
| round  | base  |    122 |   126.0 |   236.2 |    994 |  107 |   72 |    9 |   54.8 / 167.4 |             25 |                      3 |                        868 |
| round  | after |     99 |   186.6 |   425.5 |   1021 |   90 |   71 |   29 |   78.0 / 240.1 |             19 |                      1 |                        959 |

How to read it:

- **Compile stalls are gone from play, seek and camera.**
  - Play built 40 programs instead of 138.
  - The worst frame fell from 7.8 s to 0.44 s.
  - GL shader time fell from 5.7 to 0.67 ms per frame.
- **Follow switches now cost at most 0.27 s, down from 4.9 s.**
- **The frames over 50/100/250 ms that remain are GPU waits.** Nearly all are `outside tick` or
  `gl:readback`: 25 of play's 29 over 250 ms. Their number follows the other worker's load:
  - read-back wait per frame was 1.7 ms in the base run and 6.0 ms in this run;
  - the round flow's 20 `outside tick` frames over 250 ms were 8 in the base run.

  An earlier run of the first half of these changes (`hafter1`) had 21 frames over 250 ms in play,
  and 2 in seek.

- **Round change still builds the next round's destruction variants** in one 0.9–1.0 s frame. See
  "Not done" (addressed in [unit 101](101-scrub-systems.md)).

### CPU per frame

**While playing** (play flow, mean ms per frame by section):

| Run         | Tick p50 / p90 | scene | chars | audio | minimap | readback | lighting |  fx | GL shader |
| ----------- | -------------- | ----: | ----: | ----: | ------: | -------: | -------: | --: | --------: |
| base        | 35.6 / 67.9    |  26.2 |   5.8 |   5.1 |     2.9 |      1.8 |      1.5 | 0.9 |       5.7 |
| this branch | 27.9 / 67.5    |  20.8 |   3.4 |   0.8 |     3.1 |      6.1 |      1.5 | 0.1 |      0.67 |

- `audio` (occlusion raycasts) fell 5.1 → 0.8 ms.
- `chars` (aim-indicator raycasts) fell 5.8 → 3.4 ms.

Both are the raycast memo.

**Paused views** (spec 46 › per-pass frame cost, Chalet R04, interleaved in one session; `+old` is
every switch above off):

| View         | CPU p50 / p90 new | CPU p50 / p90 old | camera new / old (ms) | audio new / old | GPU p50 new / old |
| ------------ | ----------------- | ----------------- | --------------------- | --------------- | ----------------- |
| t30 follow3p | 29.7 / 176.3      | 35.8 / 155.9      | 1.18 / 9.74           | 0.07 / 0.27     | 206 / 121         |
| t60 follow3p | 24.4 / 59.5       | 27.8 / 46.0       | 0.73 / 3.98           | 0.04 / 0.12     | 36 / 35           |
| t90 follow3p | 27.1 / 51.0       | 26.0 / 197.9      | 1.03 / 5.46           | 0.08 / 0.14     | 29 / 257          |
| t60 fpv      | 33.8 / 56.7       | 31.0 / 122.9      | 0.06 / 0.04           | 0.07 / 0.14     | 41 / 102          |
| t90 fpv      | 17.2 / 35.6       | 16.9 / 35.6       | 0.03 / 0.03           | 0.05 / 0.12     | 19 / 19           |
| t60 overhead | 31.0 / 38.7       | 46.8 / 278.7      | 0.35 / 0.35           | 0.05 / 0.12     | 28 / 107          |

- **The follow3p camera** (3+ collision raycasts per frame) went from 4.0–9.7 ms to 0.7–1.2 ms.
- **The total CPU p50/p90** follows the GPU: a run of the same switches as a control (`+same`) moved
  by as much as new vs old. So the totals are only comparable where the GPU p50s match: t60 follow3p
  and t90 fpv.

**Clubhouse R03** (same spec, new vs `+old` interleaved; no control run):

| View         | CPU p50 / p90 new | CPU p50 / p90 old | camera new / old | chars new / old | camera + chars new / old | GPU p50 new / old |
| ------------ | ----------------- | ----------------- | ---------------- | --------------- | ------------------------ | ----------------- |
| t30 follow3p | 35.0 / 113.4      | 33.3 / 90.9       | 1.63 / 4.66      | 2.06 / 1.84     | 3.69 / 6.50              | 89 / 85           |
| t60 follow3p | 33.1 / 126.2      | 29.8 / 36.6       | 0.95 / 4.67      | 6.42 / 3.34     | 7.37 / 8.01              | 31 / 30           |
| t90 follow3p | 54.9 / 197.8      | 79.5 / 90.9       | 0.86 / 5.63      | 5.41 / 3.80     | 6.27 / 9.43              | 53 / 81           |
| t60 fpv      | 28.9 / 39.8       | 26.4 / 40.6       | 0.43 / 1.97      | 3.63 / 2.94     | 4.06 / 4.91              | 30 / 30           |
| t90 fpv      | 80.3 / 87.5       | 43.3 / 84.5       | 0.30 / 1.69      | 3.10 / 2.74     | 3.40 / 4.43              | 82 / 44           |

Camera collision is 3–5 times cheaper here too. On Clubhouse part of the saving reappears in `chars`
(+0.4 to +3 ms). The camera's raycasts used to refresh every world matrix as a side effect. Now the
characters' frame listener brings its own matrices up to date. `scene.updateMatrixWorld` in the render
did that work anyway. `camera + chars` is still lower in every view. The totals again follow the GPU.

**Where the CPU goes now.** At t90 fpv, the least GPU-bound view, CPU p50 is 17.2 ms:

| Section  | Mean ms | Notes                                                                                                           |
| -------- | ------: | --------------------------------------------------------------------------------------------------------------- |
| scene    |    11.6 | three's per-draw path for about 400 draws (`setProgram`, uniform upload, `projectObject`) plus waiting in draws |
| readback |     3.5 | the exposure meter's `getBufferSubData`: a sync wait for the GPU process                                        |
| chars    |     2.8 | animation sampling and skinning for ten players                                                                 |
| lighting |     0.9 | off-limits here (`engine/lighting*`)                                                                            |
| minimap  |     0.7 | off-limits here (`tactical/**`)                                                                                 |

### Same look

`R6_46_SHOTS=1`, Chalet R04, at 30, 60 and 90 s in fpv, follow3p and overhead, all in one session.
`+old` is every switch off; `+same` is a control repeat with the same switches.

| View     | new vs `+old`: pixels > 8 levels, max | new vs `+same` (noise floor) |
| -------- | ------------------------------------- | ---------------------------- |
| overhead | 0 %, max 1                            | 0 %, max 1                   |
| fpv      | 0.003–0.011 %, max 72–96              | 0–0.008 %, max 4–87          |
| follow3p | 0.009–0.082 %, max 72–194             | the same, to the pixel       |

Clubhouse R03, new vs `+old`: overhead max 1 level; fpv and follow3p ≤ 0.015 % of pixels over 8
levels, max 36–94.

The switches change nothing beyond the run-to-run noise (animated HUD and minimap speckles). In
particular, the post passes without the clip plane give a pixel-identical overhead view. Screenshots
stay in `%TEMP%/r6-e2e/46` (`abchalet-*`, `abclub-*`): they show player names.

### Off-limits costs (reported, not changed)

- **Minimap tiles rebuild their program on every follow switch.** This is `tactical/minimapTiles.ts`
  `quadMaterial`, at 0.27–0.58 s per switch: the largest compile hitch left in the follow flow.
  - Each tile gets its own `ShaderMaterial`. When a recentre disposes every old tile, three's shader
    cache drops the source, and the next tile gets a new shader id (`?:39`, `?:41`, `?:43`…). That is a
    new program key, so it is a full compile. The program keep-alive cannot help, because the key
    differs.
  - Fix: share one tile material and set the tile texture per draw, or keep one tile material alive
    for the session.
- **Minimap render:** 0.7–10 ms per frame (`minimap` section). It is GPU-bound in follow and round.
- **Lighting:**
  - the update (`lighting` section, `engine/lighting*`) is 0.9–2.9 ms per frame;
  - the exposure meter's read-back (`readback`, 0.5–41 ms when the GPU is loaded) waits on the GPU
    process. `lighting.ts` `CUT_SNAP_FRAMES` depends on the meter's cadence, so reading it less often
    was not tried here.
- **Map draws:** `scene` is mostly three's per-draw path for the map instances and device gadgets
  (786 draws for 15 devices in overhead; see "GPU frame time on real replays").

### Not done

- **Round change.** The next round's destruction variants (11–14 lit programs) are built when it
  starts, in one 0.9–1.0 s frame. Compiling every round's variants at map load would cost hundreds of
  programs; building them through the gate in batches would show unbroken walls for a few frames.
  Neither was tried. [Unit 101](101-scrub-systems.md) compiles the next round's variants during the
  current round instead (`nextRoundWarm`, a couple at a time with `compileAsync`); the round change
  builds only what that warm-up has not reached.
- **Gadget programs not covered by the warm-up.** A few gadget programs are still built mid-round,
  0.06–0.25 s each. Some have no `[lit]` tag (for example `g382651791603_1_m0_…`, also built lit).
  Their source was not traced; likely candidates are held items (first-person `fpItems`, third-person
  items) and barricades, which `gadgetWarm` does not compile.
- **Readback wait.** Reading the meter less often, or a frame later, would remove most `gl:readback`
  long frames, but it changes exposure adaptation timing (`lighting.ts`, off-limits).

## GPU per pass, the map depth pre-pass, dynamic resolution (follow-up 4)

Goal: 60 fps on real replays at the same look, on the shared Quadro P2200. All numbers are at 1600×900, the
high preset (MSAA ×4, SSAO at half resolution, 16 local lights, GI with visibility, a static 4096 sun shadow
map), from spec 46 with `R6_46_DRAWS=1` and `R6_46_SHOTS=1`, interleaved A/B in one session per map.

### Tools

- **`engine.drawStats({ detail: true })`** (`R6_46_DRAWS=detail`) adds the material to each key
  (`<target>|<subtree>|<material>[at,a2c,2s,inst]`: alpha test, alpha to coverage, double-sided,
  instanced) and keeps the 80 costliest keys. Transparent scene draws get a `+tr` subtree suffix.
- **`R6_46_EXP_WAIT`** (ms, default 1500): the wait after an `experiment` before measuring, for switches
  that settle (dynamic resolution).
- Each spec 46 row carries `dynres` (scale, smoothed GPU ms, steps) from the new `engine.dynres` hook.
- New `engine.experiment` switches: `foliagePrepass` (bit mask, below), `renderScale` (fixed 3D scale),
  `dynres` (the controller on or off), `giLoop`, `occluderFirst`. `reset` restores the defaults.

### Per pass, before → after

Measured interleaved in one session per map at 60 s: before = `foliagePrepass: 0`, after = the shipped
state. GPU ms per frame from `drawStats` timer queries (mean of 30 frames), the post passes and the frame
from `engine.profile`. The overhead shows the floor the spec picks (`auto`).

**Chalet R04:**

| Pass                                   | fpv          | follow3p     | overhead      |
| -------------------------------------- | ------------ | ------------ | ------------- |
| Sun shadow map (static, refresh only)  | 0            | 0            | 0             |
| Map depth pre-pass                     | — → 2.53     | — → 1.79     | —             |
| Map chunks                             | 8.25 → 7.91  | 7.67 → 6.82  | 7.39 → 7.36   |
| Instanced props                        | 17.85 → 5.79 | 18.08 → 6.03 | 5.96 → 5.96   |
| Breakable pieces                       | 0.63 → 1.20  | 0.64 → 1.04  | 0.68 → 0.69   |
| Characters, overlays, outlines / x-ray | 1.93 → 3.20  | 3.27 → 5.09  | 2.89 → 2.17   |
| Section caps, markers, other           | 0.10 → 0.19  | 0.08 → 0.14  | 0.60 → 0.60   |
| Transparent (glass, decals)            | 1.15 → 1.83  | 1.20 → 1.72  | 1.73 → 1.49   |
| FX particles                           | 0.24 → 0.56  | 0.32 → 0.60  | 0             |
| Viewmodel                              | 1.05 → 2.13  | —            | —             |
| Minimap render                         | 0.04 → 0.10  | 0.04 → 0.07  | —             |
| SSAO (half resolution)                 | 0.80 → 0.88  | 0.96 → 0.80  | 0.67 → 0.67   |
| Bloom                                  | 0.12 → 0.11  | 0.13 → 0.12  | 0.11 → 0.11   |
| Composite (tone, LUT, dither)          | 0.15 → 0.10  | 0.10 → 0.11  | 0.10 → 0.10   |
| **GPU frame p50**                      | 28.7 → 21.9  | 29.0 → 20.0  | 18.4 → 19.3   |
| **GPU frame p10**                      | 28.4 → 17.4  | 28.6 → 17.7  | 18.2 → 18.3   |
| Triangles (M)                          | 3.14 → 4.21  | 3.30 → 4.37  | 6.19 → 6.19   |
| Draws                                  | 847 → 1,162  | 942 → 1,256  | 1,346 → 1,346 |

**Clubhouse R03:**

| Pass                                   | fpv           | follow3p     | overhead      |
| -------------------------------------- | ------------- | ------------ | ------------- |
| Sun shadow map (static, refresh only)  | 0             | 0            | 0             |
| Map depth pre-pass                     | — → 1.50      | — → 1.56     | —             |
| Map chunks                             | 15.56 → 11.25 | 14.11 → 9.62 | 17.05 → 18.38 |
| Instanced props                        | 8.85 → 1.57   | 9.50 → 1.30  | 6.03 → 6.10   |
| Breakable pieces                       | 0.36 → 0.40   | 0.43 → 0.45  | 0.66 → 0.65   |
| Characters, overlays, outlines / x-ray | 0.69 → 1.18   | 1.83 → 2.41  | 1.99 → 2.11   |
| Section caps, markers, other           | 0.08 → 0.08   | 0.08 → 0.09  | 1.00 → 1.01   |
| Transparent (glass, decals)            | 0.42 → 0.46   | 1.08 → 1.13  | 2.48 → 2.58   |
| FX particles                           | 0.24 → 0.24   | 0.30 → 0.31  | 0             |
| Viewmodel                              | 2.63 → 2.67   | —            | —             |
| Minimap render                         | 0.04 → 0.04   | 0.04 → 0.03  | —             |
| SSAO (half resolution)                 | 0.97 → 1.20   | 0.80 → 1.12  | 0.71 → 0.72   |
| Bloom                                  | 0.12 → 0.12   | 0.12 → 0.12  | 0.12 → 0.12   |
| Composite (tone, LUT, dither)          | 0.08 → 0.08   | 0.08 → 0.08  | 0.09 → 0.09   |
| **GPU frame p50**                      | 27.6 → 25.9   | 25.7 → 21.1  | 32.4 → 32.2   |
| **GPU frame p10**                      | 27.4 → 21.1   | 25.6 → 17.9  | 31.6 → 31.0   |
| Triangles (M)                          | 3.11 → 4.65   | 3.34 → 4.92  | 9.73 → 9.73   |
| Draws                                  | 702 → 1,011   | 754 → 1,081  | 1,922 → 1,922 |

How to read these:

- Triangles and draws count the pre-pass too (it draws the chunks and cut-outs a second time).
- Small passes (characters, viewmodel, transparent, SSAO) read 0.3–1 ms higher after. They did not get
  more expensive: the shared P2200 clocks down when the frame leaves it slack, so per-pass ms are not
  additive across rows. Compare the frame p10.
- Clubhouse fpv's p50 after is one noisy sample; its repeat in the same session read 21.9 / 20.8.
- The canvas quad (minimap screen) is left out: its timer includes waiting for the swap chain, 0.05–4 ms
  from run to run.

What the lit shader's parts cost, by switching them off (Chalet fpv at 60 s; before = an earlier session
of this follow-up at the same pose):

| Switch                           | Before                                   | After (GPU p10 17.8 in the repeat) | Image        |
| -------------------------------- | ---------------------------------------- | ---------------------------------- | ------------ |
| GI off (`lighting {gi: 0}`)      | props 17.9 → 4.9 ms, GPU p10 28.4 → 18.3 | GPU p10 15.9                       | changes      |
| GI without visibility (`gi: 1`)  | props −2.6 ms                            | GPU p10 15.9                       | changes      |
| Local lights off (`lights: 0`)   | props −3.6, chunks −2.2 ms               | GPU p10 16.6                       | changes      |
| Sky env (spec / IBL) off (`env`) | within noise                             | GPU p10 16.8                       | changes      |
| MSAA off                         | props −4.0, chunks −0.9 ms, GPU p10 −4.8 | GPU p10 16.4                       | 0.27 mean    |
| SSAO off / bloom off             | 0.8 / 0.2 ms                             | GPU p10 15.9 / 17.4                | changes      |
| Minimap off                      | 0.1 ms                                   | GPU p10 17.7                       | —            |
| 3D at 0.67 scale (`renderScale`) | scene 33.0 → 22.3, GPU p10 28.4 → 22.0   | GPU p10 16.3                       | 1.1–1.3 mean |

After the change no single part of the Chalet first-person frame costs more than about 2 ms, and a lower
render scale saves only about 1.5 ms there (it saved 6 before): what is left is mostly per-triangle and
fixed cost. On Clubhouse's overhead the picture is the old one: GI 8 ms (`gi: 0` → GPU p10 22.4), MSAA
5 ms (25.7, a visible change), 0.67 scale 8 ms (23.6).

Findings:

- **The props' cost was GI, and the GI cost was hidden surfaces.** On Chalet the costliest draws were the
  trees: cut-out leaf cards (`alphaMode: 'mask'`, double-sided, alpha to coverage) in many overlapping
  layers, every layer running the full lit program with DDGI probe sampling. The opaque pass is sorted by
  program (`EngineSort.ts`), not by depth, so everything behind the first surface drawn was shaded too.
- **Reordering proved it.** `occluderFirst` (chunks before the other opaque draws) moved the cost instead
  of removing it: props 17.8 → 3.4 ms, chunks 7.6 → 23.8 ms. Whatever draws first pays for the screen;
  what is hidden behind it is rejected by early depth.
- **The earlier verdict no longer holds.** "Hidden overdraw is not the issue" and "half the pixels: no
  change" (follow-up 1) were measured before the game's LOD distances (follow-up 2) removed most sub-pixel
  triangles. Now a 0.67 render scale saves 6 ms, and a depth pre-pass of the chunks and cut-outs saves 10–11.
- Nothing else is worth cutting without a visible change: the shadow map is static (0 ms per frame), SSAO
  already runs at half resolution with a depth-aware blur (0.7–1.2 ms), bloom and composite are 0.1–0.2 ms
  each, the minimap 0.1 ms.

### What changed

**Map depth pre-pass** (`engine/map/foliagePrepass.ts`, switch `foliagePrepass`, default 5 = cut-outs +
chunks):

- Each merged chunk and each cut-out map mesh gets a child drawn first (render order −1) with a depth-only
  program: the same geometry, index range and instance buffer, colour writes off, depth pushed back by a
  polygon offset (factor 1, units 2). The real draws then shade only what is in front; their own depth test
  still passes on the surface itself, and they write the final depth, so colour and depth are unchanged.
- Cut-outs keep their map, UV transform and alpha, and write depth only where alpha to coverage is sure to
  cover every sample: alpha ≥ alphaTest + fwidth(alpha) + 0.04. Leaf edges draw as before.
- Bits: 1 = cut-out cards (chunks and props), 2 = opaque instanced props, 4 = opaque chunks. Props (2) add
  about 100 draws for no further gain (Chalet fpv scene 16.7 ms with 5 or 7), so they stay off.
- Not for breakable chunks and groups (destruction variants discard elements), transparent materials, or
  materials with their own polygon offset or displacement.
- **Main camera only.** The children sit on layer 5, which only the main perspective camera enables. The
  overhead (ortho, looking down at floors) measured a net loss of 1.5 ms with the pre-pass, and the minimap,
  shadow and relight cameras never need it.
- **Section caps skip depth-only meshes** (`tactical/caps.ts` `isCappable`: `colorWrite`). Before that fix
  the overhead made cap twins of the pre-pass children: +0.9 M triangles and thin z-fighting lines.
- Cost: 130–600 more draws in perspective views, +1–3 ms CPU per frame (`cpuTotal` p50, noisy), and
  1.5–2.5 ms of GPU for the pre-pass itself.

**Dynamic resolution**, Settings › Graphics › **Target 60 fps** (`render.dynamicResolution`, off by
default; `engine/DynamicResolution.ts`, `post/PostPipeline.ts`):

- Unit 102 replaced the controller below with a CPU + GPU ladder (`engine/AdaptiveQuality.ts`; the render scale is
  its first GPU steps). See [unit 102](102-adaptive-quality.md). This section describes the unit 46 version.
- The 3D frame renders at a scale of 1, 11/12, 10/12, 9/12 or 8/12 (0.67) of the canvas. The HUD, the
  minimap and the canvas size do not change.
- The scene, SSAO, bloom and meter targets are reallocated at the render size; the composite (tone, LUT)
  writes a half-float target at that size without dither, and an upscale pass draws it to the canvas:
  bilinear, then AMD FidelityFX Super Resolution 1 RCAS sharpening (sharpness 0.5; MIT, see
  `THIRD_PARTY_NOTICES.md`), then the dither at output resolution. At scale 1 the chain is as before.
- The controller reads one `TIME_ELAPSED` timer query per frame (a few frames late), smooths it (EMA 0.12),
  and steps down above 15.5 ms or up when the next step is predicted under 13 ms (pixel-proportional), with
  holds of 0.6 s down and 2.5 s up. It does not step down again when the step below was measured recently
  and was not faster (a frame bound by triangles, not pixels). Without the timer extension, or while
  `engine.profile` / `drawStats` use the timer queries, frames count only when the rAF interval was long and
  the CPU tick short.
- The exposure meter keeps reading its own targets across scale changes (reallocation keeps them).

**Tried, kept off** (switches stay for A/B; images identical to a repeat in every spec 46 shot):

- **`giLoop: 1`** (`lightingShader.ts` `R6_GI_LOOP`): find the next volume that blends here from its header
  rows, then run the probe loop, so a lane does not run the probe loop for volumes only its warp's other
  lanes need. Props −1.2 to −3.7 ms on Chalet but chunks +0–3.5 within the noise; not clearly better.
- **`occluderFirst`**: moves the cost (above) instead of saving it.
- **`foliagePrepass: 1`** alone (cut-outs, no chunks): props −1.9 ms, pre-pass +1.1: about 1 ms net.

### Before and after

Both maps, every time and view, in one session per map, interleaved: `R6_46_EXP={"old":{"foliagePrepass":0},
"dyn":{"dynres":true},"same":{}}`. Before = `old`, after = the shipped state, in brackets its repeat
(`same`) measured last. Main view only.

**Chalet R04:**

| Time  | View     | fps                | GPU p50            | GPU p10            | Triangles (M) | Draws         | CPU p50     |
| ----- | -------- | ------------------ | ------------------ | ------------------ | ------------- | ------------- | ----------- |
| 30.04 | fpv      | 54.2 → 53.1 (54.5) | 16.8 → 15.8 (15.8) | 15.3 → 14.3 (14.3) | 2.21 → 3.02   | 526 → 732     | 15.4 → 15.8 |
| 30.04 | follow3p | 54.3 → 54.6 (55.2) | 17.1 → 16.4 (16.4) | 16.8 → 15.7 (15.6) | 2.51 → 3.33   | 684 → 903     | 16.9 → 16.0 |
| 30.04 | overhead | 54.5 → 54.6 (54.7) | 17.3 → 17.3 (17.5) | 16.3 → 16.6 (16.6) | 5.94 → 5.94   | 1,305 → 1,305 | 15.5 → 16.1 |
| 60    | fpv      | 33.3 → 42.8 (46.0) | 29.6 → 20.3 (19.6) | 28.8 → 17.6 (17.6) | 3.14 → 4.21   | 847 → 1,162   | 19.7 → 22.4 |
| 60    | follow3p | 33.6 → 40.9 (39.9) | 29.6 → 20.4 (21.1) | 28.7 → 17.7 (18.0) | 3.30 → 4.37   | 942 → 1,256   | 21.0 → 23.7 |
| 60    | overhead | 50.7 → 51.1 (50.7) | 19.3 → 19.0 (19.2) | 18.3 → 18.3 (18.6) | 6.19 → 6.19   | 1,346 → 1,346 | 18.9 → 18.7 |
| 90    | fpv      | 54.7 → 54.5 (54.6) | 17.8 → 16.7 (16.9) | 15.7 → 15.0 (15.3) | 2.06 → 2.76   | 398 → 531     | 12.9 → 14.9 |
| 90    | follow3p | 53.9 → 54.7 (54.4) | 17.3 → 15.7 (15.4) | 15.7 → 14.3 (14.3) | 2.20 → 2.91   | 506 → 638     | 15.3 → 14.7 |
| 90    | overhead | 50.5 → 50.7 (47.3) | 19.1 → 19.0 (20.0) | 18.5 → 18.5 (18.9) | 6.22 → 6.22   | 1,368 → 1,368 | 18.9 → 18.8 |

**Clubhouse R03:**

| Time  | View     | fps                | GPU p50            | GPU p10            | Triangles (M) | Draws         | CPU p50     |
| ----- | -------- | ------------------ | ------------------ | ------------------ | ------------- | ------------- | ----------- |
| 30.04 | fpv      | 26.1 → 27.2 (37.2) | 37.8 → 32.9 (26.2) | 37.4 → 27.3 (24.3) | 3.66 → 5.38   | 1,052 → 1,463 | 29.3 → 34.3 |
| 30.04 | follow3p | 25.8 → 34.9 (33.2) | 38.5 → 26.4 (27.3) | 37.8 → 25.6 (26.1) | 3.85 → 5.57   | 1,092 → 1,506 | 26.6 → 27.7 |
| 30.04 | overhead | 27.5 → 26.1 (28.0) | 35.6 → 36.6 (34.8) | 34.2 → 35.7 (34.2) | 9.77 → 9.77   | 2,185 → 2,185 | 35.8 → 36.3 |
| 60    | fpv      | 35.3 → 38.8 (39.5) | 27.9 → 21.7 (22.3) | 27.5 → 20.3 (20.7) | 3.11 → 4.65   | 702 → 1,011   | 21.5 → 24.5 |
| 60    | follow3p | 38.6 → 38.9 (38.3) | 25.7 → 20.5 (23.3) | 25.6 → 18.1 (18.1) | 3.34 → 4.92   | 754 → 1,081   | 23.2 → 24.7 |
| 60    | overhead | 29.3 → 29.0 (27.6) | 32.3 → 32.4 (33.1) | 31.5 → 31.7 (32.1) | 9.73 → 9.73   | 1,922 → 1,922 | 33.2 → 33.4 |
| 90    | fpv      | 21.3 → 19.8 (21.0) | 45.3 → 48.7 (36.3) | 42.6 → 39.0 (34.9) | 4.60 → 6.46   | 2,219 → 2,762 | 45.7 → 48.9 |
| 90    | follow3p | 21.5 → 20.1 (19.1) | 45.8 → 37.3 (38.7) | 41.8 → 35.8 (36.5) | 4.79 → 6.65   | 2,354 → 2,949 | 45.2 → 48.1 |
| 90    | overhead | 31.4 → 30.2 (31.2) | 30.7 → 31.3 (30.8) | 29.9 → 30.4 (29.9) | 9.53 → 9.53   | 1,813 → 1,813 | 30.9 → 32.6 |

How to read these:

- **GPU-bound views gain the most:** Chalet at 60 s −11 ms GPU p10 in fpv and follow3p (+7–13 fps),
  Clubhouse −4 to −12 ms in fpv and follow3p at all three times.
- **The overhead is unchanged** and pixel-identical (the pre-pass is not drawn there).
- **Where the CPU is the limit, fps does not follow the GPU.** The pre-pass adds 130–600 draws and 1–3 ms of
  CPU per frame. Chalet at 30 and 90 s was already at 54–55 fps; Clubhouse at 90 s (CPU p50 45–49 ms, over
  2,200 draws) loses 1.2–1.5 fps although its GPU p10 drops 4–6 ms.
- Clubhouse at 30 s fpv swings 27–38 fps between the after and its repeat: one noisy sample on the shared GPU.

**Spec 24's stress scene** (synthetic, `engine.loadStress`: about 20 k instances merged into chunks) is the
pre-pass's worst case: dense geometry with little to hide. Back to back against master (mock, `24-engine`
"stress scene", which fails its 58 fps check on master as well):

| Pose         | master fps             | branch fps       | Triangles (M) | Draws         |
| ------------ | ---------------------- | ---------------- | ------------- | ------------- |
| Aerial orbit | 31.8, 33.3, 29.7, 33.2 | 29.1, 28.2, 30.3 | 9.74 → 18.73  | 1,179 → 1,756 |
| Street       | 52.8                   | 41.5             | 9.81 → 18.80  | 1,230 → 1,817 |
| Inside       | 54.8                   | 54.6             | 9.24 → 18.11  | 832 → 1,352   |

A distance limit for the chunk pre-pass (only chunks within 10–40 m) was tried and dropped: merged chunks
span whole cells, so their bounding spheres reach the camera almost everywhere (Clubhouse fpv: 5.38 →
5.33 M triangles at 10 m). See "What is left".

### Dynamic resolution on real replays

Spec 46 with `R6_46_EXP={"dyn":{"dynres":true}}` and `R6_46_EXP_WAIT=6000` (the controller settles in the
6 s before the measurement; while `engine.profile` measures, the controller only holds its scale). Same
session as the before / after table, the shipped state without and with the setting. "Controller ms" is the
controller's own smoothed GPU time per tick at the scale it settled on.

**Chalet R04:**

| Time  | View     | fps         | GPU p50     | GPU p10     | Scale | Controller ms |
| ----- | -------- | ----------- | ----------- | ----------- | ----- | ------------- |
| 30.04 | fpv      | 53.1 → 54.6 | 15.8 → 15.3 | 14.3 → 14.3 | 0.92  | 16.0          |
| 30.04 | follow3p | 54.6 → 54.3 | 16.4 → 16.0 | 15.7 → 14.9 | 0.67  | —             |
| 30.04 | overhead | 54.6 → 54.4 | 17.3 → 17.2 | 16.6 → 16.4 | 0.92  | 16.6          |
| 60    | fpv      | 42.8 → 46.5 | 20.3 → 18.6 | 17.6 → 15.7 | 0.83  | 19.3          |
| 60    | follow3p | 40.9 → 42.1 | 20.4 → 20.2 | 17.7 → 16.7 | 0.75  | —             |
| 60    | overhead | 51.1 → 47.3 | 19.0 → 19.7 | 18.3 → 19.1 | 0.83  | 17.0          |
| 90    | fpv      | 54.5 → 54.9 | 16.7 → 16.3 | 15.0 → 15.3 | 0.92  | 16.2          |
| 90    | follow3p | 54.7 → 55.0 | 15.7 → 15.2 | 14.3 → 14.3 | 0.92  | 16.0          |
| 90    | overhead | 50.7 → 47.0 | 19.0 → 19.4 | 18.5 → 18.1 | 0.92  | 18.8          |

**Clubhouse R03:**

| Time  | View     | fps         | GPU p50     | GPU p10     | Scale | Controller ms |
| ----- | -------- | ----------- | ----------- | ----------- | ----- | ------------- |
| 30.04 | fpv      | 27.2 → 35.3 | 32.9 → 26.6 | 27.3 → 24.6 | 0.83  | 24.2          |
| 30.04 | follow3p | 34.9 → 35.0 | 26.4 → 25.5 | 25.6 → 21.8 | 0.67  | 24.0          |
| 30.04 | overhead | 26.1 → 28.1 | 36.6 → 34.3 | 35.7 → 34.2 | 1     | 36.2          |
| 60    | fpv      | 38.8 → 38.9 | 21.7 → 22.1 | 20.3 → 17.7 | 0.67  | 19.8          |
| 60    | follow3p | 38.9 → 36.7 | 20.5 → 23.2 | 18.1 → 17.9 | 0.67  | 21.4          |
| 60    | overhead | 29.0 → 28.9 | 32.4 → 27.8 | 31.7 → 25.1 | 0.67  | 22.5          |
| 90    | fpv      | 19.8 → 20.5 | 48.7 → 36.9 | 39.0 → 35.0 | 0.83  | 39.8          |
| 90    | follow3p | 20.1 → 19.5 | 37.3 → 37.7 | 35.8 → 35.9 | 0.83  | 43.0          |
| 90    | overhead | 30.2 → 31.4 | 31.3 → 25.0 | 30.4 → 22.5 | 0.67  | 22.9          |

How to read these:

- **It does what it should where the GPU is the limit:** Clubhouse's overhead at 60 and 90 s drops 6–8 ms
  of GPU p10 at 0.67, Chalet fpv at 60 s 1.9 ms (+3.7 fps).
- **It cannot raise fps where the CPU is the limit**, and that is most of these views: Chalet at 30 and 90 s
  already runs at the 54–55 fps the frame interval allows (CPU p50 13–16 ms plus the swap), and Clubhouse at
  30 and 90 s has a CPU p50 of 30–49 ms. The fps changes there (±4) are within run-to-run noise (the same
  shot repeated read 47.3 against 50.7 on Chalet's overhead at 90 s).
- **The GPU timer counts CPU starvation.** A timer query spans the tick on the GPU's timeline, gaps
  included, so a CPU-bound frame reads as a slow GPU frame. The "no gain" rule handles it: when the step
  below is measured and is not faster, the controller does not go further down and steps back up (Clubhouse's
  overhead at 30 s ended at scale 1 with a 36 ms reading).
- It re-tries a step about every 12 s (`memoryMs`) and changes the scale 1–5 times per shot. Each change
  reallocates the scene targets.
- Screenshots: `%TEMP%/r6-e2e/46/ppH-*+dyn-view.png` (real player names, never commit). The HUD and the
  minimap stay sharp; the 3D view is softer at 0.67 (mean difference 0.5–3.3 against full resolution).
  Mock: `apps/desktop/e2e/artifacts/24-engine/dynres-067.png`.

### Same look

- **Spec 46 shots** (`%TEMP%/r6-e2e/46/pp*`, real player names, never commit): the pre-pass (modes 1, 3, 5,
  7) differs from the shipped state no more than a repeat of the shipped state does, on Chalet (fpv mean
  0.13–0.14 against 0.14, follow3p 0.05–0.06 against 0.05) and Clubhouse (0.002 / 0.009 against 0.002 /
  0.007). The overhead is pixel-identical (max ≤ 1) since the layer and caps fixes.
- **Spec 86 look parity** (`R6_86_EXP={"pz0":{"foliagePrepass":0},"same":{}}`, Chalet R04, Clubhouse
  R02, Outback R02, 12 views): pre-pass off against on differs by at most 1/255 in every view, the same as
  the repeat.
- **Render scale** is a visible change by design (only with the setting on): mean 1.1 at 0.67 on Chalet
  fpv, softer edges and texture detail, HUD unchanged.

### Tests

- `engine/map/foliagePrepass.test.ts`: which materials qualify, the cut-out program (UV transform shared
  by reference, alpha threshold), instanced children sharing the instance buffer and count, the layer, the
  mode bits.
- `engine/DynamicResolution.test.ts`: the decision (holds, band, down, up, no-gain memory) and the
  controller on simulated GPU times.
- `tactical/caps.test.ts`: depth-only meshes get no cap twin.
- e2e `24-engine`: "Target 60 fps" with simulated GPU times steps the 3D render size to 2/3 and back while
  the canvas keeps its size. e2e `20-design-system`: the Graphics toggle persists.

### What is left for 60 fps

- **The CPU is now the limit in most views.** CPU p50 is 13–25 ms on Chalet and 22–49 ms on Clubhouse;
  `engine.profile`'s `scene` section alone (three's traversal and draw submission through ANGLE) is 17–19 ms
  on Chalet at 60 s. Even with the GPU at 14–16 ms, Chalet at 30 and 90 s runs at 54–55 fps. Fewer draws
  would help most: Clubhouse at 90 s has over 2,200 main-view draws. [Unit 105](105-draw-submission.md)
  cuts 150–430 draws a view on Chalet (chunk pre-pass, device gadget parts) and the per-pass program
  re-derivation of transparent double-sided materials.
- **The pre-pass costs draws.** It could skip chunks where it does not pay (dense chunks that hide little,
  as in the stress scene), or switch itself off while the frame is CPU-bound. The distance limit did not
  work (above). A CPU-bound test was not tried; it cannot rest on the timer query alone, which counts CPU
  starvation as GPU time. Done in [unit 105](105-draw-submission.md) (`prepassBatch`): the chunk pre-pass
  in a few batch draws from a second copy of the chunk positions (Chalet: about 200 → 4 draws in first
  person, 83–175 MB of GPU memory).
- **Clubhouse's overhead** (GPU p10 30–36 ms, 9.5–9.8 M triangles, CPU 31–36 ms): GI is about 8 ms of it
  and MSAA 5 ms (a visible change). The pre-pass measured a loss in the overhead on Chalet (+1.5 ms), so it
  is not drawn there. "Target 60 fps" recovers 6–8 ms of GPU there.
- **GI per fragment** is now 2–4 ms in first person (`gi: 0` on top of the pre-pass); `giLoop` did not
  clearly beat the noise.
