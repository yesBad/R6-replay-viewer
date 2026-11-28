# Unit 38 — lighting, sky and the image pipeline

The map used to be lit by a flat hemisphere light, a fixed sun and a fill light, with ACES on the
canvas. It now uses the game's own lighting data where the forges have it, and estimates where they
do not:

- the map's **realtime lights** (lumens, colour, range, cones, artist clip boxes);
- the **baked DDGI global illumination** (RTXGI probe volumes, decoded from blob `0xDA9D16FF`);
- a **sun and sky estimated from the GI**;
- a prefiltered **sky environment map**;
- **metered partial eye adaptation**;
- an **HDR post chain**: SSAO, bloom, ACES, grade, vignette.

Quality presets scale all of it. Research notes: [`docs/research/lighting.md`](../research/lighting.md).

## What was built

### Forge (`packages/forge/src/lighting/**`, builder hook)

- **`lights.ts`**: parses light entities (component `0x0D6DBCA9`) into `MapLight`:
  - point / spot, position, direction (local +Y), linear RGB, lumens, range, source radius, cones;
  - the clip box (last AABB `0x6B2336E6`, world AABB);
  - `bakeOnly` for GI fill lights above 20,000 lm.
- **`gi.ts`**: GI manager links (`0x45D40DE0`), volume entities (`0xF385E96C` + spacing tag
  `0xC624543E` + bake parameters) and the GI blob:
  - irradiance BC6H atlas, RG16F distance atlas, RGBA16F probe data, 48-byte trailer;
  - `volumeFrame` / `volumeSpacing` place the grid.
- **`bc6h.ts`**: BC6H UF16 decoder (CPU, about 5.4 µs per block) and half ↔ float.
- **`sky.ts`**:
  - `IrradianceReader`, decoding E = 2π·stored^γ in any replay direction;
  - `estimateSky`: sun azimuth from the horizon asymmetry of the coarse volume's top layer, plus the
    sky and ground colour;
  - `probeSummary`: 3 RGBA16F texels per probe (E up, E down, mean horizontal E) for the CPU.
- **`extract.ts`**: `extractLighting` / `readMapLighting` pack everything into `lighting.json` +
  `lighting-gi.bin` (16-byte aligned sections; volumes finest first).
- **`hook.ts`**:
  - `writeSceneLighting`, called once from `mapscene/builder.ts` (7-line hook after step 8). It writes
    the files and sets `manifest.lighting`, never fails a scene build, and adds the GI forges to the
    cache stamp.
  - `forgeLighting(forge)` is the `MapSceneSource.lighting` member for the install (declared by
    interface augmentation, so `mapscene/types.ts` is unchanged).
- **`version.ts`**: `LIGHTING_VERSION = 1`.

### Renderer (`features/engine/`)

- **`lightingData.ts`**: loads `lighting.json` + the bin on the `map` event and builds GPU atlases:
  - all volumes packed into one BC6H irradiance atlas (uploaded compressed, never decoded);
  - one RG16F distance atlas, resampled 16² → 8² per probe on low / medium / high (¼ memory, table-driven,
    RTXGI borders);
  - one probe-state texture and a volume table;
  - CPU probe summaries for exposure and for the ambient of objects at the camera.
