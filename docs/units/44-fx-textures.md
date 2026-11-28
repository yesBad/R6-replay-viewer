# Unit 44: the game's particle textures (`fx-textures`)

Branch `t3/fx-game-textures` (local, no remote), from tag `phase4-fxtex`.

Unit 42 drew every effect with procedural fallback sprites, because its search found no particle textures in the forge. They are there. Particle effects (kind `94329D73`) reference their sprite sheets through TextureMapSpecs whose uids are often below 2^32, and the generic reference scan skips those. This unit:

- reads those references;
- picks 26 sheets (each one verified against the effect it came from);
- builds a sprite atlas in the asset cache;
- makes the fx renderer use it, with flipbook animation and procedural fallback per sprite;
- makes impact puffs differ by surface, using the game's own impact chain (sparks on metal).

The research is in `docs/research/fx.md`.

## What was built

| Part                | Files                                                                                                                                                                | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract (new file) | `packages/shared/src/contracts/fx.ts`                                                                                                                                | `FX_LIBRARY_DIR`, `FX_LIBRARY_MANIFEST`, `fxLibraryUrl()`. Types `FxLibrary` (format `r6-fx`, atlas header, sprites, effects, stats), `FxLibrarySprite`, `FxSpriteKey`, `FxSpriteMode`, `FxSpriteRgb`, `FxEffectInfo`, `FxEffectLut`, `FxLibraryStats`.                                                                                                                                                                                                                                                                                                                                                                                                           |
| Forge               | `packages/forge/src/fx/{effect,sheet,sprites,library}.ts`, `cli.ts`, `index.ts`                                                                                      | `effect.ts`: `effectTextureRefs` (every u64, uids < 2^32 included, checked against the index and the spec kind) and `effectLuts` (colour-over-life tables). `sheet.ts`: grid detection (valley test), coverage (alpha, or luma for BC1 additive sheets), frame cutting into padded 128 px cells. `sprites.ts`: the sprite table (26 entries, each with its source effect). `library.ts`: `buildFxLibrary` and `writeFxLibraryDir` (temp dir, atlas first, manifest last, swap), `FX_LIBRARY_VERSION = 1`. CLI: `library [--cache dir] [--tier n]` writes `<dir>/fx/` plus a labelled `atlas.png`; `effect <uid…>` dumps refs and tables.                          |
| Main process        | `apps/desktop/src/main/assets/fx.ts`, `fx.worker.ts`                                                                                                                 | `FxLibraryService.ensure()` follows unit 41's decal library. It is deduplicated. Fresh/stale is judged on version, install fingerprint, texture tier and the atlas file. It waits for a fresh forge index and gives up after 3 failures. Under `R6_MOCK` it writes nothing. `createFxLibrary(host)` is the exported job. `fx.worker.ts` opens the forge read-only, builds, and closes it. Hook-up is in Integration needs.                                                                                                                                                                                                                                        |
| Renderer            | `apps/desktop/src/renderer/src/features/fx/{library,sprites}.ts`, changes to `index, render, atlas, emit, recipes, catalog`                                          | `library.ts`: fetch and validate `fx/library.json` and `fx/atlas.bin`. `sprites.ts`: `SpriteTable` maps unit 42's 16 logical tiles to sprite roles; it gives flipbook frame pairs and blends from the life fraction, a variant per particle from its random draw, and the procedural tile when a role is missing. `render.ts`: two-cell blend in the shader, swaps in the 2048² library atlas (procedural tiles merged into cells 0–15) and the 16-cell grid in the same frame. `emit.ts` / `recipes.ts`: surface sprites and colours for impacts; sparks on metal only. `catalog.ts`: `Surface` has 9 families, `IMPACT_SURFACES` rebuilt from the game's chain. |
| Tests               | forge `library.test.ts` (8), `library.real.test.ts` (3, R6_REAL); renderer `sprites.test.ts` (12); main `fx.test.ts` (7); e2e `44-fx-textures.spec.ts` (mock + real) | See Evidence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Rendering details

- **Atlas.** 2048² RGBA8, 16 × 16 cells of 128 px (2 px pad), rows bottom-up.
  - Cells 0–15 hold the procedural tiles. When the library arrives, `ParticleBatch` waits for its own procedural atlas, copies the tiles in (`mergeProcedural`), and then swaps the texture and `uGrid` (4 → 16). The sprite table switches on the same frame, so no frame mixes grids.
  - Without a library (mock mode, no install, not built yet) everything stays as unit 42 left it.
