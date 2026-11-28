# Particle effects in the forge (units 44, 50)

This note covers how the game stores particle effects and their sprite sheets, and how the viewer finds them. Unit 42 built the fx system with procedural sprites. Unit 44 replaces those sprites with the game's own textures. Unit 50 decodes the emitters (counts, lifetimes, sizes, motion, colour per emitter) and drives the recipes from them, and adds the player-hit (blood) effect.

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
| `EBD087A1` | renderer                | TextureMapSpec slots, the main sheet first                                                                                                                                                           |
| `A06E93A3` | acceleration            | vec3 m/s² (`(0, 0, −9.81)` on falling debris)                                                                                                                                                        |
| `AB5A7820` | drag                    | float 1/s                                                                                                                                                                                            |
| `6713F006` | scalar life curve       | one curve, present only on fast jets (concrete dust 5 → 0.3)                                                                                                                                         |
| `683B454B` | streak                  | velocity-aligned stretch (5, 5, 5 on sparks)                                                                                                                                                         |
| `B4C40B97` | child                   | names another emitter that each particle spawns                                                                                                                                                      |

An emitter without a spawn module is a sub-emitter: another emitter's particles spawn it.

Evidence for the less obvious names:

- **Effect frame.** The transform's local Z axis is world up for gadgets and the surface normal for impacts. The smoke grenade's 31 emitters sit at translations on a dome of rings, radius 2.1 → 0.35 m at heights 0.46 → 2.53 m, which is the cloud's shape.
- **Curve domain.** It is normalised particle life for colour: every colour table spans exactly [0, 1], and the smoke grenade's fade-out table spans 0.80–1 of a 14 s life, which rules out seconds. Size curves are read as particle age in seconds (see [Interpretations](#interpretations)).
- **Spawn.** The frag's 150 sparks and 75 debris chips are bursts (flag 1). The frag ring and flash say count 1 at 600/s for 0.04 s and show as one ring.
- **Velocity mode.** Mode 4 with cone 0 occurs only where the spawn shape is a sphere or cone, and mode 0 cones sit around the local Z.

### Interpretations

These are not stored in the data. `apps/desktop/src/renderer/src/features/fx/decoded.ts` applies them:

- **Blend.** The renderer module's blend flag is not decoded. Sheets unit 42 drew additively stay additive: fireball, glow, star, petal, spark, ring, arc, plus `fx.glitter`, `fx.flare` and `fx.arc`. Everything else is alpha-blended and lit.
- **Colour factor.** The colour module's f32 @12 (0.2 … 5) scales the colour of additive emitters only. The smoke grenade's matte grey puffs carry factor 5 as well, so it is not an emissive flag on alpha-blended sheets.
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

The library (v2) stores the decoded emitters of every effect the renderer uses, together with its role (`FX_DECODED_EFFECTS`). Recipes are built from them as follows:

- `buildDecodedRecipes` turns each visible emitter into one `Layer`.
- It skips sub-emitters, emitters whose sheet the library lacks, emitters whose colour table never shows (peak alpha < 0.02), and the flare spawner whose size curve spans 93 s.
- Lights, the stun white-out, the blind overlay and the event durations stay unit 42's.
- The smoke grenade keeps unit 42's cloud model (`CloudSpec`). Its puff count, radius, height, hold, fade, size and grey come from the 31 emitters; the spread motion and opacity stay estimated.
- Fire keeps unit 42's layers, except that the loop flame takes the fire emitter's life, speed, size curve and colour table.
- Gas stays an estimate. The decoded effect 149135582140 is the canister's short puff (3 emitters, 0.2 s), not the lingering cloud.
- Flash pop (57476737950) does not parse and stays an estimate.
- The breaching round (`breachRound`) detonates with the frag effect, so it takes the frag's decoded layers and keeps its own light and timing (`SAME_EFFECT`).

`fx.decoded(false)` (test hook) switches back to the estimates for A/B comparison.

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

## The sprite table (`packages/forge/src/fx/sprites.ts`)

There are 38 entries (26 from unit 44, 12 from unit 50). Every sheet was looked at by hand, and every entry names the effect it was taken from. At each build, `buildFxLibrary` re-reads that effect and sets `verified` when the effect still references the map: 38 / 38 on Y11S3.

