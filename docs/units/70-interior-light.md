# Unit 70 — interior light

Phase-4 unit (branch `t3/70-interior-light`, base `phase4-fix`).

**The problem.** On the three registered hub frames (units 62 and 67: Clubhouse garage, Kanal control room,
Fortress hammam) the GI-lit walls and floors are +0.9 / +0.7 / +0.9 EV brighter in the game, and no single
GI scale closes it. The brief listed four candidates: reflection probes / the specular environment, the GI
probe decode, the interior exposure, and the material model's ambient specular.

What came out:

- **The game's per-pixel GI is the viewer's algorithm, term for term.** Its GI resolve compute shader is
  RTXGI's `DDGIGetVolumeIrradiance` plus a fallback outside the volumes. The only data-backed difference
  was the probe lookup bias: the game offsets the lookup point by each volume's own normal and view bias,
  which the viewer ignored. The viewer now uses them (`giBias`, default 1). On the three frames that moves
  regions by 0.09 EV at most.
- **The game's reflections are runtime captures plus screen-space reflections.** Its deferred resolve
  blends SSLR, box-projected local cube probes (a cube array, three oriented influence boxes per probe)
  and a global probe, all sampled along the reflection vector at every roughness. No probe placement or
  capture is in the map data. The viewer's stand-in (the probes' irradiance along R) can now cover every
  roughness, as the game's lookup direction does (`specRough` above 1). That moves the frames by 0.05 EV at
  most and adds the reflection fetches on every rough surface, so the default stays unit 38's 0.6
  (a judgement).
- **The exposure is not the gap on two of the frames.** Every hub frame is held at its map's minimum EV in
  the viewer. The garage and Kanal game frames have the viewer's exposed log-mean within 0.13 EV; their
  gap is contrast. The game's p5 … p95 spread is 6.4 and 10.8 EV against the viewer's 3.0 and 7.3. Fortress'
  frame sits 1.1 EV above the level its map's key allows, which no metering under the decoded model gives.
- **So what remains is content, not decode:** screen-space and local reflections, the occlusion and the
  probe contents the game builds at run time, and Fortress' hub-specific scene or exposure. None is in
  the data. No hand-tuned scale was added.

## What I built

| Change                                                                                                | File                                    | Source                                                                                               |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| The GI volume table carries each volume's normal bias (row 4 w) and view bias (row 5 w)               | `engine/lightingData.ts`                | data: the volume entity (+31 / +35 after the spacing tag)                                            |
| The DDGI lookup offsets the point by N · normal bias + V · view bias (`r6GiBiasData` = 1)             | `engine/lightingShader.ts` (`GI_FUNCS`) | the game's GI resolve (s00265: `desc[52]·N − camForward·desc[56]`)                                   |
| Reflections read the probes along R below `r6SpecRough` (a uniform; shipped 0.6, as unit 38 had it)   | `engine/lightingShader.ts` (`BODY`)     | the cutoff: unit 38 (judgement); above 1 = the game's lookup (s00504: probes along R, any roughness) |
| Tune keys `giBias` (1 = the data, 0 = unit 38's fixed 0.25 × spacing split 0.2 / 0.8) and `specRough` | `engine/lighting.ts`                    | —                                                                                                    |
| The sun-bounce relight's sampler shares the bias mode                                                 | `engine/lightingBounce.ts`              | —                                                                                                    |
| Spec 70: mock tune / shader check; real per-frame A/B/C (`cur`, `legacy`, `specR`) with region tables | `e2e/70-interior-light.spec.ts`         | —                                                                                                    |

No lighting-file change (the biases were already in `MapGiVolume.params`), so `LIGHTING_VERSION` stays 4.

## Findings

### The game's GI resolve (s00265 … s00284, `CSMain` 8 × 8, checkerboard half resolution)

Read from unit 57's disassembly (`%TEMP%\r6-e2e\57\shaders\dis\s00265.ll`). Per pixel:

1. The world position from depth. Pixels flagged in a per-pixel mask (with a cbuffer switch) use the camera
   position + forward · 0.1 instead (likely the first-person weapon).
2. Volumes come from a clustered list (80-byte items), front to back while the summed weight is below 1.
   Each volume's blend weight is RTXGI's with rotation and fade distances.
3. **Lookup point = P + N_g · desc[52] − F · desc[56]**, with N_g a second normal buffer (skipped when
   zero) and F the camera's forward vector. desc[52] / desc[56] are RTXGI's `probeNormalBias` /
   `probeViewBias` slots in `DDGIVolumeDescGPUPacked`.
4. Per probe (8): wrap weight ((dot(dir, N) + 1) / 2)² + 0.2. Chebyshev^3 with a floor that is a CPU constant
   (RTXGI: 0.05). The crush below 0.2, trilinear (floor 0.001), `irr^(γ/2)` blend, square — RTXGI's
   function term for term, which the viewer already implements.
5. × 2π, or × 2π / 0.91 when the volume's irradiance format (packed bits 20 … 22) is 0 (RTXGI's
   R10G10B10A2 compensation, +0.136 EV). The format is set on the CPU; the bake stores BC6H, not RTXGI's
   U32 format, so the viewer keeps 2π.
