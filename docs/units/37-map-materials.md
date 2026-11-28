# Unit 37 — map materials

Goal: map materials look as in Siege X: colour, normal, roughness / metal / reflectance, AO, layers, tints, alpha, emissive and detail. Lighting belongs to unit 38.

- Branch: `t3/siege-map-materials`, from `phase4`.
- Research: `docs/research/map3d.md` §9 (layouts, flags, slot meaning, spec pack, tints, blend, emissive, numbers).

## What was built

### Forge (`packages/forge/src/material/**`, `mapscene/materials.ts`)

- **Anchored material layout** (`layout.ts` `parseMaterialLayout`).
  - Every material payload is one serialisation whose blocks shift together. It is found through class-id anchors: UV transform `0x9848465B`, detail map `0xC625F4F6`, params tail `0x092D606E`.
  - Layer A / B records, slot 6 / 7, UV transforms, detail normals, blend parameters, height maps, default tints and emissive colour / strength are read **by position**.
  - 85,423 / 85,423 materials parse.
  - The old reader (record scan + role picks) stays as the fallback for payloads without anchors.
- **Shader flags** (`parseShaderDefines`): p12 layered, p15 emissive, p52 tintable, and the custom HLSL `#define … UM_CustomParam…` list (`ShaderInfo.params`).
- **Resolver** (`material.ts` `resolveMaterial`, also behind `readMaterial`): fills the new `MaterialDef` fields, listed under contract changes. For materials whose layout slots leave the colour empty:
  - Refs after the tail fill albedo / normal / spec; role 3 there is the emissive map.
  - A B-albedo record on a material with an empty A slot becomes the main albedo.
  - Old vs new on 2,454 sampled materials of all payload sizes: 47 gained an albedo, 1 lost one.
  - Of 10 normal differences, 4 are detail normals the old code used as the main normal.
- **Tints** (`tints.ts`): per-instance entity tint records (`0xAABDCF7C`), neutral test, `tintKey`, and `tintFactor` = 2·srgbToLinear.
- **MapScene writer** (`mapscene/materials.ts`, `MAP_MATERIAL_VERSION = 2`):
  - `toMapMaterial` writes the new `MapMaterial` fields: linear base colour for unit-37 defs, spec packing, UV, layer 2 + blend, heights, tints, emissive mask / intensity, detail normal.
  - `tintedVariant` builds one material variant per distinct instance tint set (see Integration needs).

### Renderer (`engine/map/{materials,shaderChunks}.ts`)

- `buildMapMaterial`, `materialKey` and `materialExtras` keep their signatures. `materialExtras` returns the new fields too.
- New `materialTextureIds(m)` lists every texture a material uses, so the loader can fetch layer-2, height, mask and detail maps.
- `materialKey` now also includes `mask` and the new fields.
- **Shader features**, all behind defines; the patch text depends only on the defines (`R6_DEFINES`: 8 flags, a few dozen programs in practice):

  | Define                     | Effect                                                                                                                 |
  | -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
  | `R6_SPEC_PACK`             | R metalness, G gloss (roughness = 1 − G), B reflectance (F0 = 0.08·B through `specularColor` / `specularColorBlended`) |
  | `R6_TINT` / `R6_TINT_MASK` | layer A albedo × mix(tint 1, tint 0, mask R), layer B × tint 2                                                         |
  | `R6_LAYER2`                | vertex-painted second layer: albedo / normal / spec, height blend, reads the `color` attribute with a white default    |
  | `R6_DETAIL_NORMAL`         | UDN detail normal                                                                                                      |
  | `R6_EMISSIVE_MASK`         | emissive × mask; emissive intensity from the material                                                                  |
  | `R6_SPEC_GLOSS`            | legacy G reading for old caches                                                                                        |

- **UV transform:** `r6UvA` is always applied to the main-layer maps.
- **Ambient reflection** for spec-pack materials when the scene has no environment map (`!USE_ENVMAP`): radiance += irradiance/π.
  - The scene has no env map, and three.js gives metals (spec R = 1) no indirect specular without one. They rendered black: confetti foil, rafters, fans, the disco ball.
  - The term turns itself off once unit 38 adds an environment.
