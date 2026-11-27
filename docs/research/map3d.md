# Rebuilding 3D maps from the forges

Verified on Clubhouse and Villa (read-only, in-memory Bun scripts). Chain:
map package → **entities** (4×4 world matrix) → **mesh wrappers** (render mesh + material list) → **render meshes** in shared mesh banks; **materials** → **texture specs** (role) → **texture maps** (5 tiers) → compiled BCn in `textures0..4`. The map's World resource uid is exactly the replay `worldid`.

Conventions: `at` = offset of the `kind` field in a sub-file (`u16 nameLen, u16 2, u32 ?, name, u32 kind @at, u64 uid @at+4`).

## 1. Type ids and layouts

| Kind                                                             | Name                                          | Where                                                    | Status / layout                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0xB4F9751B`                                                     | World                                         | 1 per map forge                                          | uid == replay `worldid` (Clubhouse 407193663917, Villa 409325881472). Depgraph root.                                                                                                                                                                                                          |
| `0x3ADFCF6C`                                                     | Entity                                        | map forges (Clubhouse 13,747 unique; 335,290 across all) | at+16: 16 × f32, row-vector form `p' = [x,y,z,1]·M`, translation in floats 12–14 (== three.js column-major `Matrix4.elements`). Replay frame. 0/13,747 failed sanity. Components follow: `03 01 <u64>`, `0xFBF8xxxx` markers.                                                                 |
| `0x7DFEB735`                                                     | Mesh wrapper                                  | map forges (48k), shared between maps                    | at+33 u64 mesh uid; at+41 u32 material count n; at+45 n × u64 material uids (some < 2³²). n == max island material index + 1 (1,853/1,853). 9 wrappers use another layout (find mesh by reference scan). One mesh per wrapper. **Also used for character skin bindings** (see characters.md). |
| `0xADBF7FFE`                                                     | Breakable group                               | map forges (Clubhouse 189)                               | 78/189 reference meshes directly; rest via `0x2FDE1A62`, `0x4A27C837`, `0x4E057822`, `0xDFD34A17` …                                                                                                                                                                                           |
| `0xABEB2DFB`                                                     | CompiledMeshObject                            | `*_bnk_*mesh.forge`: 20 files, 82,689 entries            | see §2                                                                                                                                                                                                                                                                                        |
| `0x505A2021`                                                     | Material                                      | map forges                                               | at+16 u64 shader (`0xD01611C7` ShaderDefines). Texture slots: 28-byte records `u64 selId, u32 0x3B9A54D9 (TextureSelector), u32 0, u32 slot, u64 specUid`.                                                                                                                                    |
| `0x87CE3D94`                                                     | TextureMapSpec                                | map forges                                               | at+16 u32 role; at+23 (unaligned) u64 TextureMap uid. Role counts 0:4476, 2:3910, 1:3641, 3:972, 5:726, 6:544.                                                                                                                                                                                |
| `0x07CA0C90`                                                     | TextureMap                                    | map forges                                               | at+117: 5 × u64 tier uids; slot k in `…textures{k}.forge`.                                                                                                                                                                                                                                    |
| `0xD7B5C478 / 0xF9C80707 / 0x59CE4D13 / 0x9F492D22 / 0x3876CCDF` | Compiled Low/Medium/High/Ultra/Future texture | textures0..4                                             | tier0 ≈128 px … tier4 ≤4096 px                                                                                                                                                                                                                                                                |
| `0x9231EE0F`                                                     | CompiledMeshShapeDataObject (collision)       | meshshape banks                                          | Havok 2020 tagfile (`TAG0`, `SDKV`, `DATA`) — harder than render meshes; not a fallback. Referenced from components `0x4E057822`.                                                                                                                                                             |
| `0xDA9D16FF`                                                     | GI data                                       | `*_bnk_gidata.forge` (Clubhouse 15 blobs, 67.9 MB)       | unknown; not needed                                                                                                                                                                                                                                                                           |

Texture roles by usage: 0 albedo (BC1/BC3), 1 normal (BC5, rebuild Z), 2 specular/gloss pack (BC1; channel meaning unknown), 3 small detail (~128 px), 5/6 masks (BC4).

## 2. CompiledMeshObject layout (verified, 0 out-of-range indices on 233 samples)

