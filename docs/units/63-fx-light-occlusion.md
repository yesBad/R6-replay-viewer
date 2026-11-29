# Unit 63: effect lights stop at walls (`fx-light-occlusion`)

Branch `t3/63-fx-light-occlusion` (local, no remote), from tag `phase4-wave4`.

On the lamps' scale (unit 59) a stun or a frag lights everything within 5–16 m, walls or not: Oregon R03 stun #684 lights the extinguisher and the wall gadgets behind its wall. This unit:

- looks for the game's rule (a shadow flag, a clip volume, room clipping) in the light entities and the effect sets;
- finds none it can confirm, so it stops the leak the cheapest way that matches the data: a visibility term built on the GI probes' distance atlas, which every lit material already samples;
- draws the effect lights as fixed slots of the lighting hook instead of three.js PointLights, so a flash compiles nothing and adds no draw.

## What was built

### Effect-light slots (`engine/lightingShader.ts`, `fx/render.ts`)

- `R6_FX` = 4 slots in every hooked program (`FX_LIGHT_SLOTS`), after the lamps. The falloff is three's point light (decay 2, 0.1 m near clamp, range window), so with the term off a slot shades exactly like the PointLight it replaces.
- `r6FxLights`: 8 vec4 per slot (`FX_LIGHT_STRIDE`):
  - position (replay frame) and radius;
  - colour × intensity, then the GI volume + 64 × split (−1: no term);
  - 4 probes (local position, weight);
  - their atlas tiles.
- `r6FxCount` is set per render: the main camera only. The minimap and the sun-bounce RSM get 0, since the slots are in the replay frame and `r6ViewToReplay` is the main camera's.
- `LightPool` (render.ts) gives the slots to the brightest requests each frame and writes the uniform. The 4 always-present `THREE.PointLight`s of unit 52 are gone. Particles still read the same 4 lights (`setPointLights`, now from the slots).
- `PointLightReq` carries the effect's `kind` and `id` (renderer-internal, for the test hook and the two-sided pick).

### The visibility term (`fx/occlusion.ts`, `engine/lightingShader.ts` `FX_PARS` / `FX_BODY`)

Per light, on the CPU, cached per position (a pure function of the position and the GI data, so seeking stays exact):