6. ÷ a per-volume float (desc[124], a field the game adds to RTXGI's desc). The volume entity holds no
   candidate that varies: the unread floats after the spacing tag are the same on all 81 volumes of six maps
   (Clubhouse, Kanal, Fortress, Villa, Outback, Calypso). +39 = 1, +48 = 0.25, +52 = 0.1. The rest are
   geometric (+27 max ray distance 5 … 10 000 m, +85 … +93 fade distances 1 / 1.5 / 10 m, +97 … +105 offsets).
   +68 is an integer 0 … 18 with repeats, likely a priority (the list order is set on the CPU). At the three
   frames' cameras exactly one 1 m volume plus the 4 m exterior volume (+68 = 0) cover the view, so finest-first
   and priority give the same order.
7. Where the volumes' summed weight stays below 1: a fallback octahedral probe (a 2D texture sampled at N,
   ×2π) blended by coverage, then beyond a far distance a smoothstep fade to a constant colour. Inside
   volumes neither applies: **there is no ambient or constant term in interiors.**
8. Output E / π to two targets (the checkerboard pair).

**The biases in the data** (+31 normal, +35 view; table in docs/research/lighting.md). Clubhouse uses
0.1 / 0.1 (0.05 / 0.1, 0 / 0.1), Kanal 0.025 / 0.025 or 0.08 / 0.025, Fortress 0.1 / 0.1 (0.01 … 0.5 /
0.025 … 0.1). Unit 38's fixed bias was 0.05 m normal + 0.2 m view on 1 m volumes. The game's view bias
uses the camera's forward vector; the viewer uses the per-pixel view vector (RTXGI's choice). They differ
only off-centre, by up to the half field of view.

### The game's reflections (deferred resolve s00443 / s00459 / s00504 / s00566 / s00584 / s00599)

- **SSLR** (`SSLR` 4,616 B, `SSLRMultiBlurProvider`): a blurred screen-space reflection buffer sampled
  at LOD 7 − 0.37 · log2(2 / max(0.02, g)⁴ − 2), × fade, a per-material enable bit (G-buffer alpha bit 32)
  and a cbuffer strength. It returns to scene units through the auto-exposure buffer.
- **Local probes**: a clustered list of 80-byte items and 192-byte records. Each record holds three
  oriented influence boxes with fades and matrices. Each probe is a box-projected (parallax-corrected) cube
  in a cube array (t52), at a roughness mip. They accumulate front to back; the remaining weight goes to
  **cube-array slice 1**, a global probe sampled along plain R = reflect(view, N) at LOD = roughness mip.
- Result: specular = (SSLR · envBRDF · w + (1 − w) · envBRDF · probes) · specular occlusion, with
  specular occlusion = sat(sat(AO + N·V)^sat(1.035 − 1.15 g) − 1 + AO).
- **Not in the data.** A class scan of Kanal's and Clubhouse's entities (13,144 / 13,833 entities; 106 /
  107 inline component classes) shows no component with three-box / fade layouts next to a texture
  reference. The candidates with tens of instances and no mesh are 0x47BEA731, 0x87DC064A, 0x1A63E3FE,
  0x98B697F7 and 0xC3B45850; their contents are identity matrices, flags or spline points. Unit 47 found
  no cube textures. The captures are most likely made at run time.
