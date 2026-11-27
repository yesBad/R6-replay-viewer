# Unit 24: 3D engine & map rendering (`engine`)

Branch `worktree-agent-a39b72dbd171e45e4` (local, no remote).

## What was built

A production WebGL2 / three r187 map renderer behind the frozen `EngineContext`. `context.ts`, `registry.ts` and `systems.ts` are unchanged.

| File (under `apps/desktop/src/renderer/src/features/engine/`) | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mapLoader.ts`                                                | `loadMapSceneGroup(manifest, opts)` → `MapSceneHandle` (extends the old `MapLoadResult`). Fetches buffers and the used textures in parallel (12 at a time), validates meshes, de-duplicates materials, then builds the batching plan, the GPU objects, the culling runtime and the raycast structure.                                                                                                                                                                                |
| `map/batching.ts`                                             | Batching plan and merging. Repeated, multi-LOD or large meshes become one `InstancedMesh` per (placement, handedness, LOD, submesh), and all submeshes of one LOD share one instance buffer. Small singletons and tiny repeats are baked into merged chunks per (material, category, cell). Chunking follows the manifest cells, else an adaptive grid. When neither fits the draw budget it uses `mixed`: one chunk per material, with the heaviest materials split on a 48 m grid. |
| `map/culling.ts`                                              | `MapCuller`: per-cell and per-group sphere tests, then a per-instance frustum, distance and floor-clip (`ctx.clipZ`) test, LOD selection by `maxDistance`, scaled by FOV, zoom and the quality LOD bias. It packs matrices and uploads only when the visible set changes, and does no work when the view is unchanged.                                                                                                                                                               |
| `map/raycast.ts`                                              | `MapRaycaster`: a median-split AABB tree over every instance, plus one lazily built three-mesh-bvh `MeshBVH` per unique mesh (LOD0, blend-only slots excluded). BVHs are prebuilt in 3 ms idle slices. Hidden breakables are skipped. `ctx.raycast` goes through `root.raycast`.                                                                                                                                                                                                     |
| `map/textures.ts`, `map/bcDecode.ts`                          | BCn `CompressedTexture` (BC1/3/4/5/7) when the GPU extension exists (s3tc, s3tc_srgb, rgtc, bptc). Otherwise CPU decode: texture2ddecoder.js (MIT, WASM) first, then the in-house TS decoders for BC1/3/4/5. Only the leading valid mip chain is kept, and quality caps the largest mip. CPU copies are freed after upload.                                                                                                                                                          |
| `map/materials.ts`, `map/shaderChunks.ts`                     | `MeshStandardMaterial` per de-duplicated material. Covers alpha modes (mask → `alphaTest` + alpha-to-coverage; blend → transparent, no depth write, opacity from `color[3]`), double-sided, the decal/glass/emissive/light hints, and unit 12's optional fields. A shared `onBeforeCompile` patch (cache key `r6map-2`) adds BC5 normal Z reconstruction, a cavity term, spec-gloss → roughness, a tiled detail map and a cheap AO term on indirect light.                           |
| `lighting.ts`, `quality.ts`                                   | Siege-like rig: cool hemisphere plus warm-bounce ground colour, warm sun at 50° elevation, fill light, gradient sky dome with sun glow, mild FogExp2 haze, ACES at exposure 1.05. Static PCF sun shadow map fitted to the map's core bounds and re-rendered only on demand (load, quality or breakables change). Quality presets (low → ultra) cover DPR cap, shadow size, anisotropy, LOD bias, texture cap and AO strength.                                                        |
| `ghost.ts`                                                    | Ghost map for rounds with no or empty MapScene: a grid at the lowest pawn height plus a height-coloured point cloud of every pawn position in the round.                                                                                                                                                                                                                                                                                                                             |
| `Engine.ts`, `mapSystem.ts`                                   | Renderer setup, resize and DPR changes (`matchMedia`), context loss/restore (the map reloads on restore), fps and stats, test hooks, and quality-driven reloads.                                                                                                                                                                                                                                                                                                                     |
| `testing/stressScene.ts`, `testing/bcEncode.ts`               | Synthetic Clubhouse-scale MapScene generator, with a real BC1/3/4/5/7 encoder so the stress scene exercises every texture path.                                                                                                                                                                                                                                                                                                                                                      |

### Conventions the loader assumes

- **UV V convention:** v = 0 is the first row of texture data (D3D/glTF, unit 12's final convention). UVs are used as stored, and every texture (BCn and rgba8) uses `flipY = false`. The mock and real paths sample the same way.
- **Frame:** the group lives in the replay frame (Z up) under `ctx.world`. Instance matrices are column-major mesh → replay world.
- **Mirrored instances** (det < 0) render through a parent with `diag(-1,1,1)`, so the winding stays correct. Merged copies get a winding swap and a cofactor normal transform.
- **Optional material fields** (unit 12) are read defensively: `emissive`, `emissiveColor`, `detail`, `depthWrite`, `polygonOffset`, plus MapTexture role `emissive`. Glass is blend with `color[3]` as opacity. BC5 normals rebuild Z. With no spec map, roughness is constant.
- **LOD and cells:** LODs switch by `maxDistance`, and the last LOD has no limit. Manifest `cells` drive culling and chunking when they fit the draw budget.

## Key numbers (RTX 5070, Electron, 1584×861, DPR 1, quality high, 4096 shadows on)

Synthetic stress scene, built in the renderer by `engine.loadStress({})`:

- 20,064 instances, 4,001 meshes, 12,570 placements
- 11.86M instanced tris (2.34M unique)
- 470 materials (463 after de-duplication)
- 19 textures: BC1/BC3/BC7 albedo and cut-outs, 3 BC5 normals, a BC4 mask, rgba8

Load time is 1.46 s end to end (loader 0.92 s, of which merging takes 0.72 s). Raycast BVHs are ready within the 1.5 s settle time.

| Pose                     | rAF fps (5 s window) | Draw calls | Tris drawn | Bench ms/frame, GPU-synced | Bench ms/frame, CPU |
| ------------------------ | -------------------- | ---------- | ---------- | -------------------------- | ------------------- |
| Aerial orbit (whole map) | 101                  | 1,161      | 9.73M      | 10.2                       | 10.5                |
| Street level             | 101                  | 1,215      | 9.79M      | 10.0                       | 9.1                 |
| Inside, 2F               | 150                  | 821        | 9.29M      | 6.8                        | 6.5                 |

- rAF runs uncapped above 60 on this panel. `engine.bench` renders frames back to back with a `readPixels` sync after each one, so it measures CPU + GPU independently of vsync.
- The frame is CPU-submit bound: about 8–9 µs per draw in three + ANGLE/D3D11. Synced and CPU times are nearly equal, so the GPU is not the limit. That leaves about 6 ms of the 16.7 ms frame for the rest of the app at the heaviest pose.
- The draw count is bounded by design: about 700 merged draws plus about 900 instanced draws in the plan, and fewer of each in practice after culling.

Mock scene:

- 18–32 draws per pose.
- 1 BC1 texture uploaded compressed (BC1 + sRGB) and 4 rgba8.
- The shader check (a BC5-normal, masked, double-sided material) compiles and links on the live context with an empty log.
- Raycasts hit the roof at z = 6.80 and the 1F floor at z = 0.00.
- Crates use LOD0 near and switch to LOD1 at distance (`lodCounts` [3, 5] in the far pose).

The ghost map shows 4,919 pawn points for `mock:1`. After context loss and restore, the map reloads and renders (`contextRestores` 1).

## E2E evidence

- Spec: `apps/desktop/e2e/24-engine.spec.ts`. Run `bun run --cwd apps/desktop e2e 24-engine.spec.ts`: 3 passed, 40.6 s.
  1. Mock MapScene: six free-cam poses (aerial, alpha fence, glass, 1F interior, far LOD, top-down), plus the shader link check, raycasts and the ghost map.
  2. WebGL context loss → restore.
  3. Stress scene: requires fpsAvg ≥ 58, bench ≤ 16.7 ms synced and < 3,000 draws at every pose.
- Screenshots (read and checked): `apps/desktop/e2e/artifacts/24-engine/*.png`. Copies plus `evidence.json` (all stats, cull counters, bench results) are in `%TEMP%\r6-e2e\24\`.
- Unit tests (happy-dom, no GL), 26 tests:
  - `mapLoader.test.ts`: mock and stress loads through the CPU and "GPU" texture paths, material mapping, raycasts, culling/LOD/clip, bad submeshes, empty scene, abort, disposal.
  - `map/batching.test.ts`: plan, budget demotion, chunking including `mixed`, mirrored merge, BVH vs brute force.
  - `map/bcDecode.test.ts`: BC round-trips, WASM vs TS agreement, BC7.
  - `map/shaderChunks.test.ts`: the patch anchors still exist in three, and the resolved shader passes sanity checks.

## Contract changes

None. `packages/shared/src/contracts/**` is untouched. Types are declared locally: `MapMaterialExtras` reads unit 12's optional fields with defensive casts.

## Integration needs

1. **Contract (coordinator):** add unit 12's optional `MapMaterial` fields (`emissive?`, `emissiveColor?`, `detail?`, `depthWrite?`, `polygonOffset?`) and MapTexture role `'emissive'` to the shared contract as additive changes. Until then the engine reads them untyped.
2. **Cameras (unit 25):** the map culler runs on the `frame` event, after the active controller has set `ctx.activeCamera` and before render. Controllers must leave `ctx.activeCamera` pointing at the camera they render with. `engine.setCamera` is a test-only override applied after the controller.
3. **Shadows:** the sun shadow map is static. Characters, drones and gadgets get no sun shadows. Use blob or contact shadows, or set `getLightingRig(scene).shadowPending = true`, which is expensive at map scale.
4. **Raycasts:** `ctx.raycast` returns one hit per map with `object = map root`, in the replay frame. For placement or mesh identity, call `ctx.map.root.userData.raycaster.raycast(origin, dir, far)`, which returns `{distance, point, placement, mesh}`. The breakables setting is honoured.
5. **Tactical / floor clip:** set `ctx.clipZ`, and the culler skips instances and chunks wholly above it. `renderer.clippingPlanes` still does the per-pixel cut.
6. **Settings:** `render.quality`, `render.shadows`, `render.showBreakables` and `render.maxDrawDistance` are read live. A quality change that affects textures or AO reloads the map, which takes about 1–2 s on a big map.
7. **Hooks for other specs:**
   - `engine.setCamera({eye, target|q, fovDeg?, orbitPeriod?} | null)`
   - `engine.bench({frames})`, `engine.resetFps()`
   - `engine.map`, `engine.reloadMap()`, `engine.loadStress(opts)`, `engine.ghost()`
   - `engine.raycast(o, d, far)`, `engine.shaderCheck()`

   The `engine` stats hook adds `fpsAvg`, `frameMs`, `frames`, `dpr`, `size`, `contextLost`, `contextRestores`, `programs`, `textures`, `shadows`, `map`, `cull`, `raycastReady` and `ghost` to the frozen `EngineStats`.
8. **Real data:** validate on Clubhouse once units 10–12 produce a MapScene. Watch `stats.textures.failed`, `droppedSubmeshes` and `chunking`.

## Dependencies needed

No new packages. `apps/desktop` imports `texture2ddecoder.js` (already in `bun.lock` through `packages/forge`) with a dynamic import, which today resolves only through the hoisted workspace install. The coordinator should add `"texture2ddecoder.js": "^1.1.0"` to `apps/desktop/package.json`. If the module fails to load, BC1/3/4/5 still decode in TS, but BC7 has no CPU fallback; BC7 is native on RTX/ANGLE.

## Known gaps

- **Merged chunks have no LOD.** In the stress scene, 9.2M of the 11.9M tris are merged, so about 9.5M tris are drawn from any pose. That's fine on the target GPU (not GPU-bound) but heavy for weak GPUs. Next steps: a LOD1 per chunk, or a larger instanced budget.
- **CPU per-draw cost dominates.** The floor is roughly the number of visible materials. Texture arrays or atlases would be the next lever.
- **No occlusion culling** (portals or PVS). Interiors draw everything in the frustum.
- **Spec-map semantics are assumed:** gloss in G, roughness = mix(0.9, 0.45, g). BC4 mask textures are only used through the albedo, normal, spec, emissive and detail slots.
- **Shadows:** one static cascade fitted to the core bounds (capped at 260 m), so very large maps get softer shadows. AO is a normal-based sky term times the BC5 cavity, not screen-space AO.
- **Ghost map** is only a grid and a pawn cloud; it has no navmesh or walls.
