# Unit 12 — MapScene builder (`mapscene`)

Owned: `packages/forge/src/mapscene/**`. Branch: `worktree-agent-a058470f7cadfd6f8`.

## What was built

`buildMapScene(ctx, worldId, opts?)` turns placements (unit 09), meshes (unit 10) and materials and textures (unit 11) into the frozen `r6-mapscene` cache: `manifest.json`, `geometry.bin`, `instances.bin` and `textures/<id>.bin`, plus `cache.json` for freshness. The mock path (`MOCK_WORLD_ID`) and `writeMapSceneFiles` are kept, and the mock is now validated too. The third parameter is optional, so the signature change is additive.

| File           | Role                                                                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`     | Entry point. Mock path; freshness check; build into `<worldId>.tmp-<pid>-…`; validate; swap in atomically, rolling back on failure; throttled progress; cancellation. `buildMapSceneDetailed` also returns the report and the validation result. |
| `builder.ts`   | The pipeline. It writes only through a `SceneWriter`, so it can be tested in memory.                                                                                                                                                             |
| `pack.ts`      | `BufferSet` (aligned streams; `geometry` = buffer 0, `instances` = buffer 1, spill files `geometry-<n>.bin` past 256 MiB). Mesh packing (`DecodedMesh` → `PackedMesh`, including the UV convention) and emission of mesh variants.               |
| `materials.ts` | `MaterialDef` → `MapMaterial`: texture slots (including unit 11's `emissive` / `detail`), `albedoFromEmissive`, and hint → render state (decal, glass).                                                                                          |
| `merge.ts`     | Static batching per cell × material: world-space bake, inverse-transpose normals, tangent handedness, winding fixed for mirrored instances, area-weighted normals for parts that have none, per-chunk LODs.                                      |
| `textures.ts`  | Mip byte size per format, tier caps (`TIER_MAX_PX = 256/512/1024/2048/4096`) and the sanitiser.                                                                                                                                                  |
| `validate.ts`  | Manifest validator (see below).                                                                                                                                                                                                                  |
| `cache.ts`     | Cache key and freshness.                                                                                                                                                                                                                         |
| `glb.ts`       | GLB debug export (`@gltf-transform/core`).                                                                                                                                                                                                       |
| `preview.ts`   | Decodes the scene's own buffers into `core/preview.ts` meshes. Writes a top view, one top slice per floor, and a perspective view.                                                                                                               |
| `source.ts`    | `forgeSource(forge)`: the default `MapSceneSource` over `readMapPlacements` / `decodeMesh` / `readMaterial` / `readTextureMap`.                                                                                                                  |
| `fixture.ts`   | Synthetic `MapSceneSource` with call counters. Tests and `cli mapscene synthetic` use it.                                                                                                                                                        |
| `types.ts`     | `MapSceneSource` (the injectable provider), options, and the build report.                                                                                                                                                                       |
| `cli.ts`       | `cli mapscene <worldId \| mapKey \| mock \| synthetic> [--out] [--tier] [--cell] [--force] [--no-merge] [--no-glb] [--glb-textures] [--no-preview] \| --list`                                                                                    |

### Pipeline

1. **Placements.** Read once per build.
2. **Meshes.** Each unique `meshUid` is decoded once. The packer:
   - merges islands that share a slot into one submesh per LOD;
   - drops degenerate triangles (the 64-triangle padding) and out-of-range triangles;
   - prunes LODs that are empty or barely simpler (≥ 90 % of the triangles of the previous kept LOD), and caps the count at 4.
   - A SHA-1 of the packed content dedupes **different uids with identical geometry** into one `MapMesh`.
3. **Instances.**
   - Unusable matrices are dropped: non-finite, non-affine, |t| > 100 km, or det ≈ 0.
   - Playable bounds = the breakables' AABB + 20 m. Without breakables, the 5–95 % core of the instance centres + 20 m. `opts.playableBounds` overrides both.
   - **Backdrop cull.** Anything > 600 m from the playable bounds is dropped.
   - Static or prop instances > 80 m away become `backdrop`, and backdrop meshes start at the first LOD that can ever be visible from that distance.
4. **LOD distances.** LOD k is used up to `max(10·(k+1), radius·12·2^k)` m. The values increase strictly, and the last LOD has no `maxDistance`.
   - **The game's own switch distances** (build version 10). The wrapper's LOD selector (`0x150C9436`, unit 09) gives the
     game's distance per LOD in bounding radii. The builder maps it onto the kept (pruned) LODs as `lodDistances` on each
     placement group: LOD k is used while `distance / radius ≤ lodDistances[k]`, where radius is the instance's scaled
     half diagonal. A merged chunk gets the same in chunk radii, `max over parts(d·r + |c − C|) / R`.
     The app uses these instead of `maxDistance` while the `gameLod` switch is on (see unit 46). `maxDistance` is unchanged.
5. **Materials and textures.**
   - Every material and texture uid is read once, at the tier cap `ctx.textureTier` (settings `assets.textureTier`, default 2).
   - Textures are sanitised: longest valid prefix of the mip chain, top mips trimmed to the tier cap, BCn level 0 a multiple of 4 (a WebGL requirement), compacted.
   - Texture roles come from the material slot (`albedo`, `normal`, `spec`, `mask`, `emissive`, `detail`); `srgb` is taken from `TextureData`.
   - Material uids always come from the placement (unit 09's per-instance overrides), never from the mesh wrapper's "OVERRIDE ME" placeholders.
   - Hints become explicit render state (`materials.ts`):
     - `decal`: single-sided, `depthWrite: false`, `polygonOffset: [-1, -4]`, and `opaque` becomes `blend`.
     - `glass`: `blend`; colour alpha 0.35 unless the material sets its own alpha < 1.
     - `albedoFromEmissive`: the emissive map is also the albedo.
   - All unresolved materials share one fallback material (`hint: 'unresolved'`).
   - Unit 11's extra `MaterialDef` fields (`emissive`, `detail`, `albedoFromEmissive`) are read defensively, so the code works against both the current and the extended contract.
6. **Groups.** Instances are grouped by cell × kind × breakable group × mesh variant × material set into `MapPlacementGroup`s, with `entityUids` parallel to the instances.
   - A mesh _variant_ = content + `flip` + base LOD. Mirrored instances (det < 0) get reversed winding, because three.js `InstancedMesh` cannot flip per instance. Variants share the vertex views.
7. **Merging (per-material packing).**
   - `static` and `backdrop` groups with one instance, or with `count × vertices ≤ 2048`, are baked per cell × material into chunks of ≤ 65,536 vertices (u16 indices). All chunks share one identity instance view.
   - Breakables and props always stay instanced.
   - `geometry.bin` is laid out per material: instanced meshes sorted by material, then the merged chunks per material.
8. **Cells.** 32 m XY grid; backdrop uses a 4× coarser grid of its own. Cell bounds are the union of member bounds. Placements are ordered by cell, then kind, then material.
9. **Floors, `mapKey`, `name`.** These come from `@r6/game-data` `mapByWorldId`; `opts.floors` overrides. `name` falls back to the package name.
10. **Write order.** Bins and textures, then `cache.json`, then `manifest.json` **last**; the temp dir is then swapped in. A cache hit also rewrites `manifest.json` (temp file + rename, same content, fresh mtime, `builtAt` unchanged), so every successful build touches it, as unit 19 requires.

### UV convention

MapScene `uv0` uses the **D3D / glTF convention**: v = 0 is the first texel row of the texture payload. The renderer uploads raw BCn as `CompressedTexture`, which cannot be flipped on upload, and `DataTexture` defaults to `flipY = false`, so the UVs must match the payload's row order.

- `DecodedMesh.uv0` is GL-flipped (contract: v' = 1 - v). The packer converts it back (v = 1 - v') and negates tangent w, because flipping v reverses dP/dv.
- This is one switch, `UNFLIP_V` in `pack.ts`. It keeps working whether or not unit 10's `flipV` option exists. If the build later calls `decodeMesh(forge, uid, { flipV: false })` instead, set `UNFLIP_V = false`.
- A test checks that the stored v equals 1 - v' and that `cross(n, t)·w` points along +v on every triangle.
- The GLB export passes the UVs through unchanged, which is correct for glTF, whose images are top-row-first.

### Cache

- **Key:** `MAPSCENE_BUILD_VERSION` (now 10; 10 added the game's LOD switch distances), `source.version` (`FORGE_SOURCE_VERSION = 'forge-1'` for the forge source), the options hash, the install's forge-set hash, and the **size + mtime of every forge that holds a uid the build looked up**. That includes resolved and unresolved meshes, materials and textures, plus the placements' forges.
- **Fresh** = all of these match, the manifest stamp matches, and a shallow validation passes. A fresh scene is returned without calling the source; `ctx.force` bypasses this.
- **Never cached:** empty scenes and _degraded_ scenes (every material unresolved, e.g. unit 11 still a stub).

### Validator

`validateMapScene(manifest, files, {deep})` runs on every output, including the mock. It checks:

- the format header;
- buffer files exist and match `byteLength`;
- every view's range and its **typed-array alignment** (the loader builds `Float32Array` / `Uint16Array` at the view offsets);
- attribute sizes per vertex format, and formats the loader can read for each attribute;
- index type versus vertex count, and the maximum index (deep);
- finite positions inside the mesh bounds (deep);
- LOD and submesh ranges, multiples of 3, and strictly increasing `maxDistance`;
- texture files, the halving mip chain, the **exact mip byte size per format** (BC1/BC4 8 B per block, BC3/BC5/BC7 16 B, rgba8 4 B per pixel, rgba16f 8 B per pixel) and mip ranges inside the file;
- material texture references (all six slots), `alphaMode`, `alphaCutoff`, `emissiveColor`, `depthWrite` and `polygonOffset`;
- placement mesh and material references, instance byte size, finite matrices, `entityUids`, and placement bounds inside the scene bounds;
- cells: each group belongs to exactly one cell, and `cell` is consistent;
- floor keys and z ranges;
- stats.

Uris must be relative, with no `..` and no backslashes.

## Key findings and numbers

**Synthetic scene** (`cli mapscene synthetic --tier 1 --cell 16`), built in 25–38 ms, 9 ms when cached:

- 180 entities → 176 placed (2 unresolved mesh, 1 NaN matrix, 1 culled at 2 km).
- 11 meshes: 2 deduplicated by content, 3 variants. 23 placements, 170 instance matrices, 2,098 LOD0 triangles, 8 cells.
- 15 static parts merged into 8 chunks; 15 instanced groups; 4 mirrored instances.
- 9 materials, including a decal, an emissive sign with a detail map, and two glass variants, plus the fallback.
- Textures: 9 kept; 1 trimmed (2048 BC7 at tier 4 → 512), 1 truncated mip chain, 1 dropped (6×6 BC1), 1 unresolved.
- Validator OK. One warning: a partial mip chain, which is expected.

**Mock scene** (`cli mapscene mock`): 49 meshes, 49 placements, 56 instances, 672 triangles. Validator OK; its one warning comes from the mock's own cell bounds.

**Real-data probe** (`real.test.ts`, `R6_REAL=1`). A throwaway stride-24 reader decodes 3 real `CompiledMeshObject`s from `datapc64_merged_bnk_mesh.forge` (uids 4458881093 with 7,246 vertices, 4458933658 with 12,105, and 4458983849 with 908; 3–4 LODs and 2–3 islands each). They are placed 7 times (one mirrored) and run through the full builder:

- 31,367 LOD0 triangles; **776 degenerate padding triangles dropped**. Validator OK.
- The GLB and the previews render coherent objects: signboards, a canopy with legs, and a chair.

**Mesh header facts for unit 10**, measured on real data:

- `nLods` is at `at+80` and `nIslands` at `at+88`. `map3d.md` says `+76` / `+84`, but those fields hold 2 and 2 or −1.
- Island record: `[3, vertexBase(=0 in every sample), vertexCount, firstGroup, groupCount, slot, 0, 0, 0]`, in groups of 64 triangles. Indices are absolute.
- Section `at+52` = `nv × 6` when present; `at+64` = `ibBytes × 2/3`, i.e. 4 bytes per triangle.
- In the merged bank, 274 of 300 sampled meshes use stride 24, 25 use 36 and 1 uses 40.

**Real world** (`cli mapscene 407193663917`, Clubhouse). This exits **3** with `nothing to place (0 entities)`, because `readMapPlacements` is a stub. Nothing is written over an existing scene.

## E2E evidence (`%TEMP%\r6-e2e\12`)

- Synthetic: `mapscene\900000000012\`, `900000000012.glb` (with `--glb-textures`, 0.45 MiB), `900000000012-top.png`, `-top-1F.png`, `-top-2F.png`, `-top-R.png` and `-persp.png`.
  - The 1F slice shows the rotated crate grid, the breakable walls, the 100 pillars and the two-slot wall.
- Mock: `mapscene\900000000001\`, `900000000001.glb`, and `900000000001-top*.png` / `-persp.png` (the house, stairs, fence and door gaps).
- Real meshes: `real-probe\probe-top.png`, `real-probe\probe-persp.png`, `real-probe\probe.glb`.
- Unit tests: 32 in `mapscene.test.ts`. They cover dedupe, instancing and mirrored winding, merging and triangle preservation, cells, culling, LOD, the tier cap, breakables and fallback, material hints and emissive/detail wiring, the UV convention and tangent handedness, floors, empty worlds, caching (fresh, stale forge, options, force, forge set, decoder version, degraded, empty), manifest write order and the rewrite on a cache hit, progress, cancellation (before and mid-build, with the previous scene kept), the mock world, validator negatives (13 corruptions), GLB round trip, previews, and **loading through the real `mapLoader.ts`** (fake WebGL plus a `fetch` stub) for the synthetic and mock scenes.

## Contract changes

All additive, in `packages/shared/src/contracts/mapscene.ts`:

- `MapMaterial` gains optional fields:
  - `emissive?: number` (texture id)
  - `emissiveColor?: [r, g, b]` (linear; defaults to [1, 1, 1] when there is an emissive map)
  - `detail?: number` (texture id)
  - `depthWrite?: boolean` (default `alphaMode !== 'blend'`)
  - `polygonOffset?: [factor, units]`
- `MapTexture.role` gains the value `'emissive'`.
- Doc comments only:
  - `MapMesh.attributes.uv0` uses the D3D / glTF v convention.
  - `MapMaterial.color[3]` is the opacity in `blend` mode (glass 0.35).
  - `hint` lists `emissive` and `light`.

`buildMapScene` also gains an optional third parameter, `opts: MapSceneBuildOptions`.

## Integration needs

- **Unit 09 (`readMapPlacements`)**
  - Each instance needs: `matrix` (16 floats, column-major, replay frame), `meshUid`, `materialUids` per mesh slot, `kind`, and `breakableGroup` for breakables.
  - `materialUids` must carry the **per-instance overrides**: the mesh wrappers' own materials are often "OVERRIDE ME" placeholders, and the builder never looks at them. A missing slot gets the fallback material.
  - `forges` must list the map forge(s).
  - `backdrop` is optional; the builder reclassifies by distance.
- **Unit 10 (`decodeMesh`)**
  - Keep the default GL-flipped UVs, with tangent w matching them. The builder converts them back (see the UV convention). Do not also pass `flipV: false` unless `UNFLIP_V` is set to false at the same time.
  - `Uint32Array` indices and padding triangles are both fine; the packer drops degenerates.
  - `lods[k].submeshes` should come from the island table, with `start` / `count` in indices = groups × 64 × 3.
  - `vertexBase ≠ 0` is not seen in samples; if it occurs, the indices must be rebased.
  - Header offsets: see the findings above.
- **Unit 11 (`readMaterial` / `readTextureMap`)**
  - `TextureData.mips` byte lengths must be exact for the format.
  - Tier ≤ cap is preferred, though larger textures are trimmed.
  - `srgb` should be true for albedo and false for normal and mask textures.
  - `MaterialDef.emissive` and `detail` are read as TextureMap uids (`bigint`). A colour goes in `emissiveColor`, though an RGB array in `emissive` is also accepted.
  - `albedoFromEmissive === true` copies the emissive map into the albedo slot.
  - Hints `decal` and `glass` get render state here; any other hint is passed through.
  - An unsupported spec format (code 7) is simply a missing `spec` texture, which is counted as unresolved.
- **Units 09–11.** Export a decoder version constant so it can be folded into `FORGE_SOURCE_VERSION` (`mapscene/source.ts`). Until then, bump `FORGE_SOURCE_VERSION` when their output changes.
- **Unit 19 (asset service)**
  - Run `buildMapScene(ctx, worldId)` in the extract worker. Pass `ctx.force`, `ctx.signal` and `ctx.textureTier` (settings).
  - Every successful return, cached or not, has rewritten `<worldId>/manifest.json`, last.
  - Progress phases: `placements`, `meshes`, `materials`, `textures`, `pack`, `validate`, `done`, or `cached`.
  - Catch `MapSceneEmptyError` and fall back to the ghost grid.
  - `mapscene/` may briefly contain `<worldId>.tmp-<pid>-…` / `.old-…` siblings. Serve only `<worldId>/`.
- **Unit 24 (renderer)**
  - `mapLoader.ts` works as it is. Optional improvements: switch LODs with `lods[k].maxDistance`, cull with `cells`, and toggle breakables by `breakableGroup`.
  - Mirrored variants already have reversed winding, so do not flip them again.
  - Merged chunks have identity instances.
  - Attributes: normals are `snorm8x4`, tangents `snorm8x4` (w = handedness), colours `unorm8x4`, and UVs are `f16x2` when lossless, else `f32x2`.
  - Partial mip chains can occur. three.js needs `TEXTURE_MAX_LEVEL` for them, which is not verified for `CompressedTexture`.
  - **UVs** are D3D / glTF convention: keep `flipY = false` on every map texture, which is the three.js default for `CompressedTexture` and `DataTexture`.
  - Tangent w matches those UVs. Normal maps are DirectX-style (green along +v); verify the green channel against the game.
  - **New material fields** (`mapLoader.ts` ignores them so far):
    - `emissive` → `emissiveMap`, with `emissive` colour = `emissiveColor` (default white)
    - `depthWrite` overrides the blend default
    - `polygonOffset` → `polygonOffset: true` plus the factor and units
    - `detail` (tiling unknown)
    - `normal` (BC5, Z reconstruction needed)
  - Spec maps in format code 7 are missing, so use a constant roughness.
- **Coordinator**
  - `packages/forge/src/index.ts` (not owned) exports only `buildMapScene` and `writeMapSceneFiles`. Re-export `validateMapScene`, `exportMapSceneGlb`, `forgeSource`, `MapSceneEmptyError` and the types from `./mapscene` if other units need them.
  - `bun run lint` fails on the base commit because of the formatting of `docs/units/BRIEF.md`. This is pre-existing and not caused by unit 12.

## Dependencies needed

None. The unit uses the already installed `@gltf-transform/core`.

## Known gaps

- Real maps stay empty until units 09–11 land. Scale (Clubhouse: 23k instances, 11 M instanced triangles) is only estimated. Merged geometry may reach ~200–300 MB, which is why buffers spill at 256 MiB.
- The GLB has one node per instance. `EXT_mesh_gpu_instancing` would need `@gltf-transform/extensions`, which is not installed.
- Playable bounds, LOD distances and merge thresholds are heuristics. Real-map tuning is pending (the `.fixtures/clouds` pawn clouds could give the true playable bounds).
- Shader parameters and the semantics of material roles 2/3/5/6 are unknown; spec and mask are passed through as is.
- The decal polygon offset (`[-1, -4]`) and glass opacity (0.35) are fixed defaults, not values read from the game.
- The UV / tangent convention is only verified on synthetic data. Confirm it on a real textured mesh once units 10 and 11 land: text on signage should read correctly.
- After writing, the build re-reads the temp dir to validate it. This is on purpose: it checks the bytes actually on disk, and the in-memory chunks can already be garbage-collected by then.