- In the viewer, the probes' irradiance along R / π stands in for the probe radiance inside GI volumes.
  Unit 38 used R only below roughness 0.6 (half the fetches); the game's lookup is R at every roughness.
  `specRough` (1.01 = every surface) makes that available; the default stays 0.6 (see the frame cost below).

### Exposure on the hub frames

Every hub frame is held at its map's minimum EV in the viewer (metered → adapted):

| Frame       | Map range / key | Viewer EV   | Exposed log-mean: game / viewer | In-range level (key) |
| ----------- | --------------- | ----------- | ------------------------------- | -------------------- |
| Garage      | 1 … 4 / 0.75    | 0.19 → 1    | −5.06 / −5.19                   | −4.12                |
| Kanal       | 0.5 … 1 / 0.6   | −0.69 → 0.5 | −5.94 / −5.94                   | −4.44                |
| Fortress    | 2 … 6.5 / 0.75  | 1.80 → 2    | −3.02 / −3.84                   | −4.12                |
| Calypso hub | 1.9 … 6 / 1     | 1.58 → 1.9  | (unit 60: mean L 0.060 / 0.060) | —                    |

(Uniform log-mean of the exposed luminance through the inverse SDR chain, 640 × 360; the viewer's
centre-weighted meter gives the same within 0.25 EV.)

- Garage and Kanal: both images sit about 1 … 1.5 EV under the in-range level, as a scene held at the
  minimum EV must, and their log-means agree within 0.13 EV. The exposure (scale + key at the minimum)
  is right there.
- Fortress: the game frame is 1.1 EV _above_ the key's level. Under the decoded model a scene can only
  be brighter than the key level when it is held at the maximum EV or the compensation is negative; Fortress'
  curve is empty and an interior cannot reach EV 6.5. The hub scene's exposure or post settings differ from
  the map's, or the frame is lit differently (its sun patches and shafts do not match the map's sun). Not
  in the data.

### Contrast, not level

Percentiles of exposed log2 luminance (p5 / p25 / p50 / p75 / p95):

| Frame    | Game                                   | Viewer                                | Spread p5 … p95 |
| -------- | -------------------------------------- | ------------------------------------- | --------------- |
| Garage   | −8.48 / −6.35 / −4.87 / −3.77 / −2.09  | −6.63 / −5.78 / −5.23 / −4.78 / −3.64 | 6.4 / 3.0 EV    |
| Kanal    | −12.25 / −7.20 / −5.39 / −4.09 / −1.49 | −9.11 / −6.97 / −5.96 / −5.28 / −1.83 | 10.8 / 7.3 EV   |
| Fortress | −5.20 / −3.81 / −3.04 / −2.09 / −0.97  | −5.34 / −4.35 / −3.90 / −3.31 / −2.41 | 4.2 / 2.9 EV    |

- The game's lit surfaces are brighter and its occluded ones (shelf cubbies, gaps, worn floor patches)
  darker; the ratio maps show both signs on every frame.
- Not a display transform. The fitted log slope game : viewer differs per frame (2.3, 1.2, 1.4). The
  videos are VP8 full range (`pc`, BT.601), and the frames use codes 0 … 255.
- Not the viewer's AO. `ao: 0` moves the frames by −0.06 … −0.08 EV, and the game's AO strength and power
  are CPU constants (`AO = 1 + x · (ao^z − 1)` on flagged materials).
- Not the GI lookup. The bias and the reflection direction move the regions by 0.09 EV at most (below).

## Before / after (spec 70, Outback R02 round, unit 70's asset cache, the final build)

