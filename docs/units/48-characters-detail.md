# Unit 48: characters-detail

Unit 39 gave characters their real textures, but two parts of the look were readings rather than the
game's code: the layer tints of class-16 gear, and the eyes (the atlas rendered green and yellow). The
game's shader code is in the data. Each material points at a ShaderDefines record, and that record
holds the pixel body as HLSL text. This unit reads that code and ports three shaders: layered gear,
the eye, and the eye film. Their tiling detail normals are baked into the normal maps. The renderer
gets the eyes' matcap reflection, the film's fresnel opacity and a per-quality texture cap.

`CHARACTER_BUILD_VERSION` is 7, which rebuilds every cached character once.

## What was built

### Shader records (`packages/forge/src/character/shaderSource.ts`)

- `readShaderDefines` follows material payload +4 to the ShaderDefines record (`0xD01611C7`). There it
  parses the `#define`s and the code record `0xD8F8C3E5`. The code record holds the param names, each
  with a crc32 that must match, and the HLSL text.
- `nameParams` matches the material's param records (unit 39's parser) to those names by position.
- `customShaderKind` / `readCustomShader` (cached per material) return
  `{ kind: 'layered' | 'eye' | 'eyeFilm' | 'other', values }`.
- `eyeParams` / `eyeFilmParams` turn the named values into typed params.
- `readCustomShader` is a new optional `CharacterDeps.readShader` (default: the data), so tests inject
  shaders.

### Layered gear (`layers.ts`: `bakeLayered`, `bakeDetailNormals`)

A literal port of shader `0x1397A32F38` in linear space. The formulas are in
[characters.md §4.1](../research/characters.md).

- **Colour mask.** `colorMaskAt` covers both modes: the RGB mask normalised by max(Σ, 1), or with
  `HasColorMask` = 0 a layer picked by the diffuse alpha.
- **Base colour.** The camo textures (unit 39's "layer albedo") are applied with an overlay blend, then
  multiplied by the tint × 2.
- **Camo UVs.** `camoUv` applies the rotation and order per layer: red rotates and then scales; green
  and blue scale and then rotate.
- **Flat camo.** The 8×8 placeholder, a 1×1 image or none becomes a constant.
- **Detail normals.** `bakeDetailNormals` lerps the three layers' detail normals by the mask (each at
  its own tiling) and blends them onto the base normal with reoriented normal mapping.
  - The bake is at the albedo size, capped at 1024. The detail texture's mip is chosen from texels per
    tile.
  - Flat placeholders are skipped.
  - It returns the mean change in degrees, which goes into `build.json`.
- **Skipped.** Camo gloss and metal: those params are 0 on every material of the round.
- **Replaced.** Unit 39's `bakeLayerTints`. Class-15 legacy materials (Blitz, Mute) keep `bakeLegacyTint`.

### Eyes (`eye.ts`) and eye films (`eyeFilm.ts`)

- **`bakeEye`.**
  - Bakes base colour and ORM from the mask atlas and the four colour params: atlas R lerps the colours,
    A is the iris mask, B is the cavity.
  - Iris mask, limbus darkening, iris/sclera gloss → roughness.
  - `maskEyeNormal` keeps the normal map inside the iris only.
- **Film materials** (`0x2B188360D9`, the wet layer on Tubarão, Noor, Denari, Solid Snake):
  - a blended metal film, metallic 1, gloss 1, in the material colour;
  - the matcap as emissive;
  - `filmDepthMask` bakes the shader's depth fade into COLOR_0 alpha: the distance from each film
    vertex to the nearest opaque triangle of the same model × `DepthScale`. Ericson
    point–triangle distance; only triangles within 1/DepthScale of the film's box are tested.
- **GLB.** The matcap goes in as the emissive texture with emissive factor 0, so stock three.js adds
  nothing. `extras.r6 = { shader: 'eye' | 'eyeFilm', fresnelExponent, depthScale }` tells the renderer.

### Materials and GLB (`materials.ts`, `glb.ts`, `index.ts`)

- **Bake order.** `bake()` calls `readShader` first: eye → `eyeMaterial`, film → `eyeFilm`, layered →
  `bakeLayered` + `detailNormals`, else the plain textures.