- **Flipbooks.** For `smoke`, `flame`, `fireball`, `dust` and the water splash, the particle's life fraction u picks frame f = u·(n−1). The fragment shader blends cell ⌊f⌋ with the next cell by the fraction. Instance attribute `a4` carries `(sun, tile2, blend)` in the existing 20-float stride.
- **Variants.** Debris, chips, leaves, glints and so on: one cell per particle from its random draw. The emitters' RNG order is unchanged, so every particle keeps its position and timing from unit 42.
- **Colour.**
  - `grey` sheets are luminance normalised to a mean of 0.85, the same as the procedural puffs, so recipe tints keep working.
  - `colour` sheets (flame, fireball, wood splinters, leaves) keep their RGB, and the tint becomes its luminance.
  - `white` sheets keep only the shape.
- **Surfaces.** `impactPuff` events with a surface use `impact.<surface>.dust|debris` when the library has them, and the generic `dust` / `debris` otherwise. They are tinted with `SURFACE_DUST` / `SURFACE_DEBRIS`, which follow the game's colour tables (concrete beige (0.741, 0.694, 0.620), dirt reddish brown, …). Metal adds two layers (`surfaces: ['metal']`):
  - 6 additive spark streaks (`spark`), coloured from the metal effect's table (1, 0.494, 0.243) → (0.561, 0.186, 0);
  - one short `sparkBurst` flash.
- **Seek-exactness is kept.** A sprite pick is a pure function of the particle (tile, key, u, r). The real e2e's seek-back checksum matches in both phases.
- **Library loading** follows unit 41's decal pattern:
  - The renderer fetches only after a map is loaded. The main process builds the library (≈ 0.8 s) right after `ensureMapScene`, so it is normally there by then.
  - It tries up to 3 times (1.5 s and 2.4 s apart), and once more on each later round.
  - Under R6_MOCK it never fetches, so mock runs have no 404 in the console.

## Findings (numbers)

- **Effects.**
  - Index: 1,509 unique effect uids, 1,447 of which reference textures.
  - 3,205 effect → spec references over 529 sheets (specs and maps are 1 : 1).
  - 1,817 of those references (57 %) are uids below 2^32. This is why unit 42 found nothing.
  - Sub-file survey across all forges: 22,293 effect instances, 22,206 with spec references (81,527 references).
  - Roles: 3 is the main sheet (1,997 refs, 340 maps); 0 is secondary sheets and masks (1,149, 174); 1 is normal maps (58, 14).
- **Library (Y11S3, tier ≤ 2).**
  - 26 / 26 sprites resolved, 26 / 26 verified against their effect, 180 cells, 0.76–0.81 s.
  - Grids are detected for 25 sheets. The fireball sheet is given as 8 × 8 in the table (`docs/research/fx.md`, Sprite sheets).
  - Flipbooks: smoke 8 × 4 (32 frames → 16), flame 8 × 4 (30 → 16), fireball 8 × 8 (first 16 of 41), dust 4 × 4 (16), water splash 8 × 4 (32 → 16).
  - Frame order is bottom row first, measured by per-row coverage. Smoke rows go 0.28 → 0.13 from the bottom up; the fireball's bottom row is 0.04 → 0.36, small to large.
- **Colour tables.**
  - Read as `04 04 <u16 n> <u32 4n>` + n × [A, R, G, B].
  - Frag has 11 tables, the metal impact 3, the fire 1. Values are in the research note.
- **Impacts.**
  - The replay impact type is a decal definition. The chain is decal set 4414BA06 ← response 2FDE1A62 → table 37D814C2 slot 0 → effect.
  - 290 bullet-impact rows, 44 types, 116 responses, 271 rows with a slot-0 effect.
  - Effects: concrete 27330764500 (91 rows), wood 27330765170 (57), metal 27330806409 (26), plaster 27330806791 (15) and 108749797806 (6), water (6), foliage (6), glass (4), …
  - `IMPACT_SURFACES` takes the majority family per type.
- **Outback R02 (`Match-2026-11-26_20-04-49-3440-R02.rec`).**
  - 947 fx events: impactPuff 878, debris 49, blood 17, nitro 2, breachRound 1.
  - Impact surfaces: concrete 232, metal 95, water 41, plaster 14, wood 10, glass 1. The other 485 are `destruction` / `melee` puffs, which carry no surface.