log2(game / viewer) of the exposed luminance per region (spec 70's real part, `<id>-regions.json`).
`legacy` = `giBias 0, specRough 0.6` (unit 69's state), `shipped` = the data biases (`giBias 1`,
`specRough 0.6`), `R all` = the untaken option, the data biases plus R at every roughness
(`specRough 1.01`). Every variant is held at the same adapted EV (garage 1, Kanal 0.5, Fortress 2).

| Frame / region    | legacy | shipped | R all |
| ----------------- | ------ | ------- | ----- |
| Garage window     | 0.34   | 0.34    | 0.33  |
| Garage wallL      | 1.01   | 1.01    | 1.02  |
| Garage brickMid   | 1.31   | 1.31    | 1.28  |
| Garage stairWall  | 2.44   | 2.39    | 2.37  |
| Garage ceilR      | −2.12  | −2.12   | −2.12 |
| Garage tube       | −1.26  | −1.26   | −1.28 |
| Garage floorFront | 1.03   | 1.03    | 0.98  |
| Garage floorRight | 0.25   | 0.24    | 0.25  |
| Garage frame      | 0.12   | 0.12    | 0.11  |
| Kanal ceilLights  | 4.20   | 4.23    | 4.25  |
| Kanal ceiling     | 0.25   | 0.27    | 0.28  |
| Kanal screens     | 0.51   | 0.59    | 0.55  |
| Kanal windows     | 0.07   | 0.05    | 0.04  |
| Kanal deskFront   | 1.29   | 1.28    | 1.24  |
| Kanal partition   | 1.15   | 1.06    | 1.06  |
| Kanal floorMid    | 0.05   | −0.04   | −0.04 |
| Kanal wallL       | 0.80   | 0.78    | 0.77  |
| Kanal wallR       | 0.37   | 0.39    | 0.39  |
| Kanal frame       | 0.09   | 0.09    | 0.09  |
| Fortress wallL    | 0.49   | 0.49    | 0.49  |
| Fortress wallC    | 1.29   | 1.29    | 1.29  |
| Fortress wallR    | 1.20   | 1.20    | 1.20  |
| Fortress ceilL    | 0.64   | 0.65    | 0.65  |
| Fortress dome     | 1.26   | 1.24    | 1.26  |
| Fortress fountain | 2.01   | 2.01    | 2.01  |
| Fortress floorL   | 0.46   | 0.44    | 0.42  |
| Fortress floorR   | 0.98   | 0.99    | 0.99  |
| Fortress stairs   | 0.31   | 0.33    | 0.34  |
| Fortress frame    | 0.82   | 0.82    | 0.83  |

- The data biases help most where the fixed bias overshot: Kanal's partition (−0.09 EV) and floor (0.05 →
  −0.04), and the garage's stair wall (−0.05).
- One region gets clearly worse. Kanal's `screens` moves 0.08 EV further from the game. The region is
  mostly dark monitor glass. It is smooth (below roughness 0.6), so it reflects the probes along R and
  follows the lookup point. That is an inference: the bias changes only the GI and reflection terms.
- Every other region moves by 0.05 EV at most, and none gets worse by more than 0.03 EV.
- The whole frames do not move (0.12 / 0.09 / 0.82 → 0.12 / 0.09 / 0.82), and neither does the metered EV.
- The spec 62 workbench on the earlier ternary build gave the same changes within 0.02 EV. Its absolute
  values differ from spec 70's by up to 0.04 EV (garage floorRight).
- The ratio maps (`legacy` against `shipped`, `%TEMP%\r6-e2e\70\an\pairs\bias-all.png`, not committed)
  show soft changes, the largest at Kanal's desks, partition and floor edges, and no seams or leaks.

Exteriors (spec 62 workbench, same round and cache; whole-frame mean linear display luminance, unit 53's
metric; change against legacy):

| Frame       | Game  | legacy | shipped | Δ         | R all  | Δ         |
| ----------- | ----- | ------ | ------- | --------- | ------ | --------- |
| Outback art | 0.175 | 0.1857 | 0.1855  | −0.002 EV | 0.1855 | −0.002 EV |
| Calypso hub | 0.060 | 0.0595 | 0.0603  | +0.019 EV | 0.0618 | +0.055 EV |
| Villa art   | 0.063 | 0.0469 | 0.0470  | +0.003 EV | 0.0470 | +0.003 EV |

Each exterior moves by 0.02 EV at most, so unit 60's exposure RMS (0.11 EV on its masked means) moves by
less than 0.02 EV and stays inside the 0.09 EV tolerance of its value. Calypso's hub, the frame that moves,
goes from −0.01 to +0.01 EV against the game (+0.04 EV with R everywhere). Villa's −0.42 EV under this
unmasked metric is the same in unit 60's own render; unit 60 scored it masked. The emitter regions of the
interior frames move by 0.04 EV at most (the garage window and tube 0.00, Kanal's windows −0.03, its ceiling
lights +0.04). The bias does not touch the emissive term, so units 66 and 67's K and C_scene fits are
unaffected.

