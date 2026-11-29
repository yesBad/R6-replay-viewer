# Particle effects in the forge (units 44, 50, 52, 59)

This note covers how the game stores particle effects and their sprite sheets, and how the viewer finds them. Unit 42 built the fx system with procedural sprites. Unit 44 replaces those sprites with the game's own textures. Unit 50 decodes the emitters (counts, lifetimes, sizes, motion, colour per emitter) and drives the recipes from them, and adds the player-hit (blood) effect. Unit 52 decodes the renderer flags (blend, emissive, distortion), the sub-emitter links, the effect sets' lights, the muzzle-flash mesh and the impact surface of the breakables, and grows the atlas so no sheet is dropped. Unit 59 takes the lights' peaks, the white-out, the smoke grenade's fade and motion, and per-weapon and per-barrel muzzle flashes from the game data (see [Game data](#game-data-unit-59)).

All numbers are from the Y11S3 install (forge index `.fixtures/forge-index.bin`).

## Particle effect resource (kind `0x94329D73`)

A particle system is one sub-file of kind `94329D73`. It is a serialized object graph:

- Objects start with `NN 00 F8 FB 00 00 00 00 <u32 class hash>`.
- The graph holds emitters, curves and parameters.
- Unit 44 read two things by scanning the payload: texture references and colour-over-life tables. Unit 50 decodes the graph itself (see [Emitters](#emitters-unit-50)).

| Count (index)                                        | Value                                       |
| ---------------------------------------------------- | ------------------------------------------- |
| unique effect uids                                   | 1,509                                       |
| … that reference at least one TextureMapSpec         | 1,447                                       |
| effect → spec references (unique per effect)         | 3,205                                       |
| distinct specs / maps referenced (1 : 1)             | 529                                         |
| references whose spec uid is < 2^32                  | 1,817 (57 %)                                |
| effect uids < 2^32                                   | 37                                          |
| effect sub-file instances across all forges (survey) | 22,293 (22,206 with spec refs, 81,527 refs) |

The biggest share sits in `datapc64_ondemand.forge` (673 effects). Next is `datapc64_mtx.forge` (155, cosmetics). Every map forge carries its own few.

### Texture references

Effects reference **TextureMapSpecs** (kind `87CE3D94`) as plain u64 uids.

- Spec layout: role u32 @4, TextureMap uid u64 @11.
- More than half of these spec uids are below 2^32, with a high dword of 0.
- `ForgeReader.scanRefs` skips such small values on purpose, because generic payloads hold many small integers. That is why unit 42's search found no particle textures.

`packages/forge/src/fx/effect.ts` `effectTextureRefs` checks every byte offset of the payload:

1. Skip u64s whose high dword is > `0xFFFFFF`, and small integers (high dword 0 and low < 2^24).
2. Check the uid against the index (`has`).
3. Read it with the spec kind. Only real specs count.

Spec roles inside effects:

| role | refs  | maps | meaning                                                    |
| ---- | ----- | ---- | ---------------------------------------------------------- |
| 3    | 1,997 | 340  | the particle's main sheet (most flipbooks)                 |
| 0    | 1,149 | 174  | also sheets (secondary emitters, impact debris), and masks |
| 1    | 58    | 14   | normal maps (lit debris, glass shards)                     |
| 2    | 1     | 1    | —                                                          |

A role does not tell "flipbook" from "variants". That choice is made per sheet in the sprite table (below).

### Colour-over-life tables

The tables have this layout:

```
04 04 <u16 n> <u32 4n>   then n × [A, R, G, B] f32   (n = 2 … 150)
```

They are sampled uniformly over the particle's life. The f32 just before the header is ≈ n − 1.

`effectLuts` accepts a table only when every value is finite and in [−0.01, 64]. The library stores 8 samples of each table per effect (`FxEffectInfo.luts`).

Tables read (first → last entry, [A, R, G, B]):

| effect                        | table                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| concrete impact 27330764500   | dust [1, 0.741, 0.694, 0.620] → [0, 0.773, 0.725, 0.647] (beige, alpha 1 → 0)             |
| wood impact 27330765170       | the same beige table                                                                      |
| plaster impact 108749797806   | the same beige, alpha 0.784 → 0                                                           |
| metal impact 27330806409      | sparks [0.933, 1, 0.494, 0.243] → [0.933, 0.561, 0.186, 0] → [0.933, 0.185, 0.062, 0] → 0 |
| fire 280337413708             | [1, 0.922, 0.737, 0.463] → [0.42, 0.659, 0.515, 0.24] → 0                                 |
| smoke grenade 66515273410     | constant grey 0.498, alpha 1 → 0                                                          |
| water impact 27330809903      | grey 0.98 → 0 (alpha = brightness)                                                        |
| foliage impact 26357014368    | constant 0.749                                                                            |
| snow impact 33126764453       | white                                                                                     |
| dirt impact 95547423630       | [1, 0.757, 0.506, 0.506] → [0.331, 0.213, 0.029, 0.044] → 0 (reddish brown)               |
| frag 758322989 @12329 (n 150) | [0, 0.976, 0.796, 0.569] → [0.892, 0.217, 0.216, 0.216] → 0 (orange flash → dark grey)    |

Each table is the curve of one emitter's colour module (see [Emitters](#emitters-unit-50)), so the decoded recipes take every emitter's own table. The scanned `luts` stay in the library as research data.

## Sprite sheets

Most sheets are DXT-compressed and come in two kinds:

- BC3, with alpha;
- BC1 without alpha. These are drawn additively, so their brightness is the coverage (`coverageSource` = `luma`).

**Grid detection** (`sheet.ts` `detectGrid`) works on mip ≤ 512 px:

- For each axis and each division count 1 … 16, it measures the coverage along every frame border line.
- A border passes if its coverage is ≤ 0.012, or ≤ 0.3 × the mean of the cell-centre lines (a valley).
- At least half of the cells must be filled.
- Of the grids that pass, the one with the most cells wins.

Across the 529 effect textures this gives:

- 1 × 1 for single sprites;
- 2 × 2 and 4 × 2 variant sets;
- 4 × 4 and 8 × 4 flipbooks.

One sheet beats the detector. The frag fireball (845085680) is 8 × 8: every row border has zero coverage. But rows 0–5 are faint remnants (coverage ≤ 0.02 against 0.36 at the peak), so 8 × 8 fails the half-filled rule and 8 × 4 wins, which puts two frames in each cell. The table gives its grid (`[8, 8]`) and plays only the first 16 frames.

**Play order: rows from the bottom up, left to right.** Measured on the decoded sheets:

| sheet                  | per-row coverage, top → bottom row                | in play order                                                |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------ |
| smoke 3117336035 8×4   | 0.13→0.01, 0.18→0.14, 0.23→0.18, 0.28→0.24        | dense puff (bottom row) → thin wisps (top row, fading right) |
| fireball 845085680 8×8 | rows 0–5 ≤ 0.02; row 6 0.22→0.03; row 7 0.04→0.36 | small white-hot ball → large orange → dark embers            |

In both, within a row the next frame continues to the right of the last.

The library atlas (`fx/atlas.png` from the CLI) shows the result in play order:

- fireball: small bright ball → big orange → embers;
- smoke: dense → wisps;
- flame (918029180): faint → full → breaking up, a loop sheet.

## How effects are reached

**Gadgets** (BFS over references, including uids < 2^32):

```
gadget asset → 7FE5F877 → E261EA92 → projectile entity 3ADFCF6C → detonation D62F1595
            → effect set 5903F0D0 → FX entity 3ADFCF6C → effect 94329D73
```

| gadget                         | effect                      |
| ------------------------------ | --------------------------- |
| frag                           | 758322989                   |
| nitro                          | 3843548757                  |
| breach charge                  | 27735290491                 |
| hard breach                    | 285380328817                |
| stun                           | 261875500                   |
| flash pop                      | 57476737950                 |
| smoke grenade                  | 66515273410                 |
| gas                            | 149135582140                |
| EMP                            | 381724120543                |
| fire                           | 280337413708                |
| bounce                         | 243110757526                |
| breaching round (Ash, unit 50) | 758322989 (the frag effect) |

The breaching round (gadget 391794703535) reaches the frag effect through its own projectile: `7FE5F877 391794703549 → E261EA92 4412229681 → projectile 2733781093 → detonation D62F1595 104281054845 → effect set 6798395880 → FX entity 758322987 → 758322989`. Its other effects are the bounce effect (243110757526), a 3 KB single-emitter puff (21444557520, through 334CA79D 2603394456) and 2460874747 (through the projectile), neither identified.

**Bullet impacts.** The replay's impact `type` is the low dword of a decal definition (kind `65F6B5B2`):

```
decal definition 65F6B5B2 ← decal set 4414BA06 ← surface response 2FDE1A62
                          → response table 37D814C2, slot 0 → effect set 5903F0D0 → FX entity → effect
```

- Rows: 290 bullet-impact (k = 2) decal rows over 44 impact types and 116 distinct surface responses. 271 rows have a slot-0 effect.
- Slot-0 effects by frequency:

  | effect       | family                | rows |
  | ------------ | --------------------- | ---- |
  | 27330764500  | concrete              | 91   |
  | 27330765170  | wood                  | 57   |
  | 27330806409  | metal                 | 26   |
  | 27330764835  | (dust: no own family) | 15   |
  | 27330806791  | plaster               | 15   |
  | 1473888717   | (dust: no own family) | 9    |
  | 108749797806 | plaster               | 6    |
  | 27330809903  | water                 | 6    |
  | 26357014368  | foliage               | 6    |
  | 303828992699 | glass                 | 4    |

- 27330808890 (4 rows) is wood too.
- `catalog.ts` `IMPACT_SURFACES` maps each replay impact type to the majority family of its (type, response) pairs. There are two exceptions, both named by their decal: 4D7F5F43 is a glass-shatter decal whose decal set is shared with wood, and 4D7F5F69 is a dirt-brown decal on responses that mostly use chips.

**Breakables (unit 52).** A `destruction` hit carries no decal type, but it names the breakable it hit (`DestructionEvent.target` = `MapBreakable.entityUid`), and the MapScene lists each breakable's surface responses (`MapBreakable.surfaceTypes`, kind 2FDE1A62). The library resolves every surface response of the install the same way as the decal survey:

```
surface response 2FDE1A62 (u64 @12) → response table 37D814C2, slot 0 (first effect set it names)
                                   → effect set 5903F0D0 → first FX entity 3ADFCF6C → effect 94329D73
```

- The responses are listed by reading the base and per-map forges (the soundmap's `SURFACE_FORGES`): 115 responses in 2.1 s, resolved in 0.6 s (one memo per response table).
- 85 resolve to a family the renderer draws (`impactFamilyOf`: `FX_IMPACT_EFFECTS` plus the survey's 27330764835 → dust, 27330806791 → plaster, 27330808890 → wood): dust 43, wood 15, metal 12, plaster 8, water 3, foliage 2, snow 2. 18 resolve to other effects (27330808686 × 9, the flesh hit 1473888717 × 3, …) and 12 have no slot-0 effect; those keep the default.
- Outback's breakables: 1,429, of which 1,398 list surface responses (32 distinct). The most common: 3867602270 → wood (229 breakables), 3275350626 → dust (294), 3867602264 and 3275350625 → metal, 3867602281 → plaster.
- The library stores `surfaces` (response uid → family). The renderer gives a `destruction` puff the family of its breakable's first resolved response (`FxSystem.applyBreakableSurfaces`); in Outback R02 that is 369 of the 483 destruction puffs (316 wood, 53 dust). Before, all of them used the concrete effect.

## Emitters (unit 50)

`packages/forge/src/fx/emitters.ts` parses the object graph and names each module class by what its fields do. The class hashes are CRC32s of names the protected exe does not reveal. The names below come from a survey of the 3,473 emitters in the 854 effects whose layout parses. The forge CLI prints them: `bun packages/forge/src/fx/cli.ts emitters <effect uid…> [--json]`.

### Layout

```
u32 kind (94329D73), u32 2, u32 nEmitters
nEmitters × emitter:
  u8 0, u64 uid, u32 7B749B87, 01 01, u64 effect, u32 n, n × (02 <u64 module id>), 36 B tail
u32 nModules, modules…, trailer
```

- Object ids are `u16 seq, F8 FB, u32 0`. A module header is `<id> <u32 class>`. A top-level module adds `01 01 <u64 owner effect> <u32 serial>`, and its data starts 26 bytes after the header.
- Module data mixes plain fields with inline sub-objects. Sub-objects have the same header without the `01 01`:

  | class      | size (B)       | content                                                                                       |
  | ---------- | -------------- | --------------------------------------------------------------------------------------------- |
  | `7B161C27` | 13             | float parameter `[u32][u8][f32 base][f32 range]`: value = base + rand · range                 |
  | `046EBB40` | 13             | int parameter, same layout                                                                    |
  | `C39C15D6` | 29             | vec3 parameter `[u32][u8][3 × base][3 × range]`                                               |
  | `00EA2F9C` | 33 + 4·nFloats | curve (below)                                                                                 |
  | others     | 0, 12, 32, 54  | `A56F681D` `857B895F` `ED266BD6` `1006AA41` `7D53976B` are empty wrappers in front of a curve |

- A curve is `[u32 flags][f32 t0][f32 range][f32 1/range][f32 (n−1)/range][u8 mode][u8 dim][u8 stride][u16 n][u32 nFloats][nFloats × f32][f32 k]`.
  - Its `n` keys are spaced evenly over `[t0, t0 + range]`, with `stride` floats per key.
  - Mode 1 stores a `(base, range)` pair per component, so one random draw per particle picks a value between two curves. Mode 0 stores plain values.
  - `k` multiplies the output: 1 on every colour table, 360 or 650 on rotation curves, 5 to 1000 on spawn-rate curves.

### Modules

| class      | module                  | fields read (offsets in the module data)                                                                                                                                                             |
| ---------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `D9F368A4` | spawn                   | raw u32 flag (1 = burst); int `count`; float `rate` /s; raw `[f32 1, f32 duration]`; a third float (1 + 0 almost everywhere)                                                                         |
| `0333F5A7` | transform + spawn shape | 162 B: a 4×4 matrix (local Z axis @32/36/40, translation @48/52/56), scale @64, shape type u8 @77 (0 point, 2 box, 3 sphere, 6 cone), radius f32 @85, cone angle (degrees) f32 @105                  |
| `8DAD83EC` | initial velocity        | raw `f32 90, u32 0, u32 0, u32 mode @12, f32 cone half-angle (rad) @16`; float speed                                                                                                                 |
| `3F4BD8FC` | lifetime                | float, seconds                                                                                                                                                                                       |
| `96DF321C` | size                    | raw u32 mode; vec3 size (x = width, y = height); curve = absolute size over the particle's age in seconds, unless it is the default curve (every key `(1, 0.5)`), in which case the vec3 is the size |
| `CB5792F2` | rotation                | vec3 initial roll (degrees), vec3 roll speed (degrees/s); the component that holds a value is used (y on most sheets)                                                                                |
| `B60FFA90` | colour                  | raw `{u32, u32, f32 0, f32 factor @12, f32 1}`; curve = `[A, R, G, B]` over life (the tables unit 44 scanned)                                                                                        |
| `DA1B8680` | sheet                   | raw u32 mode (2 = frames play in order, 0 = one random frame); float frames/s; raw `{f32 1, u32 columns, u32 rows, …}`; optional frame-over-life curve                                               |
| `EBD087A1` | renderer                | TextureMapSpec slots, the main sheet first; flags in its first raw field (unit 52, [Renderer flags](#renderer-flags-unit-52))                                                                        |
| `A06E93A3` | acceleration            | vec3 m/s² (`(0, 0, −9.81)` on falling debris)                                                                                                                                                        |
| `AB5A7820` | drag                    | float 1/s                                                                                                                                                                                            |
| `6713F006` | scalar life curve       | one curve, present only on fast jets (concrete dust 5 → 0.3)                                                                                                                                         |
| `683B454B` | streak                  | velocity-aligned stretch (5, 5, 5 on sparks)                                                                                                                                                         |
| `B4C40B97` | event                   | names another emitter that each particle spawns (unit 52, [Sub-emitters](#sub-emitters-unit-52))                                                                                                     |

An emitter without a spawn module is a sub-emitter: another emitter's particles spawn it.

Evidence for the less obvious names:

- **Effect frame.** The transform's local Z axis is world up for gadgets and the surface normal for impacts. The smoke grenade's 31 emitters sit at translations on a dome of rings, radius 2.1 → 0.35 m at heights 0.46 → 2.53 m, which is the cloud's shape.
- **Curve domain.** It is normalised particle life for colour: every colour table spans exactly [0, 1], and the smoke grenade's fade-out table spans 0.80–1 of a 14 s life, which rules out seconds. Size curves are read as particle age in seconds (see [Interpretations](#interpretations)).
- **Spawn.** The frag's 150 sparks and 75 debris chips are bursts (flag 1). The frag ring and flash say count 1 at 600/s for 0.04 s and show as one ring.
- **Velocity mode.** Mode 4 with cone 0 occurs only where the spawn shape is a sphere or cone, and mode 0 cones sit around the local Z.

### Renderer flags (unit 52)

The renderer module's first raw field (it starts at the module's data) carries the draw state. `renderFlags` reads it when the field is longer than 80 bytes:

| offset | field      | values                                                                                    |
| ------ | ---------- | ----------------------------------------------------------------------------------------- |
| @63    | blend      | 0 cut-out (alpha test), 1 and 6 additive, 4 and 15 alpha-blended                          |
| @75    | distortion | 1: the emitter draws into the refraction pass (heat haze, shock ring)                     |
| @79    | emissive   | 1: unlit, drawn at colour × the colour module's factor; 0: lit by the scene like smoke    |
| @80    | soft       | 1: depth-faded against the scene (the viewer has no depth texture, so it is not used yet) |

In the 165 emitters of the 25 effects the library decodes: blend 4 × 93, 1 × 27, 0 × 16, 6 × 14; 41 emissive; 124 soft; 9 distortion. What the flags change against unit 50's guess (additive = the sheets unit 42 drew additively, lit = not additive):

- The nitro's fireball (`fx.ball`, E0) is blend 4 and emissive: alpha-blended but unlit, so it is drawn at its own orange colour table instead of a lit tan puff. The nitro's smoke and fire-smoke columns (E5, E7) are emissive too: their colour tables run from orange (× 3) to near black, so they glow and then go dark without the scene light.
- The frag's E11 / E12, the nitro's E1 / E8, the breach's E7 / E8 and the hard breach's E4 / E5 are distortion: the 3.7 m "ring" unit 50 drew (sheet 38859515) and the refraction map 2822343254. They are no longer drawn as sprites.
- Additive is not always unlit: the stun's flare, the nitro's glitter and the metal impact's soot are blend 1 with @79 = 0, so they take the scene light.

### Sub-emitters (unit 52)

An event module `B4C40B97` links an emitter to the sub-emitter its particles spawn. Its first raw field:

| offset  | field                                                      |
| ------- | ---------------------------------------------------------- |
| u32 @0  | type: 0 none, 1 on the particle's death, 2 during its life |
| u8 @5   | particles spawned per event (0 is read as 1)               |
| u32 @17 | event bit                                                  |
| u64 @22 | uid of the child emitter (an emitter of the same effect)   |

A float sub-object follows: for type 2, the interval between events in seconds (0 = once, at birth). An emitter with an event but no sheet is a carrier: it only moves the children. The links of the effects the renderer uses:

| effect       | links                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------- |
| frag         | E4 → E14 tendril smoke every 0.02 s; E10 → 10 × E13 streaks at birth                        |
| nitro        | E6 → E16 arcs every 0.01 s → E17 tendril trail every 0.01 s; E9 → 10 × E15 glitter at birth |
| breach       | E2 → 10 × E12 at birth (hard breach: E3 → E12)                                              |
| metal impact | E0 → E3 flecks on death (sub-param 0.13)                                                    |

The renderer draws them in closed form like every other particle (`layerSpawns`): a child particle starts where its parent is at the event time (`ballistic`), with its own speed, either along the parent's direction (velocity mode 7, an interpretation) or in its own cone around it. Its seed is (event, layer, parent particle, event index, k), so any frame is computed directly and seeking stays exact. At most 16 events per parent particle (the interval is stretched to life / 16 when shorter) and 3 levels of nesting.

### Interpretations

These are not stored in the data. `apps/desktop/src/renderer/src/features/fx/decoded.ts` applies them:

- **Blend.** Unit 52 reads it from the renderer flags. A library without flags (before v3) falls back to unit 50's guess: the sheets unit 42 drew additively (fireball, glow, star, petal, spark, ring, arc, `fx.glitter`, `fx.flare`, `fx.arc`) are additive and unlit, the rest alpha-blended and lit. Cut-out (blend 0) is drawn alpha-blended.
- **Colour factor.** The colour module's f32 @12 (0.2 … 5) scales the colour of emissive emitters only (unit 52; unit 50 used "additive"). The smoke grenade's matte grey puffs carry factor 5 as well and are not emissive, so the factor alone is not an emissive flag.
- **Default lifetime.** An emitter without a lifetime module lives 1 s. This applies to the blood droplets, wood splinters and plaster powder, which have neither lifetime nor colour modules.
- **Spawn count.** A burst, or an emitter with no emission time, spawns its count. One that emits at a rate over a duration spawns rate × duration, capped by its count (count 0 = no cap). The stun's flecks say count 0 at 280/s for 0.05 s and do show.
- **Direction.** Velocity mode 4 with no cone spreads from the shape: in every direction for gadgets, and in a cone of the shape's angle around the normal for surface hits.
- **Life curve `6713F006`.** It is read as speed over life. It is fitted to the closed-form drag the renderer uses: speed = the curve at birth, drag from its decay over the first quarter of life. With the velocity module's 14.75 m/s instead, the concrete dust jet would cross 4 m in its 0.3 s.
- **Streak length.** It stays unit 42's 0.035 s; the streak module's floats are not mapped to a length.
- **Size curves run on age in seconds.** The renderer evaluates a size curve at the particle's age and holds its last key after the domain ends (`FxCurve.age`, `Layer.sizeSpan`). Unlike colour tables, size-curve domains vary, and they follow the particle's life:
  - In the 854 effects, 915 emitters have a size curve and a life other than 1 s (at 1 s both readings agree). 299 of them keep the default domain 1. The others correlate with the maximum life (Spearman 0.43). The median domain is 0.25 for lives under 0.5 s, 0.6 for 0.5–0.95 s, 1.02 for 1–2 s and 1.59 above 2 s. A fraction of life would not grow with the life.
  - On the effects used, the domain often ends at the longest life: the nitro puff 2.52 against 1.5–2.5 s, the stun smoke 2 against 1–2 s, the EMP pop 0.1 against 0.09–0.11 s, metal sparks 0.1 against 0.1–0.2 s.
  - Under normalised life, metal sparks would shrink within 10 % of their life, and the concrete dust (domain 0.7, life 0.2–0.4 s) would reach 1.37 m. On age it reaches 0.8–1.0 m.
  - The frag ring (domain 0.16) reaches 3.7–4.2 m in 0.16 s and holds while it fades.
- **The flare spawner is not drawn.** The frag-family flare emitter (frag E9: one flare that spawns the trail sub-emitters, sheet 2225895920, no lifetime or colour module) has a size curve over 93 s. Its own life is unknown, so it is skipped (`MAX_CURVE_SPAN` = 10 s).

### Blood (player hit)

Every character entity (28) references the blood-pool decal `0x5C65757536` and the flesh surface response `1041175148`. That response's response table `541451937` holds the hit effects by slot. Its decal set `385599610` holds the bullet decals 4D7F5EFC–EFF, which unit 41 already draws.

| slot | effect set → FX entity → effect          | content                                                                 |
| ---- | ---------------------------------------- | ----------------------------------------------------------------------- |
| 0    | 1480682965 → 1473888716 → **1473888717** | the player hit: mist, spray, burst, a blank emitter, two droplet bursts |
| 1    | 1473888552                               | sibling hit variant                                                     |
| 2, 4 | 68959184                                 | dirt-brown puff                                                         |
| 9    | 2811389683                               | spray variant; holds the droplet sheet 991658654                        |
| 11   | 30685837137 (via 30685837110)            | —                                                                       |
| 12   | 138056106025                             | —                                                                       |
| 13   | 146473025814                             | —                                                                       |

The decoded emitters of `1473888717`:

| emitter | sheet                            | parameters                                                                                                        |
| ------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| E0      | mist 264603169577 (8×4 flipbook) | burst 3; life 0.5–1 s; size 0.15 → 0.2 m × k 1.5; colour [A, R, G, B] (1, 0.69, 0, 0) → 0; 32 frames/s            |
| E1      | spray 27470496796 (6×4)          | burst 3; life 0.5–1 s; size curve 0.015 → 0.075 × 0.225 m (k 0.75); same red table                                |
| E2      | burst 27470481622 (6×4)          | burst 3; life 0.25–0.75 s; size curve to 0.26 m (k 3.5); same red table                                           |
| E3      | 263565802713                     | a near-empty map, colour white with factor 0.5 — not drawn (not in the library)                                   |
| E4, E5  | 263565666956 (one lit pixel)     | bursts of 10 and 18; speed 3–7 m/s in a 60° cone; acceleration z −7 … −1 m/s²; drag 8–10; size 0.04–0.08 → 0.01 m |

The droplet emitters draw a map that holds one lit pixel. The library therefore stands the slot-9 effect's droplet sheet (991658654, 2×2 dark-red clusters) in for it (`stands` in the sprite table). Their size curve and motion are the hit effect's own. Replay events: Outback R02 has 17 blood events (damage with a known shooter), drawn at the hit point with the hit normal.

### Recipes from emitters

The library (v2; v3 since unit 52) stores the decoded emitters of every effect the renderer uses, together with its role (`FX_DECODED_EFFECTS`). Recipes are built from them as follows:

- `buildDecodedRecipes` turns each visible emitter into one `Layer`.
- Blend and lighting come from the renderer flags (unit 52): blend 1 / 6 additive, others alpha; emissive emitters are unlit and take the colour factor.
- Distortion emitters are skipped (the viewer has no refraction pass). So are emitters whose sheet the library lacks, emitters whose colour table never shows (peak alpha < 0.02), and the flare spawner whose size curve spans 93 s.
- Sub-emitters (unit 52) become layers with a `parent` link. A carrier with a link but no drawable sheet becomes a `hidden` layer that only moves its children. Unit 50 skipped both.
- The lights of frag, nitro, breach, hard breach, stun, flash pop, EMP and the muzzle come from the effect sets (unit 52, [Effect lights](#effect-lights-unit-52)). The stun white-out, the blind overlay and the event durations stay unit 42's.
- The smoke grenade keeps unit 42's cloud model (`CloudSpec`). Its puff count, radius, height, hold, fade, size and grey come from the 31 emitters; the spread motion and opacity stay estimated.
- Fire keeps unit 42's layers, except that the loop flame takes the fire emitter's life, speed, size curve and colour table.
- Gas stays an estimate. The decoded effect 149135582140 is the canister's short puff (3 emitters, 0.2 s), not the lingering cloud.
- Flash pop (57476737950) does not parse and stays an estimate.
- The breaching round (`breachRound`) detonates with the frag effect, so it takes the frag's decoded layers and keeps its own light and timing (`SAME_EFFECT`).

`fx.decoded(false)` (test hook) switches back to the estimates for A/B comparison. `fx.unit52(false)` switches back to unit 50's reading of the same library (`withoutUnit52`: no renderer flags, no sub-emitter links, no lights, no breakable surfaces, unit 42's muzzle flash); the grown atlas stays.

### Estimate vs decoded

Particles in flight, simulated with `emitEvent` on a flat floor (`FLAT_ENV`):

| effect              | estimate (unit 42) at 0.02 / 0.1 / 0.3 / 0.8 / 1.5 / 3 s | decoded at the same ages       | decoded layers (sheet × count)                                                                    |
| ------------------- | -------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------- |
| frag                | 59 / 70 / 68 / 42 / 27 / 13                              | 239 / 253 / 242 / 152 / 78 / 0 | fireball 4, smoke 5 + 5 + 4, fx.wisp 6, fx.fireSmoke 3, debris 75, glow 150, ring 1               |
| nitro               | 59 / 70 / 68 / 42 / 27 / 13                              | 245 / 250 / 234 / 154 / 78 / 0 | fx.ball 1, ring 1, fx.puff 1, fx.glitter 10, smoke 1 + 5 + 5, fx.fireSmoke 1, glow 150, debris 75 |
| breach, hard breach | 59 / 72 / 72 / 46 / 31 / 17                              | 246 / 253 / 244 / 163 / 76 / 0 | flame 1, smoke 10 + 5 + 5, glow 150, debris 75, fireball 4, ring 1, fx.fireSmoke 3                |
| stun                | 13 / 19 / 16 / 6 / 6 / 0                                 | 8 / 25 / 22 / 14 / 2 / 0       | fx.flare 3, metal flecks 15, wisp 1, fx.soot 2, smoke 2 + 2                                       |
| EMP                 | 16 / 17 / 13 / 0 / 0 / 0                                 | 11 / 11 / 7 / 1 / 0 / 0        | smoke 1, fx.flare 1, fx.fireSmoke 1, fx.arc 8                                                     |
| blood               | 6 / 6 / 3 / 0 / 0 / 0                                    | 37 / 37 / 37 / 29 / 0 / 0      | blood.mist 3, blood.spray 3, blood.burst 3, blood.drops 10 + 18                                   |
| impact, concrete    | 7 / 7 / 6 / 0 / 0 / 0                                    | 5 / 5 / 2 / 0 / 0 / 0          | chips 3 (12–18 m/s, 0.1 s), dust 1 + 1 (0.55 → 0.8–1.0 m)                                         |
| impact, metal       | 14 / 13 / 6 / 0 / 0 / 0                                  | 25 / 25 / 10 / 10 / 9 / 0      | sparks 15 (2–14 m/s, drag 15), spark burst 1, metal dust 9 (falls, 1.5 s)                         |
| impact, wood        | 7 / 7 / 6 / 0 / 0 / 0                                    | 14 / 14 / 14 / 12 / 0 / 0      | splinters 12 (3–5 m/s, g), dust 1 + 1                                                             |
| impact, plaster     | 7 / 7 / 6 / 0 / 0 / 0                                    | 30 / 30 / 30 / 28 / 0 / 0      | powder 10 + 18 (5–15 m/s, drag 9), dust 1 + 1                                                     |
| impact, glass       | 7 / 7 / 6 / 0 / 0 / 0                                    | 7 / 7 / 7 / 3 / 0 / 0          | glass dust 4, mist 3                                                                              |
| impact, water       | 7 / 7 / 6 / 0 / 0 / 0                                    | 20 / 20 / 20 / 10 / 0 / 0      | splash speckle 10, droplet splash 10                                                              |
| impact, snow        | 7 / 7 / 6 / 0 / 0 / 0                                    | 32 / 32 / 32 / 30 / 30 / 0     | snow puffs 30 (2 s), glitter 1, splash 1                                                          |
| impact, dirt        | 7 / 7 / 6 / 0 / 0 / 0                                    | 3 / 3 / 3 / 0 / 0 / 0          | clods 3                                                                                           |
| impact, foliage     | 7 / 7 / 6 / 0 / 0 / 0                                    | 3 / 3 / 3 / 3 / 0 / 0          | leaves 3 (1 s)                                                                                    |

Parameter by parameter, for the big effects:

| effect          | parameter            | estimate                     | decoded                                                                         |
| --------------- | -------------------- | ---------------------------- | ------------------------------------------------------------------------------- |
| frag            | sparks               | 26 at 7–17 m/s, 0.25–0.75 s  | 150 at 3–7 m/s, 0.25–1.25 s, drag 0.5, g −5 (glow sheet)                        |
| frag            | debris               | 18 at 3.5–9 m/s, 0.9–1.6 s   | 75 at 3–7 m/s in a 45° cone, 2 s, g −9.81 … −5, spin 600–1800°/s                |
| frag            | longest smoke        | 2.6–4.4 s, up to 4.8 m       | 0.75–1.75 s; whole effect gone by 2 s; largest smoke puff 2.6 m, ring 3.7–4.2 m |
| smoke grenade   | cloud radius, height | 3.6 m, 2.6 m                 | 2.1 m, 2.53 m                                                                   |
| smoke grenade   | hold, fade           | 9 s, 2.8 s                   | 11.2 s, 2.8 s (colour fades over the last 20 % of 14 s)                         |
| smoke grenade   | puff size, grey      | 2.3–3.3 m, 0.8               | 1.8–2.2 m, 0.5                                                                  |
| blood           | size, colour         | one 0.2–0.55 m dark-red puff | mist 0.23–0.3 m, spray streaks to 0.08 × 0.23 m, red (0.69, 0, 0)               |
| blood           | droplets             | none                         | 28 at 3–7 m/s, falling, 1 s                                                     |
| concrete impact | dust size            | 0.14 → 0.36 m                | 0.55 → 0.8–1.0 m over its 0.2–0.4 s life                                        |

### Unit 50 vs unit 52

The same library (v3), read as unit 50 did (`withoutUnit52`) and with unit 52's flags, links and lights. Particles in flight and light intensity on a flat floor at 0.02 / 0.1 / 0.2 / 0.3 / 0.5 / 0.8 / 1.5 / 3 s:

| effect               | particles, unit 50                           | particles, unit 52                          | light, unit 50 (to 0.3 s) | light, unit 52                 |
| -------------------- | -------------------------------------------- | ------------------------------------------- | ------------------------- | ------------------------------ |
| frag                 | 239 / 253 / 253 / 242 / 200 / 152 / 78 / 0   | 282 / 304 / 316 / 306 / 290 / 241 / 113 / 0 | 121 / 39 / 9 / 2          | 120 / 62 / 11 / 0              |
| nitro                | 245 / 250 / 246 / 234 / 193 / 154 / 78 / 0   | 297 / 355 / 420 / 467 / 517 / 523 / 155 / 0 | 146 / 46 / 11 / 2         | 143 / 75 / 14 / 0              |
| breach               | 246 / 253 / 253 / 244 / 205 / 163 / 76 / 0   | 284 / 292 / 292 / 282 / 248 / 208 / 97 / 0  | 121 / 39 / 9 / 2          | 56 / 136 / 55 / 18, 5 at 0.5 s |
| hard breach          | 245 / 253 / 253 / 241 / 205 / 164 / 76 / 0   | 284 / 292 / 292 / 280 / 244 / 198 / 97 / 0  | 158 / 50 / 12 / 3         | 73 / 177 / 71 / 23             |
| breaching round      | as frag                                      | as frag                                     | 121 / 39 / 9 / 2          | unchanged (estimate)           |
| stun                 | 8 / 25 / 22 / 22 / 21 / 14 / 2 / 0           | unchanged                                   | 258 / 82 / 20 / 4         | 320 / 320 / 25 / 0             |
| EMP                  | 11 / 11 / 10 / 7 / 2 / 1 / 0 / 0             | unchanged                                   | 66 / 24 / 7 / 2           | 16 / 80 / 80 / 41              |
| flash pop            | 13 / 19 / 18 / 16 / 6 / 6 / 6 / 0 (estimate) | unchanged                                   | 101 / 27 / 5 / 0          | 130 / 130 / 87 / 43            |
| impact, metal        | 25 / 25 / 10 / 10 / 10 / 10 / 9 / 0          | 25 / 25 / 25 / 21 / 10 / 10 / 9 / 0         | —                         | —                              |
| other impacts, blood | unchanged                                    | unchanged                                   | —                         | —                              |

- The extra particles are the sub-emitters: the frag's tendril smoke (E4 → E14) and streaks (E10 → 10 × E13), the nitro's arc trails (E6 → E16 → E17, the longest-lived, up to 523 at 0.8 s) and glitter (E9 → 10 × E15), the breach's E2 → 10 × E12, and the metal impact's flecks on death.
- The 3.7 m ring and the refraction sheet (distortion emitters) are no longer drawn: one fewer sprite per gadget, but the biggest one.
- Light colour, radius and curve are the game's; the peak is the estimate. Every gadget light is 5 m (stun and flash pop 8 m) instead of 12–18 m, and the frag family is a deeper orange, (1, 0.45, 0.21) instead of (1, 0.62, 0.32). The breach charges' light rises over 0.05 s and holds to 0.125 s; the stun's and flash pop's are flat gates of 0.1 s; the EMP's rises over 0.1 s and holds to 0.21 s.
- On a real round (Outback R02, busy moments, 3 interleaved runs each, with streaks drawn):
  - nitro #618 at 96.32 s: 238 → 575 particles, fx pass 0.2–0.3 → 0.6–1.0 ms;
  - breaching round #827 at 116.50 s: 696 → 813 particles, 0.6–0.7 → 0.7–1.4 ms;
  - nitro #924 at 130.93 s: 261 → 580 particles, 0.3–0.6 → 0.4–0.6 ms.

  Draw calls are equal, triangles +234 to +674 (two per particle) and dropped is 0. The machine was loaded (70–100 ms frames in both builds).

## Effect lights (unit 52)

A detonation places an effect set (kind `5903F0D0`). Besides its FX entities, the set names a light entity: a `3ADFCF6C` carrying the light component `0x0D6DBCA9` (docs/research/lighting.md). The light entities are shared templates. Most gadgets use 2759142626, a spot of 137,325 lm, range 5 m, colour white. So the set animates the light with its own named parameters and keyed curves (`packages/forge/src/fx/effectSet.ts`):

- **Parameter declarations.** `EB 0D E0 6C <u32 name hash> <u8>`. A value follows its hash as `<u32 hash> <6 × 00> <u8 type> <5 × 00> <value>`: type `0x0A` one f32, `0x0D` four f32 (a colour or a vector). The name hashes are CRC32s of plain names. Recovered: `Light Color`, `Light Radius`, `Light Intensity`, `Light_Intensity_Multiplier`, `IntensityExposure`, `Intensity`, `INTENSITY`, `RADIUS`, `Offset`, `Velocity`, `Enable`, `Start`, `ParticleSize`, `SphereSize`, `Min_Z`, `Max_Z`, `Global Direction`.
- **Keyed curves.** `<u32 class> 00 <u16 n> <u16 n> <n × u16 key> <n × f32 value>`, keys in 1/120 s ticks from the event. Two classes: `B99EA01C` (shaped curves) and `9C95630F` (step gates). The tick unit is checked on the smoke grenade: its fade keys 113 → 1445 → 1678 ticks = 0.94 → 12.0 → 14.0 s match its particles' 14 s life and their fade over the last 20 %.

The effect set per role (`FX_EFFECT_SETS`) and what it gives:

| role            | effect set   | light entity | parameters                                              | colour (max 1)                 | radius | intensity curve, t (s) → v                                               |
| --------------- | ------------ | ------------ | ------------------------------------------------------- | ------------------------------ | ------ | ------------------------------------------------------------------------ |
| frag            | 755139546    | 2759142626   | Light Radius 5, Light Intensity 18                      | (1, 0.4524, 0.2143)            | 5      | 0 / 0.042 / 0.125 / 0.208 / 0.3 / 1 → 0.72 / 1 / 0.205 / 0.067 / 0 / 0   |
| nitro           | 13159102487  | 2759142626   | the same                                                | the same                       | 5      | the frag's                                                               |
| breach          | 2439242220   | 2759142626   | the same, Enable 1, Velocity 1                          | the same                       | 5      | 0 / 0.05 / 0.125 / 0.217 / 0.35 / 1 → 0 / 1.01 / 0.97 / 0.27 / 0.045 / 0 |
| hard breach     | 285380329407 | 2759142626   | the same                                                | the same                       | 5      | the breach's                                                             |
| breaching round | 6798395880   | 2759142626   | RADIUS 5                                                | white                          | 5      | 0 / 0.017 / 0.117 / 0.5 → 1 / 1 / 0 / 0                                  |
| stun            | 2439246751   | 28469945339  | Light_Intensity_Multiplier 25                           | white                          | 8      | gate 0 / 0.1 / 0.208 / 1 → 1 / 1 / 0 / 0                                 |
| flash pop       | 53352485036  | 57444771944  | —                                                       | (0.07, 0.22, 1), the entity's  | 8      | gate 0 / 0.1 / 0.4 / 1 → 1 / 1 / 0 / 0                                   |
| EMP             | 386515701681 | 261875605    | ParticleSize 0.35, IntensityExposure 6, SphereSize 0.55 | white                          | 5      | 0 / 0.1 / 0.208 / 0.4 / 1 → 0 / 1 / 0.99 / 0 / 0                         |
| fire            | 244963865692 | 2759142626   | INTENSITY 0.25, RADIUS 1, Intensity 0.15                | white                          | 5      | the frag's                                                               |
| smoke           | 27012166679  | —            | —                                                       | —                              | —      | the cloud's fade (above)                                                 |
| muzzle          | 145062899709 | 141709032485 | —                                                       | (1, 0.724, 0.41), the entity's | 2.4    | 0 / 0.05 / 0.058 / 0.5 → 0.1 / 0.1 / 0 / 0                               |

- Colour is the set's `Light Color` when it has one, else the entity's colour normalised to a maximum of 1. Radius is the set's `Light Radius`, else the entity's range.
- The intensity curve is the set's first keyed curve. The renderer uses its shape normalised to peak 1 and ends the light at the first key after the last lit one (`decodedLight`). Unit 52 kept unit 42's estimated peak. Unit 59 puts the peak on the map lamps' scale (see [Light peaks](#light-peaks)).
- Applied: frag, nitro, breach, hard breach, stun, flash pop, EMP and the muzzle (`DECODED_LIGHT_ROLES`). Not applied, so these keep the estimate:
  - the breaching round: its set has two shaped curves and `RADIUS` instead of the `Light …` parameters, so which curve drives the light is not known;
  - fire: its set's first curve is the frag's 0.3 s flash, while the fire burns for seconds, and its `INTENSITY` / `Intensity` / `RADIUS 1` parameters are not mapped;
  - smoke: it has no light.
- The muzzle set is slot 0 of a weapon's muzzle table: weapon item → `7FE5F877` → `E261EA92` → `3ADFCF6C` → `4FD6E6D3` → `A4E78159`. Every weapon checked uses the same light entity 141709032485 (50 lm, range 2.4 m, colour (0.029, 0.021, 0.012)).

## Muzzle flash (unit 52)

The muzzle set 145062899709 places no particle effect for the flash itself. Its flash is a mesh: binding `7DFEB735` 141709239997 → mesh `ABEB2DFB` 141709239999, whose material (`505A2021`) maps texture 141709239972. The effect set's own particle effect (145062924182) is the smoke puff.

- The texture packs three sheets side by side, each with 8 variant rows. The mesh's UVs split it: side flames (u 0–0.488), small flames (u 0.491–0.763) and the front star (u 0.736–0.977). The sprite table cuts them with `crop` (`fx.muzzleSide`, `fx.muzzleMid`, `fx.muzzleStar`) and verifies them in the set's mesh material (`set`) instead of in an effect.
- The mesh: two crossed side planes 0.70 m along the barrel and 0.48 m wide, starting at the muzzle; small flame planes ≈ 0.35 m centred 0.09 m out; a front star plane 0.59 m square, 0.03 m out, across the barrel.
- The renderer draws it as up to three particles per shot (`emitMeshFlash`), all from the same random variant row:
  - the side flames as one barrel-aligned streak with its base at the muzzle. The mesh's u = 0 is at the muzzle (z 1.634), and the atlas cell's bottom is the streak's back end. From the front the streak is edge-on by itself.
  - the small flames and the star as camera-facing sprites. Their opacity is the share of their plane the camera sees (`flashView`): the star (across the barrel) shows by the cosine of the view to the barrel, the small flames (along it) by the sine. So from the side the star fades out, and from behind or in front the small flames do.
- The sheet is pale yellow-white (mean RGB 0.90, 0.84, 0.67). Its colour comes from the material. The forge's material parser (`resolveMaterial`) reads material 141709240011 as follows:

  | field             | value                                           |
  | ----------------- | ----------------------------------------------- |
  | shader            | emissive (class 16), not tintable, double-sided |
  | emissive map      | the flash texture                               |
  | UV scale          | (1, 0.125): one of the 8 variant rows           |
  | emissive colour   | (0.98, 0.87, 0.49) sRGB                         |
  | emissive strength | 0.9229                                          |
  | material colour   | (1, 1, 1, 15/255)                               |
  | second texture    | 139473982188 (`B.albedo`, not used)             |

  The library stores these as `meshes` (role `muzzle`).
- The renderer adds the flash over the scene as emissive colour (linear 0.96, 0.74, 0.21) × intensity × opacity:
  - the intensity is what map materials get for the same strength: 0.9229 ÷ (24/1024) = 39.4, capped at 16 (unit 37's estimated scale);
  - the opacity is the colour's alpha, 15/255, read as for glass.

  That makes ≈ (0.9, 0.69, 0.19), a yellow-orange flash. Both the strength's unit and the alpha's meaning are interpretations. Without the material the flash takes unit 42's `MUZZLE.petal` (5, 2.9, 1.1) and `MUZZLE.core` (7, 5, 2.4). Those blow the 0.70 × 0.48 m sheet out to a cream cloud in the real-data shots, and so would the sheet drawn as stored.
- The side-flame streak was invisible in the first real-data shots. Every velocity-stretched particle had been culled since unit 42; see [Streak particles](#streak-particles-unit-52).
- Third person: the characters system (unit 39) draws its own procedural flash sprite at the weapon model's muzzle. While the game's flash is drawn, fx hides those sprites' materials (`CharacterMuzzles.setHidden`, depth-tested sprites only) and draws the mesh flash at the same position. The first-person viewmodel keeps its own flash (not depth-tested, drawn by the characters system).
- Unit 52 drew this flash for every weapon. The set is slot 0 (no barrel) of table 147090060255, the rifles' table. Unit 59 picks the set per weapon and barrel (see [Muzzle flashes per weapon](#muzzle-flashes-per-weapon)).

## Streak particles (unit 52)

Velocity-stretched particles were never drawn. These are particles with a streak vector: unit 42's spark streaks and flash petals, and every decoded layer with a streak module (the metal impact's sparks, for example).

- The particle quad's corners are (±1, ±1) and the material culls back faces. On the streak path, corner c lands at `ay · c.x · w/2 + ax · c.y · len/2`, with `ax` the projected streak direction. With `ay = (−ax.y, ax.x)`, that basis has determinant −1, so every streak quad was clockwise on screen and culled. Camera-facing sprites (a rotation, determinant +1) were unaffected.
- Particle counts did not show it: the culled particles were still emitted, sorted and uploaded.
- What was missing: 19 layers of the recipes in use, 16 decoded and 3 estimated. These are the 150 sparks of the frag, nitro, breach, hard breach and breaching round (glow sheet, 3–7 m/s, streak 0.035 s); their sub-emitter streaks (10 each); the stun's 15 flecks; the sparks of the metal impact (15), plaster (18), foliage (3) and snow (30); and the blood droplets (18). The estimated ones are fire's embers (26 + 10) and flash pop's 10 sparks. Unit 42's estimates had streak layers in 8 kinds as well.
- Found with the `fx.records` test hook on the muzzle flash's side streak. In Outback R02 its screen ends were (0.32, −0.01) → (−0.31, −0.19) in NDC, yet nothing was drawn. The same particle drawn camera-facing showed the sheet.
- Fix: `ay = (ax.y, −ax.x)` (`render.ts`; `render.test.ts` reads the shader's basis and checks the winding).

## Game data (unit 59)

Unit 59 replaces several of unit 52's estimates with values from the game's data: the effect lights' peaks, the blinding gadgets' white-out, the smoke grenade's fade and motion, and per-weapon and per-barrel muzzle flashes. Library v4 stores them (`lights[].candela`, `screens`, `setCurves`). The weapons' muzzle tables are resolved per round over IPC (`assets:fxMuzzles`). `fx.unit59(false)` switches the additions off for A/B.

### Light peaks

The light component's f32 at +113 is luminous flux in lumens. The map lamps use the same field (docs/research/lighting.md). The viewer lights a map lamp at Φ · lum(colour as stored) / 4π candela × `LAMP_GI_PER_LUX` (1.0e-4 GI units per lux, measured in the GI bakes by unit 47) × the eye adaptation. An effect light now goes through the same conversion:

- candela at a curve value of 1 = Φ / 4π × lum(colour) × multiplier (`effectSetLight`, forge);
- colour = the set's `Light Color` as stored (not normalised), else the entity's colour;
- multiplier = the set's `Light Intensity`, else `Light_Intensity_Multiplier`, else 1;
- intensity(t) = candela × the curve as stored (not normalised), so the peak is candela × the curve's maximum.

The renderer multiplies this by `LAMP_GI_PER_LUX × r6GiScale`, the same factor the lamp pool gets (`adapt × tn.lamps`; `tn.gi` = `tn.lamps` = 1 by default), and only when the map has GI probes. Without probes, or with the A/B switch off, the estimate stays. The attenuation is the same as for the lamps, 1/d² × (1 − (d/r)⁴)².

| role               | light entity | Φ (lm)  | colour as stored      | lum    | multiplier | peak (cd)  | estimate |
| ------------------ | ------------ | ------- | --------------------- | ------ | ---------- | ---------- | -------- |
| frag, nitro        | 2759142626   | 137,325 | (0.84, 0.38, 0.18)    | 0.4634 | 18         | 91,144     | 140, 168 |
| breach, hard       | 2759142626   | 137,325 | (0.84, 0.38, 0.18)    | 0.4634 | 18         | 92,192 (*) | 140, 182 |
| stun               | 28469945339  | 137,325 | (1, 1, 1)             | 1      | 25         | 273,200    | 320      |
| flash pop          | 57444771944  | 137,325 | (0.071, 0.218, 1) (†) | 0.2429 | 1          | 2,654      | 130      |
| EMP                | 261875605    | 137,325 | (1, 1, 1)             | 1      | 1 (‡)      | 10,928     | 80       |
| muzzle (unit 52's) | 141709032485 | 50.27   | (0.029, 0.021, 0.012) | 0.0220 | 1          | 0.0089     | 6        |

(*) the breach curve peaks at 1.0115. (†) the entity's colour, the set has none. (‡) `IntensityExposure` 6 is not applied: its meaning is unknown.

- Scale on screen: in Oregon R04 the lamp factor was 0.108 per cd at the round start, 0.041 in the frag's view and 0.0088 in the stun's (the adaptation follows the scene). So at the same moments the frag's light is 26–32× the estimate (3,421 against 129 at 0.03 s), the nitro's 37×, the hard breach's 39×, the EMP's 14× and the stun's 7–8×. The frag now lights its room orange and the stun floods its room white for its 0.2 s gate. A white 500 lm map lamp gives 40 cd, so the frag peaks at about 2,300 such lamps, for a few frames.
- The breaching round and the fire keep the estimate (unit 52 does not apply their curves).
- Muzzle lights are effectively off: 0.0004–0.0089 cd at their peak, with curve peaks of 0.1 at most (0.1005, 0.05, 0.0212, 0.0148, 0.0043 across the tables). Their sets also carry `Intensity Mult` 0. On the lamp scale that is below 0.001 viewer units, under the light pool's 0.01 threshold. The A/B shows the estimated 6-unit, 2.4 m light gone.

### Stun white-out

A blinding gadget's detonation (kind `D62F1595`, reached archetype → `7FE5F877` → `E261EA92` → projectile `3ADFCF6C` → detonation) holds two radii: f32 @42 and @46. It names a status effect (`9A3EB4E8`), which names the screen effect set (`5903F0D0`) and carries a `<Name>FadeByTimeStrengthModifier` block. Its value is the f32 13 B after the u32 `0x808F658B` that follows the name (`packages/forge/src/fx/screen.ts`).

| gadget    | detonation   | radii (m) | status effect | screen set   | fade-by-time |
| --------- | ------------ | --------- | ------------- | ------------ | ------------ |
| stun      | 104281054832 | 3 / 15    | (first ref)   | 297391108844 | 2.8 s        |
| flash pop | 104281054995 | 3 / 15    | (first ref)   | 297391108844 | 1.6 s        |

- The screen set has seven keyed curves. One starts at 1 and ends at 0: t 0 / 0.183 / 0.6 / 0.85 / 1.275 / 1.958 / 2.8 s → 1 / 1 / 1 / 0.88 / 0.48 / 0.14 / 0. That is read as the white-out. It ends at the stun's 2.8 s exactly.
- The renderer (`screenBlind`) takes near / far from the radii (the estimates were 3 / 10 m for the stun and 2 / 6 m for the flash pop) and this curve times the exposure instead of the exponential fade. The flash pop's curve is the same curve compressed to 1.6 s, which is an interpretation. The facing and line-of-sight law and the peak (1 for the stun, 0.85 for the flash pop) stay unit 42's.
- Not used: the other six curves (0 → 1 → 0.5 and similar) and the status effects' own keyed curves (stun: 1 / 0.5 / 0 at 0 / 2.49 / 3.5 s; Ying: 1 / 0.49 / 0 at 0 / 2.5 / 2.8 s). Their targets are not known.
- The flash pop's particle effect (57476737950) still does not parse, so its particles stay estimated.

### Smoke and gas

The smoke grenade's set 27012166679 has two gate curves: t 0 / 0.94 / 12.04 / 13.98 s → 0 / 1 / 1 / 0, and t 0 / 13 / 16 → 1 / 1 / 0. The first matches its particles' fade, so it is read as the cloud's envelope (`smokeSetCloud`). The second is not used.

- Motion: the 31 emitters of its effect spawn every puff at t = 0 where they are, at speed 0.001 m/s, with no acceleration, drag or spin. The puffs stand still. The renderer sets the cloud's spread time to 1 ms (`expand`) and drift, rise, breathing and spin to 0 (`drift`).
- The envelope replaces both the 0.3 s fade-in and the staggered fade-out (unit 50's hold of 11.2 s ± 0.8 s, outer puffs up to 1.2 s earlier, then 2.8 s of fade). The cloud is now full from 0.94 s to 12.04 s and gone at 13.98 s, inside the timeline's 14.5 s.
- Size: only emitter E0 has a size curve (0 → 1 over 0.99 s, base 1 m). The other 30 keep their size from birth (1–2 m, one 4 × 5 m), so the cloud stands at full size from the start and only fades in. The renderer draws every puff at full size from the start (real data: Clubhouse R03, smoke at 0.3 s).
- Still estimated: the puffs' positions (the cloud model's distribution, not the 31 emitters' offsets), their sizes and their opacity.
- Gas: no lingering cloud effect was found, only the canister puff. The cloud stays estimated, and the A/B leaves it unchanged.

### Size-curve domains

Colour curves run on normalised life: their domains stay within [0, 1] and sub-second particles end exactly at 1. Size curves do not. About 20 % of their domains end past 1.05, which normalised life never reaches. In the commonest size mode (2: 1,988 emitters, 896 with a shaped curve), 248 curves end at 1. The others' end over the particle's maximum life has a median of 0.80, with 10th / 90th percentiles of 0.08 / 3.45. That is only weakly tied to the life, so unit 50's reading (age in seconds, holding the last key) is kept but remains unproven.

### Debris

- Frag and nitro: the sets place no mesh. Their debris is the 75 chips of the decoded effect (sheet 3117347197, 3–7 m/s in a 45° cone, gravity), already drawn since unit 50.
- Breach (2439242220): seven mesh entities. Each has a mesh binding, materials and a physics body (kind `B30B3A82`): mass 1.0 at @32, a 3 × 3 inertia tensor, a centre, then a convex hull (15 points at @100 on the first). The meshes are 3–4 cm thick and 11–27 cm across: pieces of the charge.
- Hard breach (285380329407): four such entities of 40 × 68 × 9, 28 × 62 × 8, 30 × 15 × 6 and 30 × 11 × 6 cm.
- They are not drawn. No launch speed, direction or lifetime was found in the set or the bodies, and drawing them would need a mesh path in the fx renderer.

### Muzzle flashes per weapon

The muzzle set is chosen per weapon and per barrel (`packages/forge/src/fx/muzzle.ts`):

```
weapon item 1C5C0E2D → appearance 7FE5F877 → visual set E261EA92 → entity 3ADFCF6C
  → fire record 4FD6E6D3 (128 B; u64 @4) → muzzle table A4E78159 (u32 class, 12 × u64 effect sets)
```

- 1,989 of the install's 2,244 weapon items reach a fire record. The 101 fire records name six tables: 147090060255 (487 items), 147090059544 (500), 147090163326 (474), 147090239737 (259), 248612685411 (84) and 367536327113 (5).
- Slots 0–5 carry the flash light (entity 141709032485) and a burst puff. Slots 6–11 repeat the meshes of slots 0, 2, 3, 4 and 5 with rate-spawned puffs and no light curve; they are not used.
- The barrel item (`8AA20BD3`) picks the slot by its name record (`5D2F43CC`): `REMOVE` 0, `Suppressor` 1, `Flash` 2, `Compensator` 3, `Muzzle Brake` 4, `Heavy` 5.
  - Slots 1 and 2 follow from the data: no suppressor set has a flash mesh, and the flash hider's mesh and light are the smallest and it has its own parameter FE94F0A5.
  - Slots 3, 4 and 5 follow the barrel items' uid order, an inference. Compensator and muzzle brake share parameter 987DBEB1.
- In Oregon R04 the tables split by class: 147090239737 for the SMGs (SMG-11, P90, MP5, MPX), 147090060255 for the rifles (M4, R4-C, 556XI, F2, C8-SFW), 147090059544 for the Commando 9 and MK1 9mm, and 147090163326 for the M590A1 shotgun and the D-50.
- The flash meshes differ in size per slot. The renderer scales unit 52's flash by the mesh's bounding box against the default 0.59 × 0.59 × 0.78 m (`muzzleScaleOf`): along the barrel and across it.

  | weapon (table, barrel)     | scale (along × across) |
  | -------------------------- | ---------------------- |
  | SMG-11 / P90 (flash hider) | 0.28 × 0.26            |
  | MP5 / MPX (compensator)    | 0.50 × 0.43            |
  | M4 / 556XI (compensator)   | 1.31 × 1.36            |
  | R4-C / F2 / C8-SFW (flash) | 0.59 × 0.69            |
  | D-50 (muzzle brake)        | 1.45 × 1.29            |
  | MK1 9mm (muzzle brake)     | 0.45 × 0.37            |
  | M590A1, no barrel (slot 0) | 1 × 1 (the default)    |
  | suppressor (any table)     | no flash               |

- A suppressed weapon draws no flash. The shotgun's table slot 0 is the default flash, so shotguns look as before (without the light).
- The held weapon is found per shot: the snapshot's weapon entity → its inventory slot (`WeaponTrack.slot`) → the round loadout's weapon and barrel (`roundWeaponLoadouts`). Weapons the loadout does not cover keep the default flash.
- First person: the viewmodel keeps its own procedural flash (unit 39, in the characters system). Per-barrel scale there needs the characters system (see docs/units/59-fx-data.md).

### Third-person flash sprites

Unit 52 found the characters system's third-person flash sprites by object name (`muzzle-flash`) and hid their materials while fx drew the game's mesh flash. `setFlashSpriteProvider` (features/fx) is the explicit replacement: the characters system registers a provider with its third-person sprites and a hide switch, and fx stops scanning. Until a provider is registered, the scan by name stays.

## Effect-light shadows and clipping (unit 63)

On the lamps' scale (unit 59) the effect lights are 6–96× unit 52's estimate. Drawn as unshadowed point lights, they light what lies behind a wall within their 5 or 8 m radius. In Oregon R03, stun #684 lights the extinguisher and the wall-mounted gadgets on the near side of its wall. Unit 63 checked whether the game shadows or clips effect lights.

### What the data holds

**The light entities.** The comparison covers the light component (`0x0D6DBCA9`, offsets from marker + 10 as in docs/research/lighting.md) of the five effect light entities against the 1,584 lamps of Outback, Oregon, Clubhouse and Villa. These bytes differ:

| offset | type | lamps                              | frag, nitro, breach (2759142626), EMP (261875605) | stun (28469945339), flash pop (57444771944) | muzzle (141709032485) |
| ------ | ---- | ---------------------------------- | ------------------------------------------------- | ------------------------------------------- | --------------------- |
| +0     | u8   | 0 (1,569), 1 (15)                  | 0                                                 | 1                                           | 0                     |
| +9     | f32  | 2.0 (1,569)                        | 1.0                                               | 1.0                                         | 2.0                   |
| +13    | f32  | 2.0 (all)                          | 1.0                                               | 1.61                                        | 2.0                   |
| +17    | f32  | 1.0 (1,569)                        | 1.0                                               | 1.48                                        | 1.0                   |
| +93    | u8   | mode 2 (970), 1 (582), 0 (32)      | 1                                                 | 1                                           | 1                     |
| +117   | u8   | 0 (all 1,584)                      | 1                                                 | 1                                           | 0                     |
| +122   | u8   | 1 (1,518), 0 (66)                  | 1                                                 | 0                                           | 1                     |
| +276   | u8   | 1 (all)                            | 1                                                 | 1                                           | 1                     |
| clip   | AABB | the lamp's room (docs/lighting.md) | (0, 0, 0)–(5, 1, 1)                               | (0, 0, 0)–(8, 1, 1)                         | (0, 0, 0)–(2.4, 1, 1) |

- **+117** is set on every gadget light and on no lamp or muzzle. It fits a "run-time / effect light" flag better than a shadow flag.
- **+122** is the only bool that splits the gadgets: 1 on the frag family, the EMP and the muzzle, 0 on the stun and the flash pop, and 1 on 96 % of the lamps. If it means "casts shadows", the stun would leak and the frag would not. Nothing else in the data says what it means, and the viewer cannot test it against the game, so it is not used.
- **+0, +13, +17** differ only on the blinding gadgets. They are a flag and two scales of unknown meaning.
- **The clip box** (the last AABB `0x6B2336E6`) of every effect entity is (0, 0, 0)–(range, 1, 1) in entity space. A spot points along +Y, so this box would cut the cone at 1 m and drop everything at x < 0. It is a default, not a room bound: the template is placed anywhere at run time, so no room can be authored into it.

**The effect sets.** The 10 sets (frag, nitro, breach, hard breach, breaching round, stun, flash pop, EMP, fire, muzzle) declare 21 parameters with unrecovered names. Every one is type `0x0A` (f32) or `0x0D` (4 × f32), and none holds a 0 / 1 on the frag or the stun. 882 spellings of shadow, clip, volume, room and light words were hashed with CRC32 (`Cast Shadows`, `CastShadow`, `Shadow`, `Light Shadows`, `Clip Box`, `Volumetric`, `Room`, `Portal`, … in plain, `_`, camel, upper and lower case). None matched.

**Rooms.** No room, portal or cell record is known for the maps. Unit 47's search for a per-room entity found none (docs/research/lighting.md, Reflection probes). The lamps' clip boxes are per lamp, so they do not apply to a light placed at run time.

So the data shows neither a confirmed shadow flag nor any clipping for effect lights. Whether the game ray-traces, shadow-maps or leaks them cannot be read from the files.

### What the viewer does

Following the brief ("stop the leak the cheapest way that matches the data"), a light stops at the walls the map's GI probes know. The DDGI distance atlas holds, per probe and direction, the mean and mean² distance to the first surface. The GI already uses it for its own visibility. Every lit material samples it, so the term needs no new texture unit. A cube shadow map would need one: the map's heaviest programs use all 16 (`MATERIAL_SAMPLER_BUDGET`, unit 53; on Oregon 4 of 355 programs sit at 16). It would also cost up to 6 extra renders of the map around the light per frame of the flash.

**The atlas's reach.** Every texel stops at RTXGI's ray length, 1.5 · √3 · spacing (2.598 m in the 1 m volumes; docs/research/lighting.md, Probe rays). A texel at the reach is a miss, not a surface. A first version read it as a wall 2.6 m out, so everything farther than that from the light's probes went dark: on Oregon R03 the room view of breaching round #370 kept 0.72 of its light where rays say 0.90 reaches it, and lit surfaces beyond 2.6 m kept 0.18 (table below). The direction convention was checked the same way: from each probe, 64 rays against its texels under all 48 signed axis permutations. The identity fits best on every probe (median |log(texel / ray)| 0.11–0.19).

So the test runs from the light's end, and from the fragment's end only where the light's probes cannot see:

- **The light's end** (`features/fx/occlusion.ts` `pickProbes`, a pure function of the light's position and the GI data, cached per position):
  - the finest volume holding the light;
  - the 8 probes of its cell, each weighted by its trilinear weight × how well it sees the light (its own texel towards the light, Chebyshev as RTXGI does it, ≥ 0.25); if none sees it, the 4 × 4 × 4 block around the cell, weighted by visibility / (1 + d²);
  - the group of those probes that see each other with the most weight (an 8² texel spans about 30°, so a probe behind a wall can "see" a light 0.2 m in front of it);
  - the best 4.
  - Breaching gadgets (breach, hard breach, breaching round, pellet, thermite) sit on the wall they open, so their light is in its plane. They take the two heaviest groups of the block, 2 probes each, and the better side wins per fragment (`split`).
- **The surface's own plane first:** a light behind it is dropped whatever the normal map says (three's `nonPerturbedNormal`; the test point's offsets use it too). On Oregon R03 the craters of the bullet-hole decals on the near face of stun #684's wall faced the stun through their normal maps. The probes beside the wall's hole half saw them, so they stayed as lit as without the term.
- **Per probe:** the texel towards the fragment's test point (moved `r6FxBias`, 0.1 m, towards the light and off the surface). Nearer than the texel: visible. A texel short of the point: Chebyshev (c³), unless it is a miss (at or above 0.9 of the reach, `FX_MISS`: the 8² texels blur hits into misses). Then the probe cannot tell, and its vote goes to the far end, ramped in over the first 0.5 m past the texel (`FX_FAR_RAMP`, so there is no seam at the reach).
- **The far end** (`fragmentCage`, `farEnd`; shader `r6FxCage`, `r6FxFarEnd`): the 8 probes around the fragment (0.1 m off the surface along the normal) in the finest volume holding it, as the GI samples them, each weighted by trilinear weight × how well it sees the fragment. Their texels towards the light say whether it is in view, with the same miss rule. A fragment needs it only for the lights whose probes hand it a vote, so most fragments never set it up; when one does, it is set up once and shared by every light.
- **Per fragment:** the probes' weighted mean (two-sided: the better side). The reach comes from the volume table (row 5 z, the bake's measured `maxRayDistance`, unit 60), else RTXGI's formula.

**Tuning (Oregon R03: frag #745, breaching round #370, stun #684).** Ground truth comes from rays:

- 96 rays from the light (seen and hidden surfaces);
- the leak test's points (the wall's lit face next to the light, the floor in front of it and the room behind it);
- a 24 × 14 grid of view rays in the room and leak views.

Each point is classified by a ray from the light. Its surface normal comes from two parallel rays 2 cm beside the hit (the raycast hook gives none), and each point is weighted by the light's falloff × max(0, n·l). From the probes' raw samples (`R6_63_PARTS=shots`, `cost.json`), the scratch scripts scored the light end's miss share (0.8–1) and bias (0.1, 0.2). They also scored the cage's offset (0.1–0.4 m, along the normal or towards the light), its weight (trilinear × sees, squared or not, and the GI's own wrap / Chebyshev / crush weight), the far end's miss share and tolerance, and the ramp (0–1 m). The four versions:

| version                                         | within 2.6 m: lit kept / unlit kept | beyond: lit kept / unlit kept | the wall's lit face by the light | the room behind the wall | room view kept (frag / breach / stun; rays: 0.76 / 0.90 / 0.97) |
| ----------------------------------------------- | ----------------------------------- | ----------------------------- | -------------------------------- | ------------------------ | --------------------------------------------------------------- |
| light end only, texel at the reach = a wall     | 0.99 / 0.63                         | 0.18 / 0.01                   | 0.96                             | 0.00                     | 0.89 / 0.72 / 0.90                                              |
| light end only, misses at 0.9 of the reach      | 0.99 / 0.63                         | 0.75 / 0.12                   | 0.96                             | 0.00                     | 0.91 / 0.87 / 0.93                                              |
| both ends multiplied, cage weight (tri · sees)² | 0.97 / 0.51                         | 0.62 / 0.08                   | 0.69                             | 0.00                     | 0.56 / 0.80 / 0.91                                              |
| light end, the far end past a miss (shipped)    | 0.99 / 0.63                         | 0.63 / 0.06                   | 0.96                             | 0.00                     | 0.90 / 0.84 / 0.92                                              |

- Within the reach the light's own probes are the best judges. Every cage weighting darkened the lit face of the wall next to the light: the cage of a point 0.1 m off a wall holds probes behind it that cannot see the light, and the frag's wall face fell to 0.06.
- Beyond the reach the far end halves the unreachable light kept (0.12 → 0.06) for 0.12 of the reachable.
- The unreachable light kept within the reach (0.63) is almost all behind small things next to the light. The heaviest point of the frag's room view is the closet's back wall behind a wire shelf: all four probes see it at the surface, and one ray from the light hits the shelf. 1 m probes cannot resolve such occluders, and a single ray overstates a wire rack.
- The leak tests' rooms behind the wall get no light in any version.
- The ray truth is the engine raycast's scene, which is not always the rendered one. In Clubhouse R05's leak views, the shader's pixels (the e2e `pixels` part) show fragments 1–2 m nearer the light than the grid ray's hit, and those fragments are lit, correctly. Scores on views across rounds are in docs/units/63-fx-light-occlusion.md.

On the synthetic wall of `occlusion.test.ts` (1 m probes, 8² texels):

- The light side is 0.95–1 lit, and so is the wall's lit face.
- Behind the wall the light is < 0.2 at 0.3 m, < 0.03 at 0.6 m and < 0.01 at 1 m.
- With every texel at the reach, open space stays lit 6 m from the light.
- A wall 3.5 m from the light, beyond its probes' reach, still stops it (< 0.05 behind) through the far end.

## The sprite table (`packages/forge/src/fx/sprites.ts`)

There are 47 entries (26 from unit 44, 12 from unit 50, 9 from unit 52). Every sheet was looked at by hand, and every entry names the effect it was taken from. At each build, `buildFxLibrary` re-reads that effect and sets `verified` when the effect still references the map; for the muzzle sheets it checks the effect set's mesh materials instead (`set`). 47 / 47 on Y11S3.

| key                   | map          | effect (source) | sheet                                    | mode / rgb        |
| --------------------- | ------------ | --------------- | ---------------------------------------- | ----------------- |
| smoke                 | 3117336035   | frag            | 8×4 dense puff → wisps, BC3              | flipbook / grey   |
| cloud                 | 45416147883  | smoke grenade   | 8×4 billowing cloud variants, BC3        | variants / grey   |
| flame                 | 918029180    | fire            | 8×4 (30 used) fire loop, BC3             | flipbook / colour |
| fireball              | 845085680    | frag            | 8×8, first 16: fireball, BC1 (additive)  | flipbook / colour |
| glow                  | 1078766403   | frag            | 2×2 (3 used) soft glows, BC1             | variants / white  |
| star                  | 63030207     | bounce          | 1×1 four-point glint, BC1                | variants / white  |
| petal                 | 2638406842   | 1077435804      | 1×1 128×32 streak, rotated               | variants / white  |
| debris                | 3117347197   | frag            | 4×2 rock / splinter chunks               | variants / grey   |
| ring                  | 38859515     | frag            | 1×1 shock ring                           | variants / white  |
| dust                  | 27330867958  | concrete impact | 4×4 dust puff flipbook                   | flipbook / grey   |
| wisp                  | 2441411061   | stun            | 4×1 smoke wisps                          | variants / grey   |
| arc                   | 2441411140   | nitro           | 4×1 electric arcs                        | variants / white  |
| spark                 | 1513096709   | metal impact    | 1×1 128×32 spark streak, BC1, rotated    | variants / white  |
| sparkBurst            | 21325288081  | metal impact    | 2×2 spark bursts                         | variants / white  |
| impact.dust.debris    | 2183825301   | concrete impact | 2×2 concrete chips                       | variants / grey   |
| impact.wood.debris    | 534335550    | wood impact     | 2×2 wood splinters, BC1, brown           | variants / colour |
| impact.metal.debris   | 1214958085   | metal impact    | 2×2 metal flecks                         | variants / grey   |
| impact.metal.dust     | 3117347178   | metal impact    | 4×2 dust blobs                           | variants / grey   |
| impact.glass.debris   | 3634951035   | glass shards fx | 2×2 shards, BC1                          | variants / white  |
| impact.glass.dust     | 98929785398  | glass impact    | 2×2 crack / powder                       | variants / grey   |
| impact.plaster.dust   | 4445565642   | plaster impact  | 2×2 white powder puffs                   | variants / grey   |
| impact.foliage.debris | 3488029220   | foliage impact  | 2×2 leaves, BC1, green                   | variants / colour |
| impact.water.dust     | 3232340703   | water impact    | 8×4 splash speckle flipbook              | flipbook / grey   |
| impact.water.debris   | 46454940750  | water impact    | 1×1 droplet splash                       | variants / grey   |
| impact.snow.dust      | 2441411104   | snow impact     | 2×2 snow puffs                           | variants / grey   |
| impact.dirt.debris    | 68959984     | dirt impact     | 4×4 clods                                | variants / grey   |
| blood.mist            | 264603169577 | blood hit       | 8×4 mist puff flipbook, BC3              | flipbook / grey   |
| blood.spray           | 27470496796  | blood hit       | 6×4 spray flipbook                       | flipbook / white  |
| blood.burst           | 27470481622  | blood hit       | 6×4 burst flipbook                       | flipbook / white  |
| blood.drops           | 991658654    | blood slot 9    | 2×2 dark-red droplet clusters, BC1       | variants / colour |
| fx.fireSmoke          | 13158906119  | frag            | 9×9 fire burst → smoke column            | flipbook / grey   |
| fx.wisp               | 3192013401   | frag            | 4×4 thin streaky smoke                   | flipbook / grey   |
| fx.ball               | 835237263    | nitro           | 8×8 white fireball → dark smoke          | flipbook / grey   |
| fx.puff               | 3734775768   | nitro           | 10×10 dense puff → wisps                 | flipbook / grey   |
| fx.glitter            | 1453207145   | nitro           | 4×4 bright specks                        | variants / white  |
| fx.soot               | 16953877336  | stun            | 4×4 black puffs                          | flipbook / grey   |
| fx.flare              | 2225895920   | stun            | 2×2 white-hot spark flares               | variants / colour |
| fx.arc                | 9472197961   | EMP             | 4×4 blue electric arcs                   | flipbook / colour |
| fx.tendril            | 12136488728  | frag            | 3×6 smoke tendril (frag E14, nitro E17)  | flipbook / grey   |
| fx.glassDust          | 365593146955 | glass impact    | 8×4 glass-hit dust                       | flipbook / grey   |
| fx.glassPuff          | 365593146985 | glass impact    | 4×4 glass-hit puff                       | flipbook / grey   |
| fx.snowPuff           | 33126765107  | snow impact     | 6×3 snow-hit puff                        | flipbook / grey   |
| fx.snowDust           | 178419125    | snow impact     | 8×4 snow-hit dust                        | flipbook / grey   |
| fx.dirtSpeck          | 3232340712   | dirt impact     | 1×1 dirt speck                           | variants / grey   |
| fx.muzzleSide         | 141709239972 | muzzle set      | 1×8 side flames, crop u 0–0.488, rotated | variants / colour |
| fx.muzzleMid          | 141709239972 | muzzle set      | 1×8 small flames, crop u 0.491–0.763     | variants / colour |
| fx.muzzleStar         | 141709239972 | muzzle set      | 1×8 front star, crop u 0.736–0.977       | variants / colour |

**rgb modes.**

- `grey`: sheets are stored as luminance and normalised to a mean luminance of 0.85, with the gain clamped to 0.5–3. The recipe colours tint them, as they tinted unit 42's procedural tiles.
- `colour`: sheets keep their RGB. The renderer then sets the tint to its luminance, so the texture supplies the hue.
- `white`: sheets keep only the shape.

## Atlas

`fx/atlas.bin` is RGBA8 with rows bottom-up. Up to unit 50 it was 2048² (16 × 16 cells) and full, so sheets that did not fit were dropped. Unit 52 (library v3) grows it by rows:

- 16 columns of 128 px cells, each with a 2 px transparent pad and neutral grey under alpha 0. Rows are added as the sprites need them, at most `FX_ATLAS_MAX_ROWS` = 32 (4096 px; `atlas.rows` in the library). A sprite that still does not fit is listed in `stats.missing`.
- Cells 0–15 are reserved. The renderer copies unit 42's procedural tiles there, so recipes can still fall back per sprite.
- Y11S3: 47 sprites in cells 16–360 (345 cells), 24 rows, 2048 × 3072. GPU memory: 24.0 MiB RGBA8, 32.0 MiB with mips (16.0 / 21.3 MiB before). Nothing is missing. The table's `max` caps (cloud 12, fire-smoke 8, …) stay, so unit 50's sets keep their frames.
- Flipbooks and variant sets are sub-sampled to 16 frames at most.
- Frames are cut from the smallest mip whose frames are ≥ 124 px, with a box filter and premultiplied averaging.
- A build takes about 0.8 s.

## Known gaps

- **Soft particles.** 124 of the 165 decoded emitters carry the soft flag (@80). The viewer has no depth texture, so big puffs that cross a wall show a hard edge there (seen on the nitro's smoke in Outback R02).
- **Distortion.** The refraction map 2822343254 and the 3.7 m ring 38859515 are distortion emitters. The viewer has no refraction pass, so they are not drawn.
- **Light peak.** Unit 59 takes it from the data on the lamps' scale (see [Light peaks](#light-peaks)). The breaching round's and the fire's lights keep the estimate, and the EMP's `IntensityExposure` 6 is not applied. Without GI probes (or in the A/B) the estimate stays.
- **Size-curve time base.** Size curves are read as age in seconds (see [Interpretations](#interpretations)). This reading follows from the survey and is not stored in the data. The frag-family flare spawner (size curve over 93 s, no lifetime or colour module) is not drawn.
- **Streak length, spawn shape on the surface.** Streak sparks keep unit 42's length. Box shapes are drawn as spheres of their radius. A sub-emitter's velocity mode 7 is read as "along the parent's direction", and the type 1 event's float (0.13 + 0.24 on the metal impact) is not mapped.
- **Not decoded.**
  - Flash pop (57476737950) does not parse, so its particles stay estimated; only its light comes from the data.
  - Gas: the effect found is the canister puff, so the cloud stays estimated.
  - Smoke grenade: the fade and the still puffs are the game's (unit 59). The puffs' positions, sizes and opacity stay estimated.
  - The white-out's radii and curve are the game's (unit 59). Its facing law, its peak and the event durations stay unit 42's.
  - Destruction debris (`debris` events): the breakable's surface response gives the impact puff (slot 0). The table's other slots were not tied to the break itself, so the chunks stay estimated.
  - Gadget debris meshes: the breach's 7 and the hard breach's 4 rigid-body chunks are not drawn (see [Debris](#debris)).
- **Muzzle flash.** It is drawn from the game's mesh and texture, sized per weapon and barrel (unit 59), but its brightness is an estimate and its star faces the camera. Slots 3–5 of the tables are matched to the barrels by uid order. The first-person viewmodel keeps its own flash.
- **Breakable surfaces.** 18 surface responses resolve to effects the renderer has no family for (27330808686 × 9, the flesh hit × 3, …), and 12 have no slot-0 effect. Their breakables keep the concrete puff (114 of Outback R02's 483 destruction puffs).
- **Reference footage.** The game's hub videos (`videos/ui/*.webm`) are map backdrops, an operator render and an esports trailer. The other folders hold trailers and tutorials. Only one shot shows a gadget up close: `y10s2_dual_front_tutorial.webm` at ≈ 86.7 s shows a remote charge as a saturated yellow-orange fireball for ≈ 0.2 s (peak ≈ 0.13 s), then wide sparks and thin grey smoke. That fits the emissive `fx.ball` and the 0.3 s light. Its muzzle shots (≈ 85.5 s) are stylised tracers and were not used.