```
at+0  kind 0xABEB2DFB | at+4 uid | at+12 kind | at+16 0 | at+20 0
at+24 0xFC9E1595 (CompiledMesh) | at+28 payloadSize | at+32 20 | at+36 1|2 (unknown)
at+40 stride (0x18 = 4278/4281 Clubhouse meshes; 0x24, 0x28 rare) | at+44 vbBytes | at+48 ibBytes
at+52..64 four more section sizes | at+76 nLods | at+84 nIslands | at+108 vertex buffer
Planar streams for stride 24 (nv = vbBytes/24):
  [0,8nv)     int16 x,y,z,s  -> pos = xyz*s/32768
  [8nv,12nv)  normal u8x4    -> b/127.5-1   (agrees with winding 12,663 vs 56)
  [12nv,16nv) tangent u8x4, [16nv,20nv) binormal u8x4, [20nv,24nv) uv half2 (V flip: check)
Indices: u16 at vb+vbBytes.
Island table at vb + the six section sizes: nLods*nIslands records of 9 × u32
  [3, vertexBase, vertexCount, firstTri/64, triCount/64, materialSlot, 0, 0, 0]
  LOD0 = first nIslands records; LODs share the vertex buffer; triangles in groups of 64 padded with degenerates.
```
Strides 0x24/0x28/0x2C = float positions (+ vertex colour / skinning); 0x18/0x1C = int16 positions × scale. Skinned meshes carry bone joints + weights (4 or 8 × u8) at the end of the vertex block; bone palettes are 268-byte records (characters.md). 3DHeat reads every index (mixes LODs) — read the island table instead.

## 3. Measurements (Bun 1.4.4)

- Clubhouse map forge (22 MB: 82 entries, 43,109 sub-files, 65.6 MB unpacked) fully decoded in 106 ms; 136 kinds.
- All 26 map forges + `datapc64` + `ondemand*`: 12.9 s (1.2 M uids). Mesh-bank index: 3.9 s. Full install index: 94.6 s (store as sorted typed arrays, ~40 MB, not a JS Map at 814 MB).
- **Prefabs are shared between maps**: Clubhouse wrappers come from its own forge (9,992), House (1,893), Oregon (1,509), `ondemand` (88). Index all map forges.
- Clubhouse scene: 23,428 instances, 4,281 unique meshes, 2.09 M unique LOD0 tris, **11.1 M instanced LOD0 tris**, 121 MB mesh data, 474 materials, 1,205 texture maps; texture MB per tier 147/554/536/1,562/2,215; 40 instances > 300 m out. Header decode of all meshes 2.3 s.
- **Villa placement check**: 31,438 placements, 10.7 M tris transformed in 8.2 s; up-facing area per 0.1 m height bin peaks at **14.5 m (3,384 m²)** = replay 2F z≈14.6; other peaks 10.0/10.6 and 5.6/6.0 m.

## 4. Pipeline (map package → MapScene in replay coordinates)

1. Locate install + Oodle. ✔
2. Container walker with size mask + packed TOC heads; persistent uid index. ✔ (`forge/src/core`)
3. Choose the map: World resource uid == replay `worldid`. ✔
4. Decode every map forge (+ `datapc64`/`ondemand`) to build the wrapper & material catalogue. ✔
5. Entities → world matrix; collect wrapper / group refs (structured or reference scan). ✔ wrappers, partial breakables.
6. Meshes → LOD0 (+ optional LODs) positions/normals/tangents/UVs, one submesh per island with its material slot. ✔ stride 24; partial 28/36/40.
7. Materials → spec (role) → TextureMap → tier uid (cap) → BCn surface. ✔ chain; roles partial; shader params unknown.
8. Frame: keep replay frame (Z up); renderer converts with `worldToThree` (x,y,z)→(x,z,−y) which keeps winding. **Check mirroring** (readable signs) and **V flip**.
9. Output the frozen MapScene cache format (`packages/shared/src/contracts/mapscene.ts`): raw BCn textures uploaded as three.js `CompressedTexture`; cache by worldid + forge size/mtime. Optional GLB debug export (`EXT_mesh_gpu_instancing`).

## 5. Performance

- Cold build of one map ≈ 15–40 s; cached load a few seconds.
- 11 M instanced tris over ~5–6 k mesh/material pairs is too many draw calls: merge static architecture per material, instance repeated props, cull with a cell grid/BVH, use LOD1+ for distant objects, drop backdrop > 300–600 m.
- Textures: tier 0 = 147 MB (fast, blurry); a 512–1024 px cap with albedo+normal ≈ 0.2–0.6 GB GPU (estimate).

## 6. Risks

Patches change ids/layouts (RainbowForge's 2022 ids already obsolete) → reference scanning + per-patch regression tests. Breakable indirect paths (111/189). Material semantics for roles 2/3/5/6, tints, decals, glass, foliage alpha. Handedness + V orientation. Oodle must be user-supplied.

## 7. Prior art / licences

- Holdi601/3DHeat-Ext-R6-Maps (`heat3d_ext_r6maps/{forge,level,mapexport,alignment,unpack}.py`, `docs/map.md`): **MIT** © 2026 Holdi601. Geometry-only glb per map in replay frame; `check` reports player foot-to-floor distance. Output personal/non-commercial.
- TrueShadow01/R6-Extractor (`mesh.py`, `material.py`, `texture.py`): **GPL-3.0** — facts only, never copy. Its format table (15 = BC7) is wrong for this build.
- RainbowForge `Magic.cs`: no licence — names only.