### Frame cost

`bench` from the workbench: 150 frames per variant, four interleaved rounds, 1600 × 900, quality high.
Medians in ms, on a loaded machine (round-to-round noise ±2.5 ms):

| Frame  | legacy | shipped | R all | Draws | Triangles |
| ------ | ------ | ------- | ----- | ----- | --------- |
| Garage | 16.31  | 16.19   | 16.49 | 916   | 5,454,979 |
| Kanal  | 21.58  | 20.74   | 22.01 | 967   | 4,138,569 |

Draws and triangles are identical across the variants. The biases add no fetch: they replace a constant
with two table reads (row 4 w and row 5 w) from texels the volume fetch already loads. R everywhere adds one
BC6H irradiance fetch per probe on every rough fragment inside a volume (8 per volume, up to 16 with two
volumes blended; the distance fetch is shared), which the bench cannot resolve within its noise. Its gain
is 0.05 EV at most. So the default stays 0.6 (a judgement).

### Shader compile time

`e2e/compile-probe.spec.ts` (after master's a2db4c3), the largest lit program of the mock map (100,091
characters of GLSL). It reports compile + link in ms in a fresh WebGL2 context (ANGLE / D3D). `legacy`
substitutes unit 70's two shader lines back to the base text (the bias and the roughness cutoff), so its
translated HLSL is byte-identical to the base program's. Each rep compiles current, legacy, legacy, current;
the table gives medians of 15 reps per pass:

