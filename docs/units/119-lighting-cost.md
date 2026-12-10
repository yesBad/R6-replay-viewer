# Unit 119: lighting update and lighting GPU cost

Branch `batch/119-lighting-cost`. Part of the 60 fps batch (units 110–122). Goal: cut the lighting rig's
per-frame CPU work (`engine.profile` section `lighting`: the light pool, the cluster binning and the light
texture upload) and two GPU costs of the lit frame, without changing what is drawn.

| Switch        | Default | What                                                                                                                          |
| ------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `lightCost`   | on      | CPU, same lists: grid frustum test, candidate and cluster lists reused while nothing changed, fewer cells tested, upload diff. |
| `giGammaSkip` | on      | GPU: a GI volume stored at gamma 2 (the relit sun-bounce atlas, the default) skips the per-probe `pow( rgb, 1 )`.              |
| `skyLate`     | on      | GPU: the sky dome is drawn after the opaque world at the far plane, depth-tested, instead of first under everything.          |

`engine.experiment({ reset: true })` restores the defaults; the result carries the three states. The switches
live in `engine/lightingCostFlags.ts` and are set by `engine/lightingCostSwitches.ts`.

__SUMMARY__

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

__NUMBERS__

## Same look

__LOOK__

## Known gaps

__GAPS__
