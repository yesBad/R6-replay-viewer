# Particle effects in the forge (unit 44)

This note covers how the game stores particle effects and their sprite sheets, and how the viewer finds them. Unit 42 built the fx system with procedural sprites. Unit 44 replaces those sprites with the game's own textures.

All numbers are from the Y11S3 install (forge index `.fixtures/forge-index.bin`).

## Particle effect resource (kind `0x94329D73`)

A particle system is one sub-file of kind `94329D73`. It is a serialized object graph:

- Objects start with `NN 00 F8 FB 00 00 00 00 <u32 class hash>`.
- The graph holds emitters, curves and parameters.
- The objects themselves are not decoded. Two things are read by scanning the payload: texture references and colour-over-life tables.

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

Which emitter a table belongs to is not decoded. The tables are matched to layers by colour and order (see Known gaps).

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

| gadget        | effect       |
| ------------- | ------------ |
| frag          | 758322989    |
| nitro         | 3843548757   |
| breach charge | 27735290491  |
| hard breach   | 285380328817 |
| stun          | 261875500    |
| flash pop     | 57476737950  |
| smoke grenade | 66515273410  |
| gas           | 149135582140 |
| EMP           | 381724120543 |
| fire          | 280337413708 |
| bounce        | 243110757526 |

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

## The sprite table (`packages/forge/src/fx/sprites.ts`)

There are 26 entries. Every sheet was looked at by hand, and every entry names the effect it was taken from. At each build, `buildFxLibrary` re-reads that effect and sets `verified` when the effect still references the map: 26 / 26 on Y11S3.

| key                   | map         | effect (source) | sheet                                   | mode / rgb        |
| --------------------- | ----------- | --------------- | --------------------------------------- | ----------------- |
| smoke                 | 3117336035  | frag            | 8×4 dense puff → wisps, BC3             | flipbook / grey   |
| cloud                 | 45416147883 | smoke grenade   | 8×4 billowing cloud variants, BC3       | variants / grey   |
| flame                 | 918029180   | fire            | 8×4 (30 used) fire loop, BC3            | flipbook / colour |
| fireball              | 845085680   | frag            | 8×8, first 16: fireball, BC1 (additive) | flipbook / colour |
| glow                  | 1078766403  | frag            | 2×2 (3 used) soft glows, BC1            | variants / white  |
| star                  | 63030207    | bounce          | 1×1 four-point glint, BC1               | variants / white  |
| petal                 | 2638406842  | 1077435804      | 1×1 128×32 streak, rotated              | variants / white  |
| debris                | 3117347197  | frag            | 4×2 rock / splinter chunks              | variants / grey   |
| ring                  | 38859515    | frag            | 1×1 shock ring                          | variants / white  |
| dust                  | 27330867958 | concrete impact | 4×4 dust puff flipbook                  | flipbook / grey   |
| wisp                  | 2441411061  | stun            | 4×1 smoke wisps                         | variants / grey   |
| arc                   | 2441411140  | nitro           | 4×1 electric arcs                       | variants / white  |
| spark                 | 1513096709  | metal impact    | 1×1 128×32 spark streak, BC1, rotated   | variants / white  |
| sparkBurst            | 21325288081 | metal impact    | 2×2 spark bursts                        | variants / white  |
| impact.dust.debris    | 2183825301  | concrete impact | 2×2 concrete chips                      | variants / grey   |
| impact.wood.debris    | 534335550   | wood impact     | 2×2 wood splinters, BC1, brown          | variants / colour |
| impact.metal.debris   | 1214958085  | metal impact    | 2×2 metal flecks                        | variants / grey   |
| impact.metal.dust     | 3117347178  | metal impact    | 4×2 dust blobs                          | variants / grey   |
| impact.glass.debris   | 3634951035  | glass shards fx | 2×2 shards, BC1                         | variants / white  |
| impact.glass.dust     | 98929785398 | glass impact    | 2×2 crack / powder                      | variants / grey   |
| impact.plaster.dust   | 4445565642  | plaster impact  | 2×2 white powder puffs                  | variants / grey   |
| impact.foliage.debris | 3488029220  | foliage impact  | 2×2 leaves, BC1, green                  | variants / colour |
| impact.water.dust     | 3232340703  | water impact    | 8×4 splash speckle flipbook             | flipbook / grey   |
| impact.water.debris   | 46454940750 | water impact    | 1×1 droplet splash                      | variants / grey   |
| impact.snow.dust      | 2441411104  | snow impact     | 2×2 snow puffs                          | variants / grey   |
| impact.dirt.debris    | 68959984    | dirt impact     | 4×4 clods                               | variants / grey   |

**rgb modes.**

- `grey`: sheets are stored as luminance and normalised to a mean luminance of 0.85, with the gain clamped to 0.5–3. The recipe colours tint them, as they tinted unit 42's procedural tiles.
- `colour`: sheets keep their RGB. The renderer then sets the tint to its luminance, so the texture supplies the hue.
- `white`: sheets keep only the shape.

## Atlas

`fx/atlas.bin` is RGBA8, 2048², with rows bottom-up:

- 16 × 16 cells of 128 px, each with a 2 px transparent pad and neutral grey under alpha 0.
- Cells 0–15 are reserved. The renderer copies unit 42's procedural tiles there, so recipes can still fall back per sprite.
- The 26 sprites use cells 16–195, 180 cells in all.
- Flipbooks and variant sets are sub-sampled to 16 frames at most.
- Frames are cut from the smallest mip whose frames are ≥ 124 px, with a box filter and premultiplied averaging.
- A build takes about 0.8 s.

## Known gaps

- **Emitters are not decoded.** Lifetimes, sizes, counts and velocities stay unit 42's estimates. Only the sheets and the colour tables are game data.
- **Table-to-emitter association.** An effect with several tables (frag has 11) is matched to layers by colour, not by structure.
- **Blood.** No blood sheet was found among the impact or damage effects searched. Blood keeps the procedural puff.
- **Destruction impacts carry no surface.** These are `destruction` events without a decal type (485 of 878 impacts in Outback R02), so they use the generic concrete dust.