| Pass | current A / B | legacy A / B | Paired current − legacy (A, B) | base · fx0 · fx1 (probe's own) |
| ---- | ------------- | ------------ | ------------------------------ | ------------------------------ |
| 5    | 672 / 657     | 665 / 668    | −7 / −5                        | 686 · 298 · 699                |
| 6    | 656 / 656     | 654 / 658    | −1 / −7                        | 659 · 309 · 703                |

The same program compiled twice in a rep differs by −20 … +23 ms (paired medians), so the change is below
what the probe resolves: **no added compile time**. The translated HLSL shows why. It is the base
program with two lines changed (a `lerp` in the bias, `roughness < _r6SpecRough` for `< 0.6`) and two new
uniforms. There is no new branch, loop or array (51,967 → 52,189 characters).

A first version selected the bias with a ternary, which ANGLE emits as an `if / else` on a uniform inside
the volume loop. It timed within noise too: passes 1 … 3 gave paired −7 / +6 / +3 ms, and pass 4
(balanced, but on a loaded machine with every program 40 % slower) gave +24 ms. Unit 70 still replaced it
with a `mix` so the lit programs keep the base control flow. With `r6GiBiasData` exactly 0 or 1 the result
is identical. The frame-cost bench above ran on the ternary version; the `mix` adds about ten ALU
operations per volume sample, below the bench's resolution.

## E2E evidence

All runs are on the final build (unit 70 merged with master a2db4c3), with `--retries=0`. Real parts use
the Outback R02 round and a copy of the asset cache (`%TEMP%\r6-e2e\70\assets`). None of the outputs is
committed: replay renders show player names.

| Spec                     | Part     | Result         | Evidence                                                                                                                                                             |
| ------------------------ | -------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 70 interior-light        | mock     | passed (17 s)  | `apps/desktop/e2e/artifacts/70-interior-light/mock-{legacy,specR,cur}.png` (git-ignored)                                                                             |
| 70 interior-light        | real     | passed (5.1 m) | `%TEMP%\r6-e2e\70\spec\{ch-garage,kanal-control,fortress-hammam}-{cur,legacy,specR}.png`, `-regions.json`                                                            |
| 38 lighting              | mock     | passed (34 s)  | quality presets, light pool, GI shader config                                                                                                                        |
| 38 lighting              | real     | passed (2.3 m) | `%TEMP%\r6-e2e\70\real-38\high-t{60,120}-{follow3p,fpv,overhead}.png`, `stats.json`                                                                                  |
| 47 lighting-match        | real     | passed (4.8 m) | `%TEMP%\r6-e2e\70\real-47\t{30.04,60,90}-{follow3p,fpv,overhead}-{data,legacy}.png`                                                                                  |
| 53 lighting-reference    | real     | passed (1.4 m) | `%TEMP%\r6-e2e\70\real-53\evidence.json` (no refs file: the round loads, no shader errors)                                                                           |
| 62 interior-match        | real     | passed (1.4 m) | `%TEMP%\r6-e2e\70\real-62\evidence.json` (the same)                                                                                                                  |
| compile-probe (master's) | 6 passes | passed         | `%TEMP%\r6-e2e\70\compile\times.json`, `%TEMP%\r6-e2e\70\compile\run{2..6}\times.json` (passes 5 and 6 on the final build), HLSL in `%TEMP%\r6-e2e\70\compile\hlsl2` |

- Spec 70's mock renders are identical across the variants, as they must be: the mock scenes carry no GI.
  The spec checks that the tune keys reach the rig and that the hooked shaders compile and link with each.
- Spec 70's real part records no shader errors (`evidence.json`). The whole-frame scores stay under its
  1.5 EV bound (0.12 / 0.09 / 0.82).
- I read the three frames' renders, the ratio maps and a sample of the Outback views (spec 38 overhead at
  t120, spec 47 follow at t60 and first-person at t90). None shows a seam, leak, black probe cell or NaN.
- Specs 57 and 60 have no e2e files.
- Outback's map compile wait in spec 47 is 14.5 s on the merged build.

## Contract changes

None. The biases were already in `MapGiVolume.params` (`normalBias`, `viewBias`).

## Integration needs

- **Coordinator:** `engine/lighting.ts` gained two tune keys (`giBias`, `specRough`) and two uniform writes
  next to `r6GiScale`; unit 69 shares the file.
- **Coordinator, ownership:** `check-owned 70` flags one file, `engine/lightingData.test.ts`. It is the unit
  test of the owned `lightingData.ts` but falls outside the `lighting{,Data,…}.ts` glob. Its GI-atlas test
  asserted unit 38's constant in row 4 w (0.25 × spacing), which the volume's normal bias now replaces. The
  edit swaps that one assertion for the two bias slots (row 4 w, row 5 w).
- **Unit 69 (scene emissive) / decals:** Kanal's ceiling band (+4.2 EV) and the garage tube (−1.26 EV) are
  emitter and reflection questions, not GI. The game's Kanal floor carries dark dirt and water decals the
  viewer's floor lacks (floor patches −1 … −2 EV in the ratio map).

## Known gaps

- **Reflections (not in the data):** SSLR and the local box-projected cube probes. The probes are
  captured at run time; their positions, boxes and influence volumes are not in the map data. The viewer
  keeps the probes' irradiance along R. A screen-space pass would need a G-buffer (normal, roughness, F0)
  the forward renderer does not write.
- **Contrast (not in the data):** the game frames' lit surfaces are brighter and occluded ones darker
  (spread 2× the viewer's on the garage). The game's AO radius, strength and power are CPU constants.
  The probe contents after the game's run-time update are not observable either. Any contrast or GI
  gain would be a hand-tuned scale.
- **Fortress' level (not in the data):** the hub frame is 1.1 EV above what its map's exposure allows.
  The hub scene's exposure, post settings and sun are not known.
- **Kanal's monitor glass (not in the data):** with the data biases the `screens` region reads 0.08 EV
  further from the game. The viewer reflects the probes there; the game reflects SSLR and the local probes,
  which are not in the data. The biases stay, because they are the data (a judgement over one region).
- **The garage ceiling (−2.1 EV, bake):** its probes hold about 4× what the game frame implies (unit 67);
  unchanged.
- **The GI format factor (judgement):** 2π / 0.91 applies to the game's format-0 volumes, a CPU flag; the
  bake is BC6H, so the viewer keeps 2π.
- **View-bias direction (judgement):** the game uses the camera's forward vector, the viewer the per-pixel
  view vector (RTXGI's); they differ only off-centre.
- **Volume order (judgement):** the game's list order is set on the CPU (likely field +68); the viewer
  keeps finest-first, which agrees on all three frames.