- **ORM roughness.** Every ORM bake now uses the engine's roughness curve from the shader code,
  `saturate(0.9 − gloss / 1.15)`, as a lookup table. Unit 39 used 1 − gloss.
- **Texture keys.** Texture caching is keyed by uid, bake and edge.
- **Size caps.** Eyes 1024, matcaps 256, camo 512.
- **`MaterialInput`** gains `emissivePng`, `metallic`, `roughness`, `depthFade` and `extras`.
  `buildSkinnedGlb` and `buildRigidGlb` pass the model's opaque triangles as occluders when a material
  needs a depth fade.
- **`build.json` materials** gain `eyes`, `films`, `detailNormals` and `detailAngle`.
- **CLI.** `character look` also writes `look_<hero>_eyes.png`: the head fitted to its eye primitives.
  The look preview draws blended primitives last, with COLOR_0 alpha.

### Renderer (`features/characters/materials.ts`, `assets.ts`)

- **Detection.** `gameShaderOf(material)` reads `userData.r6.shader`, which GLTFLoader fills from the
  extras. It only counts when the material has its emissive map (the matcap).
- **`patchCharacterFragment`.** For eyes and films it replaces `emissivemap_fragment` with
  `eyeShaderChunk`, ahead of the existing team rim. The rim and outlines are unchanged.
  - Matcap UV from the view-space reflection, as in the game:
    `R.xy / (2√2 · √(R.z + 1)) + 0.5`, with y flipped (see Known gaps).
  - Mip from gloss, `6 − 0.375 · log2(2/a² − 2)`, read with `textureLod`.
  - Eyes: matcap × the cavity, read from the AO map.
  - Films: also `diffuseColor.a *= 1 − |1 − n·v|^FresnelExponent`, and the emissive term × opacity.
- **`patchRim`.**
  - Sets the per-material `uR6Fresnel` uniform.
  - `customProgramCacheKey` is `r6-rim-eye` / `r6-rim-eyeFilm` / `r6-rim`, so the eye programs are
    separate.
- **Texture cap (optional goal 5).** `characterTextureCap()` takes the preset's existing
  `maxTextureSize`: low 512, medium 1024, high 2048, ultra uncapped.
  - `capTextures` shrinks larger GLB textures after load with `createImageBitmap` (premultiply off,
    colour-space conversion off).
  - The GLTF cache key includes the cap.
  - Characters loaded before a quality change keep their textures until they load again.

### Tests

