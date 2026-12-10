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
| `0xADBF7FFE`                                                     | Breakable group                               | map forges (Clubhouse 189)                               | Inline mesh wrappers = pre-fractured pieces; payload+4 u32 bodies = pieces + 1; runtime-cut surfaces as `0xFBF8` components; refs to impact profiles `0x2FDE1A62`. See §8.                                                                                                                    |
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
5. Entities → world matrix; collect wrapper / group refs (structured or reference scan). ✔ wrappers, ✔ breakables (intact visual + hidden pre-fractured pieces + runtime-cut surfaces, §8).
6. Meshes → LOD0 (+ optional LODs) positions/normals/tangents/UVs, one submesh per island with its material slot. ✔ stride 24; partial 28/36/40.
7. Materials → spec (role) → TextureMap → tier uid (cap) → BCn surface. ✔ chain; roles partial; shader params unknown.
8. Frame: keep replay frame (Z up); renderer converts with `worldToThree` (x,y,z)→(x,z,−y) which keeps winding. **Check mirroring** (readable signs) and **V flip**.
9. Output the frozen MapScene cache format (`packages/shared/src/contracts/mapscene.ts`): raw BCn textures uploaded as three.js `CompressedTexture`; cache by worldid + forge size/mtime. Optional GLB debug export (`EXT_mesh_gpu_instancing`).

## 5. Performance

- Cold build of one map ≈ 15–40 s; cached load a few seconds.
- 11 M instanced tris over ~5–6 k mesh/material pairs is too many draw calls: merge static architecture per material, instance repeated props, cull with a cell grid/BVH, use LOD1+ for distant objects, drop backdrop > 300–600 m.
- Textures: tier 0 = 147 MB (fast, blurry); a 512–1024 px cap with albedo+normal ≈ 0.2–0.6 GB GPU (estimate).

## 6. Risks