| key                   | map          | effect (source) | sheet                                   | mode / rgb        |
| --------------------- | ------------ | --------------- | --------------------------------------- | ----------------- |
| smoke                 | 3117336035   | frag            | 8×4 dense puff → wisps, BC3             | flipbook / grey   |
| cloud                 | 45416147883  | smoke grenade   | 8×4 billowing cloud variants, BC3       | variants / grey   |
| flame                 | 918029180    | fire            | 8×4 (30 used) fire loop, BC3            | flipbook / colour |
| fireball              | 845085680    | frag            | 8×8, first 16: fireball, BC1 (additive) | flipbook / colour |
| glow                  | 1078766403   | frag            | 2×2 (3 used) soft glows, BC1            | variants / white  |
| star                  | 63030207     | bounce          | 1×1 four-point glint, BC1               | variants / white  |
| petal                 | 2638406842   | 1077435804      | 1×1 128×32 streak, rotated              | variants / white  |
| debris                | 3117347197   | frag            | 4×2 rock / splinter chunks              | variants / grey   |
| ring                  | 38859515     | frag            | 1×1 shock ring                          | variants / white  |
| dust                  | 27330867958  | concrete impact | 4×4 dust puff flipbook                  | flipbook / grey   |
| wisp                  | 2441411061   | stun            | 4×1 smoke wisps                         | variants / grey   |
| arc                   | 2441411140   | nitro           | 4×1 electric arcs                       | variants / white  |
| spark                 | 1513096709   | metal impact    | 1×1 128×32 spark streak, BC1, rotated   | variants / white  |
| sparkBurst            | 21325288081  | metal impact    | 2×2 spark bursts                        | variants / white  |
| impact.dust.debris    | 2183825301   | concrete impact | 2×2 concrete chips                      | variants / grey   |
| impact.wood.debris    | 534335550    | wood impact     | 2×2 wood splinters, BC1, brown          | variants / colour |
| impact.metal.debris   | 1214958085   | metal impact    | 2×2 metal flecks                        | variants / grey   |
| impact.metal.dust     | 3117347178   | metal impact    | 4×2 dust blobs                          | variants / grey   |
| impact.glass.debris   | 3634951035   | glass shards fx | 2×2 shards, BC1                         | variants / white  |
| impact.glass.dust     | 98929785398  | glass impact    | 2×2 crack / powder                      | variants / grey   |
| impact.plaster.dust   | 4445565642   | plaster impact  | 2×2 white powder puffs                  | variants / grey   |
| impact.foliage.debris | 3488029220   | foliage impact  | 2×2 leaves, BC1, green                  | variants / colour |
| impact.water.dust     | 3232340703   | water impact    | 8×4 splash speckle flipbook             | flipbook / grey   |
| impact.water.debris   | 46454940750  | water impact    | 1×1 droplet splash                      | variants / grey   |
| impact.snow.dust      | 2441411104   | snow impact     | 2×2 snow puffs                          | variants / grey   |
| impact.dirt.debris    | 68959984     | dirt impact     | 4×4 clods                               | variants / grey   |
| blood.mist            | 264603169577 | blood hit       | 8×4 mist puff flipbook, BC3             | flipbook / grey   |
| blood.spray           | 27470496796  | blood hit       | 6×4 spray flipbook                      | flipbook / white  |
| blood.burst           | 27470481622  | blood hit       | 6×4 burst flipbook                      | flipbook / white  |
| blood.drops           | 991658654    | blood slot 9    | 2×2 dark-red droplet clusters, BC1      | variants / colour |
| fx.fireSmoke          | 13158906119  | frag            | 9×9 fire burst → smoke column           | flipbook / grey   |
| fx.wisp               | 3192013401   | frag            | 4×4 thin streaky smoke                  | flipbook / grey   |
| fx.ball               | 835237263    | nitro           | 8×8 white fireball → dark smoke         | flipbook / grey   |
| fx.puff               | 3734775768   | nitro           | 10×10 dense puff → wisps                | flipbook / grey   |
| fx.glitter            | 1453207145   | nitro           | 4×4 bright specks                       | variants / white  |
| fx.soot               | 16953877336  | stun            | 4×4 black puffs                         | flipbook / grey   |
| fx.flare              | 2225895920   | stun            | 2×2 white-hot spark flares              | variants / colour |
| fx.arc                | 9472197961   | EMP             | 4×4 blue electric arcs                  | flipbook / colour |

**rgb modes.**

- `grey`: sheets are stored as luminance and normalised to a mean luminance of 0.85, with the gain clamped to 0.5–3. The recipe colours tint them, as they tinted unit 42's procedural tiles.
- `colour`: sheets keep their RGB. The renderer then sets the tint to its luminance, so the texture supplies the hue.
- `white`: sheets keep only the shape.

## Atlas

`fx/atlas.bin` is RGBA8, 2048², with rows bottom-up:

- 16 × 16 cells of 128 px, each with a 2 px transparent pad and neutral grey under alpha 0.
- Cells 0–15 are reserved. The renderer copies unit 42's procedural tiles there, so recipes can still fall back per sprite.
- The 38 sprites use cells 16–255, 240 cells in all: the atlas is full. Unit 50 caps some sets with the table's `max` (cloud 12, fire-smoke 8, …) to fit.
- Flipbooks and variant sets are sub-sampled to 16 frames at most.
- Frames are cut from the smallest mip whose frames are ≥ 124 px, with a box filter and premultiplied averaging.
- A build takes about 0.8 s.

## Known gaps

- **Blend and lighting per emitter.** The renderer module's blend and lighting flags are not decoded. Additive sheets are the ones unit 42 drew additively, so the nitro's fireball sheet (`fx.ball`) is lit like smoke.
- **Size-curve time base.** Size curves are read as age in seconds (see [Interpretations](#interpretations)). This reading follows from the survey and is not stored in the data. The frag-family flare spawner (size curve over 93 s, no lifetime or colour module) is not drawn.
- **Streak length, spawn shape on the surface, sub-emitters.** Streak sparks keep unit 42's length. Box shapes are drawn as spheres of their radius. Sub-emitters (spark trails and the like: frag E13–E14, nitro E15–E17) are not drawn.
- **Sheets not in the library.** These are 2822343254 (a refraction / distortion map), 38859515 used as a 3.7 m flash and 263565802713 (blank). Emitters that draw them are skipped.
- **Not decoded.** Flash pop (57476737950) does not parse. Gas: the effect found is the canister puff, so the cloud stays estimated. Muzzle flashes and destruction debris: no effect was found, so they stay estimated.
- **Destruction impacts carry no surface.** These are `destruction` events without a decal type (485 of 878 impacts in Outback R02), so they use the concrete effect.
- **No reference footage.** The hub videos (`videos/ui/*.webm`) are map backdrops, an operator render and an esports trailer. None shows an explosion, impact or blood hit up close.