## Evidence

All outputs are under `%TEMP%\r6-e2e\44\`. Nothing extracted is committed.

- `lib\fx\atlas.png`: the library atlas, labelled and top-down. Rows in play order:
  - fireball: small white-hot ball → large orange fireball → dark embers;
  - smoke: dense puff → thin wisps;
  - flame: a breathing fire loop;
  - cloud: 16 billow variants;
  - impact sheets: concrete chips, brown wood splinters, metal flecks, glass shards, white plaster puffs, green leaves, water speckle, snow puffs, dirt clods.
- `atlas-rows1-4.png`: crop of the four flipbook rows.
- `real\before\*.png`, `real\after\*.png`: the same events of Outback R02 framed twice. "Before" has no library (procedural). "After" has the library built into the copied cache by the CLI. Both have `log.txt`.
  - In `nitro-924-0.03` / `0.15` / `0.60` (side by side in `m-nitro.png`) the procedural soft-white flash becomes a textured white-hot core, then an orange fireball with dark chunks, then real smoke wisps.
  - `debris-733-*` shows the rock / splinter chunks and dust.
  - `surfaces-0.04` / `0.12` / `0.30` are one injected impact per surface family in a row on the floor, procedural vs game. They sit on the balcony floor 4 s into the round (prep phase); `m-surfaces-row.png` crops the row (before left, after right; concrete on the right, through wood, metal, glass, dirt, plaster). Foliage, water and snow are behind the fence at the left.
    - Before: soft procedural blobs that differ only by tint.
    - After: concrete and wood are textured dust with chips, metal a grey puff with flecks, glass a white branching-crack powder, dirt a reddish-brown cloud, plaster a white powder puff.
- `mock\impacts-procedural-*.png`: the 9 surfaces in mock mode (procedural sprites, surface colours). `mock\impact-metal-procedural-50.08.png` shows the sparks.
- `real-run.log`: the e2e log, including the CLI's per-sprite table.

Tests:

- `R6_WORKER=1 bun x vitest run packages/forge/src/fx apps/desktop/src/renderer/src/features/fx apps/desktop/src/main/assets/fx.test.ts`: 79 passed, 4 skipped (the R6_REAL tests).
- With `R6_REAL=1`: the forge real test passes 3 / 3. It writes `%TEMP%\r6-e2e\44\library\` and checks that every effect of the table reads, 26 / 26 sprites are resolved and verified, the measured grids, and the metal spark table's first entry.
- e2e mock: `44-fx-textures.spec.ts` passes, and so does `42-fx.spec.ts` (unit 42's mock e2e still passes). Log line: "8 non-metal impacts 56 particles, one metal impact 13".
- e2e real: `R6_REAL=1 R6_SHOTS_ROUND=<R02.rec> R6_FXTEX_CACHE=%TEMP%\r6-e2e\44\assets` (a copy of the seed cache) passes. Sprites go `procedural` → `game` (26 keys, 180 cells), and seek-back is exact in both phases (`399:58b8c78` / `399:fcd498e1`). The "before" phase logs exactly 3 library 404s, which is the bounded retry with no library. 1 passed in 4.4 min.

## Contract changes (additive)

- New file `packages/shared/src/contracts/fx.ts` (library format and URL helper). It is **not yet exported** from `contracts/index.ts`; see Integration needs.
- Renderer-internal (unit 42's fx feature, now owned here):
  - `FxStats.sprites` (`source`, `count`, `cells`, `keys`);
  - `FxInjectSpec.surface`;
  - the `fx.events` test hook also returns `surface`;
  - `Particle.tile2` / `blend`;
  - `Layer.key` / `surfaces`, `CloudSpec.key`;
  - `Surface` has 9 families (was 5).
- No existing type was changed incompatibly. `check-owned 44 --base phase4-fxtex`: ok.

## Integration needs

1. **Coordinator: contract export.** In `packages/shared/src/contracts/index.ts` add `export * from './fx';`. Then switch the relative `…/packages/shared/src/contracts/fx` imports to `@r6/shared` in:
   - `apps/desktop/src/main/assets/fx.ts`;
   - `apps/desktop/src/renderer/src/features/fx/{library,sprites}.ts` and `sprites.test.ts`;
   - `packages/forge/src/fx/{sprites,library}.ts`.
2. **Coordinator: forge export.** `packages/forge/src/fx/index.ts` now exports the library API. In `packages/forge/src/index.ts`, extend the `./fx` export with:

   ```ts
   buildFxLibrary, FX_LIBRARY_VERSION, type FxBuildOptions, type FxBuildSource, forgeFxSource,
   readEffectInfo, readFxLibrary, writeFxLibraryDir, effectLuts, effectTextureRefs, KIND_EFFECT,
   FX_GADGET_EFFECTS, FX_IMPACT_EFFECTS, FX_SPRITE_TABLE, type FxSpriteSpec
   ```

   Then switch `apps/desktop/src/main/assets/fx.ts`, `fx.worker.ts` and `fx.test.ts` to `@r6/forge`.
3. **Unit 19 / coordinator: wire the main-process job** in `apps/desktop/src/main/assets/index.ts`, next to the decal library:

   ```ts
   import { createFxLibrary } from './fx';
   import createFxWorker from './fx.worker?nodeWorker';
   // …
   const fxWorker = new WorkerClient('fx', (options) => {
     const w = createFxWorker(options);
     w.unref();
     return w;
   });
   const fxLib = createFxLibrary({
     mock: ctx.mock,
     cacheDir: () => ctx.paths.cacheDir(),
     service,
     build: (env) => fxWorker.call('build', [env]),
     log: (msg) => ctx.log('assets', msg),
   });
   // in ensureMapScene, after `void decals.ensure();`
   void fxLib.ensure();
   // with the decal start-up timer
   if (!ctx.e2e) setTimeout(() => void fxLib.ensure(), 5000).unref();
   ```

   This should land **together with the renderer change**. Until the job runs, a real-mode player screen whose cache has no `fx/` logs up to 3 "Failed to load resource … 404" console errors per map load (+1 per later round), the same exposure unit 41's decal library has. Real-mode e2e specs that assert a clean console (for example `31-open-replay` real) depend on the library being built. With the job wired it is built before the map finishes loading.
4. **Coordinator (optional): asset code version.** Fold `FX_LIBRARY_VERSION` into `assetCodeVersion` if the asset status should report fx staleness. The service already checks its own version, fingerprint, tier and atlas.
5. **Unit 35 / 33 (optional): a surface for destruction impacts.** `destruction` events have no impact type, so their puffs use concrete dust (485 of 878 puffs in Outback R02). A material or surface on the event (for example the breakable's material class) would let them use the wood, metal or plaster sprites.
6. **Pre-existing lint error, not mine:** `docs/units/40-destruction-sound.md` fails `biome format` at the base tag `phase4-fxtex` (table alignment). `bun run lint` reports only that file.

## Dependencies

None added. `package.json` and `bun.lock` are untouched.

## Decisions and known gaps

- **Only the sheets and colour tables are game data.** Emitter parameters (lifetimes, counts, sizes, velocities, spawn shapes) are not decoded. Recipes keep unit 42's estimates, with these changes:
  - the metal spark layers (spark colours from the metal effect's table);
  - the per-surface dust and debris colours (from the impact effects' tables).
  - Which table belongs to which emitter is matched by colour, not structure.
- **The sprite table is hand-made.** Each sheet was looked at and given a role. The build re-verifies every entry against its effect (26 / 26), so a game update that drops a sheet shows up as `missing` / `unverified` in the stats and the role falls back to its procedural tile.
- **The fireball grid is given, not detected.** Its sheet is 8 × 8, but six rows of faint remnants fail the detector's half-filled rule. Only its first 16 frames play (the fireball proper). The remnants are left to the recipe's smoke layers.
- **Play order (bottom row first) is measured.** Per-row coverage was checked on the smoke and fireball sheets, and the atlas shows the expected sequences. No game shader confirms it.
- **Blood:** no blood sheet was found among the impact and damage effects searched. Blood keeps the procedural puff.
- **Destruction and melee puffs have no surface** (see Integration needs 5).
- **First round after an install update:** if the library build is still running when the map has loaded and all 3 tries have missed, that round uses procedural sprites. The next round picks the library up.
- **Glass:** the impact chain gives glass only 4 rows. `4D7F5F43` is mapped to glass because of its decal (shatter), not by majority.
