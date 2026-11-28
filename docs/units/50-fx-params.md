# Unit 50: the game's emitter parameters and blood (`fx-params`)

Branch `t3/50-fx-params` (local, no remote), from tag `phase4-close`.

Unit 44 put the game's particle sheets on unit 42's estimated recipes. This unit decodes the particle effect resources themselves (kind `94329D73`) and drives the recipes from them:

- the emitter / module object graph;
- per emitter: spawn count, rate and duration, lifetime, speed and cone, acceleration, drag, size or size over life, roll, colour over life, sheet grid and frame rate, spawn shape and offset, and which sheet it draws.

It also finds the game's player-hit (blood) effect and draws it from its own sheets and emitters. The research, with the byte layout, the module table, the blood chain and the per-effect comparison, is in `docs/research/fx.md` ([Emitters](../research/fx.md#emitters-unit-50)).

## What was built

- **Forge, `packages/forge/src/fx/emitters.ts` (new).**
  - `parseEffectGraph` reads the emitter records and the module objects with their inline parameters and curves.
  - `decodeEmitter` / `effectEmitters` turn them into `FxEmitterInfo`.
  - `readCurve`, `curveAt` and `sampleCurve` read and resample curves; `specMaps` maps TextureMapSpecs to maps.
  - Pure functions of the payload. 854 of the install's effects parse, with 3,473 emitters.
