# Unit 134: hole edges

Branch `feat/134-hole-edges`. User feedback (item 5): "holes in walls look very clean". In the game a hole in a soft
wall has a jagged, splintered outline; the cut shows the wall's layers (the drywall's white gypsum core and torn
paper, the boards of a floor); blasts leave soot around the opening; and chunks of the wall lie on the floor under
it.

| Switch      | Default | What                                                                                                                                                                                                |
| ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `holeEdges` | on      | Jagged outline, exposed layers around the cut and in the cavity, soot around blast holes, rubble under large holes. Off: the unit 35 rim. The edges are a uniform of the same programs, no compile. |

`engine.experiment({ holeEdges })` (`destruction/rebindFlags.ts`); `{ reset: true }` restores it. The wider hole
band for big holes (below) is read when a round binds.

## What was wrong

Screenshots of Chalet R04 (spec `134-hole-edges`, local only) of the round's own bursts: rifle bullets (5 holes of
r 0.008 m), a shotgun burst (5 pellets of r 0.015 m that, with the earlier ones, opened a hole of about a metre),
melee (r 0.433 m), a single 0.4 m explosion and shotgun holes in a floor. With the unit 35 rim (`holeEdges` off):

- **The outline is smooth.** Two noise octaves (7 and 29 per metre) displace the edge by at most 4.5 cm, which reads as
  gentle scallops; at a metre-sized opening the outline is a clean, rounded cut-out. In the game a drywall hole is
  torn: short straight facets, notches and points.
- **The rim is one thin, even band** of a mixed plaster / wood tone, at most ~6 cm and the same for every wall. The
  game shows the white gypsum core of the board, a ragged strip of torn paper and a faint shadow on the face.
- **Explosions leave no mark.** A breach charge or grenade hole looks like a shotgun hole of the same size; in the game
  the wall around it is sooted.
- **Nothing lies under a hole.** The game drops chunks of board on the floor (client physics; not in the replay).
- **Big holes cannot be jagged anyway**: the hole atlas stores the signed distance only within a band of 6–40 cm
  around the edge (`bandFor`), mostly the minimum, so a displacement wider than the band would cut the field off.
  Surfaces with big holes now get a band of up to 0.2 x the largest hole radius.

## What the game data provides

Nothing made for a hole's rim (recorded in [research/map3d.md](../research/map3d.md)):

- **No edge or cross-section material.** Unit 34 found none for drywall faces or floor tops; the faces are 2 cm slabs
  with one surface material. The studs behind are separate pre-fractured breakables, already drawn as pieces.
- **No scorch or blast decal.** The 101 decal definitions next to the corpus seeds (unit 41) are 0.06–0.12 m bullet
  impact decals (already drawn on every replay impact), the blood family (1–2 m) and one 0.3 m timed decal.
- **Impact profiles are too coarse for the wall's material.** A wall's first resolved surface response is the fx
  family `wood` (`3867602270`, also the most common response of props) or `dust`; 69–113 walls per map resolve none.
  They cannot tell a drywall face from a plank wall.
- **No debris for pieceless surfaces** (unit 34) and no client debris in the replay (unit 33). The fx system already
  draws the hit's flying chips, splinters and dust puffs (units 50 / 52), and charge casings fly (unit 84).

So all four parts are procedural, tuned by eye against how the game looks.

## What changed

All in `destruction/` (constants and the CPU twins of the shader maths in `edges.ts`, unit tests in
`edges.test.ts` / `rubble.test.ts`):

- **Jagged outline** (`jagOffset`, GLSL `r6DJag`): ridged, faceted value noise (linear between lattice points, so the
  outline is straight facets with sharp points) at two scales plus a fine grain, biased into the hole so the opening never grows past the
  recorded radius by more than 30 % of the amplitude. Amplitude 3 mm–6 cm by hole size (G = radius / 0.5 m), and for a
  big hole up to 0.6 x the tile's band; facet length 1.2–10 cm, at least 1.5 x the amplitude so a big hole gets long
  tears, not fizz. Both the colour and the depth/shadow passes cut the same outline.
- **Exposed layers** (`rimLayers`): outside the edge, the board's core (gypsum white; for wood-coloured faces
  splintered planks, light and dark grain), then a strip of torn face paper (the face tinted toward paper), then a
  darker halo fading into the face. Widths grow with the hole (core 4 mm–3 cm with noisy width, paper 3–12 mm, halo
  8–35 mm). A floor or hatch always shows wood; a ceiling face gypsum (`surfaceClass`). The cavity behind the face (the
  inside of the slab seen through the cut) takes the core colour, darkened.
- **Soot around blast holes** (`holeScorch`, `blastDisc`): explosion, breach and the explosive damage categories
  (charges, grenades, C4, claymore, Ash / Zofia / Sledge-style breaching and others; torch at half strength) mark
  their hole. Each surface keeps one soot disc: its largest sooting hole (centre, radius, strength) in the object
  state texture. The soot reaches 0.12 m + 0.5 x radius past the edge with streaky noise, to 88 % black.
- **Rubble** (`rubble.ts`): holes of 0.3 m and up drop 4 + 8 x radius chunks (at most 36 per surface, 1500 per
  round): boxes of 3–13 cm in gypsum, wood or charred colour, on the floor at the foot of the wall (70 % on the side
  away from the blast), and through a floor hole onto the floor below. Each chunk appears at its hole's time
  (one merged mesh per colour, sorted by time, `drawRange` = chunks up to now: one draw call per colour, no per-frame
  upload). Floors are found with the intact-map ray (one per hole side), laid 2 ms per frame after a bind; the three
  programs are compiled with `compileAsync` at bind (and count as loading warm-up when the round is loading).