| Suite                                                                 | Tests       | Covers                                                                                                                                                                             |
| --------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/forge/src/character/layers.test.ts`                         | 21 (was 15) | Colour mask in both modes, overlay, camo UV order, neutral / tinted / camo bakes, detail normals (flat = no change, RNM tilt, mask weights), ORM roughness curve, loader paths     |
| `packages/forge/src/character/shaders.test.ts`                        | new, 12     | Define / param-name / code parse with crc check, the eye bake (iris / sclera / pupil / limbus), film depth fade, GLB extras + COLOR_0 roundtrip, MaterialLoader eye and film paths |
| `apps/desktop/src/renderer/src/features/characters/materials.test.ts` | new, 6      | `gameShaderOf`, the eye and film chunks, the `patchRim` uniform and program key, `capTextures`                                                                                     |
| Real-data tests (`R6_REAL=1`, `--project forge`)                      | 9/9 pass    | Includes unit 39's "≥ 85 % real-textured slots per operator"                                                                                                                       |

The forge character suite has 60 tests, all passing.

## Findings and numbers

### Shaders in the round (9 operators of Outback R02, 115 materials)

| Shader                  | Materials | Handling                   |
| ----------------------- | --------- | -------------------------- |
| Layered `0x1397A32F38`  | 50        | Ported                     |
| Eye `0x557005948D`      | 5         | Ported, without refraction |
| Eye film `0x2B188360D9` | 2         | Ported                     |
| Other                   | 58        | Plain textures as before   |

The other 58 are:

- skin `0x841DC11F9`, which also has a detail albedo and normal (not ported);
- hair `0x3051C028`, Kajiya-Kay (not ported);
- weapons;
- the legacy class-15 materials, which have defines but no code record.

Across all 17 cached heroes, `build.json` reports eyes on 16 and films on 4 (Tubarão, Noor, Denari,
Solid Snake). Mute's head has no eye material.

### Eyes

Unit 39 drew the atlas as colour, so the eyes rendered green and yellow. Means over the eye half after
the bake, in sRGB 0–1:

| Eye material   | Operators         | Iris                            | Sclera             |
| -------------- | ----------------- | ------------------------------- | ------------------ |
| `0x5D8C7C62A9` | Tubarão, Noor     | 0.32 / 0.25 / 0.18 (brown)      | 0.65 / 0.53 / 0.52 |
| `0x57AEC09778` | Maestro, Thermite | 0.39 / 0.30 / 0.22              | same               |
| `0x57AEC097D8` | Gridlock, Ash     | 0.40 / 0.41 / 0.32 (grey-green) | same               |
| `0x57AEC097A6` | Ela               | 0.28 / 0.35 / 0.38              | same               |
| `0x57AEC098B6` | Blitz             | 0.39 / 0.43 / 0.44 (grey-blue)  | same               |

- In the operator art the eyes are a few pixels across, too small to measure.
- In the offline close-up of Gridlock (`after\eyes_161356251753_before_after.png`), yellow-green eyes
  with cyan rims become grey-green irises in a pinkish-white sclera.

### Clothing and skin against the operator art (`<cache>\ui\operators\`)

Mean linear luminance per region in the front look, relative to the face skin (skin = 1.00). The skin
material is not layered and did not change. "After" is the literal port. The art panel is in the same
image (`after\look_<hero>.png`).

**Tubarão**

| Region | Before (unit 39) | After | Art  |
| ------ | ---------------- | ----- | ---- |
| Pants  | 0.73             | 0.38  | 0.05 |
| Vest   | 3.00             | 1.32  | 0.19 |
| Sleeve | 1.41             | 0.64  | 0.51 |
| Beret  | 0.42             | 0.15  | 0.17 |

**Gridlock**

| Region | Before (unit 39) | After | Art  |
| ------ | ---------------- | ----- | ---- |
| Pants  | 0.78             | 0.49  | 0.15 |

- In every measured region the port moves the gear towards the art. The sleeve is close and the beret
  is on target.
- The art has strong directional light and shadowed legs, so its ratios are lower bounds rather than
  targets.
- I could not measure Gridlock's vest and shirt cleanly: the art boxes hit pouches and highlights.

**Why it darkens.** Most layers use the 8×8 camo placeholder, value 128 flagged sRGB, which is linear
0.216. The shader's overlay gives overlay(0.216, d) = 0.43·d. A neutral tint therefore darkens a masked
region to 0.43× in linear terms. If the game sampled the placeholder as linear 0.5, the overlay would
be neutral and the result close to unit 39's bake. The data does not say which. I kept the literal
reading because the art supports it (see Decisions).

### Detail normals

Mean change of the normal per layered material with detail maps, from `build.json`:

| Operator         | Layered materials with detail | Mean change |
| ---------------- | ----------------------------- | ----------- |
| Thermite         | 7                             | 0.86°       |
| Maestro          | 7                             | 1.15°       |
| Ash              | 7                             | 1.72°       |
| Tubarão          | 9                             | 2.14°       |
| Gridlock         | 6                             | 2.48°       |
| Noor             | 8                             | 4.73°       |
| Blitz, Ela, Mute | 0                             | —           |

Blitz, Ela and Mute have no layered detail maps: their gear is class 15 or "other". The change shows
up as cloth weave and stitching under grazing light, for example the texture on Tubarão's beret in
`compare\face-p0-t30.04.png`.

### Normal map convention

Base normal maps are standard GL (+Y). On two of Blitz's maps (`0xA87160A46`, `0xA87164C0E`), the
Laplacian of the height rebuilt from the decoded normals correlates −0.38 / −0.42 and −0.41 / −0.38
with the cavity channel. Creases are cavities, so the decode is the right way up. No change was
needed.

### Blitz (goal 3)

The goal was to find what the game uses for his jeans and helmet.

- **What is in the data.**
  - His body materials are class 15 ("legacy"). Their ShaderDefines records have defines but no code
    record. In all 17 heroes no class-15 material has code, so there is no pixel body to port.
  - The two colours unit 39 found (A @170, B @186) are 0.5 grey on every Blitz material.
  - An olive colour at payload offset 238 matches the ear cups, not the jeans.
  - The helmet in the art is near-black (37–57 sRGB).
  - His head's one layered material (`0xA87160AA6`, layer 1 tint 0.30, mask from the diffuse alpha) now
    goes through the layered port.
- **Decision.** Nothing in the data says how class-15 tints are combined, so his body keeps unit 39's
  legacy bake, which is still a guess (see Known gaps). I did not invent a tint.

### Missing default skins (goal 4)

Probe: each weapon item's skin sets, with their skin count and the default skin's appearance and
materials.

| Weapon (item)                               | Weapon skin set `0x8AA20BD3`                       | Binding materials                                          |
| ------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------- |
| Gridlock slot 3 (`238373641090`)            | `0x37802CD0F0`: 0 skins                            | 1, the shared ID material `0x5F82132EC` (8×8 placeholders) |
| Mute slot 2 (`238373641790`)                | `0x37802CCD6E`: 0 skins                            | 1, the same ID material                                    |
| Maestro slot 3 (`238373641569`)             | `0x37802CCAD8`: 0 skins                            | 2: one real material, the second the ID material           |
| Their working weapons, e.g. Gridlock slot 2 | 194 skins, exactly one default (class-19 material) | —                                                          |

- **Other sets.** Each item also lists 11–12 `0xF547EDC2` sets with 201 skins and one default each. They
  are the same eleven default skins (`0x411CD8CB38`, `0x411CD8CB0D`, …) on every weapon, Gridlock's
  primary included, so they are shared (attachment) skins, not the weapon body. Using one would paint the
  weapon with another model's texture.
- **Remaps.** The weapons' containers have no remap records (`remaps 0` in `build.json`).
- **Result.** The data has no default look for these slots. They stay untextured (neutral grey), as
  before.

### Cost

- **GLB size** grew where detail normals and eyes were baked. The baked normal maps are full-detail
  PNGs that compress worse, and the eye maps and matcaps are new.

  | Operator         | Before    | After     |
  | ---------------- | --------- | --------- |
  | Tubarão          | 26 MB     | 43 MB     |
  | Gridlock         | 23 MB     | 32 MB     |
  | Maestro          | 23 MB     | 32 MB     |
  | Ash              | 21 MB     | 30 MB     |
  | Thermite         | 25 MB     | 33 MB     |
  | Noor             | 19 MB     | 30 MB     |
  | Blitz, Ela, Mute | unchanged | unchanged |

- **Build time** at tier 2: 1.6–18 s per operator. The cache warm run built 17 heroes one after the
  other; the slow ones are those with layered gear. Unit 39 reported 0.6–2.6 s at tier 1. The extra
  time is the per-texel bake in JS (layered colour at up to 2048², detail normals at up to 1024²). It
  is paid once per hero per build version.
- **Render cost.** Draw calls and triangles are unchanged: 786 draws, 3,630,410 triangles at the end of
  both close-up runs (same frames). The eye chunk adds one `textureLod` on eye and film pixels only.
  The frame-cost specs are below.

## E2E evidence

All under `%TEMP%\r6-e2e\48\`. Nothing here is committed: the HUD shows player names.

### Real-data close-ups

Spec: `apps/desktop/e2e/48-characters-detail.spec.ts`. Round: Outback R02. 1600×900, high preset.
Players 0–9 at t = 30.04 s (preparation; attackers are drones) and 60 s.

- **Camera.** For each player the spec follows the player in first person to read the eye position and
  view direction. It then places the free camera 0.55 m in front of the face (`face-…`) and 1.8 m away
  at chest height (`body-…`). A map raycast turns the camera around the head in ±30° steps when a wall
  is in the way.
- **"Before".** Taken by the same spec in a temporary detached worktree at `phase4-close` with
  its own cache copy (`assets-before`). Both runs logged the same camera poses, so the frames match.

| Folder          | Contents                                   |
| --------------- | ------------------------------------------ |
| `shots-before\` | 40 shots, `phase4-close`                   |
| `shots-after\`  | 40 shots, this branch, cache `assets` (v7) |
| `compare\`      | The 40 pairs, before \| after, centre crop |

What the pairs show:

| Pair                                   | Before                               | After                                                                                                      |
| -------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `compare\face-p0-t30.04.png` (Tubarão) | Glowing yellow eye                   | Dark eye with a matcap catchlight through the film; weave visible on the beret                             |
| `compare\face-p2-t30.04.png` (Maestro) | Yellow eyes behind the goggles       | Brown irises, white sclera, catchlights from the matcap                                                    |
| `compare\face-p3-t30.04.png` (Ela)     | Yellow-green eye glint under the cap | Eye in shadow, as the lighting dictates                                                                    |
| `compare\face-p5-t60.png` (Ash)        | "FBI" a darker tint of the cap       | Cap darker, "FBI" light, as in her art (the letters are outside the mask, the cap is a neutral-tint layer) |
| `compare\body-p0-t60.png` (Tubarão)    | Lighter vest and pants               | Darker vest and pants, as in the art                                                                       |

### Offline looks

Made with `bun src/cli.ts character look …`.

| Folder    | Contents                  |
| --------- | ------------------------- |
| `before\` | `phase4-close` cache GLBs |
| `after\`  | This branch               |

- `look_<hero>.png`: front, back, art.
- `look_<hero>_eyes.png`: eye close-up.
- `eyes_<hero>_before_after.png`: the same eye framing on both. The best one is Gridlock,
  `eyes_161356251753_before_after.png`. For Thermite the goggles cover the eyes; for Blitz the fit
  catches the helmet.
- `compare\boxes_gridlock.png`: the measured region crops.

### Logs

- `after\build.log`: per-eye iris / sclera means.
- `warm.log`: the v7 build of all 17 heroes.
- `real-tests.log`: R6_REAL forge tests.
- `perf-run.log`: 24-engine + 46-frame-cost.
- `ab\`: the interleaved stress runs, base vs branch (`summary.txt`, `<round>-<side>.json` / `.log`).

### Frame cost

`apps/desktop/e2e/24-engine.spec.ts` and `46-frame-cost.spec.ts`, thresholds unchanged. Log:
`perf-run.log`.

| Spec / test                            | Result                                                 |
| -------------------------------------- | ------------------------------------------------------ |
| 24 › mock MapScene                     | Pass                                                   |
| 24 › WebGL context loss → restore      | Pass                                                   |
| 46 › stress scene: per-pass frame cost | Pass                                                   |
| 46 › CPU profile, real round           | Skipped (opt-in, as at the base)                       |
| 24 › stress scene holds 60 fps         | **Fail on this machine, and on the base the same way** |

The stress run happened while units 47 and 50 ran their e2e suites: total CPU was at 90–100 %, and
the first run measured 31 fps on the aerial orbit. To separate load from my change, I ran the stress
test interleaved on `phase4-close` (worktree `base-wt`) and on this branch, two rounds each
(`ab\<round>-<side>.json`, `ab\summary.txt`). fps is the 5 s average; ms is the synced bench.

| Run      | Aerial fps / ms | Street fps / ms | Inside fps / ms | Draw calls (a / s / i) | Triangles (street) |
| -------- | --------------- | --------------- | --------------- | ---------------------- | ------------------ |
| 1 base   | 15.4 / 37.5     | 9.9 / 68.4      | 24.4 / 25.9     | 1215 / 1271 / 879      | 9,964,346          |
| 1 branch | 18.1 / 41.1     | 19.3 / 39.0     | 22.8 / 28.8     | 1217 / 1271 / 879      | 9,964,346          |
| 2 base   | 19.7 / 37.9     | 18.9 / 36.2     | 27.1 / 21.6     | 1217 / 1273 / 881      | 9,964,350          |
| 2 branch | 21.0 / 37.7     | 17.4 / 39.7     | 22.3 / 32.4     | 1216 / 1271 / 879      | 9,964,346          |

- Both sides fail all four runs.
- Draw calls and triangles match (the aerial orbit's ±2 depends on timing).
- fps overlaps between the sides.
- The stress scene is a mock map with no character GLBs: `sys:characters` 0.00 ms in the profile.
- Plain character materials compile to the same fragment text and keep the `r6-rim` program key. Only
  materials with `extras.r6.shader` get the eye chunk.

The 60 fps threshold needs a quiet machine. I could not get one while the other units' suites were
running. The coordinator should rerun it on merged main.

## Decisions (made without asking)

1. **Literal camo placeholder (sRGB 128 → linear 0.216).** The data flags the placeholder sRGB. The art
   is darker than either reading, and the literal one is closer in all measured regions. The
   alternative (neutral) is one constant in `layers.ts` (`camoFlat`).
2. **Matcap y flipped.** The game's view-space y sign is not in the data. The matcaps' catchlights sit
   in the upper half of the texture, so the flip makes them reflect from above, as in the art.
3. **Depth fade baked per vertex.** The game reads the depth buffer behind the film. The film sits on the
   eye, and the nearest opaque surface is the eyeball or lid, so per-vertex distance to the model's
   own opaque triangles gives the same fade without a depth pre-pass.
4. **Refraction left out.** The iris parallax needs the BC6H `EyeMidPlaneDisplacement` map and a
   view-dependent offset in the renderer. That is a third shader path for a few pixels at viewing
   distance.
5. **Texture cap at load.** The cap reuses the preset's existing `maxTextureSize`, so the cache holds
   one build at full size. Lower presets downscale in the renderer.
6. **Blitz and the missing skins stay as they were** (no data, see above).

## Contract changes

None to shared contracts (`packages/shared`, IPC, the cache manifest format).

Forge-internal and additive only:

- `CharacterDeps.readShader?`;
- `MaterialInput` gains `emissivePng`, `metallic`, `roughness`, `depthFade`, `extras`;
- `CharacterBuildInfo.materials` gains `eyes`, `films`, `detailNormals`, `detailAngle`;
- `bakeLayerTints` is replaced by `bakeLayered` / `bakeDetailNormals`. It had no users outside
  `packages/forge/src/character`.

The GLB now carries `extras.r6` on eye materials. Renderers that ignore extras draw eyes with the
baked albedo, which is already correct without the matcap.

## Integration needs

- `features/characters/assets.ts` now imports `getSettings` (`../../data`) and `qualityOf`
  (`../engine/quality`) to read the preset's `maxTextureSize`. Both are read-only imports; nothing
  outside the owned paths was edited.
- New e2e spec `apps/desktop/e2e/48-characters-detail.spec.ts`. It is opt-in (`R6_REAL=1`,
  `R6_SHOTS_ROUND`) and skips in normal runs.
- Cache: build version 7 rebuilds every cached character on first open (1.6–18 s per hero at tier 2).
- Unit 49 (locomotion) shares `features/characters/`. This unit touched only `materials.ts`,
  `assets.ts` and a new `materials.test.ts` there.
- Rerun `24-engine.spec.ts` › stress scene on a quiet machine after the merge. Here it failed on
  `phase4-close` and on this branch alike, under the other units' load (see Frame cost).

## Known gaps (still guesses or not ported)

- **Eye refraction** (iris parallax) is not reproduced; the iris is drawn on the eye surface.
- **Film depth fade** is the distance to the model's own opaque triangles, not the depth buffer.
  Another character or the map behind a film never fades it. Films are only on the eye, so that does
  not occur in practice.
- **Matcap y sign** is inferred (Decision 2).
- **Camo placeholder colour space** (Decision 1). If a later finding shows linear sampling, the layered
  gear will be ~2.3× brighter in masked regions.
- **Blitz's body (class 15)** is still unit 39's tint bake. There is no shader code in the data for
  class 15.
- **Missing default skins** (Gridlock slot 3, Mute slot 2, Maestro slot 3's second material): no data.
- **Skin and hair shaders** are not ported: skin `0x841DC11F9` detail albedo / normal, and the hair
  anisotropic highlights `0x3051C028`.
- **Spec decode** (`UM_DecodeSpecularMap`) is an engine function, not in the data. R = metal,
  G = gloss, B = cavity is still unit 39's reading, now confirmed only by the cavity / Laplacian
  correlation.
- **`AutoExposureFactorDiv`** on the eye params is 1 in all materials and is not applied.
- **Bake time** grew (see Cost). The bakes are plain JS loops and could move to a worker or WASM if
  first-open time matters.
