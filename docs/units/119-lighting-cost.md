# Unit 119: lighting update and lighting GPU cost

Branch `batch/119-lighting-cost`. Part of the 60 fps batch (units 110–122). Goal: cut the lighting rig's
per-frame CPU work (`engine.profile` section `lighting`: the light pool, the cluster binning and the light
texture upload) and two GPU costs of the lit frame, without changing what is drawn.

| Switch        | Default | What                                                                                                                           |
| ------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `lightCost`   | on      | CPU, same lists: grid frustum test, candidate and cluster lists reused while nothing changed, fewer cells tested, upload diff. |
| `giGammaSkip` | on      | GPU: a GI volume stored at gamma 2 (the relit sun-bounce atlas, the default) skips the per-probe `pow( rgb, 1 )`.              |
| `skyLate`     | on      | GPU: the sky dome is drawn after the opaque world at the far plane, depth-tested, instead of first under everything.           |

`engine.experiment({ reset: true })` restores the defaults; the result carries the three states. The switches
live in `engine/lightingCostFlags.ts` and are set by `engine/lightingCostSwitches.ts`.

**Result.** The `lighting` section drops about 0.25 ms a frame (about 18 %) in a played real round, and to
about a tenth while the camera is still. Spec 86 shows no visible change with any switch flipped. The GPU
switches are below the noise of a shared GPU and stay on because they cannot cost anything (see Numbers).

## What changed

### Light pool (`engine/lightingPool.ts`, `lightCost`)

Every frame `LightPool.update` frustum-tested every map light (430–660 on the corpus maps), sorted the
candidates, faded every light and wrote the frame's records.

- **Grid.** `setLights` bins the lights by position into 16 m columns (CSR lists, at most 64 × 64), each cell
  with the union of its lights' influence boxes and of their range-sphere boxes. A cell whose union misses the
  frustum is skipped. three's `intersectsBox` takes each plane's farthest box corner, which is no nearer for a
  box that holds another, so no candidate is lost. Lights at a non-finite position sit in no cell and are
  tested every time, as the full scan did.
- **Reused candidates.** The candidate list (and its scores) is kept while the frustum matrix, the camera
  position, ortho and clip are the same as the last frame's.
- **Same order.** Equal scores keep the pool order (`score` then index), which is what the stable sort over
  the pool order gave.
- **Fades.** Only last frame's picks can hold a fade; every other light is at 0 already, so only those are
  visited instead of every light.
- **Rank.** Each record carries `rank` = intensity × fade × luminance of the colour, without the exposure
  (`scale`). The cluster cap ranks with it (below), so the lists do not change while the exposure moves.

### Cluster build (`engine/lightingClusters.ts`, `lightCost`)

`LightClusters.build` projected each listed light's box, visited every cell of its screen rectangle × slice
range (sphere and box test, then insertion into the cell's list), wrote every header and index, and uploaded
every used texture row (8,000–12,000 texels a frame).

- **Cell spheres were rebuilt every frame.** The projection key was a `Float32Array`, so the float64
  projection elements never compared equal and `updateCells` re-derived the 3,456 cells' bounding spheres each
  frame. The key is now float64 (with `lightCost` off it rebuilds every frame, as before).
- **Reuse.** The binning inputs (cap, light count, ortho, near, far, projection, view matrix, and per light the
  view position, range, influence box and rank) are compared with the last build's. When they are equal (a
  paused or still camera once the fades have settled) the lists are kept; only the records are rewritten.
- **Fewer cells tested.** Per slice, every cell centre has the same view z, every column the same x and every
  row the same y (checked when the cells are built, with x and y monotone across the grid). A cell can take
  the light only if `dx² + dy² + dz²`, summed as the cell test sums it, is under
  `(range + the slice's largest cell radius)²`. That sum grows away from the column and the row nearest the
  light, so the cells that can pass are one run of rows and one run of columns per row, found by binary
  search. Every skipped cell fails the cell's own sphere test, in floating point too, so the same cells take
  the light. If the grid is not separable (no three camera does that) every cell of the rectangle is tested.
- **Full cells.** The weakest slot of a full cell is found by the legacy scan, but only again after a slot
  was replaced, not on every drop.
- **Upload diff.** Every texel is compared as it is written; only the span of changed texels is uploaded (per
  texture row), nothing when nothing changed. Texels past the last index list are left as they are: the
  headers never point there.
- No per-frame allocations on this path (the stats object is updated in place; scratch arrays are members).

### GI gamma skip (`engine/lightingShader.ts` `GI_FUNCS`, `giGammaSkip`)

The GI sampler raised each of the 8 probes' irradiance fetches (two with the reflection lookup, up to two
volumes) to `gamma / 2`. The default relit atlas (`sunBounce: 3`) stores gamma 2 (`BOUNCE_GAMMA`), so that
`pow` was `pow( rgb, 1 )`: 3 `log2` + 3 `exp2` per fetch. The volume's `gh` is now taken once per volume and
`if ( r6Pow ) rgb = pow( rgb, vec3( gh ) )` skips it when `gh == 1.0` and the uniform `r6GiGammaSkip` is on.
A uniform, not a define: the switch compiles nothing. Shaders that do not bind the uniform (the sun-bounce
passes) read 0 and keep the `pow`.

### Sky dome after the opaque world (`engine/lighting.ts`, `skyLate`)