- **Shader state**: the per-object record grew from 4 to 8 texels (blast disc, surface class); the switch is a
  uniform (`r6DEdges`) of the same programs, so switching recompiles nothing; `DESTRUCTION_SHADER_VERSION` r6d-2.
- **Wider band for big holes** (`holes.ts BAND_PER_RADIUS`): at bind, a surface whose largest hole in the round is
  r gets a band of at least 0.2 r (capped at the old 0.4 m). It costs signed-distance precision only for those
  surfaces (8 bit over 2 x band).

## Measurements

Chalet R04 (`MatchReplay/…22976-R04.rec`, 1600 x 900, texture tier 2), under the GPU lock, one lock hold for all
runs.

**Look** (spec `134-hole-edges`, same frame and camera, `holeEdges` off / on; screenshots stay local):

| Case                                     | Off (unit 35)                                 | On                                                                                 |
| ---------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| Shotgun-opened drywall (about 1 m)       | Smooth scalloped outline, thin pale grey line | Torn outline with points and notches, a white gypsum strip of 1–3 cm, darker halo  |
| Explosion, r 0.4 m                       | Rounded cut, no mark around it                | Jagged cut, soot around the opening fading into the face                           |
| Melee / large holes, floor at their foot | Clean floor                                   | Gypsum and wood chunks (375 laid for the round, 72–219 shown at the sampled times) |
| Bullets, pellets (r 0.008–0.025 m)       | Small round holes                             | Practically unchanged (layers of a few mm)                                         |

**Frame cost** (spec 46 `real round: per-pass`, static frames at t 100 and 170 s, three views, each pose measured
on → off → on again; GPU ms):

| Pose              | p10 on | p10 off | p10 on again | p50 on | p50 off | p50 on again | Draws on / off |
| ----------------- | -----: | ------: | -----------: | -----: | ------: | -----------: | -------------: |
| t100 first-person |  12.42 |   12.31 |        12.73 |  14.30 |   14.47 |        14.65 |      682 / 679 |
| t100 follow       |  13.51 |   13.30 |        13.21 |  15.16 |   14.99 |        14.87 |      644 / 641 |
| t100 overhead     |  16.53 |   16.53 |        16.58 |  18.00 |   18.13 |        18.00 |      924 / 921 |
| t170 first-person |  14.22 |   13.88 |        14.08 |  15.72 |   15.48 |        15.77 |      810 / 808 |
| t170 follow       |  14.93 |   15.07 |        14.98 |  17.90 |   17.71 |        17.60 |      708 / 705 |
| t170 overhead     |  16.82 |   16.82 |        16.81 |  18.06 |   18.28 |        17.77 |      995 / 992 |

The mean of the two "on" runs is +0.08 ms at p10 over "off" (−0.11…+0.27 per pose), within the spread between the
two "on" runs (up to 0.31 ms). Rubble adds the 3 draws (one per colour). No program key appears per frame in either
state.

**Hitches** (spec 46 `real round: hitches`, flows play (100 s) and round, `R6_46_HEXP={"holeEdges":false}` for off,
order off, on, on, off):

| Run | play > 50 / > 100 / > 250 ms | play max | round > 50 / > 100 / > 250 ms | round max | programs play / round |
| --- | ---------------------------: | -------: | ----------------------------: | --------: | --------------------: |
| off |                 166 / 16 / 0 |    164.0 |                   84 / 43 / 3 |     689.3 |               12 / 14 |
| on  |                 174 / 14 / 0 |    181.4 |                   77 / 43 / 4 |     688.5 |               12 / 14 |
| on  |                 171 / 17 / 0 |    181.6 |                   81 / 44 / 3 |     655.0 |               12 / 14 |
| off |                 179 / 23 / 0 |    166.7 |                   83 / 42 / 3 |     669.7 |               12 / 14 |

The programs compiled during the flows are the same keys in all four runs (map materials' destruction variants
and the next round's characters / decals, as on master); the rubble's three programs are compiled at bind with
`compileAsync` and never show up as a first use. The play flow's worst frame is ~15 ms higher with edges on in both
runs (no first use or program in it); the counts over 50 / 100 / 250 ms do not move.

**Default: on.** The before/after frames are closer to the game for every hole larger than a pellet, the GPU and
hitch numbers are within the run-to-run spread, and switching compiles nothing.

## Not like the game yet

- **Procedural layers, not the wall's real build-up.** The game's cut shows studs, insulation and both boards of the
  wall; here one slab face shows a core and paper strip and the cavity is flat core colour. Studs are separate
  breakables and draw as before.
- **Wood or gypsum is guessed from the face colour** (warm, red-over-blue albedo = planks); a painted plank wall shows
  gypsum and a brown-papered drywall can show splinters. The impact profiles cannot tell them apart (above).
- **One soot disc per surface**: a wall blasted twice is sooted only around its largest blast. Soot is a darkening of
  the albedo, not a decal with its own roughness, and it does not reach neighbouring surfaces (floor, ceiling).
- **Rubble is an estimate**: count, size and place follow the hole radius, not the game's debris simulation. Chunks
  appear in place at the hole's time (no flight, no bounce, no dust settling) and stay for the round; nothing clears
  them when a floor under them is destroyed later. They are lit boxes without textures and cast no shadows.
- **Rubble ignores what covers the holed face.** On Chalet R04 a melee burst's surface sits behind the garage
  door prop; the holes are hidden by the prop but their rubble lies at its foot.
- **Thermite / hard breach cuts on reinforced walls** are drawn by `reinforcements.ts` and are not part of this unit;
  they keep their own rim.
- **Small holes** (bullets, pellets under 1 cm) change little: their outline was already noise of the same size and
  the layers are a few millimetres wide; the bullet impact decal dominates.