- **`lightingShader.ts`**: the **global lighting hook**, `applyLightingHook(material)`. It wraps
  `onBeforeCompile` / `customProgramCacheKey` (so it composes with unit 37's map patch) and patches in
  after three's `lights_fragment_maps`:
  - DDGI diffuse (RTXGI trilinear × wrap shading × Chebyshev visibility, finest volume first, blended at
    edges) replacing three's ambient and the env-map diffuse inside volumes;
  - GI reflections (irradiance along R / π) for surfaces with roughness under 0.6; rougher surfaces
    reuse the irradiance along N, which halves the probe fetches on most of the map;
  - an ambient floor for tactical views;
  - the local-light pool through `RE_Direct`.

  All uniforms are shared objects, updated once per frame. The Engine applies the hook to everything
  passed to `renderer.compileAsync`, so the map's programs are compiled once, already hooked. The rig
  hooks characters, gadgets and the viewmodel itself.
- **`lightingPool.ts`**: the nearest or strongest N lights in the frustum per frame:
  - I = Φ/4π (Frostbite convention for points and spots) × lamp scale × adaptation;
  - view-space position and direction, clip box, cones;
  - 0.25 s fade-in; near-field clamp at 0.3 m.
- **`lighting.ts`** (`LightingRig`, same API for the map system):
  - **Sun** from the GI sky estimate, with a static shadow map fitted to the map core as before.
    Without a shadow map (low, or shadows off in settings) the sun fades with how open the sky is above
    the camera (GI probes). Otherwise it would reach interiors at interior exposure.
  - **Sky and haze**: an analytic dome, plus a fog tint from the GI sky.
  - **Sky env map**: a PMREM of the dome.
  - **Hemisphere fallback** from the GI at the camera.
  - **Eye adaptation**: partial, EV = EV_ext + 0.82·(EV_scene − EV_ext), key 0.2. It is metered on the
    GPU when the post chain is on. On low (no post chain) it is estimated from the probes plus the
    realtime lamps around the camera (`LightPool.lampIlluminance`), with the lamp weight fitted against
    the meter (below). It is folded into the light intensities, so unlit markers and outlines stay
    display-referred.
  - **Orthographic overhead**: exterior exposure plus an ambient floor (30 % of open-air irradiance).
  - **Object scan**: every 0.1 s, objects outside the map get the hook and `receiveShadow`, so an
    unshadowed character indoors is no longer lit by the full sun.
  - **Look-dev**: `engine.tune`.
- **`post/PostPipeline.ts`, `post/shaders.ts`**: HDR half-float target (MSAA 4, depth texture), then:
  - Alchemy SSAO (12 taps, half or full resolution) with a depth-aware blur;
  - bloom (soft-knee prefilter, 5-level down / up);
  - exposure meter (64×32 log-luminance mips → 1×1, async read-back);
  - composite: AO, exposure, bloom, ACES Hill fit (three's pre-scale), lift / gain / contrast /
    saturation, vignette, sRGB, dither.
- **`quality.ts`** gains `gi`, `giDistTexels`, `lights` and `post`. Existing fields are unchanged.

  | Preset | GI                                    | Lights | Post                              |
  | ------ | ------------------------------------- | ------ | --------------------------------- |
  | low    | irradiance + visibility (8² distance) | 4      | off, direct render (three's ACES) |
  | medium | same                                  | 8      | MSAA + bloom                      |
  | high   | same                                  | 16     | + SSAO ½ res                      |
  | ultra  | + visibility (16² native)             | 24     | + SSAO full res                   |

  Irradiance-only GI (`gi: 1`) is still available but no preset uses it. The 1 m interior probes next
  to exterior walls see the sky, about 400× the interior level. Without the visibility test that light
  leaks through the walls, and interior exposure turns those walls white (first final run, low).

- **`Engine.ts`**: creates the post chain and the `compileAsync` hook, passes quality to the rig, the
  post chain and the shader config, and feeds the meter back to the rig. Stats gain `lighting` and
  `post`. New e2e hooks: `engine.lighting`, `engine.tune`, `engine.setQuality`.

## Findings (numbers)

Details and tables are in [`docs/research/lighting.md`](../research/lighting.md).

- **Lights per map** (realtime / bake-only):

  | Map       | Realtime | Bake-only |
  | --------- | -------- | --------- |
  | Outback   | 227      | 69        |
  | Villa     | 572      | 87        |
  | Clubhouse | 484      | 80        |
  | Border    | 474      | 83        |
  | Oregon    | 301      | 72        |
  | Chalet    | 423      | 66        |
  | Kafe      | 540      | 63        |

  Lumens are real bulb ratings (120–3000 lm). 95–100 % of realtime lights have a clip box.
- **GI**: 8–21 volumes per map at 1 m and 4 m spacing (Clubhouse also 0.35 m); 38k–131k probes;
  42–144 MB per map. Placement is verified: 152 of 161 floor pairs agree within 0.3 m.
  - Irradiance decodes as E = 2π·stored⁵ (RTXGI gamma 5).
  - Open-sky irradiance is 0.02–0.08 (bake units).
  - Interiors are about 8.6 stops darker than the open sky: **lamps are not in the bake**.
- **No sun, sky, fog, exposure or grading data** in the map forges. The sun azimuth is estimated from
  the GI:

  | Map       | Azimuth | Sky asymmetry         |
  | --------- | ------- | --------------------- |
  | Outback   | 82°     | 4.4                   |
  | Villa     | 55°     | 4.6 (red sky, sunset) |
  | Clubhouse | 57°     | 2.15 (overcast)       |
  | Border    | 20°     | 5.1                   |
  | Oregon    | −143°   | 2.0 (dusk)            |
  | Chalet    | −38°    | 6.3                   |
  | Kafe      | 29°     | 9.9                   |

  Elevation, sun intensity and colour are heuristics (see the research notes).
- **Extraction**: 0.3–0.8 s per map, about 2.7 s including the probe summaries and opening the forge
  (Outback). A Clubhouse cold scene build with lighting took 48 s to first render.
- **Renderer load** (Outback, high): GPU atlases 78 MB (BC6H irradiance + 8² distance), built in about
  0.1 s; the 60 MB bin is fetched in 2.4–3.9 s.
  - `lighting.json` (84 KB) takes **10–20 s** to arrive after the `map` event, both times on a warm
    cache. The asset protocol is busy then, apparently with character and sound requests; see
    integration needs.
  - Until then the map shows the fallback sun and sky.
- **Unmetered exposure (low preset)**: 21 metered frames at high compared the GPU meter with the CPU
  estimate. They cover Outback and Clubhouse, interiors and exteriors (`calib-*` below).
  - Probes and sun alone were off by 1.85 stops RMS. Outback interiors read up to 3.9 stops too dark,
    because the lamps are not in the bake. The first final run over-exposed low interiors about 5×
    (`final-outback\low-t120-fpv.png`).
  - Adding the lamps around the camera with a fitted weight of 0.33 brings the error to 1.01 stops RMS
    (Outback 0.76). With the 0.82 partial adaptation, that is about 0.8 stops of exposure error.
  - Worst case: a Clubhouse view facing a dark corner, +3.1 stops. The estimate cannot see what the
    camera looks at.
  - Final build (`final3-*`): low's adaptation is 0.73–0.96× high's metered value on Clubhouse and
    0.3–2.1× on Outback interiors, against 5× before.
  - The white walls in the first low run came from two other causes, both fixed:
    - irradiance-only GI leaking exterior probes through the walls;
    - an unshadowed sun indoors (low has no shadow map).

## E2E evidence

Spec: `apps/desktop/e2e/38-lighting.spec.ts`.

- **Mock** (always runs): every preset renders, with post on medium and up, the right light and GI
  configuration, hooked materials and no console errors. Evidence is in
  `%TEMP%\r6-e2e\38\mock-presets.json`, plus `e2e/artifacts/38-lighting/mock-*.png`.
- **Real** (`R6_REAL=1 R6_38_ROUND=… R6_38_CACHE=…`): screenshots, lighting and post stats and an
  optional bench per view, look-dev variants (`R6_38_TUNES`), free-camera poses (`R6_38_POSES`) and
  pixel picks.

My copy of the seed cache is `%TEMP%\r6-e2e\38\assets`. Outback's lighting was injected into the cached
scene; Clubhouse was built cold with the source hook enabled temporarily (not committed).

| Shots (`%TEMP%\r6-e2e\38\shots\…`) | What                                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `outback-base\`                    | before: phase4 renderer, same views, poses and bench                                                                                            |
| `outback-v5\`, `outback-v6\`       | after: interior fpv / follow3p, overhead, exterior poses (`ext-ground`, `ext-high`; v6 compares key 0.16 / 0.22)                                |
| `outback-v3\`                      | debug: lamps only, clip boxes on and off                                                                                                        |
| `clubhouse-base\`                  | before (Clubhouse R01)                                                                                                                          |
| `clubhouse-v1\`                    | after (Clubhouse R01, fpv / follow3p / overhead, t60 / t120)                                                                                    |
| `final-*\`                         | first final build, high and low, with bench. Superseded: low over-exposed interiors, and the low t60 benches ran during the preset's map reload |
| `calib-*\`                         | exposure calibration: metered vs estimated scene luminance, high, t30–t150                                                                      |
| `final2-*\`                        | second build: lamp-aware estimate. Superseded: low interiors still white (GI leaks, unshadowed sun)                                             |
| `final3-*\`                        | **final build**, high and low presets, with bench (below). Low interiors match high (`low-t120-fpv.png` vs `high-t120-fpv.png`)                 |

`%TEMP%\r6-e2e\phase4\baseline\` holds the coordinator's before shots.

Judged against the Outback map art (`%TEMP%\r6-e2e\38\mapart-outback.png`, bright orange ground and hard
sun shadows):

- exteriors now show the orange desert, a blue-white hazy sky, sun shadows and dark foliage;
- interiors are warm and lamp-lit, with pools of light on brick and wood, instead of flat grey;
- the overhead view stays readable, with warm floors and sun shadows outside.

### Frame time (bench, GPU-synced ms per frame, 1600×900, same views)

`engine.bench`: 60 frames back to back with a `readPixels` sync after each (CPU + GPU, no overlap).

- **Before**: the phase4 renderer (`outback-base`, `clubhouse-base`), one run.
- **After**: the final build (`final3-*`). The "3 runs" column is the range for high over `final`,
  `final2` and `final3`; the high code differs between them only by the rough-surface fetch skip.

| Map       | View          | Before (high) | After, high | After high, 3 runs | After, low |
| --------- | ------------- | ------------- | ----------- | ------------------ | ---------- |
| Outback   | t60-fpv       | 18.1          | 20.1        | 16.0–22.9          | 20.2       |
| Outback   | t60-follow3p  | 18.7          | 22.2        | 21.2–26.9          | 17.6       |
| Outback   | t60-overhead  | 15.3          | 22.2        | 17.0–22.2          | 18.9       |
| Outback   | t120-fpv      | 16.4          | 22.1        | 17.6–22.9          | 18.1       |
| Outback   | t120-follow3p | 18.0          | 28.2        | 20.2–28.2          | 18.8       |
| Outback   | t120-overhead | 15.3          | 18.1        | 14.7–18.2          | 18.3       |
| Outback   | ext-ground    | 17.6          | 29.1        | 20.5–29.1          | 23.4       |
| Outback   | ext-high      | 17.3          | 33.4        | 21.6–33.4          | 24.0       |
| Clubhouse | t60-fpv       | 12.5          | 22.2        | 21.0–31.9          | 14.3       |
| Clubhouse | t60-follow3p  | 16.0          | 27.4        | 20.9–36.4          | 13.4       |
| Clubhouse | t60-overhead  | 8.9           | 16.2        | 13.5–24.5          | 8.8        |
| Clubhouse | t120-fpv      | 10.8          | 22.1        | 16.8–28.8          | 10.2       |
| Clubhouse | t120-follow3p | 14.1          | 28.1        | 19.0–30.7          | 11.3       |
| Clubhouse | t120-overhead | 11.7          | 23.6        | 23.6–29.5          | 14.8       |
| **Mean**  | 14 views      | **15.1**      | **23.9**    |                    | **16.6**   |

- **High costs about 9 ms more per frame (+58 %)** on these two maps. Draw calls are +12 (the post
  passes) and triangles are unchanged, so the cost is per pixel.
  - The GI shader runs on every lit fragment, overdraw included: up to 2 volumes × 8 probes ×
    (irradiance + visibility) fetches, halved on rough surfaces.
  - The HDR chain adds MSAA 4 on a half-float target, SSAO and bloom.
  - It was not profiled per pass.
  - Candidates: a depth pre-pass (so GI shades each pixel once), GI at half resolution, MSAA 2 on
    high.
- **Low costs about 1.5 ms more than the old high** while keeping GI with visibility and 4 lamps. It
  has no post chain and no shadow map.
- **The numbers are noisy.** The same high build moved up to 1.6× between runs on this machine, and
  the bench's unsynced pass moved with it, so machine load dominates. Treat differences under about
  30 % as noise.
- **Mock scene**, one session (`mock-presets.json`): low 1.37, medium 1.88, high 1.95, ultra 2.05 ms.

## Contract changes (additive)

- New `packages/shared/src/contracts/lighting.ts`, exported from `contracts/index.ts`:
  - types `MapLighting`, `MapLight`, `MapGiVolume`, `MapSkyEstimate`, `MapLightingRef`,
    `MapLightingView`;
  - an augmentation adding optional `MapSceneManifest.lighting?: MapLightingRef`.
- `MapGiVolume.summary?` (per-probe CPU summary view): a new optional field in this unit's own type.

No existing type changed.

## Integration needs

1. **Unit 34 / coordinator: enable the extraction.** In `packages/forge/src/mapscene/source.ts`
   `forgeSource()`, add `lighting: forgeLighting(forge),` (import from `../lighting/hook`). Also bump
   `FORGE_SOURCE_VERSION` (or fold `LIGHTING_VERSION` into it or into `MAPSCENE_BUILD_VERSION`) so
   existing scene caches rebuild with lighting. Until then the renderer runs the fallback sun and sky
   (the pre-unit look, re-tuned). I tested with exactly this two-line patch, which is not committed.
2. **Unit 35 (`mapLoader`) / main-process asset service: lighting arrives late.** `lighting.json`
   arrives 10–20 s after the `map` event because the protocol queue is busy. Options: load it with the
   manifest in `mapSystem`, fetch at higher priority in the asset service, or inline it in the
   manifest. Until then the first seconds after load use the fallback lighting.
3. **Units 26 / 36 (characters, gadgets, viewmodel): optional.** The rig hooks all standard materials
   outside the map and sets `receiveShadow = true` on them, so they get GI, lamps and sun shadows
   instead of an indoor sun. If a unit wants to opt out, it can set `userData.r6Lit = true` on the
   object before it is added.
4. **`check-owned`** may flag `docs/research/lighting.md`. The brief asks for it, but it is outside the
   `docs/units/38-*` pattern.

## Dependencies needed

None (three r187 only; no new packages).

## Known gaps

- **Sun, sky, fog and grading are estimates.** Only the sun azimuth and the sky and ground colours come
  from data (the GI). Elevation, sun strength and colour, haze density and the grade are tuned by eye
  against the map art. A dusk map (Oregon) or a red-sky map (Villa) gets a lower, warmer sun by
  heuristic.
- **The lamp scale is not calibrated.** Lamps are not in the bake, so lumens → bake units is set by a
  rule (an 800 lm lamp at 2 m ≈ the median interior irradiance). Metered exposure makes the absolute
  level matter little; lamp versus GI balance does.
- **Reflection probes are not identified.** Reflections come from GI inside volumes and the sky PMREM
  outside.
- **No shadows from local lights**; clip boxes stop most leaks. Only the sun casts shadows, and its
  shadow map is static (as before).
- **GI needs `EXT_texture_compression_bptc`.** It is skipped and reported in the stats when the
  extension is missing.
- **GI memory does not scale down on low.** Visibility is required (see the preset table), so low
  uploads the same 8² distance atlas as high: 78 MB on Outback. That was 17 MB without it.
- **Bake-only lights are excluded** (already in the probes).
- Light-pool selection can make distant lamps pop at the edge of the pool (a 0.25 s fade-in hides most
  of it).
- **Viewmodel**: the first-person weapon is lit by GI at the eye and can look dark in dim rooms.
- **A preset change reloads the map** (`mapSystem` reloads when texture size, anisotropy or AO change),
  and the lighting with it. During that reload the lighting bin took 23–26 s to arrive (the same
  protocol-queue contention as integration need 2), so the fallback sun and sky show meanwhile.
- Not compared against the hub videos; only the map art and knowledge of the game.