1. The finest GI volume holding the light.
2. The 8 probes of its cell, weighted by trilinear weight × how well each sees the light (its own distance texel towards the light, RTXGI's Chebyshev test, ≥ 0.25). If none sees it, the 4 × 4 × 4 block around the cell, weighted by visibility / (1 + d²).
3. The heaviest group of probes that see each other (`sideGroups`): an 8² texel spans about 30°, so a probe behind a wall can "see" a light just in front of it.
4. The best 4 go to the slot.
5. Breaching gadgets (breach, hard breach, breaching round, pellet, thermite) sit on the wall they open, so their light is in its plane. They take the two heaviest groups of the block (2 probes each, `split`), and the better side wins per fragment.

Per fragment, in the shader:

- **The surface's plane.** A light behind the geometric face or behind the unperturbed shading normal (`nonPerturbedNormal`) is skipped, so a normal map cannot tilt a surface towards a light on its far side.
- **The light's end** (`r6FxVisibility`). Each probe's distance texel towards the test point (`r6FxBias`, 0.1 m towards the light and off the surface):
  - nearer than the texel: visible;
  - a texel short of the point: Chebyshev (c³);
  - a texel at or above 0.9 of the probes' ray reach (`FX_MISS`) is a miss. The reach is the bake's own (`maxRayDistance`, volume table row 5 z, unit 60). A point beyond a miss is out of the probe's sight: its vote goes to the far end, ramped in over 0.5 m past the texel (`FX_FAR_RAMP`).
- **The far end** (`r6FxFarEnd`). The 8 GI probes around the fragment (0.1 m off the surface along the normal), weighted by trilinear weight × how well each sees the fragment, look back at the light through their own texels (same miss rule). It is set up only for a light that hands it a vote. It used to be set up once per fragment and kept in local arrays for the other lights, which made every lit program compile 5× slower on D3D (coordinator fix after unit 68: 1.16 s → 0.49 s per program, see INTEGRATION.md).
- **Combined:** the probes' weighted mean; for a two-sided light, the better side.

The term reads only `r6GiVol`, `r6GiProbe` and `r6GiDist`, which every GI program already samples: no texture unit is added. Without the distance atlas (`R6_GI` ≤ 1) the term compiles out and the lights shade as before.

`visibilityAt` mirrors the shader on the CPU (tests, the e2e hook).

### Test hook and e2e

- `fx.unit63(opts)`:
  - switches: the term on or off, no effect lights at all, `r6FxBias`, the one-sided pick for breaching gadgets;
  - per slot: its probes, the CPU visibility at given points, the raw texel samples of both ends (for offline tuning);
  - the compiled programs' sampler counts.
- `e2e/63-fx-light-occlusion.spec.ts`:
  - mock: the slots fill and empty with a frag, the flash compiles no lit program, the light reaches the floor, and the switches answer;
  - real (`R6_REAL=1`): per lit kind or event id, a `room` view and a `leak` view (beyond the nearest wall in the light's radius, looking back at it). Each is shot in three modes with the exposure held: `none` (no effect lights), `off` (unoccluded, as before) and `on`.
  - The real part also logs:
    - ray truth for each light and the brightness per mode;
    - the lit programs new at the first flash, an A/B of the moment without and then with effect lights;
    - the frame cost and draws during and outside the flash, per mode;
    - seek-back exactness.

    Part `pixels` (off by default) reads each view's rendered pixels on its ray grid next to the CPU mirror there.

## Game data on effect-light shadows and clipping

Full tables: docs/research/fx.md, "Effect-light shadows and clipping (unit 63)".

- **Light components.** The five effect light entities (frag / nitro / breach, EMP, stun, flash pop, muzzle) were compared with the 1,584 lamps of Outback, Oregon, Clubhouse and Villa (light component `0x0D6DBCA9`, offsets from marker + 10).
  - +117 is set on every gadget light and on no lamp or muzzle: a "run-time light" flag, more likely than a shadow flag.
  - +122 is the only bool that splits the gadgets: 1 on the frag family, the EMP and the muzzle, 0 on the stun and the flash pop, and 1 on 96 % of the lamps. If it meant "casts shadows", the stun would leak and the frag would not. Nothing else says what it means, so it is not used.
  - +0, +13 and +17 differ only on the blinding gadgets (a flag and two scales).
- **Clip boxes.** Every effect entity's clip AABB is (0, 0, 0)–(range, 1, 1) in entity space. It is a template default (it would cut a spot's cone at 1 m), not a room bound: the entity is placed at run time.
- **Effect sets.** 21 parameters, all f32 or 4 × f32, with none 0 / 1 on the frag or the stun. 882 spellings of shadow / clip / volume / room / light words were hashed with CRC32, and none matched a parameter.
- **Rooms.** No room, portal or cell record is known for the maps (unit 47 found none).

The data confirms neither a shadow flag nor any clipping for effect lights. Whether the game ray-traces, shadow-maps or leaks them cannot be read from the files.

## Findings (numbers)

### Tuning against ray truth (Oregon R03: frag #745, breaching round #370, stun #684)

Ground truth comes from the map's own geometry (the `engine.raycast` hook):

- 96 rays from the light, for its seen and hidden surfaces;
- the leak test: the nearest wall in the light's radius with a room behind it, the wall's lit face, the floor in front of it and three points behind it;
- a 24 × 14 grid of view rays in the room and leak views.

Each point is classified by a ray from the light. Its surface normal comes from two side rays, and each point is weighted by the light's falloff × max(0, n·l). The probes' raw samples at every point (`cost.json` `sight`) let the variants be scored offline. The versions (docs/research/fx.md has the full table):

| version                                      | within 2.6 m: lit / unlit kept | beyond 2.6 m: lit / unlit kept | wall's lit face | behind the wall | room view kept (frag / breach / stun) |
| -------------------------------------------- | ------------------------------ | ------------------------------ | --------------- | --------------- | ------------------------------------- |
| light end only, texel at the reach = a wall  | 0.99 / 0.63                    | 0.18 / 0.01                    | 0.96            | 0.00            | 0.89 / 0.72 / 0.90                    |
| light end only, misses at 0.9 of the reach   | 0.99 / 0.63                    | 0.75 / 0.12                    | 0.96            | 0.00            | 0.91 / 0.87 / 0.93                    |
| both ends multiplied                         | 0.97 / 0.51                    | 0.62 / 0.08                    | 0.69            | 0.00            | 0.56 / 0.80 / 0.91                    |
| light end, the far end past a miss (shipped) | 0.99 / 0.63                    | 0.63 / 0.06                    | 0.96            | 0.00            | 0.90 / 0.84 / 0.92                    |

Rays carry 0.76 / 0.90 / 0.97 of the room views' light to their points.

- **The ray reach.** The distance atlas stops at 1.5 · √3 · spacing (2.598 m). Read as a wall, it darkens every lit surface beyond 2.6 m (0.18 kept). The direction convention was checked too: 64 rays per probe against its texels under all 48 signed axis permutations, and the identity fits best on every probe (median |log(texel / ray)| 0.11–0.19).
- **The far end only past a miss.** Multiplied in everywhere, the fragment's cage darkened the frag's lit wall face to 0.06: the cage of a point 0.1 m off a wall holds probes behind it. As a fallback it halves the unreachable light kept beyond the reach and leaves the light's own verdict untouched within it.
- **Small occluders.** The unreachable light kept within the reach (0.63) is almost all behind small things next to the light. The heaviest such point in the frag's room view is the closet's back wall behind a wire shelf, which all four probes see at the surface.
- **The surface's own plane.** The first evidence run left the bullet-hole decals on the near face of stun #684's wall as lit as without the term. Their normal-mapped craters faced the stun, and the probes beside the wall's hole half saw them. Testing the unperturbed normal too (`nonPerturbedNormal`) drops a light behind the surface's plane.

### CPU visibility at the leak test (shipped term)

| event (radius)                          | wall   | lit face, floor in front ×2 | behind the wall (0.3, 1, 2 m) |
| --------------------------------------- | ------ | --------------------------- | ----------------------------- |
| Oregon R03 frag #745 (5 m)              | 0.91 m | 0.889, 1, 0.464             | 0.002, 0, 0                   |
| Oregon R03 breaching round #370 (16 m)  | 0.65 m | 1, 1, 1                     | 0.002, 0, 0                   |
| Oregon R03 stun #684 (8 m)              | 0.83 m | 1, 1, 0.832                 | 0, 0, 0                       |
| Outback R02 breaching round #827 (16 m) | 1.65 m | 0.942, 1, 0.925             | 0.006, 0.001, 0               |
| Outback R02 nitro #924 (5 m)            | 1.93 m | 0.543, 0.285, 0.227         | 0, 0.054, 0                   |

The nitro's light is misplaced (Known gaps).

## E2E evidence

### Mock specs

`../../node_modules/.bin/playwright test e2e/42-fx.spec.ts e2e/44-fx-textures.spec.ts e2e/50-fx-params.spec.ts e2e/52-fx-complete.spec.ts e2e/59-fx-data.spec.ts e2e/63-fx-light-occlusion.spec.ts --retries=0` on the branch build: 9 passed, 6 skipped (the real-round tests, which need `R6_REAL`), in 2.6 min. These include 42's frag seek-back exactness and its 60 fps budget with every effect active, and 63's mock: the slots fill and empty with a frag, no lit program compiles at the flash, and the light reaches the floor.

### Real rounds

From `apps/desktop`, with the copied cache:

```
R6_REAL=1 R6_SHOTS_ROUND=<MatchReplay\<match>\<match>-<round>.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\63\assets \
R6_63_PARTS=shots,views,seek ../../node_modules/.bin/playwright test e2e/63-fx-light-occlusion.spec.ts -g "real round" --retries=0
```

Outback R02 adds `R6_63_AT=breachRound@116.3,116.6,118 R6_63_KINDS=nitro`. The ray truth adds the `raw` part and the frame cost the `cost` part. Shots, logs and `cost.json` go to `%TEMP%\r6-e2e\63\real\<match>-<round>\`, never the repo. The shot folders are `none`, `off`, `on` and `one` (the one-sided pick).

"Keeps" is (on − none) / (off − none) of the view's mean luma, with the exposure held: the share of the effect light the term leaves. A room view should keep most of it, and a leak view (beyond the nearest wall, looking back at the light) next to none. The three ages are +0.03, +0.1 and +0.25 s after the event (+0.18 for the stun and the flash pop). For Outback's breaching round they are 116.3, 116.6 and 118 s.

| round, event (radius)                    | room view keeps    | leak view keeps       | one-sided pick: room / leak               | programs at the first flash | seek back                                |
| ---------------------------------------- | ------------------ | --------------------- | ----------------------------------------- | --------------------------- | ---------------------------------------- |
| Oregon R03, frag #745 (5 m)              | 0.64 / 0.68 / 0.81 | 0.07 / 0.08 / 0.07    |                                           | 384 → 384, 0 lit            | exact                                    |
| Oregon R03, breaching round #370 (16 m)  | 0.64 / 0.66 / 0.72 | 0.05 / 0.05 / 0.08    | the same (a single probe group)           |                             | exact                                    |
| Oregon R03, stun #684 (8 m)              | 0.81 / 0.82 / 0.78 | 0.05 / 0.05 / 0.02    |                                           |                             | exact                                    |
| Oregon R04, frag #942 (5 m)              | 0.62 / 0.61 / 0.59 | 0.47 / 0.50 / 0.58    |                                           | 411 → 416, 0 lit            | exact                                    |
| Oregon R04, nitro #1030 (5 m)            | 0.83 / 0.85 / 0.89 | 0.25 / 0.27 / 0.40    |                                           |                             | exact                                    |
| Oregon R04, hard breach #591 (5 m)       | 0.58 / 0.61 / 0.63 | 0.45 / 0.47 / 0.47    | 0.55 / 0.57 / 0.61 and 0.45 / 0.46 / 0.47 |                             | exact                                    |
| Oregon R04, stun #1016 (8 m)             | 0.79 / 0.78 / 0.71 | 0.54 / 0.54 / 0.45    |                                           |                             | exact                                    |
| Oregon R04, EMP #522 (5 m)               | 0.59 / 0.56 / 0.57 | 0.43 / 0.37 / 0.38    |                                           |                             | not checked (4 per round)                |
| Clubhouse R03, flash pop #662 (8 m)      | 0.69 / 0.70 / 0.73 | 0.09 / 0.09 / 0.10    |                                           | 356 → 356, 0 lit            | exact                                    |
| Clubhouse R05, frag #203 (5 m)           | 0.98 / 0.98 / 0.99 | no wall in the radius |                                           | 372 → 372, 0 lit            | exact                                    |
| Clubhouse R05, nitro #943 (5 m)          | 0.78 / 0.78 / 0.78 | 0.40 / 0.39 / 0.41    |                                           |                             | exact                                    |
| Clubhouse R05, breach #325 (5 m)         | 0.64 / 0.66 / 0.66 | 0.40 / 0.39 / 0.44    | 0.67 / 0.68 / 0.68 and 0.40 / 0.38 / 0.43 |                             | exact                                    |
| Clubhouse R05, hard breach #520 (5 m)    | 0.68 / 0.68 / 0.71 | 0.13 / 0.13 / 0.13    | the same                                  |                             | exact                                    |
| Outback R02, breaching round #827 (16 m) | 0.62 / 0.63 / –    | 0.04 / – / –          | 0.53 / 0.56 / – and 0.03 / – / –          | 410 → 410, 0 lit            | slots exact; particles differ (base too) |
| Outback R02, nitro #924 (5 m)            | 0.36 / 0.43 / 0.49 | 0.61 / 0.64 / 0.74    |                                           |                             | exact                                    |

"–": the light had faded (`off` within 0.5 luma of `none`). "Exact" means the slots, probes and weights come back exactly, with the intensity within 0.07 % (Known gaps). Oregon R04's seek column is from a rerun of the `seek` part. The first R04 run stopped at its first event on the old exact check: the intensity came back 473.63 against 473.42, with everything else the same.

- **Oregon R03 stun #684** (the brief's case): off, the flash lights the extinguisher and the wall-mounted gadgets on the camera's side of its wall. On, they stay at their ambient level, while the room seen through the hole keeps about 0.8 of the flash.
- **Breaching gadgets.** The two-sided pick matters only where the block holds probe groups on both sides of the wall: on Outback's breaching round #827 it keeps 0.62 / 0.63 of the room view against 0.53 / 0.56 one-sided. On Oregon #370 and Clubhouse #520 a single group was found and both picks are the same.
- **Seek.** Seeking to 0.1 s after the event, then to +25 s and −5 s and back to +0.1 s, returns the same slots (position, radius, volume, ring, split) and the same probes and weights on every event. The intensity comes back within 0.07 % (Known gaps: it carries the eye adaptation). The particles' checksum also comes back on every event but Outback's #827, which the base build does the same way (Known gaps).

### The views against ray truth

The screenshot keeps are display-referred, and a leak view can look through a doorway into the light's room. So the `raw` part also scores each view's 24 × 14 grid against rays from the light. "Light reaching" is the light-weighted share (falloff × n·l) that rays carry to the view's points. "Term keeps" is the shipped term's CPU mirror on the same points. The last column splits that between the points rays light and those they do not.

| event                             | view | points lit by rays | light reaching | term keeps | lit kept / unlit kept |
| --------------------------------- | ---- | ------------------ | -------------- | ---------- | --------------------- |
| Oregon R03, frag #745             | room | 21 / 202           | 0.76           | 0.90       | 0.95 / 0.76           |
|                                   | leak | 2 / 315            | 0.00           | 0.01       | 0.00 / 0.01           |
| Oregon R03, breaching round #370  | room | 188 / 336          | 0.90           | 0.84       | 0.91 / 0.18           |
|                                   | leak | 0 / 336            | 0.00           | 0.05       | – / 0.05              |
| Oregon R03, stun #684             | room | 32 / 332           | 0.97           | 0.92       | 0.93 / 0.52           |
|                                   | leak | 57 / 331           | 0.48           | 0.29       | 0.53 / 0.07           |
| Oregon R04, frag #942             | room | 40 / 254           | 0.67           | 0.60       | 0.76 / 0.30           |
|                                   | leak | 91 / 223           | 0.91           | 0.55       | 0.58 / 0.21           |
| Oregon R04, nitro #1030           | room | 120 / 187          | 0.94           | 0.84       | 0.86 / 0.50           |
|                                   | leak | 87 / 336           | 0.79           | 0.55       | 0.68 / 0.05           |
| Oregon R04, hard breach #591      | room | 0 / 239            | 0.00           | 0.82       | – / 0.82              |
|                                   | leak | 0 / 336            | 0.00           | 0.09       | – / 0.09              |
| Oregon R04, stun #1016            | room | 255 / 336          | 0.95           | 0.89       | 0.92 / 0.38           |
|                                   | leak | 80 / 331           | 0.39           | 0.37       | 0.83 / 0.07           |
| Oregon R04, EMP #522              | room | 0 / 244            | 0.00           | 0.85       | – / 0.85              |
|                                   | leak | 0 / 336            | 0.00           | 0.00       | – / 0.00              |
| Clubhouse R05, breach #325        | room | 173 / 236          | 0.95           | 0.61       | 0.64 / 0.15           |
|                                   | leak | 2 / 336            | 0.00           | 0.01       | – / 0.01              |
| Clubhouse R05, nitro #943         | room | 146 / 273          | 0.97           | 0.90       | 0.93 / 0.19           |
|                                   | leak | 16 / 336           | 0.00           | 0.06       | – / 0.06              |
| Outback R02, breaching round #827 | room | 306 / 336          | 0.96           | 0.83       | 0.85 / 0.45           |
|                                   | leak | 0 / 336            | 0.00           | 0.01       | – / 0.01              |
| Outback R02, nitro #924           | room | 0 / 259            | 0.00           | 0.19       | – / 0.19              |
|                                   | leak | 43 / 128           | 0.94           | 0.85       | 0.90 / 0.00           |

- **Most of Oregon R04's high leak keeps is light that reaches.** Frag #942's leak view takes 0.91 of its light at points rays reach, nitro #1030's 0.79 and stun #1016's 0.39. The stun's leak view looks back through the doorway of the stun's room. Of the light rays do not carry, the term keeps 0.05–0.21.
- **Hard breach #591 and EMP #522 (Oregon R04) light from in their wall.** Both went off on the same reinforced wall. Their lights sit at the charge's x, y, 0.45 m above the floor, in or against the wall. Rays from either light reach none of the 239–336 points of either view, and only 5–7 of its 96 sight rays find a surface. The placement is wrong (Known gaps), so the term has no right answer to give.
- **Clubhouse R05's leak views keep 0.4 on screen but 0.01–0.06 on the CPU.** The `pixels` part reads the rendered pixel at each grid point in the three modes, next to the CPU's value there:
  - In the room views the two agree within 0.08–0.14 (mean |Δ|; the pixel share reads high where `off` is bright). Mirroring the grid makes the agreement worse (0.20–0.58), so the projection is right.
  - Nitro #943's leak view has 49 points where the CPU keeps < 0.2 and the pixel > 0.5. Breach #325's leak view has 31.
  - A temporary build (not committed) thresholded each light probe's distance to the fragment and its texel on screen. At those pixels the rendered fragment is 1–2 m nearer the light than the grid ray's hit, and the probes see it.
  - So the camera sees past something the raycast stops at, onto surfaces next to the light, which the term lights correctly. What the raycast hits there was not identified.

## Frame cost

Measured by `e2e/63` (`R6_63_PARTS` `cost`), 1600 × 900, high tier. Each row is the median of 3 interleaved reps × 60 frames per mode: `none` (no effect lights), `off` (the slots without the term, as unit 52's PointLights shaded) and `on`. CPU is the frame's submit time; GPU comes from the timer queries. The machine was shared with other units' runs: the same mode swung 45 → 85 ms between reps, so only the interleaved on / off pairs compare.

| round, event            | phase           | none: CPU / GPU ms | off: CPU / GPU ms | on: CPU / GPU ms | draws (on vs off) | triangles |
| ----------------------- | --------------- | ------------------ | ----------------- | ---------------- | ----------------- | --------- |
| Oregon R03, frag #745   | 1 s before      | 79.4 / 68.2        | 79.4 / 67.4       | 86.5 / 73.8      | 2293 / 2293       | same      |
| Oregon R03, frag #745   | flash (+0.05 s) | 77.3 / 66.0        | 77.7 / 66.4       | 77.6 / 65.3      | 2291 / 2291       | same      |
| Oregon R03, stun #684   | 1 s before      | 70.2 / 58.8        | 69.4 / 58.9       | 70.2 / 59.6      | 2202 / 2202       | same      |
| Oregon R03, stun #684   | flash (+0.05 s) | 66.1 / 56.8        | 66.5 / 57.0       | 67.2 / 57.5      | 2201 / 2201       | same      |
| Outback R02, nitro #924 | 1 s before      | 58.9 / 49.9        | 59.6 / 50.6       | 60.4 / 51.4      | 2218 / 2218       | same      |
| Outback R02, nitro #924 | flash (+0.05 s) | 60.1 / 51.0        | 60.6 / 50.5       | 60.4 / 50.8      | 2213 / 2213       | same      |

- **During the flash** the term costs nothing measurable: on − off = −0.1 to +0.7 ms CPU and −1.1 to +0.5 ms GPU.
- **Outside the flash** the slots are empty (`r6FxCount` 0), so the loop exits at once. The frag's dark "on" row (+7 ms) falls in the reps where every mode jumped 45 → 85 ms.
- **Draws: no increase.** The slots are uniforms of the programs that already draw the map, and draws and triangles match between modes (±2 draws: particles). Unit 52's 4 PointLights also added no draws, but they were scene lights.
- **Compiles: no lit program at a flash.** The spec plays the round's first flash in view, from 1 s before it to 0.05 s after, first with no effect lights and then with them. It counts the lighting hook's programs (cache key `r6lit`) that are new on the second pass. There were none on any round:
  - Oregon R03: 384 → 384.
  - Oregon R04: 411 → 416. The first pass compiled the moment's decals (`decal:tint`; in a second run, 4 of them hooked programs). The 5 new on the second pass are two model programs and a scope lens (`r6-lens`), none of them hooked.
  - Clubhouse R03: 356 → 356. Clubhouse R05: 372 → 372.
  - Outback R02: 410 → 410. An earlier run without the A/B went 424 → 426, both new ones `decal:albedo`.

  `R6_FX` is a compile-time constant, and the slots are uniforms, so a light changes no cache key.
- **Texture units: none added.** The term reads the GI textures every lit program already samples. The heaviest programs already use all 16 fragment units (Oregon: 4 of 340 programs, `mat659`; Outback: 4 of 398, `mat782`, `mat1478+destrHF`), so a cube shadow map would have needed a 17th.
- **CPU pick:** 9–17 µs per new light position (Outback R02), cached per position. Static lights are picked once, and moving muzzle lights every frame.
- **The far end** costs 8 probe fetches and 16 distance samples per light that hands it a vote (a light's probe beyond about 2.3 m from the fragment). Until the compile fix it was 8 fetches and 8 samples once per fragment, then 8 samples per light.

Stress specs 24 and 27, interleaved branch / base (`phase4-wave4` build in `%TEMP%\r6-e2e\63\base`), 3 runs each. Other units' runs were loading the machine.

| run | build  | aerial orbit: fps / bench ms | street: fps / bench ms | inside: fps / bench ms | draws (aerial / street / inside) | 24 stress (≥ 58 fps) |
| --- | ------ | ---------------------------- | ---------------------- | ---------------------- | -------------------------------- | -------------------- |
| 1   | branch | 55.7 / 13.7                  | 66.5 / 12.5            | 88.7 / 9.7             | 1216 / 1271 / 881                | failed (aerial)      |
| 2   | base   | 38.9 / 18.1                  | 40.1 / 18.3            | 88.1 / 9.6             | 1216 / 1271 / 881                | failed (aerial)      |
| 3   | branch | 53.6 / 17.7                  | 58.8 / 16.5            | 81.5 / 11.3            | 1215 / 1273 / 881                | failed (aerial)      |
| 4   | base   | 63.6 / 13.9                  | 67.2 / 12.7            | 86.7 / 10.0            | 1216 / 1271 / 881                | passed               |
| 5   | branch | 65.1 / 11.9                  | 66.9 / 11.6            | 95.6 / 9.1             | 1219 / 1273 / 879                | passed               |
| 6   | base   | 25.7 / 24.5                  | 47.5 / 20.4            | 84.0 / 10.4            | 1215 / 1271 / 881                | failed (aerial)      |

- Each build passed the fps gate once. The same build swung 26 → 64 fps (base) and 54 → 65 fps (branch) between runs, so the fps does not compare. The medians favour the branch (aerial 55.7 against 38.9).
- Draws and triangles match between the builds within the usual jitter (±3 draws, ±0.01 % triangles). With no effect light the slots' loop exits at once (`r6FxCount` 0).
- `27-tactical` and the other three tests of `24-engine` passed in all six runs.

## Contract changes (additive)

None. `packages/shared` is untouched. The renderer-side additions are `PointLightReq.kind` / `id`, `FxLightSlot`, `lightingUniforms.r6FxCount` / `r6FxLights` / `r6FxBias`, the exported constants `FX_LIGHT_SLOTS`, `FX_LIGHT_PROBES`, `FX_LIGHT_STRIDE`, `GI_RAY_REACH`, `FX_MISS` and `FX_FAR_RAMP`, and the test hook `fx.unit63`.

## Integration needs

None. Every edit is inside the unit's paths (`features/fx/**`, `engine/lightingShader.ts`, `e2e/63-*`, `docs/research/fx.md`). The term reads the GI textures through `lightingUniforms`, which `engine/lighting.ts` (unit 62) already fills; it depends on unit 60's volume table row 5 z (`maxRayDistance`), with RTXGI's formula as the fallback.

## Known gaps

- **The game's rule is unknown.** Byte +122 of the light component may be a shadow flag (0 on the stun and the flash pop). Nothing tests it, so every effect light gets the same term.
- **Small occluders next to the light** are not resolved: 1 m probes with 8² distance texels cannot see shelves, furniture or the gadget's surroundings. Within the probes' reach, 0.63 of the light that rays say cannot reach a surface is kept (light-weighted, Oregon R03).
- **Beyond the probes' reach (2.6 m)** the far end judges by the fragment's own cage. It keeps 0.06 of the unreachable light and loses 0.37 of the reachable (lit surfaces 2.6–16 m from a breach or a stun come out dimmer than rays say).
- **Destroyed walls stay closed in the GI data.** The probes' distances are the intact map's, so light through a wall opened during the round is stopped where the probes saw the wall. In the Oregon R03 views, 0–5 view points per event were lit only through walls destroyed since the round's start. The breaching gadgets' two-sided pick covers the wall they open. Breaching round #370 found a single probe group and fell back to one side, the same as one-sided.
- **Wall-stuck gadgets' lights are misplaced** (unit 52's placement, unchanged here). The light sits 0.45 m above the floor under the event, so a nitro stuck to a window frame on Outback R02 (#924, 1.67 m up) has its light inside the wall under the sill. Rays from it reach none of the room view, and the term keeps 0.36–0.49 of its light outside and 0.61–0.74 in the leak view (partly lit through the window: 43 of 128 points). The game's light offset for a stuck gadget is not in the decoded data. The same rule puts Clubhouse R05 breach #325's light 2 m below its charge (the charge at 2.87 m, the floor found at 0.40 m). It also puts Oregon R04 hard breach #591's and EMP #522's lights in their reinforced wall: rays from them reach neither view, and the term keeps 0.82–0.85 of their room views on the CPU.
- **The ray truth is the raycast's scene, not always the rendered one.** In Clubhouse R05's leak views, 31 (breach #325) and 49 (nitro #943) grid points show rendered fragments 1–2 m nearer the light than the grid ray's hit. That makes their screenshot keeps (0.4) and the CPU's (0.01–0.06) disagree. What the raycast stops at there was not identified. The tuning views (Oregon R03) agree within 0.08–0.14.
- **Particles take the effect lights unoccluded** (`ParticleBatch.setPointLights`, as with unit 52's PointLights). Smoke beyond a wall from the light stays lit by it.
- **Particles do not seek back exactly on Outback R02 breaching round #827.** The checksum after +25 s / −5 s differs. The base build (`phase4-wave4`) does the same (828:ed6938ec → 828:93213ad2), so this unit did not cause it. The effect lights and their probes come back exactly, and the spec asserts those; it logs the particle checksum only.
- **An effect light's intensity is not bit-exact after a seek.** On the lamp scale (unit 59) it is multiplied by `r6GiScale`, the eye adaptation × the GI tune. That follows the frames rendered, not the replay time. Oregon R04 frag #942 came back at 473.632 against 473.417 (+0.05 %), with the same position, volume and probes. The spec compares the intensity to 1 % and everything else exactly. The sun and the sky (`lighting.ts`, unit 62) carry the same adaptation factor.
- **With GI off** (`R6_GI` 0; every quality tier runs GI with the distance atlas) and for lights outside every GI volume, there is no term, and the lights shade as before. The mock maps have no GI, so the mock e2e cannot exercise the term; the unit tests cover the shader layout and the CPU mirror.
- **The CPU mirror has no normal maps.** `visibilityAt` takes the normal it is given (the e2e uses side-ray normals), so the decal case above shows only in the screenshots.