The dome (a sphere around the camera, `z = w` in its vertex shader) was drawn first (`renderOrder` −1000,
no depth test) and every pixel then shaded again by whatever covers it. Now it is drawn with render order 999,
after every other opaque draw and before the first-person viewmodel's hooks (1000+), with `depthTest` on and
`LessEqual`, so only the pixels nothing covers run its shader. Transparent draws still come after it. Every
material that writes no depth is transparent (decals, effects, sprites, glass), so nothing opaque relies on
the dome being under it. Depth test and render order are GL state: no program changes. The env-map bake keeps
the dome without a depth test.

### `scan:lit`

The lighting hook scan is already incremental (unit 106 `scanEvents`: only subtrees added since the last run,
with a full walk every 2 s). It is unchanged here.

## Numbers

**Bench (CPU, synthetic camera over the real light lists, Bun and Node, `lightCost` off → on).**

| Map light list         | Camera                | Legacy  | Fast    | Cells visited    | Texels uploaded |
| ---------------------- | --------------------- | ------- | ------- | ---------------- | --------------- |
| 659 lights, heavy view | moving                | 2.4 ms  | 1.9 ms  | 90.8k → 42.3k    | 11.2k → 10.0k   |
| 659 lights             | still (fades settled) | 2.08 ms | 0.12 ms | 0 (lists reused) | ~0              |
| second map             | moving                | 1.33 ms | 1.06 ms |                  |                 |
| second map             | still                 | 1.03 ms | 0.08 ms |                  |                 |

**Spec 46, real round** (Chalet R04, played at t = 60 s, 240 frames per variant, order base → off → on →
off2, `engine.profile` CPU and GPU ms per frame, mean). The machine was shared with other workers (about 30
fps total), so frame totals swing by several ms between variants; the `lighting` CPU section is the
comparable number.

| View         | Variant   | `lighting` CPU | `scene` GPU | GPU total p10 / p50 |
| ------------ | --------- | -------------- | ----------- | ------------------- |
| first person | base (on) | 1.18           | 26.38       | 22.8 / 29.1         |
| first person | off       | 1.43           | 25.59       | 21.6 / 28.1         |
| first person | on        | 1.07           | 23.55       | 17.4 / 26.6         |
| first person | off2      | 1.35           | 19.83       | 16.5 / 22.0         |
| follow 3p    | base (on) | 1.18           | 19.04       | 16.6 / 23.5         |
| follow 3p    | off       | 1.51           | 20.43       | 18.7 / 23.3         |
| follow 3p    | on        | 1.20           | 18.09       | 16.0 / 20.0         |
| follow 3p    | off2      | 1.45           | 18.17       | 16.4 / 20.8         |

- `lighting` CPU: on 1.07–1.20 ms against off 1.35–1.51 ms in all eight runs, about 0.25–0.3 ms saved.
  The master baseline from the batch brief (0.86 ms) was taken on an idle machine; the on/off gap is the
  measure here.
- GPU: the `scene` and total GPU numbers drift downward over the run (off2 is faster than off by 2–6 ms
  with the same code), which hides the gamma skip and the late sky (each well under 1 ms). Both remove
  work and add none on the GL side (a uniform branch, a depth test on one draw), so they stay on. A
  quiet-GPU interleaved run would size them.

## Same look

Spec 86 on real data (Chalet R04: two interior views and one exterior), each variant against the shipped
look, compared with a repeat run of the same build:

| View     | Variant           | Max diff | Pixels > 1/255 | Mean diff |
| -------- | ----------------- | -------- | -------------- | --------- |
| exterior | repeat (same)     | 1/255    | 0 %            | 0.108     |
| exterior | `lightCost` off   | 1/255    | 0 %            | 0.017     |
| exterior | `skyLate` off     | 1/255    | 0 %            | 0.117     |
| exterior | `giGammaSkip` off | 1/255    | 0 %            | 0.119     |
| interior | repeat (same)     | 1/255    | 0 %            | 0.040     |
| interior | `lightCost` off   | 1/255    | 0 %            | 0.004     |

All variants are at the repeat-run noise, so the three switches default to on. The unit tests
(`engine/lightingCost.test.ts`) check that the fast cluster build gives the legacy headers and indices for
four cameras (including a view offset and ortho) × caps 1, 4, 16 × three light sets, that the pool gives the
legacy records over 60 frames of fades, and that a light at a NaN position does not drop the others.

## Known gaps

- **Rank ties.** The cluster cap now ranks by intensity × fade × luminance without the exposure. Two lights
  with exactly equal rank (co-located duplicate lamps, seen on two corpus maps) keep the list order; legacy
  broke the tie by the rounding of the exposure-scaled value, which flipped as the exposure moved. The lights
  are identical, so the image is the same. With exposure 0 legacy ranked everything 0; the fast path still
  ranks by brightness.
- **Stats in place.** `ClusterStats` is updated in place each build; a caller that keeps the object sees it
  change. `visited` is 0 on a reused build.
- **Shader branch.** ANGLE/FXC may flatten the `if ( r6Pow )` into a select, in which case the `pow` is still
  computed. The image is the same either way; the saving is unmeasured on this GPU under load.
- **Not run:** the round-change hitch flows (other units own them); `scan:lit` is unchanged.
- Spec 63 (mock) fails intermittently on master too (the "off" luma varies); not caused by this unit.