- `R6_SHADER_VERSION = 'r6map-4'`.

## Findings (numbers)

All on Y11S3 data; details in map3d.md §9.

### Layout and slot meaning

- **Layout coverage:** 85,423 / 85,423 materials. Map materials: Outback 647, Clubhouse 673, all through the anchored layout.
- **Fully interpreted** (every texture has a use): Outback 95.8 %, Clubhouse 95.1 %.
- **Left uninterpreted:**
  - role-5 maps in A.height of non-layered shaders (19 / 23);
  - role-6 masks on non-tintable non-emissive shaders (3 / 7);
  - 1 role-7 albedo.
- **Slot roles** (Outback / Clubhouse):
  - A.albedo: albedo 608 / 622, role 3 7 / 11.
  - A.normal: 556 / 560, 100 % BC5, linear.
  - A.spec: 596 / 593, BC1, linear; plus 16 / 2 with unknown format code 7.
  - slot6: role 6 BC4 114 / 69, greyscale role-0 BC1 74 / 51.
  - B layer: 96 / 85.
  - Heights: A 49 / 50, B 26 / 26.
- **Spec pack:** B is reflectance, not cavity (terrain ≈ 0.45, foliage and rock ≈ 0, metals and plastic 1; it doesn't follow normal creases). Crops: `%TEMP%\r6-e2e\37\research\sheet-specB.png`, `sheet-terrain-spec.png`.

### Tints (Outback)

- 8,450 entity tint records: 5,041 not neutral, 1,664 distinct (material, set) pairs, 100 % on tintable materials.
- Material default tints are neutral on 4,134 / 4,136 tintable materials.
- **Masks are single-channel.** All 94 tint masks are greyscale, with levels 0, ½ and 1.
- Which tint varies, by mask content:
  - All-1 masks: tint 0 varies in 3,281 records, tint 1 in 127.
  - All-0 masks: tint 1 varies in 139, tint 0 in 31.
  - Masks with levels ½ and 1: tint 0 only (171 vs 12).
  - Tint 2 / 3 vary only on layered materials: 1,013 records, against 4 on the rest.
- Model: mix(tint 1, tint 0, mask R) on layer A, tint 2 on layer B.
- An earlier RGB-channel model multiplied all three tints wherever the grey mask was set. That turned half-masked atlases dark; it was replaced.

### Map scene and shader

- **MapScene (Outback):** 2,142 materials, up from 647 because of tint variants.

  | Field               | Materials |
  | ------------------- | --------- |
  | `specPacking`       | 2,008     |
  | `tints`             | 1,498     |
  | `mask`              | 1,349     |
  | `layer2`            | 910       |
  | `uv`                | 906       |
  | `heightInAlpha`     | 528       |
  | `height`            | 245       |
  | `emissiveIntensity` | 136       |
  | `detailNormal`      | 4         |

  Textures: 1,600, 751 MB.
- **MapScene (Clubhouse):** 1,043 materials (375 tinted, 289 layered); 1,580 textures, 725 MB.
- **Shader programs:** no compile errors on either map (`console.txt` has only the known CJK font warnings).

### Tests

- Unit tests:
  - `material/layout37.test.ts` (10)
  - `mapscene/materials37.test.ts` (6)
  - `engine/map/materials37.test.ts` (7): chunk balance, include order, uniforms / defines wiring, fallbacks, keys
- `R6_REAL=1` tests: `material/map-materials.real.test.ts` (6)
  - What they check:
    - layout coverage
    - ≥ 95 % interpreted
    - slot roles / BC5 / linear spec
    - layered ↔ layer 2
    - tint masks only on tintable shaders
    - tint records on tintable materials
    - the single-channel tint-mask model
  - Log: `%TEMP%\r6-e2e\37\real-test.log`.

## E2E evidence

`real-shots.spec.ts` with my own cache copy (`%TEMP%\r6-e2e\37\assets`), times 60 / 120 s, views fpv / follow3p / overhead / free.

- **Outback** (round R02 of `Match-2026-11-26_20-04-49-3440`): `%TEMP%\r6-e2e\37\shots-outback-4\` (final). Earlier iterations are in `shots-outback-1..3`; the baseline is `%TEMP%\r6-e2e\phase4\baseline\`.
- **Clubhouse** (round R01 of `Match-2026-11-26_20-57-31-3440`): `%TEMP%\r6-e2e\37\shots-clubhouse-2\` (final). `shots-clubhouse-1` has the RGB tint model and no ambient reflection.
- **Before / after crops** in `%TEMP%\r6-e2e\37\`:
  - `crop-wall-before/after.png` (Outback follow3p, 120 s):
    - grey wood wall → brown stained wood
    - grey brick → white-painted brick
    - grey pipe → red pipe
    - cardboard crate → brown
  - `crop-party-before/after.png` (Outback fpv, 60 s):
    - grey walls → brown wood and green-painted planks
    - rafters, speakers, fan and disco ball now read as metal instead of flat grey
    - confetti stays blue foil (was black in an intermediate run)
  - `crop-cases-before/after.png`, `crop-ground-before/after.png`: earlier iteration (cases and ground spec).
- **Overhead view:** works and is unchanged in structure: wood floors, painted rooms and the terrain read as before, slightly warmer.
- **Clubhouse:** walls of the garage block are brown wood (were grey), metal vents are grey metal (were black), and the roof keeps its look.

## Contract changes (additive)

`packages/shared/src/contracts/mapscene.ts`, `MapMaterial`: new optional fields.

| Field                                 | Content                                              |
| ------------------------------------- | ---------------------------------------------------- |
| `specPacking?: 'r6'`                  | channel meaning of `spec`                            |
| `uv?: MapUvTransform`                 | main-layer UV scale + offset                         |
| `height?`, `heightInAlpha?`           | main-layer height                                    |
| `layer2?: MapMaterialLayer`           | albedo / normal / spec / height / heightInAlpha / uv |
| `blend?: MapLayerBlend`               | sharpness, bias, scale                               |
| `tints?: [r, g, b][]`                 | linear multipliers 0–2                               |
| `emissiveMask?`, `emissiveIntensity?` | emissive mask and intensity                          |
| `detailNormal?`, `detailNormalScale?` | detail normal and its tiling                         |

Doc comment of `mask` updated: it is the tint mask. New interfaces: `MapUvTransform`, `MapMaterialLayer`, `MapLayerBlend`. Readers that ignore the fields keep the old behaviour.

Forge-internal (`declare module '../contracts'` augmentations):

- `MaterialDef`: `shaderFlags`, `specPacking`, `uv`, `height`, `heightInAlpha`, `layer2`, `blend`, `tintMask`, `defaultTints`, `emissiveMask`, `emissiveColor`, `emissiveStrength`, `detailNormal`, `detailTiling`, `uninterpreted`; `MaterialTextureRef.use` / `source: 'detail'`.
- `PlacementInstance.tints?: Map<bigint, TintSet>`.

## Integration needs

The full diff below was applied and verified for the e2e runs, then reverted because these files belong to other units.

1. **Unit 34 (world / mapscene builder):**
   - Attach tint records to placements. In `world/placements.ts`, parse `parseMaterialTints(r.payload, ENTITY_COMPONENTS_AT)` per entity and set `inst.tints` for the instance's material and wrapper-material uids.
   - Create tint variants in `mapscene/builder.ts`: per instance slot, `tintedVariant(materials[id], def, set, texId)` deduplicated by `${id}|${tintKey(set)}`.
   - Bump `MAPSCENE_BUILD_VERSION` (`mapscene/cache.ts`) and fold in `MAP_MATERIAL_VERSION`, since the material output changed. If texture use changed, also bump `FORGE_SOURCE_VERSION`.
   - Without these, old caches keep the old materials. That's harmless, but tints and layers stay off.
2. **Unit 35 (loader / batching):**
   - Fetch textures with `materialTextureIds(m)` instead of the albedo / normal / spec / emissive / detail list. Otherwise layer-2, height, tint-mask, emissive-mask and detail-normal maps are missing: features switch off and neutral stand-ins fill the gaps.
   - Upload the mesh `color` attribute (unorm8x4) on instanced geometry and through `mergeItems` (`DecodedMesh.col`, `MergedChunkData.colors`) for merged chunks.
   - Without vertex colours, the layer-2 paint is 0 and layered materials show layer A only.
3. **Units 36 / 39 (characters):** `readMaterial` picks by position now. 47 / 2,454 sampled materials gained an albedo, 1 lost one, 4 detail normals are no longer used as the main normal. Bump `CHARACTER_BUILD_VERSION` when merging.
4. **Unit 38 (lighting):**
   - The ambient-reflection stand-in turns off when the scene gets an environment map. With an env map, metals reflect it properly.
   - Material emissive intensity is an estimate (below).
5. **Validation:** `mapscene/validate.ts` (unit 34) does not check the new texture ids (`layer2.*`, `height`, `emissiveMask`, `detailNormal`). They are written only when the texture was exported.

<details><summary>Diff that was applied for the e2e runs (placements, builder, loader, batching)</summary>

```diff
--- a/apps/desktop/src/renderer/src/features/engine/map/batching.ts
+++ b/apps/desktop/src/renderer/src/features/engine/map/batching.ts
@@ export interface DecodedMesh {
   uv: Float32Array | null; // 2 / vertex
+  col?: Uint8Array | null; // 4 / vertex (unorm)
   index: Uint16Array | Uint32Array;
@@ export interface MergedChunkData {
   uvs: Float32Array;
+  colors?: Uint8Array;
@@ export function mergeItems(
   const uvs = new Float32Array(nv * 2);
+  const colors = items.some((it) => decode(it.p.mesh).col) ? new Uint8Array(nv * 4).fill(255) : undefined;
@@
         uvs[o * 2 + 1] = d.uv[v * 2 + 1];
       }
+      if (colors && d.col) for (let c = 0; c < 4; c++) colors[o * 4 + c] = d.col[v * 4 + c];
@@
     uvs,
+    colors,
--- a/apps/desktop/src/renderer/src/features/engine/mapLoader.ts
+++ b/apps/desktop/src/renderer/src/features/engine/mapLoader.ts
-  materialExtras,
+  materialTextureIds,
@@
-    const x = materialExtras(m);
-    for (const t of [m.albedo, m.normal, m.spec, x.emissive, x.detail]) if (t !== undefined) usedTex.add(t);
+    for (const t of materialTextureIds(m)) usedTex.add(t);
@@ (decode)
-      d = { pos, nrm: nrm ?? computeNormals(pos, pm.index), uv, index: pm.index };
+      let col: Uint8Array | null = null;
+      try {
+        if (m.attributes.color) {
+          const a = gpuAttribute(buffers, m.attributes.color, m.vertexCount, 'color');
+          col = a.array instanceof Uint8Array ? a.array.slice() : null;
+        }
+      } catch {
+        col = null;
+      }
+      d = { pos, nrm: nrm ?? computeNormals(pos, pm.index), uv, col, index: pm.index };
@@ (instanced attributes)
+      try {
+        if (m.attributes.color)
+          attrs.color = gpuAttribute(buffers, m.attributes.color, m.vertexCount, `mesh ${m.id} color`);
+      } catch {
+        /* no paint */
+      }
@@ (merged chunk geometry)
         geom.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2));
+        if (data.colors) geom.setAttribute('color', new THREE.BufferAttribute(data.colors, 4, true));
--- a/packages/forge/src/mapscene/builder.ts
+++ b/packages/forge/src/mapscene/builder.ts
-import { isHelperMaterial, materialTextures, toMapMaterial } from './materials';
+import { isHelperMaterial, materialTextures, tintedVariant, tintKey, toMapMaterial } from './materials';
@@ (instance material slots)
+  const variantIds = new Map<string, number>();
   for (const it of insts) {
     it.materials = [];
     for (let s = 0; s < it.mesh.slotCount; s++) {
       const u = it.src.materialUids?.[s];
-      const id = u !== undefined ? matId.get(u) : undefined;
+      let id = u !== undefined ? matId.get(u) : undefined;
+      const w = it.src.wrapperMaterialUids?.[s];
+      const set =
+        u !== undefined ? (it.src.tints?.get(u) ?? (w !== undefined ? it.src.tints?.get(w) : undefined)) : undefined;
+      if (set && id !== undefined && u !== undefined) {
+        const k = `${id}|${tintKey(set)}`;
+        let v = variantIds.get(k);
+        if (v === undefined) {
+          const t = tintedVariant(materials[id], defs.get(u) as MaterialDef, set, (x) => texId.get(x));
+          if (t) {
+            v = materials.length;
+            materials.push({ ...t, id: v });
+          } else v = id;
+          variantIds.set(k, v);
+        }
+        id = v;
+      }
       it.materials.push(id ?? fallback());
--- a/packages/forge/src/world/placements.ts
+++ b/packages/forge/src/world/placements.ts
+import { parseMaterialTints, type TintSet } from '../material/tints';
@@ export function buildPlacements(
+  let tints = new Map<bigint, TintSet>();
@@ (add)
+    if (tints.size) {
+      const t = new Map<bigint, TintSet>();
+      for (const mu of [...inst.materialUids, ...(inst.wrapperMaterialUids ?? [])]) {
+        const s = tints.get(mu);
+        if (s) t.set(mu, s);
+      }
+      if (t.size) inst.tints = t;
+    }
@@ (per entity)
     swaps = parseMaterialSwaps(src, r.payload, ENTITY_COMPONENTS_AT);
+    tints = parseMaterialTints(r.payload, ENTITY_COMPONENTS_AT);
```

</details>

## Decisions

- **Read by position.** Selector records are read by position, not by their `layer` / `slot` fields (§8.1). The fields are unreliable: one custom-shader material keeps its layer-0 albedo in the B position.
- **Slot 6 by shader.** On tintable shaders slot 6 is the tint mask (BC4 role 6 or greyscale BC1 role 0), and on emissive non-tintable shaders it is the glow mask. Everywhere else it is left unused and reported in `uninterpreted`.
- **Tints are baked into material variants** (one `MapMaterial` per distinct tint set) instead of per-instance attributes. This keeps instancing and merging unchanged. Outback grows from 647 to 2,142 materials but keeps the same textures.
- **Black tints are kept.** The records really contain pure black, e.g. black-painted speakers.
- **Linear base colour.** Base colour and emissive colour are converted sRGB → linear for unit-37 defs (`specPacking: 'r6'`). Old caches keep the previous reading.
- **Bounded shader variants.** At most 2⁸ define combinations, a few dozen in practice. Every feature degrades: a missing texture turns its define off, and layer-2 gaps use neutral 1×1 stand-ins (white, flat normal, mid height, spec [0, 77, 128]).

## Known gaps and guesses

- **Layer blend formula** (§8.6): fitted by eye, not decoded from the shader.
- **Emissive intensity** = strength / (24/1024), capped at 16. The scale is a guess; colour and mask are read.
- **Tint 3** (rare, layered only): not applied. It may be layer B's mask-0 colour.
- **Tint factor** 2·srgbToLinear (neutral 0.73 → 0.98) is inferred from the neutral default, not from shader code.
- **Not applied:**
  - UV rotation / scroll / mode (rotation 0 on all Outback and Clubhouse materials; scroll on 4 layers);
  - S7 (role 7 once);
  - role-5 maps on non-layered shaders;
  - the custom-shader parameter values (the names are parsed, the values' location is unknown).
- **Clubhouse leaf cards** render pale grey in every run. Neither tints (none) nor vertex colours (mid-grey) explain it; the albedo itself may be desaturated and coloured elsewhere (unknown).
- **Brick and roof surfaces** get a little sheen at grazing angles from the ambient reflection stand-in. It goes away once unit 38 adds an environment map.
- **Glass / water:** nothing new beyond the class-18 blend from earlier units.
- **Lighting:** exterior brightness and colour temperature are unit 38's.