Patches change ids/layouts (RainbowForge's 2022 ids already obsolete) → reference scanning + per-patch regression tests. Breakable group component classes (§8) are measured, not documented anywhere; `R6_REAL=1` tests in `mapscene/breakables.real.test.ts` catch layout drift. Material semantics for roles 2/3/5/6, tints, decals, glass, foliage alpha. Handedness + V orientation. Oodle must be user-supplied.

## 7. Prior art / licences

- Holdi601/3DHeat-Ext-R6-Maps (`heat3d_ext_r6maps/{forge,level,mapexport,alignment,unpack}.py`, `docs/map.md`): **MIT** © 2026 Holdi601. Geometry-only glb per map in replay frame; `check` reports player foot-to-floor distance. Output personal/non-commercial.
- TrueShadow01/R6-Extractor (`mesh.py`, `material.py`, `texture.py`): **GPL-3.0** — facts only, never copy. Its format table (15 = BC7) is wrong for this build.
- RainbowForge `Magic.cs`: no licence — names only.

## 8. Breakables and destruction (unit 34, Y11S3; Clubhouse / Villa / Outback)

An entity is breakable when it references a visual list `0x49191185` (the **intact** visual: wrappers) and/or breakable groups `0xADBF7FFE`. Breakable pieces use the entity matrix.

**Breakable group payload.** `payload+4` u32 = bodies = pieces + 1 on every group measured. **Inline mesh wrappers** are the pre-fractured **pieces**; they fill the intact visual's space (median IoU 1.0), so a renderer must hide them until the object breaks. Components are `u16 seq, u16 0xFBF8, u32 0, u32 class, data…`:

| Class        | Meaning                                                                                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x210BB142` | Runtime-cut surface header: u32 N = **facets** (1 = flat; 2 = drywall bent under a roof slope; 10+ = faceted round objects). N × (frame, bounds) follow.                                      |
| `0x2F899C17` | Facet frame, 128 bytes; the first 64 are a 4×4 f32 column-major plane → entity-local matrix (cols u, v, normal, a point of the mid-plane).                                                    |
| `0x273A7978` | Right after each frame: (minU, minV, maxU, maxV) of that facet in one unfolded (u, v) space. Later records (25/29 bytes) describe polygon cells.                                              |
| `0x8D5A7E1D` | 4-byte form: u32 outline vertex count (4 = rectangle; hundreds for floors around stairs). 24-byte form after the faces: f32[2] = **0.01** = half thickness (2 cm slab) on > 90 % of surfaces. |
| `0x6322C5F4` | One outline vertex: f32 u, v, u, v relative to the centre line, colour 1,1,1,1.                                                                                                               |
| `0xAF1A5A05` | One triangle (10-byte form): u16 i0, i1, i2, u16 3, u16 0.                                                                                                                                    |
| `0x33D216F3` | Half-edge adjacency. `0x58F8ADA7` = boundary edges (start, end, outward normal, length). Also seen, unread: `0xB6CB356D`, `0xB253CE1B`, `0xE95F7EAC`.                                         |

Group refs to **`0x2FDE1A62`** are per-material impact profiles: sound `0x1AF9DE1C`, particle set `0x37D814C2`, decal types `0x4414BA06` → `0x65F6B5B2` (low 32 bits = the replay decal `type` hash `0x4D7F5Fxx`), physics `0x1ED263F9`, decal materials `0xA8BC4BED`.

**What the maps hold** (MapScene build 5, no textures):

| Map       | Breakables | wall / floor / hatch / window / glass / prop / other | Procedural (runtime-cut) | Pieces | Authored surfaces |
| --------- | ---------- | ---------------------------------------------------- | ------------------------ | ------ | ----------------- |
| Clubhouse | 1,997      | 179 / 58 / 7 / 12 / 66 / 1,654 / 21                  | 394                      | 16,247 | 1,252             |
| Villa     | 2,487      | 203 / 100 / 7 / 36 / 39 / 2,006 / 96                 | 706                      | 25,364 | 3,976             |
| Outback   | 1,429      | 141 / 64 / 3 / 17 / 16 / 1,168 / 20                  | 358                      | 11,484 | 1,972             |

- **Soft walls** are three kinds of entity, not one: pieceless 2 cm drywall faces (one authored surface each, shaped outlines for openings), stud-frame entities (3.0 m × 0.17 m, 21–33 pre-fractured studs), and pieceless baseboard strips (about 4.8 × 0.1 m). Nothing in the data links the faces of one wall to its studs.
- **Floors** are flat authored surfaces with shaped outlines. **Hatches** are a 2.18 m frame plus two 1.97 m boards; each board is a piece with its own flat surface.
- **Windows** are glass whose surface sits on the pane piece. **Furniture** carries authored panel surfaces on its pieces.
- **Barricades** are not map data. They are runtime gadgets whose replay misc objects carry their own asset uids.
- **Replay join**: misc `impact` / `decal` / `blood` `entityId` = the hit map entity, and it equals the breakable's entity uid. Numbers are in `docs/units/34-destruction-map.md`.
- **Pieces in a MapScene**: emitting them as hidden `fragment: true` groups costs (Clubhouse) +4,957 placements, +2,294 meshes, +2.7 M triangles and +14 MiB of geometry.
- **What a hole's rim can use** (unit 134, Y11S3 install, 7 cached MapScenes): nothing made for it. There is no edge, "destroyed" or cross-section material for drywall faces or floor tops (unit 34). The 101 decal definitions next to the corpus seeds (unit 41) are 0.06–0.12 m impact decals, the blood family (1–2 m) and one 0.3 m timed decal: no scorch or blast decal. The impact profiles of walls are coarse: on every map a wall's first resolved profile is one of two fx families, `wood` (`3867602270`, also the most common profile of props) or `dust` (`3275350630`, `35024938118`), and 69–113 walls per map resolve none, so they cannot tell drywall from plank walls. The rim, the soot and the rubble are therefore procedural (`destruction/edges.ts`, `rubble.ts`).

## 8b. World layers: what a round loads (unit 135, Y11S3)

The World payload lists its layers in 24-byte records `u16 index, u16 0xFBF8, u32 0, u32 class, u64 layer`. Two
classes:

| Class        | Record                 | Meaning                                                                                                                                   |
| ------------ | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `0xC5B68CCF` | `… u64 layer`          | Main layer, always loaded. 1–3 per map; Chalet's first holds 10,150 entities.                                                             |
| `0x25CEE2BE` | `… u64 layer, u64 tag` | Optional layer, loaded when the round switches its **tag** on. 50–71 per map (16 maps); some point to layers this install does not index. |

A tag is an empty resource of kind `0x841B1EBA`; tags are global (the same uids on every map). A round switches a
tag on when one of its header values lists it among its references:

- `gamemodeid` (kind `0xDE321FA3`): its own tags and those of what it references. Bomb (327933806, 400168582901)
  lists 2448843976 and 198088348895 (the bomb sites), Secure Area (1983085217, 400321940654) 890563061, Hostage
  (2838806006, 400321939999) 466195353, plus a dozen tags no map layer uses.
- `gmsetting` (kind `0x6AFAEBBF`, three per round): the same way. In the corpus they only repeat the mode's tags.
- `playlistcategory` (kind `0x3DB8F610`): its own tags only (it also lists its 17–25 worlds, modes and settings).
  All three playlists in the corpus list 423855620.
- `additionaltags`: a tag uid itself (423855620 in every corpus round).

Entities reached only from optional layers (members may be layers, entities or group entities, whose children
inherit) are what one mode needs, and set dressing the game never loads in these playlists:

- **Chalet**: of 52 optional layers holding instances, ranked Bomb switches on three: the two bomb-site
  layers (2448843976: 22 instances; 198088348895: helper volumes only) and the playlist-wide 423855620 layer
  (252 instances). Left off: 141 instances,
  among them the **closed window panels** (wrapper 411701415554, mesh 411701415557 and a 1.97 × 2 m variant,
  material 409928107927, tintable grey) in the layers tagged 285544544414 and 387870817572. They sit 0.12 m
  outside the breakable glass and its barricade slot, so a viewer that draws every layer shows them from outside
  instead of the breakable window.
- **Border**: 33 cubes of 18.5–32 m (material 741555173, tag 423855621) around 185 breakable walls; Clubhouse:
  67 flat 1.2 m cards (tag 423855621); every map: the objective props of the other modes (e.g. 412306359575).
- **Lights**: 404 of Chalet's 489 lights sit only in optional layers, 385 of them in 423855620 (on); 19 are in
  layers the round leaves off (423855621, 457147765943). The lighting build still keeps them.

**Evidence.** 43 rounds on Chalet, Outback, Clubhouse, Border and Lair (ranked and unranked, Bomb, Secure Area
and Hostage): 35,755 replay hits (impact, decal and blood `entityId`, destruction targets) on entities in a main
or switched-on layer, **0** on the 932 placed entities that only switched-off layers hold. Across 16 maps the rule
gives each mode its own objective layer and the same playlist-wide layer.

The walker records each instance's optional layers (`PlacementInstance.layers`), the MapScene keeps them per
placement group (`MapPlacementGroup.layers`, `manifest.layers`) with what switches each on (`layerSources`), and the
renderer leaves out the groups a round does not load (`engine/map/roundLayers.ts`).

## 9. Map materials (unit 37)

Measured on Y11S3 data (Outback 647 and Clubhouse 673 map materials; 85,423 materials across all forges for the layout). Code: `packages/forge/src/material/{layout,material,tints}.ts`; real-data checks in `map-materials.real.test.ts` (`R6_REAL=1`).

### 9.1 Material payload (`0x505A2021`): anchored layout

Every material payload is one fixed serialisation (1151 B on most map materials; 1164 to 1771 B variants) whose blocks shift as a whole. The 28-byte selector records (`u64 sel, u32 0x3B9A54D9, u32 layer, u32 slot, u64 spec`) are read **by position**. The `layer` / `slot` fields don't settle the meaning: one custom-shader material keeps its layer-0 albedo in the B albedo position, and many keep detail normals in header refs. Anchors are class ids:

| Block     | Where                    | Content                                                                                                                                 |
| --------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| A0 A1 A2  | A0 = uvA − 148, +28, +56 | layer A albedo / normal / spec records                                                                                                  |
| S6 S7     | A0 + 84, + 112           | tint mask, or the glow mask on emissive shaders / spare (role 7 once)                                                                   |
| uvA       | marker `0x9848465B`      | f32 scale U,V @+4; offset U,V @+12; scroll U,V @+20; rotation @+28; rotation speed @+32; two f32 @+36/+40 (0 in the data); u8 mode @+44 |
| B0 B1 B2  | uvA + 75 / 103 / 131     | layer B albedo / normal / spec                                                                                                          |
| uvB       | uvA + 167                | layer B UV transform                                                                                                                    |
| det1 det2 | marker `0xC625F4F6` (×2) | detail map: u64 TextureMapSpec @+4, f32 tiling @+12                                                                                     |
| blend     | det2 + 25 / 29 / 33      | f32 sharpness, bias, scale (vary only on layered shaders)                                                                               |
| M0 M1     | det2 + 68 / + 96         | role-5 BC4 height maps of layer A / B                                                                                                   |
| tail      | marker `0x092D606E`      | default tints 0 / 1 (sRGB RGBA) @+32 / +48; custom shaders append `UM_CustomParam` data after it                                        |
| emissive  | A0 − 65 … − 57, A0 − 49  | emissive colour (sRGB RGB, default 0.5 grey), emissive strength                                                                         |

All 85,423 / 85,423 materials parse. Payloads without the anchors fall back to the record scan (legacy reader).

### 9.2 Shader flags (`0xD01611C7`)

p4 u32 class (0 standard, 5 decal, 16 custom, 18 glass, 19 light, 21 …); u8 flags p12 **layered** (vertex-painted second layer), p15 **emissive**, p52 **tintable**. Custom shaders embed HLSL with `#define NAME UM_CustomParamVectorN.c` / `UM_CustomParamTextureN` lines (parsed into `ShaderInfo.params`). Where the vector values live in the material is not known.

### 9.3 Slot meaning (Outback / Clubhouse)

| Slot                | Roles seen                                             | Meaning                                                               |
| ------------------- | ------------------------------------------------------ | --------------------------------------------------------------------- |
| A.albedo            | albedo 608 / 622, role 3 7 / 11                        | albedo; role 3 on an emissive shader is the emissive map              |
| A.normal            | normal 556 / 560 (100 % BC5)                           | tangent-space normal (XY)                                             |
| A.spec              | spec 596 / 593 (BC1, linear; 16 + 2 format code 7)     | spec pack, §9.4                                                       |
| slot6               | role 6 (BC4) 114 / 69, role 0 (BC1, greyscale) 74 / 51 | tintable shaders: tint mask; emissive non-tintable: glow mask         |
| B.*                 | albedo / normal / spec 96 / 85                         | second layer (layered shaders only; empty elsewhere on map materials) |
| A.height / B.height | role 5 BC4 49 / 26                                     | layer heights for the blend                                           |
| detail              | BC5 role 1 / 3                                         | detail normal (tiling from the marker); role 0 = colour detail        |
| tail refs           | role 3                                                 | emissive map (legacy header slot)                                     |

Fully interpreted materials (every texture has a use): Outback 95.8 %, Clubhouse 95.1 %. Still uninterpreted: role-5 maps in the A.height slot of **non-layered** shaders (19 / 23; no B layer to blend with), role-6 masks on non-tintable non-emissive shaders (3 / 7), one role-7 A.albedo.

### 9.4 Spec pack (A.spec, linear BC1)

**R = metalness, G = gloss** (roughness = 1 − G), **B = specular reflectance** (F0 = 0.08·B; 0.5 = the usual 4 %). B was first read as cavity, but the crops reject that: B is ≈ 0.45 on terrain, ≈ 0 on foliage and rock and 1 on metals and plastics, and it does not follow the normal map's creases. Without an environment map three.js gives metals no indirect specular, so they rendered black. The renderer reflects the ambient light instead, §9.9.

### 9.5 Tints

- **Per-instance records** sit in the entity components (`0x3ADFCF6C`), 76 B each: `u16 seq, u16 0xFBF8, u32 0, u32 0xAABDCF7C, u64 material uid, 4 × RGBA f32` (sRGB; 0.73 = neutral).
  - Outback: 8,450 records, 5,041 not neutral, 1,664 distinct (material, tint set) pairs.
  - 100 % of them target tintable-shader materials.
  - Material defaults (tail +32 / +48) are neutral on 4,134 / 4,136 tintable materials, so the colour comes from the entities.
- **Masks are single-channel.** All 94 Outback tint masks (BC4 role 6 and BC1 role 0) are greyscale with levels 0, ½ and 1.
- **Record statistics** (Outback, records with tint _k_ not neutral):

  | Mask content   | tint 0 | tint 1 | tint 2 | tint 3 | Materials | Records |
  | -------------- | ------ | ------ | ------ | ------ | --------- | ------- |
  | only level 1   | 3,281  | 127    | 790    | 48     | 106       | 5,200   |
  | only level 0   | 31     | 139    | 5      | 68     | 4         | 153     |
  | levels 0 and ½ | 6      | 24     | 0      | 14     | 4         | 27      |
  | levels ½ and 1 | 171    | 12     | 0      | 0      | 24        | 420     |

  Tint 2 / 3 vary only on layered materials: 1,013 records on layered materials, 4 on the rest.
- **Model:**
  - Layer A albedo × mix(tint 1, tint 0, mask R).
  - Without a mask, tint 0 applies everywhere.
  - Layer B × tint 2.
  - Factor = 2·srgbToLinear(c), so neutral = 0.98.
- **Open:** tint 3 (rare; perhaps layer B's mask-0 colour) is not used.
- **Black is real.** Many records are pure black (e.g. `0x0EB8527793`: flat grey albedo, all-1 mask, tints black / yellow / white across instances), so black-tinted props render black.

### 9.6 Layer blend (layered shaders; decoded, unit 60)

The game's generic layered pixel shaders (DX12 bank, about 615 copies of one expression; e.g. the forward variant s02695, lines 426–450) compute the layer-A weight from the vertex colour alpha a and the two layers' heights:

- w_A = saturate((X + a + (h_A − h_B − 1)/2)·(Y + 1) + a), layer-B weight = 1 − w_A;
- equivalently ½ + (Y + 2)(a − ½) + (Y + 1)(X + (h_A − h_B)/2): half-way at a = ½ for equal heights, slope Y + 2, a positive X favours layer A.

The normals blend with the same weight; then albedo = saturate(lerp(B, A, w_A) × tint (record +224)) × vertex colour rgb.

- **X, Y**: material record +344 .x / .y. The shader names them `Blend_Bias` / `Blend_Scale` (`UM_CustomParamVector0.xy`); the viewer takes the blend triple's `bias` (det2 + 29) and `scale` (det2 + 33). That mapping is inferred from the names and the map art, not decoded: `sharpness` (det2 + 25) has no slot in the formula, and as the bias it would make Outback's main ground (332) all layer A, against the art.
- **Heights**: this shader family samples only six textures (albedo, normal and spec per layer), so its heights are the albedo alphas. The viewer still prefers the role-5 maps where a layer has one (Outback 233's layer B; elsewhere they are the albedo alpha already).
- **Unit 37's estimate** (t = p + ((h_B − h_A)·scale + bias)·4p(1 − p), w = saturate((t − ½)·sharpness + ½), p = 1 − a) had the bias sign reversed (it favoured layer B, Outback's khaki) and a different curve. On Outback's art frame, 332's mean layer-B weight goes 0.78 → 0.49 (the art implies about 0.43), and the ground turns from beige to red earth.
- **Open**: 557 (east of Outback's building) still shows beige where the art is red. Its art barely follows the blend weight under any formula tried, so its inputs may be mapped differently. 333 and 191 fit poorly and are probably on another shader; the custom family s05206–s05225 has a related formula (k = P.z·(1 − a), bias P.y, contrast P.x + 1).

### 9.7 Emissive

Emissive shaders: the albedo (or the role-3 map) glows, masked by slot 6.

- Colour is the header RGB (sRGB → linear).
- Header (unit 65):
  - **A0 − 49 strength**: steps of 6 · 2ⁿ / 1024 (n = 1…8 on Clubhouse; 0.75 · √2 once).
  - **A0 − 53 weight w**: 0 or 1 (once 0.6). Of the emissive materials, w > 0 on Clubhouse 22 / 98, Villa
    27 / 100, Outback 9 / 137 and Calypso 102 / 331. It is carried as `MapMaterial.emissiveScene`.
  - **A0 − 45 scene factor a** (unit 66): artist decimals 0 … 1 (0.05, 0.1 and 0.2 are the most common;
    0 on 73 of 268 emissive materials on Clubhouse, Calypso and Outback). w · a > 0 on 41 of them.
    s · w · a is carried as `MapMaterial.emissiveSceneStrength` (absent where it is 0).

  w = 1 alone does not make an emitter scene-referred (the Calypso pool, w = 1, fits compensated). On the
  registered frames, the scene-referred term is there exactly where w · a > 0 (lighting.md § Unit 66).
- **The game's map-mesh term** (unit 66; G-buffer PSMain s03401 writes it to SV_Target4, and the forward
  permutation s03328 computes the same):

  emissive.rgb = (M.x · AE@20 + M.y) × I / 255 × E × (C.r, C.g, C.b) × colour.rgb
  - AE@20 is the AutoExposureAnalysis buffer's float at byte 20, 1 / exposure. M.x is therefore
    exposure-compensated, and M.y scene-referred (× the exposure once the frame is exposed).
  - **Material record** (656 bytes, base + 12, indexed by `ProviderFetchIndexes`): M = float2 at byte 300
    (base + 12 + 288); colour = float4 at byte 252 (base + 12 + 240). Its .rgb is the emissive colour, and
    its .w goes to SV_Target4.a.
  - **I**: float at +128 of the 144-byte per-instance record (+132 is a flags word).
  - **E**: the .w float of the vec4 at +144 of the 192-byte GPU-scene instance record.
  - **C**: the .w word of the vec4 at +160 of the same record, packed RGBA8. R is bits 24–31, G 16–23 and
    B 8–15, as 0 … 255 integers, not normalised: I / 255 normalises them, and I · C = 255 is identity.
    Bits 0–7 multiply the material's .w and the emissive texture's alpha into SV_Target4.a.
  - The rest of the record: previous-frame matrix at +64 … +112, frame stamp at +176.
  - Only the emissive permutations read I, E and C. The RT probe update (s00281) uses I / 255 × an 8.8
    fixed-point material intensity × an RGB8 material colour: one intensity per material, with no
    exposure split.
- **Unit 65's attribution was wrong.** s00985 is a particle trail pixel shader, not a map G-buffer shader.
  TEXCOORDEMISSIVE (a nointerpolation float) and TEXCOORDEMISSIVECOLOR (a packed int) are vertex-stage
  inputs of the particle shaders (Splash / Trail). The "+80 of the 464-byte record" was that shader's
  particle record. Splash s00674 uses (flags@+384 & 4 ? M[396] / exposure : 1) × TEXCOORDEMISSIVE / 255.
- **Where I, E and C come from.** They are not in the map data (unit 66). Checked on Clubhouse and Outback:
  - every component class on the placed entities, split by emissive / non-emissive entity (per-offset value
    statistics and float tails);
  - the light component, which only emitters carry (170 of 514 emissive entities on Outback, none of
    6,994 others). Its colour differs from the material's, and its lumens vary across instances of one
    material (spots of 1,100 / 800 / 450 lm on one bulb material), so it does not drive the mesh;
  - the graphic component 0x89EBEBE5's trailing float4: zeros or (1, 1, 1, 1) on emitters (the mat-22 cubes: ones),
    and equal-component values 0.5 … 2 only on non-emissive entities;
  - the tint records 0xAABDCF7C (albedo tints, unit 37);
  - 0x832E0701, a gameplay-device component (security cameras carry it too): floats of 1.0.

  So the viewer takes I · E · C as identity and draws each emitter with its material's strength, scene
  strength and colour.
- **Renderer** (units 65 / 66):
  - compensated: strength × K, K = (1024 / 24) · 2^−1.41 ≈ 16.1 exposed units per strength. This is a
    registered-frame fit on three emitters, ±1.2 EV.
  - scene-referred: s · w · a × C_scene × the exposure per game HDR unit, C_scene = (1024 / 24) · 2^3.00.
    This is fitted on the garage window card, ±0.09 EV (one emitter). `engine.tune({ emissiveScene: 0 })`
    turns the term off.
  - Unit 37's cap of 16 is gone.
  - Caches without the strength (`MapMaterial.emissiveStrength`) keep unit 37's display intensity.
- **Still open**: the runtime per-instance terms. They explain:
  - the compensated spread;
  - emitters that are off in a game frame (the Calypso pool rim lines);
  - the colour shifts that clipping does not explain.

#### Scene emission measured in the GI bake (unit 69)

The baked DDGI probes (`lighting.json`, unit 38) hold the light every emissive surface gave the bake (the
bake has lamps but no sun). That is a game-data reference for each emitter's radiance, exposure-free and
in the same GI units the viewer draws its indirect light in.

- **Fit** (`mapscene/emissiveBake.ts`). For a probe near emitters, each irradiance texel (direction d) is
  modelled as E(d) = c0 + c · d + Σ_m L_m · F_m(d). F_m is the projected solid angle of material m's
  triangles that face the probe; c0 + c · d absorbs the smooth rest. Least squares per probe (luminance).
  A probe counts for m when m holds ≥ 0.6 of the emitter columns' peak form factor and the probe's
  distance atlas, towards m, reaches ≥ 0.75 of m's distance (nothing in front). The median over ≥ 8 such
  probes is m's mean radiance L (GI units). Divided by the luminance of linear colour × the area-mean
  emissive texture (× glow mask) it is per unit of what the renderer multiplies.
  - The thresholds are judgement calls, set before the results they decide.
  - An analytic probe field recovers a known emitter within ±5 %, also next to an unmeasured neighbour.
  - **Reflection is negligible.** albedo × E(n) / π from the same probes is ≤ 2 % of every fitted L
    (vending machine 1.7e-4 vs 0.0116; garage window card 4.9e-4 vs 0.039), so L is emission.
- **What the bake says**, per scene-referred material (w · a > 0) with enough probes. ΔEV is
  log2(baked / unit 66's s · w · a × C_scene in GI units):

  | Map       | Material                                             | s      | a    | Probes   | L (GI, q25 … q75)         | Baked (per unit colour × texture) | ΔEV    |
  | --------- | ---------------------------------------------------- | ------ | ---- | -------- | ------------------------- | --------------------------------- | ------ |
  | Clubhouse | window card 416095840409                             | 0.0468 | 0.05 | 166      | 0.039 (−0.031 … 0.058)    | 0.554                             | +0.82  |
  | Clubhouse | 416095806171                                         | 0.0234 | 0.1  | 63       | 0.0038 (0.0006 … 0.0087)  | 0.0738                            | −2.09  |
  | Clubhouse | 417694790265                                         | 0.0234 | 0.2  | 46       | 0.0027 (0.0010 … 0.0065)  | 0.0129                            | −5.60  |
  | Clubhouse | 416095813020                                         | 0.0234 | 0.5  | 39       | 0.0028 (−0.0002 … 0.0045) | 0.0128                            | −6.94  |
  | Clubhouse | 4442003056                                           | 2.12   | 0.1  | 16       | 0.0061 (0.0008 … 0.0107)  | 0.222                             | −7.00  |
  | Clubhouse | window card 416095840509 (other windows)             | 0.0058 | 0.05 | 196      | −0.0028 (−0.035 … 0.0077) | 0                                 | —      |
  | Outback   | vending machine 418305024722                         | 0.0234 | 0.1  | 192      | 0.0116 (0.0092 … 0.0172)  | 0.0234                            | −3.75  |
  | Outback   | vending machine 447996496860                         | 0.0117 | 0.1  | 57       | 0.0087 (0.0049 … 0.0131)  | 0.0176                            | −3.15  |
  | Villa     | 181754208217                                         | 0.0468 | 0.1  | 15       | 0.018 (0.011 … 0.028)     | 0.0197                            | −4.99  |
  | Villa     | 117909637749 (w 0.73)                                | 4.24   | 0.2  | 36       | 0.014 (0.006 … 0.032)     | 0.259                             | −8.32  |
  | Villa     | 117909696410                                         | 1.06   | 0.2  | 72       | 0.0017 (0.0006 … 0.0035)  | 0.0180                            | −10.62 |
  | Villa     | 115127201077                                         | 0.187  | 0.15 | 89       | 0.0002 (−0.0006 … 0.0011) | 0.0009                            | −11.96 |
  | Fortress  | 424915031929                                         | 0.0234 | 0.15 | 9        | 0.026 (0.007 … 0.027)     | 0.0280                            | −4.07  |
  | Fortress  | 59379642306                                          | 0.0117 | 0.2  | 9        | 0.0088 (0.0011 … 0.033)   | 0.0151                            | −4.38  |
  | Calypso   | 181754208217                                         | 0.0468 | 0.1  | 10       | 0.154 (0.060 … 0.206)     | 0.168                             | −1.90  |
  | Calypso   | 416547375375                                         | 0.0331 | 0.1  | 21       | 0.0027 (0.0015 … 0.0048)  | 0.0142                            | −4.97  |
  | Calypso   | 434615746578 (unit 66's mat 848)                     | 0.0117 | 0.01 | 350      | 0.0002 (−0.0015 … 0.0028) | 0.0002                            | −6.0   |
  | Calypso   | 430174125335, 332785795132, 447893940136, 4442003056 |        |      | 11 … 632 | ≤ 0 (medians)             | 0                                 | —      |
  - The **garage window card is the only one at unit 66's level**: +0.82 EV over C_scene, where the
    registered game frame wanted +0.36 (region) to +1.2 EV (emitter pixels) more than unit 66 drew. The
    bake and the game frame agree on the one scene-referred emitter that has a reference.
  - **Everything else is 1.9 to 12 EV below it**, the vending machine at −3.75 EV. Its baked radiance per
    unit strength (0.99 GI) sits inside the spread of ordinary w = 0 emitters (about 2^−0.8 GI per unit
    strength, ±2 EV, on the five maps): the bake gives it no scene-referred boost.
  - **No map field separates the window from the rest.** Its header matches the vending machine's except
    s, a and colour (b41, a12, a16, a20 equal). Its ShaderDefines 0x40D7FCF0 differs from the vending
    machine's 0x8E6A1B956 at p16 (0 vs 2) and in the tint flag. But 417694790265 and 416095813020 share
    the window's shader and bake 5.6 and 6.9 EV below unit 66. w · a stays the selector; the bake sets
    the size.
- **MapScene** (`mapscene/emissiveBakeScene.ts`, build step 8c after the lighting): every material with a
  scene strength gets `MapMaterial.emissiveSceneBaked`:
  - measured: the value above;
  - not seen by enough probes: scene strength × the map's median (baked / scene strength) over its measured
    materials (judgement: 15 of 16 nonzero measurements sit far below unit 66's estimate, so the map's own
    median is the closer guess). Measured on Outback 2 / 4, Clubhouse 6 / 16, Villa 4 / 6, Fortress
    2 / 4 and Calypso 7 / 21. Calypso's median is 0 (4 of its 7 bake no light), so its unmeasured scene
    materials draw compensated only. These include its backdrop city's red / green / orange lights
    (443473790083 … 085), which lie outside the GI volumes.
  - a map with no measured material keeps unit 66's estimate (Kanal: 0 / 5).
  - Cost: 0.4 … 9.4 s per map build (Clubhouse: 16 candidates near dense emitter meshes; Calypso 3.8 s).
    Triangles that face away from a probe are rejected before they are split; that took Clubhouse from 52 s
    to 9.4 s with identical results on all five maps.
- **Renderer**: the scene term is `emissiveSceneBaked` × 2^GAME_EXPO_SCALE_LOG2 × the exposure per game
  HDR unit, i.e. the baked radiance × the GI's own exposure. Without the field it is unit 66's
  s · w · a × C_scene (mock scenes, older caches).
- **Judgement, open:** the baked radiance may include the compensated part at whatever exposure the
  baker used; the viewer adds its own compensated K · s on top. At the interior clamp that is 4 % of the
  vending machine's scene term (0.38 vs 9.4 exposed per unit colour × texture).

### 9.8 Not known

- UV rotation / scroll and the uv mode byte. They are parsed but not applied. Outback and Clubhouse: rotation 0 on all 1,320 materials; scroll on 2 + 2 layers; mode 0 on 2,633 of 2,640 layers.
- The custom-shader parameter values.
- The meaning of S7.
- Glass / water parameters beyond class 18 (`alphaMode 'blend'`, colour alpha 0.35 as before).

### 9.9 Renderer mapping (`engine/map/{materials,shaderChunks}.ts`)

- **Base material:** `MeshStandardMaterial` patched in `onBeforeCompile`. The patch text depends only on the defines, so it is bounded to `R6_DEFINES` (8 flags; a few dozen programs in practice).
- **UV transform:** `r6UvA` is always applied to the main-layer maps.
- **Defines:**

  | Define                     | Effect                                                                                                                                |
  | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
  | `R6_SPEC_PACK`             | §9.4: roughness = 1 − G, metalness = R, F0 = 0.08·B through `specularColor` / `specularColorBlended` after `lights_physical_fragment` |
  | `R6_TINT` / `R6_TINT_MASK` | §9.5                                                                                                                                  |
  | `R6_LAYER2`                | §9.6; reads the `color` attribute directly; meshes without colours get white through `material.defaultAttributeValues`                |
  | `R6_DETAIL_NORMAL`         | UDN blend                                                                                                                             |
  | `R6_EMISSIVE_MASK`         | emissive mask                                                                                                                         |

- **Ambient reflection:** spec-pack materials without a scene environment add irradiance/π to the indirect-specular radiance. This stands in for a uniform environment and turns off once `USE_ENVMAP` is defined.
- **Tactical / overhead views:** these use the same programs and keep their behaviour (no new passes).
