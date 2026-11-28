# Unit 52: renderer flags, sub-emitters, lights, muzzle flash and breakable surfaces (`fx-complete`)

Branch `t3/52-fx-complete` (local, no remote), from tag `phase4-fx2`.

Unit 50 drove the particle recipes from the game's emitters. This unit closes what it left estimated or missing:

- the blend and lighting mode per emitter (renderer flags);
- sub-emitters;
- the gadgets' and the weapons' lights;
- the muzzle flash from the weapon's effect set;
- the impact surface of the breakables;
- an atlas big enough for every sheet.

The research, with byte layouts, tables and per-effect numbers, is in `docs/research/fx.md`: [Renderer flags](../research/fx.md#renderer-flags-unit-52), [Sub-emitters](../research/fx.md#sub-emitters-unit-52), [Effect lights](../research/fx.md#effect-lights-unit-52), [Muzzle flash](../research/fx.md#muzzle-flash-unit-52), [Breakables](../research/fx.md#how-effects-are-reached) and [Unit 50 vs unit 52](../research/fx.md#unit-50-vs-unit-52).

## What was built

- **Forge, `emitters.ts`.**
  - `renderFlags` reads the renderer module's first raw field: blend @63, distortion @75, emissive @79, soft @80.
  - `emitterEvents` reads the event module `B4C40B97`: type, count, child uid and the interval.
  - `decodeEmitter` stores `render` and `events`, and sets `spawnsChild` only when an event links a child.
- **Forge, `effectSet.ts` (new).**
  - `parseEffectSet` reads an effect set's (kind `5903F0D0`) CRC32-named parameters and keyed curves (1/120 s ticks).
  - `effectSetLight` follows a set to its light entity (`3ADFCF6C` + light component `0x0D6DBCA9`) and builds an `FxEffectLight` (colour, radius, lumens, curves).
  - `responseImpactEffect` resolves a surface response (`2FDE1A62`) through its response table (`37D814C2`) slot 0 to the impact effect, with a memo per table.
  - `effectSetMeshMaterials` lists a set's mesh materials (binding `7DFEB735` → material `505A2021`), and `effectSetMeshMaps` their textures.
- **Forge, `sprites.ts`.**
  - `FX_EFFECT_SETS` (11 roles), `FX_MUZZLE` (mesh, texture, smoke effect), and `impactFamilyOf` (the families plus the survey's three extra slot-0 effects).
  - 9 new sheets: `fx.tendril`, `fx.glassDust`, `fx.glassPuff`, `fx.snowPuff`, `fx.snowDust`, `fx.dirtSpeck`, `fx.muzzleSide`, `fx.muzzleMid`, `fx.muzzleStar`.
  - Per-entry `crop` (part of a texture, for the muzzle sheet's three columns) and `set` (verify the map in an effect set's mesh materials).
- **Forge, `library.ts`.**
  - `FX_LIBRARY_VERSION = 3`.
  - The atlas grows by rows: 16 columns, up to `FX_ATLAS_MAX_ROWS` = 32 rows, recorded in `atlas.rows`.
  - It stores `lights` (one per `FX_EFFECT_SETS` role).
  - It stores `surfaces`: every surface response of the base and per-map forges, resolved to an impact family.
  - It stores `meshes`: the muzzle set's mesh material through the forge's material parser (`effectSetMeshMaterial`; the source's new `material` hook). That is its emissive colour, strength and colour alpha.
- **Forge CLI.** `library` prints the atlas size and memory, the lights and the mesh material; `emitters` prints the flags and the sub-emitter links.
- **Renderer, `decoded.ts`.**
  - Blend and lighting come from the flags: blend 1 / 6 additive; emissive emitters are unlit and take the colour factor. Distortion emitters are not drawn.
  - Sub-emitters become `parent`-linked layers. Carriers without a sheet become `hidden` layers that only move their children.
  - `decodedLight` makes a recipe light from an effect-set light: the game's colour, radius and curve shape, with the estimated peak. It is applied to frag, nitro, breach, hard breach, stun, flash pop, EMP and the muzzle.
  - `meshTint` makes the muzzle flash's colour from its material: emissive colour (linear) × the intensity map materials get for its strength × the colour alpha. It is stored on the `muzzle` recipe (`Recipe.tint`).
  - `withoutUnit52(lib)` strips the flags, links, lights and mesh materials, for A/B.
- **Renderer, `emit.ts`.**
  - `layerSpawns` computes sub-emitter particles in closed form, so seeking stays exact. A child starts where its parent is at the event time (`ballistic`). The seed is (event, layer, parent, event index, k). There are at most 16 events per parent and 3 levels of nesting.
  - Lights follow a keyed curve (`keyed`, `LightSpec.curve`).
  - `emitMeshFlash` draws the game's muzzle-flash mesh as 2–3 particles per shot:
    - the side flames as a barrel-aligned streak;
    - the small flames and the star as camera-facing sprites. Their opacity follows how much of their plane the camera sees (`flashView`): the star shows from the front, the small flames from the side.
    - the colour is the flash material's (`muzzleFlashTint`), or unit 42's `MUZZLE.core` / `MUZZLE.petal` without a decoded material.
  - `setMeshMuzzleFlash` / `meshMuzzleFlash` switch the flash for A/B.
- **Renderer, `muzzle.ts`.** While fx draws the game's flash, `CharacterMuzzles.setHidden` hides the characters system's third-person flash sprites (`material.visible`; the object stays, so its position still marks the muzzle). `release()` gives them back on dispose.
- **Renderer, `index.ts`.**
  - `applyBreakableSurfaces` gives each `destruction` impact puff the family of its breakable's first resolved surface response (`FxEvent.target` → `MapBreakable.entityUid` → `surfaceTypes` → `lib.surfaces`).
  - The muzzle light uses the weapon set's light.
  - New test hooks: `fx.unit52(on?)` (A/B: flags, links, lights, surfaces and the mesh flash), `fx.shots(n)`, `fx.muzzlePose(player, t)` and `fx.records()` (the staged particles with the screen position of their ends).
- **Renderer, `render.ts` / `library.ts`.** The atlas texture may be taller than wide (`uRows`). The reader accepts v3 (`FX_LIBRARY_READER_VERSION = 3`).
- **Renderer, `render.ts`: streak particles draw again.** Every velocity-stretched particle had been back-face culled since unit 42, because the streak basis flipped the quad's winding. That covers spark streaks, flash petals and 19 decoded and estimated layers, among them the 150 sparks of every frag, nitro and breach. `render.test.ts` reads the shader's basis and checks the winding. See [Streak particles](../research/fx.md#streak-particles-unit-52).
- **Renderer, `timeline.ts`.** `FxEvent.target` (the destruction target).
- **Tests.**
  - forge: `emitters.test.ts` (+2: flags, events); `effectSet.test.ts` (new, 8: parameters, curves, light, response chain and memo, mesh maps); `library.test.ts` (+4: atlas rows and missing sheets, crop, lights + surfaces + mesh verification, the mesh material); `library.real.test.ts` (+1: flags and links on the real effects; lights, surfaces, atlas and the flash material in the build test). Synthetic payloads are in `fixture.ts`.
  - renderer: `decoded.test.ts` (sub-emitter links, carriers, dropping, flags, seek purity, lights, flash tint), `emit.test.ts` (`keyed`, mesh flash and its colour, view fade), `muzzle.test.ts` (new: hide and release), `render.test.ts` (new: streak winding), `sprites.test.ts` (tall atlas), `timeline.test.ts` (`target`).
  - e2e: `52-fx-complete.spec.ts`, a mock hook check plus a real-round A/B in one session.

## Findings (numbers)

### Renderer flags and sub-emitters

- 165 emitters in the 25 decoded effects. Blend: 4 (alpha) × 93, 1 (additive) × 27, 0 (cut-out) × 16, 6 (additive) × 14. Also 41 emissive, 124 soft and 9 distortion.
- Against unit 50's guess:
  - The nitro's fireball (`fx.ball`) and its smoke columns are emissive, so they are drawn at their own orange-to-black colour tables instead of as lit tan puffs.
  - The stun's flare, the nitro's glitter and the metal soot are additive but lit.
  - The 3.7 m "ring" and the refraction map are distortion passes, and are no longer drawn as sprites.
- Sub-emitter links in the effects used: frag E4 → E14 (tendril smoke every 0.02 s) and E10 → 10 × E13; nitro E6 → E16 → E17 and E9 → 10 × E15; breach E2 → 10 × E12; metal impact E0 → E3 on death.

### Particles, unit 50 vs unit 52

On a flat floor at 0.02 / 0.1 / 0.3 / 0.8 / 1.5 s (full table in the research note):

| effect       | unit 50                    | unit 52                     |
| ------------ | -------------------------- | --------------------------- |
| frag         | 239 / 253 / 242 / 152 / 78 | 282 / 304 / 306 / 241 / 113 |
| nitro        | 245 / 250 / 234 / 154 / 78 | 297 / 355 / 467 / 523 / 155 |
| breach       | 246 / 253 / 244 / 163 / 76 | 284 / 292 / 282 / 208 / 97  |
| metal impact | 25 / 25 / 10 / 10 / 9      | 25 / 25 / 21 / 10 / 9       |

The stun, EMP, flash pop, other impacts and blood are unchanged: they have no sub-emitters.

### Lights

Colour, radius and curve come from the effect sets; the peak stays the estimate.

| effect              | estimate (unit 42)                         | decoded (unit 52)                                                            |
| ------------------- | ------------------------------------------ | ---------------------------------------------------------------------------- |
| frag, nitro         | (1, 0.62, 0.32), 16 m, decay 0.07 s, 0.4 s | (1, 0.45, 0.21), 5 m, curve 0.72 → 1 at 0.04 s → 0.2 at 0.125 s → 0 at 0.3 s |
| breach, hard breach | the same                                   | (1, 0.45, 0.21), 5 m, rises over 0.05 s, holds to 0.125 s, out by 1 s        |
| stun                | white, 18 m, 0.4 s                         | white, 8 m, flat 0.1 s gate, out at 0.21 s                                   |
| flash pop           | white, 12 m, 0.3 s                         | blue (0.07, 0.22, 1), 8 m, flat gate to 0.1 s, out at 0.4 s                  |
| EMP                 | blue (0.55, 0.75, 1), 12 m, 0.4 s          | white, 5 m, rises over 0.1 s, holds to 0.21 s, out at 0.4 s                  |
| muzzle              | (1, 0.72, 0.38), 7 m, 0.06 s               | (1, 0.72, 0.41), 2.4 m, on for 6 ticks (0.05 s), out at 0.058 s              |

Light intensity at 0.02 / 0.1 / 0.2 / 0.3 s, unit 50 → unit 52:

- frag: 121 / 39 / 9 / 2 → 120 / 62 / 11 / 0;
- breach: 121 / 39 / 9 / 2 → 56 / 136 / 55 / 18;
- stun: 258 / 82 / 20 / 4 → 320 / 320 / 25 / 0;
- EMP: 66 / 24 / 7 / 2 → 16 / 80 / 80 / 41;
- flash pop: 101 / 27 / 5 / 0 → 130 / 130 / 87 / 43.

### Atlas

- 47 sprites in 345 cells (16–360). The atlas is 2048 × 3072 (24 rows) and nothing is missing.
- GPU memory is 24.0 MiB RGBA8, 32.0 MiB with mips. A 2048² atlas was 16.0 / 21.3 MiB.
- A 2048² atlas holds 240 sprite cells, and the 47 sprites need 345, so the 9 new sheets would not have fit. Rows grow in steps of 4, up to 32 (4096 px).

### Breakable surfaces

- 115 surface responses in the base and per-map forges. 85 resolve to a family the renderer draws: dust 43, wood 15, metal 12, plaster 8, water 3, foliage 2, snow 2. Listing takes 2.1 s, resolving 0.6 s (46.8 s before the per-table memo and the first-match limit).
- Outback has 1,429 breakables; 1,398 list surface responses (32 distinct).
- In Outback R02, 369 of the 483 destruction puffs get a surface (316 wood, 53 dust). The other 114 keep the concrete effect. A wood puff draws 14 particles for 0.8 s where the concrete puff drew 5 for 0.3 s, so a round-start burst of 76 destruction puffs goes from 414 to 819 particles.

### Frame cost at busy moments (Outback R02, A/B in one session, 3 interleaved repeats)

The final build, with streaks drawn:

| moment                             | particles u50 → u52 | fx pass (ms) u50 / u52 | draws       | triangles | CPU frame (ms) u50 / u52 |
| ---------------------------------- | ------------------- | ---------------------- | ----------- | --------- | ------------------------ |
| nitro #618, t = 96.32 s            | 238 → 575           | 0.2–0.3 / 0.6–1.0      | 2,158–2,160 | +674      | 90–103 / 90–92           |
| breaching round #827, t = 116.50 s | 696 → 813           | 0.6–0.7 / 0.7–1.4      | 2,659–2,661 | +234      | 92–94 / 93–97            |
| nitro #924, t = 130.93 s           | 261 → 580           | 0.3–0.6 / 0.4–0.6      | 1,159–1,161 | +638      | 83–84 / 69–76            |

- Dropped is 0 everywhere. The breaching round has 1 light in both builds; the nitros' lights are already out at these moments.
- The particle pass is one instanced draw, so draws do not change; triangles grow by 2 per particle.
- The fx pass stays at or below 1.4 ms at the busiest moment of the round.
- The machine was loaded (70–100 ms frames in both builds). One u52 repeat at nitro #924 took 172 ms; it is a load spike, since the repeats on either side took 76 and 69 ms with the same particles and draws.
- Counts are the same as before the streak fix: the culled streaks were emitted and uploaded too, so the fix adds no CPU work.
- The other four corpus rounds with busy moments (Oregon R04 and R03, Clubhouse R05, Outback R03) give 14 moments × 3 repeats × 2 builds, logged in [E2E evidence](#e2e-evidence).
  - Unit 52 adds 0–343 particles per moment: nitros +322…+343, hard breaches +61…+109, stuns +0…+27.
  - Its fx pass stays at 0.1–1.3 ms, except one 12.7 ms sample at a 126 ms frame (Clubhouse R05 nitro #943; the other repeats took 0.6 and 0.7 ms).
  - The busiest moment is Oregon R03 stun #684, at 906 particles in both builds: fx pass 0.6–1.5 ms (u50) / 0.5–0.6 ms (u52).
  - Draw calls are equal within ±2 and nothing is dropped (84 samples).

## E2E evidence

Screenshots and logs stay under `%TEMP%\r6-e2e\52\` because the HUD shows player names. Below, `<R>` is `C:\Users\Bad\AppData\Local\Temp\r6-e2e\52\real\` and `<L>` is `C:\Users\Bad\AppData\Local\Temp\r6-e2e\52\`. A/B images are `ab-*.png`: unit 50 on the left, then unit 52, then unit 52 later.

### Commands

- Mock: `cd apps/desktop && ../../node_modules/.bin/playwright test 42- 44- 50- 52-fx-complete`. 7 passed; the 4 skipped are the real-data tests (log `<L>run-mock.txt`).
- Real round: one session per round, switching unit 52 off and on with `fx.unit52`, against the copied cache:

  ```
  R6_REAL=1 R6_52_PARTS=<parts> R6_SHOTS_ROUND=<round .rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\52\assets
  ../../node_modules/.bin/playwright test 52-fx-complete.spec.ts -g real
  ```

  Parts default to `gadgets,impacts,muzzle,busy,seek`; `R6_52_SHOOTERS` sets how many shooters the muzzle part frames. While the round loads, the spec logs the loading stages once a minute.

### Corpus rounds

Every gadget in the corpus survey that the renderer draws was shot. The EMP appears only in Oregon R04 and the gas only in Oregon R03.

| round                                      | parts               | events shot                                  | time    | log                             |
| ------------------------------------------ | ------------------- | -------------------------------------------- | ------- | ------------------------------- |
| Outback R02 (`2026-11-26_20-04-49-3440`)   | all                 | nitro, breaching round, metal impact, muzzle | passed  | `<L>run-outback-r02-final.txt`  |
| Outback R02                                | muzzle, 2 shooters  | flash material                               | 1.9 min | `<L>run-muzzle-material.txt`    |
| Oregon R04 (`2026-11-26_19-44-10-3440`)    | gadgets, busy, seek | frag, nitro, hard breach, stun, EMP          | 7.4 min | `<L>run-…19-44-10-3440-R04.txt` |
| Clubhouse R05 (`2026-11-26_20-57-31-3440`) | gadgets, busy, seek | frag, nitro, breach, hard breach             | 6.4 min | `<L>run-…20-57-31-3440-R05.txt` |
| Clubhouse R03                              | gadgets, busy, seek | flash pop, smoke                             | 1.8 min | `<L>run-…20-57-31-3440-R03.txt` |
| Outback R03                                | gadgets, busy, seek | nitro, hard breach, fire, Volcan             | 4.6 min | `<L>run-…20-04-49-3440-R03.txt` |
| Oregon R03                                 | gadgets, busy, seek | frag, breaching round, stun, gas             | 6.5 min | `<L>run-…19-44-10-3440-R03.txt` |

All passed.

Particles in the scene at 0.1 s after the event, unit 50 → unit 52. The counts are totals for the frame, so effects nearby count too:

- frag: 486 → 635 (Oregon R04), 285 → 336 (Clubhouse R05), 483 → 534 (Oregon R03);
- nitro: 411 → 513, 250 → 352, 302 → 403;
- hard breach: 492 → 570, 336 → 395, 370 → 460; breach 397 → 436; breaching round 297 → 348;
- unchanged, with no sub-emitters: stun 161 and 263, EMP 11, flash pop 395, smoke 300 (at 3 s), fire 216 (at 0.3 s);
- gas at 3 s: 184 → 217. The gas recipe is unchanged; the difference comes from other effects in view.

What the screenshots show:

- `<R>2026-11-26_19-44-10-3440-R04\ab-frag-942.png`, `ab-hardBreach-591.png`: at 0.1 s unit 52 adds the spark streaks over the same fireball. At 0.6 s the frag leaves grey smoke and debris, and the breach a glowing hole.
- `…R04\ab-stun-1016.png`: the decoded light is a flat 0.1 s gate, so at 0.1 s the room is fully white (intensity 320; unit 50 had decayed to 82).
- `…R04\ab-emp-522.png`: the EMP's light is white and 5 m, a small floor glow (unit 50: blue, 12 m).
- `<R>2026-11-26_20-57-31-3440-R03\ab-flashPop-662.png`: the decoded flash-pop light is blue (0.07, 0.22, 1), and the room turns blue (unit 50: white).
- `…R03\ab-smoke-713.png` and `<R>2026-11-26_19-44-10-3440-R03\ab-gas-389.png`: the same in both builds. These clouds are unit 42's estimates.
- `<R>2026-11-26_20-04-49-3440-R03\ab-nitro-874.png`: at 0.25 s the emissive puff, with the light confined to 5 m. The puff ends hard against the ceiling (no soft particles).
- `…R03\ab-fire-744.png`: fire is the same in both builds. The Volcan shot faces a wall, so it shows nothing useful.
- `<R>2026-11-26_20-04-49-3440-R02\ab-nitro-0.10-final.png` and `ab-impact-metal-final.png`: the nitro's and the metal impact's spark streaks, drawn since the culling fix.

Seek-back gives the same particle hash in every round that ran it: 10 of 10 checks across 5 rounds. Clubhouse R03 has no event of the kinds the check uses.

### Muzzle flash (Outback R02, side view, 0.008 s and 0.03 s)

| image (in `<R>2026-11-26_20-04-49-3440-R02\`)                      | build                                                                                     |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `ab-muzzle-p0-side.png`, `ab-muzzle-p1-side.png`                   | first mesh flash: only the camera-facing parts drew, because the side streak was culled   |
| `ab-muzzle-p0-side-final.png`, `ab-muzzle-p1-side-final.png`       | streak fix, with the sheet drawn as stored: a large pale cream puff                       |
| `ab-muzzle-p0-side-tint.png`, `ab-muzzle-p1-side-tint.png`         | unit 42's `MUZZLE.petal` / `MUZZLE.core` on the sheet: blown out to a cream cloud         |
| `ab-muzzle-p0-side-material.png`, `ab-muzzle-p1-side-material.png` | the flash material's emission: a translucent yellow-orange flame, 0.70 m along the barrel |

`fx.records` puts the side streak's screen ends at (0.32, −0.01) → (−0.31, −0.19) NDC (p0, 0.008 s). The library that the app's main process rebuilt logs `mesh muzzle: material 141709240011 emissive 0.9804,0.8745,0.4902 × 0.9229 → intensity 16, opacity 0.0588`.

### Frame cost gates (thresholds unchanged)

- **`24-engine.spec.ts`.**
  - Mock map scene and context loss: passed.
  - Stress scene: the first run failed at 40.6 fps (aerialOrbit) on a loaded machine.
  - Interleaved runs against a build of the base `phase4-fx2` (a detached worktree under `<L>base-fx2`, script `ab24.sh`):
    - batch 1: all 6 runs failed, base included (unit 52: 54.0 fps);
    - batch 2, on an idle machine: all 6 passed.

    | view        | unit 52, fps | base, fps |
    | ----------- | ------------ | --------- |
    | aerialOrbit | 68.4–69.7    | 64.8–68.4 |
    | street      | 73.3–74.1    | 69.5–74.3 |
    | inside      | 95.3–96.4    | 91.3–97.5 |

    Synced frames were 11.7–12.1 ms (unit 52) and 11.7–12.5 ms (base); draw calls 1,216–1,219 in both.
  - Per-run evidence: `<L>ab24\{u52,base}-{1,2,3}.json`.
- **`46-frame-cost.spec.ts`.**
  - Stress scene: passed (`<L>run-24-46.txt`).
  - Real round, Outback R02 with the copied cache: passed (`<L>run-46-real.txt`, 4.1 min). `sys:fx` takes 0.00 ms of CPU per view and 0.00–0.12 ms of GPU on average. The single-frame GPU maxima reach 9.9 ms.

## Contract changes (additive)

`packages/shared/src/contracts/fx.ts`:

- new `FxRenderFlags`, `FxEmitterEvent` and `FxEffectLight`;
- `FxEmitterInfo.render?` and `FxEmitterInfo.events?`. `spawnsChild` is now set only when an event links a child; unit 50 set it for any event module, and nothing reads it outside the forge;
- new `FxMeshMaterial`;
- `FxLibrary.atlas.rows?`, `FxLibrary.lights?`, `FxLibrary.meshes?` and `FxLibrary.surfaces?`.

No field changed type and nothing was removed. A v2 library is stale for the v3 reader. The main process rebuilds it on the first map load, and until then the renderer keeps the procedural sprites and the estimates. The build now also lists the surface responses (2.1 s) and resolves them (0.6 s). `meshes` was added late, inside v3, without a version bump: v3 exists only on this branch. A v3 library built from this branch before that change lacks it (only this unit's copied cache had one; it was rebuilt), and the flash then keeps unit 42's colours until the library is rebuilt.

Renderer-internal changes:

- `FxEvent.target`;
- optional `Layer.hidden`, `Layer.parent`, `LightSpec.curve`, `LightSpec.src` and `Recipe.tint`;
- `MUZZLE.mesh` (the flash mesh's plane sizes);
- the test hooks `fx.unit52`, `fx.shots`, `fx.muzzlePose` and `fx.records`;
- `PARTICLE_VS` exported, and `ParticleBatch.records()`.

## Integration needs

1. **Characters system (unit 39), third-person muzzle sprite.** While the game's flash is drawn, fx sets `material.visible = false` on the characters system's depth-tested `'muzzle-flash'` sprites. It finds them by object name under the `characters` group, as unit 42 already did to read their positions. If unit 39 renames them or shares one material between characters, this hides the wrong thing or nothing. A small API on the characters system (for example "fx draws the flash") would be cleaner. The viewmodel's sprite (not depth-tested) is untouched.
2. **`FxEvent.target`.** The destruction target from `buildFxTimeline`, used to look up the breakable. Nothing outside fx reads it.
3. **Optional: forge index exports.** `packages/forge/src/fx/index.ts` exports the new functions (`effectSetLight`, `responseImpactEffect`, `renderFlags`, `emitterEvents`, …); `packages/forge/src/index.ts` (not owned) does not re-export them. Only tools would need them.

No edits were made outside the owned paths.

## Dependencies

None added. `package.json` and `bun.lock` are untouched.

## Decisions and known gaps

- **Undecoded parameters keep their current values** (unit 42's or unit 50's):
  - the light peak: `Light Intensity` 18, `Light_Intensity_Multiplier` 25 and the template's 137,325 lm have no known relation to the viewer's light units, so only colour, radius and curve shape are taken;
  - the breaching round's and the fire's lights (see the research note for why);
  - the stun white-out, the blind overlay and the event durations;
  - the smoke cloud's spread motion and opacity;
  - the gas cloud (the effect found is the canister puff);
  - the flash pop's particles (57476737950 does not parse; only its light is decoded);
  - destruction debris chunks (`debris` events);
  - streak length;
  - the type 1 event's float (the metal impact's 0.13 + 0.24).
- **Interpretations, not stored as such:**
  - the flag names (@63 blend, @75 distortion, @79 emissive, @80 soft) come from what the values do across the 4,188 renderer modules;
  - velocity mode 7 on a sub-emitter is read as "along the parent's direction";
  - the effect-set curve key unit (1/120 s) is checked on the smoke grenade's fade only;
  - the muzzle flash's brightness. Its colour (0.98, 0.87, 0.49) and strength 0.92 are the material's, but the strength's unit is not known. It goes through the viewer's own mapping for map emissives (strength ÷ 24/1024, at most 16, an estimate since unit 37). The material colour's alpha (15/255) is read as opacity, as the forge reads it for glass. Together that is (0.96, 0.74, 0.21) × 16 × 0.059 ≈ (0.9, 0.69, 0.19), added over the scene.
- **No soft particles and no distortion.** The viewer has no depth texture and no refraction pass. Big puffs that cross a wall show a hard edge there: the nitro's smoke in Outback R02 shows it, and unit 50's did too. The distortion emitters are skipped.
- **Muzzle flash.**
  - The mesh is drawn as particles: one streak for the crossed side planes, and camera-facing sprites faded by view angle for the small flames and the star.
  - One flash for every weapon, because each weapon checked names the same muzzle set. Suppressors and shotguns were not checked separately.
  - The game's sheet is pale yellow-white (mean RGB 0.90, 0.84, 0.67). Its material is emissive, double-sided and additive in the viewer, and it gives the colour (see the interpretation above).
  - The flash material's second texture (139473982188, `B.albedo`) is not used.
- **Breakables.** 114 of Outback R02's 483 destruction puffs keep the concrete effect: their responses resolve to effects with no renderer family (27330808686 × 9, the flesh hit × 3, …) or have no slot-0 effect.
- **Characters' flash sprite.** fx hides it by object name (see Integration needs).
- **Test hooks.** `fx.records` (staged particles with their screen ends) was added to check the flash geometry in the real round. It is test-only, like the other `fx.*` hooks.