- **Forge, `sprites.ts`.**
  - `FX_BLOOD_EFFECTS` (the flesh response's slots) and `FX_DECODED_EFFECTS` (role → effect: 10 gadget kinds, 9 impact surfaces, blood).
  - 12 new sheets: `blood.mist`, `blood.spray`, `blood.burst`, `blood.drops`, and `fx.fireSmoke`, `fx.wisp`, `fx.ball`, `fx.puff`, `fx.glitter`, `fx.soot`, `fx.flare`, `fx.arc`.
  - Per-entry `max` (cell cap) and `stands` (a map drawn with this sheet instead).
- **Forge, `library.ts`.**
  - `FX_LIBRARY_VERSION = 2`.
  - Every effect in `FX_DECODED_EFFECTS` is stored with its `role` and decoded `emitters`, each emitter naming its sprite key.
  - 38 sprites in 240 cells; the atlas is full.
- **Forge CLI.** `bun packages/forge/src/fx/cli.ts emitters <uid…> [--json]` prints the decoded emitters of an effect.
- **Renderer, `features/fx/decoded.ts` (new).**
  - `buildDecodedRecipes(lib)` turns each visible emitter into one `Layer`, tagged with `src` = `<effect>/E<n>`.
  - It builds the smoke grenade's `CloudSpec` from its 31 emitters and the fire's loop flame from the fire emitter.
  - Breach round: the frag effect (`SAME_EFFECT`).
  - Lights, the blind overlay and event durations stay unit 42's.
- **Renderer, `recipes.ts` / `emit.ts`.**
  - `Layer` gains optional `lut` (an `[A, R, G, B]` table over life), `lutScale`, `sizeCurve` (absolute size over the particle's age, base + range per axis, one draw per particle) with `sizeSpan`, `aspect`, `frame` (`random` / `fps`), `fps`, `lift` (the emitter offset along the normal) and `src`.
  - `recipeOf(kind, surface)` prefers a decoded recipe (`impact.<surface>` for impact puffs).
  - All evaluation stays closed-form and seeded, so seeking stays exact.
- **Renderer, `index.ts`.**
  - The decoded recipes switch in on the frame the library atlas does.
  - New `FxStats.decoded {on, roles}`.
  - Test hook `fx.decoded(on?)` switches them off and on (A/B) and lists the layers in use.
- **Tests.**
  - forge `emitters.test.ts` (6, a synthetic payload with every module);
  - `library.real.test.ts` (+2 tests and the decoded roles and blood emitters in the build test, R6_REAL);
  - renderer `decoded.test.ts` (10: counts, layers, skips, aliases, recipe lookup, seek-exactness with LUT, size curve and fps sheets);
  - e2e `50-fx-params.spec.ts` (mock, plus real A/B in one session).

## Findings (numbers)

### Decoded vs estimated

Simulated with `emitEvent`. The full table, with every impact surface and the parameter-by-parameter comparison, is in the research note.

| effect                                                          | estimate: particles at 0.1 s, last particle | decoded: particles at 0.1 s, last particle | main differences                                                                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| frag                                                            | 70, 4.4 s                                   | 253, 2 s                                   | 150 sparks (estimate 26), 75 debris chips with g and spin (18), smoke gone by 2 s (2.6–4.4 s), largest smoke puff 2.6 m (4.8)                       |
| nitro                                                           | 70, 4.4 s                                   | 250, 2.5 s                                 | own fireball / puff sheets, 10 glitter specks, the same sparks and debris as the frag                                                               |
| breach charges                                                  | 72, 4.4 s                                   | 253, 2 s                                   | frag-like set plus a 10-puff smoke ring                                                                                                             |
| breaching round                                                 | 70, > 3 s                                   | 253, 2 s                                   | detonates with the frag effect                                                                                                                      |
| stun                                                            | 19, 2.8 s                                   | 25, 2 s                                    | white-hot flares (0.145 s), 15 metal flecks, black soot puffs; the 9 m white glow sprite is gone (the white-out overlay stays)                      |
| EMP                                                             | 17, 0.5 s                                   | 11, 1.5 s                                  | 8 blue arcs at 5 frames/s, a flare, two smoke puffs                                                                                                 |
| smoke grenade                                                   | cloud r 3.6 m, h 2.6 m, hold 9 s            | cloud r 2.1 m, h 2.53 m, hold 11.2 s       | puffs 1.8–2.2 m (2.3–3.3), grey 0.5 (0.8); fade over the last 20 % of 14 s                                                                          |
| blood                                                           | 6, 0.45 s                                   | 37, 1 s                                    | red (0.69, 0, 0) mist, spray and burst flipbooks (0.08–0.3 m) and 28 droplets at 3–7 m/s that fall                                                  |
| concrete impact                                                 | 7, 0.8 s                                    | 5, 0.4 s                                   | 3 chips at 12–18 m/s for 0.1 s; a dust jet that grows 0.55 → 0.8–1.0 m while fading                                                                 |
| metal impact                                                    | 13, 0.5 s                                   | 25, 1.5 s                                  | 15 sparks at 2–14 m/s with drag 15, falling dust                                                                                                    |
| wood / plaster                                                  | 7, 0.8 s                                    | 14 / 30, 1 s                               | 12 splinters (wood) or 28 powder bursts (plaster) at 3–15 m/s                                                                                       |
| water / snow                                                    | 7, 0.8 s                                    | 20 / 32, 1.1 / 2 s                         | splash speckle + droplets; 30 slow snow puffs                                                                                                       |
| glass / dirt / foliage                                          | 7, 0.8 s                                    | 7 / 3 / 3, ≤ 1 s                           | small own sets                                                                                                                                      |
| gas, flash pop, fire (embers, glow), muzzle, destruction debris | —                                           | estimate kept                              | gas: the effect found is the canister puff; flash pop does not parse; muzzle and destruction-debris effects not found; fire keeps all but its flame |

### Blood

- The chain runs from 28 character entities to the flesh surface response `1041175148`, then response table `541451937` slot 0, effect set `1480682965`, FX entity `1473888716` and effect **`1473888717`**.
- Its six emitters are: mist, spray, burst, a blank one, and two droplet bursts (10 and 18).
- The droplet emitters draw a map with one lit pixel (`263565666956`). The library stands the slot-9 sibling's dark-red droplet sheet (`991658654`) in for it, and their motion and size curve stay the hit effect's own.
- Outback R02 has 17 blood events.

### Breaching round

Ash's breaching round detonates with the frag effect 758322989. The reference chain is gadget 391794703535 → projectile 2733781093 → detonation 104281054845 → FX entity 758322987. The 116.3 s "nitro" in the phase-4 shot list is this event (`breachRound`).

### Interpretations

These are listed in the research note:

- additive sheets are the ones unit 42 drew additively;
- the colour factor applies to additive emitters only;
- an emitter without a lifetime module lives 1 s;
- spawn count is rate × duration capped by count;
- velocity mode 4 spreads from the shape;
- the life curve `6713F006` is speed over life;
- streaks keep unit 42's length;
- size curves run on the particle's age in seconds (colour tables on normalised life).

The smoke grenade's matte puffs carry colour factor 5, so the factor is not an emissive flag.

Size curves are read as age in seconds, not as a fraction of life:

- **Survey.** In the install, 915 emitters have a size curve and a life other than 1 s. Leaving out the 299 that keep the default domain 1, the domain grows with the particle's life (Spearman 0.43; median 0.25 for lives under 0.5 s, 1.59 above 2 s). Colour tables always span exactly [0, 1].
- **Effects used.** On these, the domain often ends at the longest life: the nitro puff 2.52 against 2.5 s, the EMP pop 0.1 against 0.11 s, metal sparks 0.1 against 0.2 s.
- **Effect on size.** The change is visible on a few layers. The concrete / wood / plaster dust jet now ends at 0.8–1.0 m (1.37 m on normalised life). The water splash ends at 0.3–0.5 m (0.8 m). The nitro puffs end at 1.6–1.9 m (1.4 m). On a 1 s particle both readings agree.

The frag-family flare spawner (a size curve over 93 s, no lifetime or colour module) is not drawn.

## E2E evidence

All runs use `%TEMP%\r6-e2e\50\assets` (a copy of the asset cache, library v2 rebuilt there with `bun packages/forge/src/fx/cli.ts library --cache … --tier 2`). Screenshots stay under `%TEMP%\r6-e2e\50\`, because the HUD shows player names.

### `e2e/50-fx-params.spec.ts`

Run with `R6_REAL=1` and the Outback R02 round (`R6_SHOTS_ROUND`, `R6_SHOTS_CACHE`): **2 passed (13.6 min)**. Log: `%TEMP%\r6-e2e\50\real-run3.log`.

- **Mock.** Without a library, `fx.stats().decoded` is `{on: false, roles: []}` and `fx.decoded()` lists nothing. Injected frag, blood and wood events draw from the estimates (`mock/estimates-50.10`).
- **Real, set-up.** The renderer reports `sprites.source = 'game'` and decoded recipes for 19 roles: 8 gadget kinds, the breaching round, 9 impact surfaces and blood (`real/decoded.json`). The round holds 947 fx events: 878 impact puffs, 49 debris, 17 blood, 2 nitro and 1 breaching round. It has no frag, smoke, stun, EMP, fire or breach charge, so those effects are covered by the unit tests and the simulation only.
- **Real, A/B.** In one session, every target is shot at 4–5 ages with the decoded recipes switched off (`real/est/`) and on (`real/dec/`), as `<tag>-<event>-<age>.png`. Particles in the scene:

  | event                           | age    | estimate | decoded |
  | ------------------------------- | ------ | -------- | ------- |
  | nitro #618 (95.82 s)            | 0.12 s | 109      | 284     |
  | nitro #618                      | 1.2 s  | 53       | 111     |
  | nitro #924 (130.43 s)           | 0.12 s | 146      | 323     |
  | breaching round #827 (116.30 s) | 0.12 s | 562      | 732     |
  | breaching round #827            | 2.5 s  | 110      | 102     |
  | blood #427 (52.38 s)            | 0.1 s  | 46       | 120     |
  | blood #876 (121.39 s)           | 0.03 s | 31       | 98      |
  | impact, metal #77               | 0.03 s | 29       | 40      |
  | impact, water #296              | 0.1 s  | 16       | 42      |
  | impact, wood #355 (60 active)   | 0.1 s  | 149      | 99      |
  | impact, plaster #216            | 0.1 s  | 92       | 89      |
  | impact, concrete #1 (76 active) | 0.3 s  | 517      | 114     |
  | impact, glass #796              | 0.7 s  | 0        | 3       |

- **What the shots show.**
  - `dec/breachRound-827-0.12.png`: a bright fireball inside a white smoke cloud in the breached wall. The estimate shows a green ring and a smaller cloud.
  - `dec/nitro-618-0.40.png`: brown-grey smoke with white chips flying out of the window frame.
  - `dec/blood-876-0.03.png`: a red spray fan with dark-red droplets on the victim's torso, gone to faint red mist by 0.1 s. The estimate draws one 0.5 m dark-red blob.
  - `dec/impact-metal-77-0.03.png`: a few small sparks at the hole in the electrical box.
- **Busy moments.** At each time, 3 interleaved reps with decoded off/on, `engine.profile` over 90 frames (`real/cost.json`):

  | t (s)  | near                 | particles est → dec | fx ms est → dec (mean) | draws     | triangles    | dropped |
  | ------ | -------------------- | ------------------- | ---------------------- | --------- | ------------ | ------- |
  | 95.9   | nitro #618           | 108 → 283           | 0.17 → 0.40            | 2535      | 6.44 M, +350 | 0       |
  | 97.95  | nitro #618 (late)    | 57 → 61             | 0.23 → 0.43            | 2526–2528 | 6.45 M, +8   | 0       |
  | 102.88 | —                    | 50 → 26             | 0.17 → 0.07            | 3004–3006 | 6.83 M, −48  | 0       |
  | 116.35 | breaching round #827 | 243 → 400           | 0.53 → 0.43            | 2657–2659 | 6.22 M, +313 | 0       |
  | 121.5  | blood #876 (+0.1 s)  | 41 → 93             | 0.17 → 0.20            | 2953–2955 | 6.66 M, +103 | 0       |

  Particles are instanced: the draw count does not change, and the triangle count rises by two per particle. The frame time (cpuMean 120–170 ms on this loaded machine, in both arms) is the scene, not the particles: the fx section stays under 1 ms.
- **Seek-back.** Seeking away from nitro #618 and back reproduces the same particle state (`251:680dbb39` both times).

### `e2e/real-shots.spec.ts` against the phase-4 shots

The run uses the phase-4 settings (`R6_SHOTS_TIMES=30.04,60,90`, the three views, and the same `R6_SHOTS_AT` list) with the decoded recipes on. It writes to `%TEMP%\r6-e2e\50\shots\`: **1 passed (2.9 min)**. The baseline is `%TEMP%\r6-e2e\phase4\final\`. The pixel difference is measured over the 3D view (HUD excluded) as the share of pixels that moved more than 16 levels per channel:

| shot                                                                        | changed pixels | what changed                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `at-nitro-t116.3` (the breaching round, 0 s)                                | 2.3 %          | the estimate's large white glow sprite is gone; the light flash stays                                                                                                                                                                                                                      |
| `at-nitro-t116.6` (0.3 s)                                                   | 7.1 %          | the same smoke column, plus white chips flying out over the stair hole; the dark destruction debris (estimated) is unchanged                                                                                                                                                               |
| `at-nitro-t118` (1.7 s)                                                     | 1.9 %          | about the same smoke column; white debris chips are still falling around the stair hole                                                                                                                                                                                                    |
| `at-breach-t112`                                                            | 0.8 %          | late smoke                                                                                                                                                                                                                                                                                 |
| `at-breach-t105`, `at-shotgun-*`, `at-barr78-*`, every overhead, `t30.04-*` | ≤ 0.1 %        | none (no live effect in view)                                                                                                                                                                                                                                                              |
| `t60-fpv/follow3p`, `t90-fpv/follow3p`                                      | 63–76 %        | the whole room is brighter than in the baseline, with no effect in view. The overhead views at the same times match (≤ 0.13 %). Fx does not touch lighting, so the cause is the scene's light state at capture, not this unit. The A/B above, taken in one session, isolates the fx change |

The HUD's operator icons also differ from the baseline. That is not fx, and the HUD is excluded from the measure.

### `24-engine.spec.ts` and `46-frame-cost.spec.ts`

`npx playwright test e2e/24-engine.spec.ts e2e/46-frame-cost.spec.ts` (mock) gave 3 passed, 1 failed and 2 skipped. The skipped ones are the CPU profile (`R6_46_CPUPROF`) and the real round. Log: `%TEMP%\r6-e2e\50\framecost.log`.

- **Passed:** 24 mock MapScene, 24 context loss → restore, and 46 stress per-pass cost (aerial 18.1 fps, street 20.2, inside 25.6, with `sys:fx` at 0.00 ms).
- **Failed:** 24 "stress scene … holds 60 fps", at 18.1 and 19.9 fps (with its retry) against ≥ 58. The thresholds are unchanged.

The stress scene has no fx events, and its `sys:fx` section is 0.00 ms. To separate machine load from code, I built `phase4-close` from `git archive` in `%TEMP%\r6-e2e\50\p4base` (node_modules linked, `@r6/*` pointing at the base's own packages). I then ran the stress test alternately on the base and on this branch while other units' e2e runs were active. Logs and evidence: `%TEMP%\r6-e2e\50\stress-{base,mine}-{1,2,3}.{log,json}`.

| run | build  | aerialOrbit fps | street fps | inside fps | draws (aerial / street / inside) | triangles (aerial) |
| --- | ------ | --------------- | ---------- | ---------- | -------------------------------- | ------------------ |
| 1   | base   | 20.8            | —          | —          | —                                | —                  |
| 1   | branch | 16.8            | —          | —          | —                                | —                  |
| 2   | base   | 38.9            | —          | —          | —                                | —                  |
| 2   | branch | 41.3            | —          | —          | —                                | —                  |
| 3   | base   | 38.6            | 46.6       | 60.6       | 1217 / 1271 / 881                | 9,894,954          |
| 3   | branch | 42.4            | 41.3       | 48.6       | 1219 / 1271 / 881                | 9,895,386          |

Runs 1–2 stop at the first pose that fails, so only the aerial fps is reported. Both builds fail the 58 fps threshold, and both swing by more than 2× between runs. Draw and triangle counts are the same. Unit 46's final run measured 66.3 fps for the aerial pose. This failure is machine load, as units 32 and 41 also recorded.

The 46 real round (`R6_REAL=1`, Outback R02, the cache copy; `-g "real round"`) gave **1 passed (6.1 min)**. Log: `%TEMP%\r6-e2e\50\fc46-real.log`.

- At t = 30.04 / 60 / 90 s in fpv, follow3p and overhead, `sys:fx` takes 0.00 ms of CPU (max 0.10) and at most 0.10 ms of GPU on average.
- The frame rate is 11–18 fps in every view, because the machine was loaded during this run.

### Unit tests

- forge: `R6_REAL=1 npx vitest run packages/forge/src/fx` gave 24 passed. That covers `emitters.test.ts` (6) and `library.real.test.ts`. The build has 38 sprites, 240 cells, nothing missing and nothing unverified. The decoded roles and blood emitters match, and so does the frag / smoke emitter spot-check.
- renderer: `decoded.test.ts` (10). All 70 fx tests pass.
- Gates: `bun run typecheck` and `bun run lint` pass (lint has 3 warnings, the same as on the base, in `data/index.ts` and `Viewport3D.tsx`). `R6_WORKER=1 bun run test` gives 150 files passed and 31 skipped, 1562 tests passed and 138 skipped. `bun run check-owned 50 --base phase4-close` is ok (20 files).

### Hub videos

The `videos/ui/*.webm` files are map backdrops, an operator render (a bundle preview) and an esports trailer. Contact sheets are in `%TEMP%\r6-e2e\50\hub\`. None shows an explosion, an impact or a blood hit close enough to compare.

## Contract changes (additive)

`packages/shared/src/contracts/fx.ts`:

- new `FxRand`, `FxCurve`, `FxEmitterInfo`;
- `FxEffectInfo.role?` and `FxEffectInfo.emitters?`;
- `FxSpriteKey` gains `` `blood.${string}` `` and `` `fx.${string}` ``.

No field changed type and nothing was removed. A v1 library is stale for the v2 reader (`FX_LIBRARY_READER_VERSION = 2`). The main process rebuilds it on the first map load (about 3 s in its worker), and until then the renderer keeps the procedural sprites and the estimates.

Renderer-internal changes:

- `FxStats.decoded`;
- the test hook `fx.decoded`;
- optional `Layer` fields;
- `recipeOf(kind, surface?)`;
- `SpriteRef.frames`.

## Integration needs

1. **Optional: forge index exports.** `packages/forge/src/fx/index.ts` exports `effectEmitters`, `decodeEmitter`, `parseEffectGraph`, `FX_MODULE`, `FX_CURVE_SAMPLES`, `FX_BLOOD_EFFECTS` and `FX_DECODED_EFFECTS`. `packages/forge/src/index.ts` (not owned) does not re-export them. Nothing outside the forge needs them yet, so this is only for tools.
2. **No other edits outside owned paths.** The main-process fx job (`apps/desktop/src/main/assets/fx.ts`) already rebuilds stale libraries, and `fx.test.ts` reads `FX_LIBRARY_VERSION`, so nothing there changes.
3. **Unit 35 / 33 (still open from unit 44):** destruction impacts carry no surface, so they use the concrete effect.

## Dependencies

None added. `package.json` and `bun.lock` are untouched.

## Decisions and known gaps

- **Undecoded parameters keep unit 42's estimates:**
  - all lights (colour, intensity, radius, duration);
  - the stun white-out and blind overlay;
  - event durations;
  - the smoke cloud's spread motion and opacity;
  - streak length;
  - the gas cloud;
  - the flash pop;
  - muzzle flashes;
  - destruction debris;
  - the fire's embers, smoke and glow;
  - the blend and lighting mode per emitter.
- **Not drawn:** sub-emitters (frag E13–E14, nitro E15–E17, breach E12, metal impact E3, …), emitters whose sheet the library lacks (refraction map 2822343254, the 3.7 m flash 38859515, the blank 263565802713), and the frag-family flare spawner (size curve over 93 s).
- **The atlas is full** (240 / 240 cells). More sheets need smaller caps or a bigger atlas.
- **No reference footage.** The hub videos in `videos/ui/` are map backdrops, an operator render and an esports trailer (contact sheets in `%TEMP%\r6-e2e\50\hub\`). None shows an explosion, an impact or a blood hit close enough to compare.
- **The nitro fireball is lit like smoke.** The `fx.ball` sheet is alpha-blended and lit, because the blend and lighting flags are not decoded. In a dark room it reads as a tan puff rather than a bright ball.
- **Size curves run on age: a reading, not a stored flag.** The survey supports it, but the data does not say so. If it proves wrong, `sampleCurve` without `age` restores normalised life.
- **The 24-engine stress test fails on this machine.** It fails for the `phase4-close` base and for this branch alike, at 17–61 fps against ≥ 58, with the same draw counts (see E2E evidence). It needs a rerun on an idle machine before the merge.
- **Gadget events missing from the test round.** Outback R02 has no frag, smoke, stun, EMP, fire or breach charge. Their decoded recipes are covered by the simulation and the unit tests, not by real-round screenshots.
