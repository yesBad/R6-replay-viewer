# Unit 59: effect lights, white-out, smoke and muzzle flashes from the game data (`fx-data`)

Branch `t3/59-fx-data` (local, no remote), from tag `phase4-wave3`.

Unit 52 left several fx values as estimates. This unit replaces those for which the game has data:

- the effect lights' peak brightness, on the map lamps' scale;
- the stun's and the flash pop's white-out (radii, curve, length);
- the smoke grenade's fade and still puffs;
- the muzzle flash per weapon and per barrel (suppressor, flash hider, compensator, muzzle brake, heavy barrel, shotguns);
- an explicit API for the third-person flash sprites.

It also settles where the data stops: the size-curve time base, gadget debris and the gas cloud.

The research, with byte layouts and per-gadget tables, is in [Game data (unit 59)](../research/fx.md#game-data-unit-59) in `docs/research/fx.md`.

## What was built

- **Forge, `fx/effectSet.ts`.** `effectSetLight` adds `candela` = Φ / 4π × lum(colour as stored) × multiplier, plus `multiplier` and `colorRaw`. It is the map lamps' convention. Six more parameter names are recovered (`Intensity Mult`, `Fade Distance`, `White`, `Black`, `Min`, `Max`). `refsOfKind` and `luminance` are exported.
- **Forge, `fx/screen.ts` (new).**
  - `readScreenEffect` follows a blinding gadget's detonation (`D62F1595`, radii f32 @42 / @46) to its status effect (`9A3EB4E8`) and screen set. It reads the status effect's fade-by-time value (`statusFadeTime`) and picks the white-out curve.
  - `readSetCurves` lists a light-less set's keyed curves.
  - `FX_SCREEN_DETONATIONS` names the stun's and the flash pop's detonations.
- **Forge, `fx/muzzle.ts` (new).**
  - `weaponMuzzleTable` follows weapon item (or loadout part) → appearance → visual set → entity → fire record (`4FD6E6D3`, u64 @4) → muzzle table (`A4E78159`). `readMuzzleTable` gives slots 0–5, each with its light and its flash mesh's bounding box.
  - `barrelSlot` maps a barrel item's name (`REMOVE`, `Suppressor`, `Flash`, `Compensator`, `Muzzle Brake`, `Heavy`) to a slot.
  - `resolveMuzzles` answers a request.
- **Forge, `fx/library.ts`.**
  - `FX_LIBRARY_VERSION = 4`.
  - The library stores `screens` (stun, flash pop) and `setCurves` (`smoke`), and lights carry `candela`.
  - The build source gets `meshExtent` (forge mesh decoder bounds).
- **Main process, `assets/fx.ts` + `fx.worker.ts`.**
  - `FxLibraryService.muzzles(req)` resolves weapons' tables and barrels' slots in the fx worker (`muzzles` handler), cached per uid for the session.
  - Under R6_MOCK, without an install or with a stale index, the answer is empty.
- **Renderer, `decoded.ts`.**
  - `decodedLight` sets `LightSpec.cd` (candela × the curve's stored peak).
  - `screenBlind` turns a screen effect into the white-out: near/far from the radii, the curve stretched to the fade-by-time value, and `hold` / `fade` derived from it.
  - `smokeSetCloud` gives the smoke cloud the set's envelope, spread time 1 ms (`expand`) and `drift` 0.
  - `withoutUnit59(lib)` strips all of it, for A/B.
- **Renderer, `emit.ts`.**
  - `cloudEnvelope` and `emitCloud` use the envelope for both fade-in and fade-out when one is present. `drift` scales the estimated drift, rise, breathing and spin.
  - `blindAt` follows `BlindSpec.curve` × exposure.
  - `muzzleScaleOf` turns a flash mesh's size into a scale against the default flash, and `emitMuzzleFlash` / `emitMeshFlash` take that scale (side length and width, small flames, star and their offsets).
- **Renderer, `index.ts`.**
  - Event and muzzle lights with a `cd` are drawn at `cd × LAMP_GI_PER_LUX × r6GiScale`: the factor the lamp pool gets, eye adaptation included. That needs a map with GI probes; otherwise the estimate stays.
  - `loadMuzzles` asks `assets:fxMuzzles` for the round's loadout weapons and barrels (`roundWeaponLoadouts`). `heldMuzzle` picks the held weapon per shot (snapshot weapon entity → inventory slot → loadout).
  - Per shot, the weapon's light (none when its set has none) and flash scale are used; a suppressor draws no flash.
  - An older library (v3) is drawn while the main process rebuilds it. `upgradeLibrary` then fetches again (5 s, × 1.6, 6 tries) and swaps atlas, sprites and recipes in on one frame.
  - Test hook `fx.unit59(on?)`: the switch, plus the library version, lamp scale, per-weapon muzzles, held weapons, this frame's lights (with their game candela, `cd`), the recipes' light peaks, white-outs and smoke.
- **Renderer, `muzzle.ts`.** `setFlashSpriteProvider` / `FlashSpriteProvider` is an explicit API for the characters system's third-person flash sprites. Without a provider, fx keeps unit 52's scan by object name.
- **Renderer, `library.ts`.** `FX_LIBRARY_READER_VERSION = 4`; v3 is still read (`FX_LIBRARY_READER_ACCEPTS`).
- **Tests.**
  - forge: `screen.test.ts` (new, 4: fade tag, chain and curve pick, missing links and bad radii, set curves); `muzzle.test.ts` (new, 4: fire-record chain, table slots with light and mesh, barrel names, request answer); `effectSet.test.ts` (candela, multiplier, raw colour).
  - main: `fx.test.ts` (+1: worker lookup cached per uid; mock, stale index and failing worker give an empty answer).
  - renderer: `decoded.test.ts` (+4: cd, white-out from the screen effect, smoke envelope, recipes and the A/B library); `emit.test.ts` (+3: flash scale, white-out curve, cloud envelope with seek purity and still puffs); `muzzle.test.ts` (+1: the provider).
  - e2e: `59-fx-data.spec.ts`, a mock check of the switch plus a real-round A/B in one session.

## Findings (numbers)

Per-gadget tables and byte layouts are in the research note. The short version:

- **Light peaks** (candela at the curve's peak, the lamps' convention):

  | role                      | game peak                          | estimate it replaces |
  | ------------------------- | ---------------------------------- | -------------------- |
  | frag, nitro               | 91,144 cd                          | 140, 168             |
  | breach, hard breach       | 92,192 cd                          | 140, 182             |
  | stun                      | 273,200 cd                         | 320                  |
  | flash pop                 | 2,654 cd                           | 130                  |
  | EMP                       | 10,928 cd                          | 80                   |
  | muzzle (per weapon table) | 0.0004–0.0089 cd (effectively off) | 6                    |
  - The breaching round and the fire keep their estimates.
  - On screen this is × `LAMP_GI_PER_LUX × r6GiScale`, which follows the eye adaptation. At round start it was 0.108 per cd on Oregon, 0.018 on Clubhouse R03, 0.251 on Clubhouse R05 and 0.175 on Outback. In the gadgets' own views the light came out against the estimate at 13–78× for frags, nitros and breaches, 6–96× for stuns, 14× for the EMP and 1.8× for the flash pop (table below).
- **White-out** (stun and flash pop, from the detonation, status effect and screen set):
  - radii 3 / 15 m (the estimates were 3 / 10 m for the stun and 2 / 6 m for the flash pop);
  - length 2.8 s for the stun and 1.6 s for the flash pop;
  - curve 1 / 1 / 1 / 0.88 / 0.48 / 0.14 / 0 at 0 / 0.18 / 0.6 / 0.85 / 1.28 / 1.96 / 2.8 s.

  It holds full strength for 0.6 s, where the estimate decayed at once.
- **Smoke**:
  - The set's envelope is t 0 / 0.94 / 12.04 / 13.98 s → 0 / 1 / 1 / 0, which replaces unit 50's 0.3 s fade-in and staggered fade-out.
  - The 31 emitters spawn at t = 0 at 0.001 m/s with no acceleration, so the puffs stand still: spread 1 ms and no drift.
- **Size-curve domains** (mode 2, 1,988 emitters, 896 curved):
  - 248 curves end at 1;
  - the end over life has a median of 0.80 and a 10th / 90th percentile of 0.08 / 3.45;
  - about 20 % end past 1.05.

  The age-in-seconds reading is kept, unproven.
- **Debris**:
  - Frag and nitro have no meshes; their 75 chips are drawn since unit 50.
  - The breach has 7 mesh pieces with physics bodies: 3–4 cm thick, 11–27 cm across, mass 1.0, a 15-point hull.
  - The hard breach has 4 pieces: 40 × 68 × 9, 28 × 62 × 8, 30 × 15 × 6 and 30 × 11 × 6 cm.
  - None of them are drawn: there is no launch data.
- **Muzzle tables**:
  - 1,989 / 2,244 weapon items reach a fire record, and the 101 fire records name 6 muzzle tables.
  - The barrel's name picks the slot: `REMOVE` 0, `Suppressor` 1, `Flash` 2, `Compensator` 3, `Muzzle Brake` 4, `Heavy` 5.
  - Flash scales against the default flash run from 0.28 × 0.26 (SMG flash hider) to 1.45 × 1.29 (D-50 and MK 14 EBR muzzle brakes). A suppressor slot has no flash mesh.

**Real-data A/B** (one session per round, unit 52 = `fx.unit59(false)`, same frame and camera). Light = this frame's effect light (viewer units at its radius). Particle counts were identical in every pair.

| round         | event          | age    | unit 52 light  | unit 59 light | particles |
| ------------- | -------------- | ------ | -------------- | ------------- | --------- |
| Oregon R04    | frag#942       | 0.03 s | 129            | 3,354         | 522       |
| Oregon R04    | frag#942       | 0.25 s | 5.1 + muzzle 6 | 346           | 797       |
| Oregon R04    | nitro#1030     | 0.03 s | 155            | 5,607         | 406       |
| Oregon R04    | hardBreach#591 | 0.1 s  | 177            | 5,692         | 570       |
| Oregon R04    | stun#1016      | 0.1 s  | 320            | 1,983         | 161       |
| Oregon R04    | emp#522        | 0.1 s  | 80             | 1,086         | 11        |
| Oregon R03    | frag#745       | 0.03 s | 129            | 10,095        | 352       |
| Oregon R03    | stun#684       | 0.1 s  | 320            | 30,768        | 263       |
| Clubhouse R05 | frag#203       | 0.03 s | 129            | 1,711         | 320       |
| Clubhouse R05 | nitro#943      | 0.03 s | 155            | 4,891         | 304       |
| Clubhouse R05 | breach#325     | 0.1 s  | 136            | 3,235         | 436       |
| Clubhouse R05 | hardBreach#520 | 0.1 s  | 177            | 2,330         | 395       |
| Outback R02   | nitro#924      | 0.03 s | 155            | 5,900         | 303       |
| Clubhouse R03 | flashPop#662   | 0.03 s | 130            | 232           | 416       |

By 0.6 s every effect light is out in both, apart from the hard breach's tail.

**White-out in first person** (blind value at 0.05 / 0.3 / 0.6 / 1.2 / 2.4 / 2.8 s; the follower's exposure law is unit 42's):

| round      | stun, player  | unit 52                                 | unit 59                              |
| ---------- | ------------- | --------------------------------------- | ------------------------------------ |
| Oregon R03 | stun#375, p7  | 0.35 / 0.34 / 0.27 / 0.17 / 0.07 / 0.05 | 0.35 / 0.35 / 0.35 / 0.19 / 0.02 / 0 |
| Oregon R03 | stun#665, p7  | 0.26 / 0.23 / 0.19 / 0.12 / 0.05 / 0.03 | 0.66 / 0.66 / 0.66 / 0.37 / 0.05 / 0 |
| Oregon R04 | stun#1016, p5 | 0 everywhere                            | 0 / 0.08 / 0.08 / 0.05 / 0 / 0       |
| Oregon R04 | stun#966, p8  | 0 everywhere                            | 0.02 / 0.02 / 0.02 / 0.01 / 0 / 0    |

The far radius of 15 m (was 10 m) raises the white-out at every distance past the near radius. Players who got none now get one (p5 and p8 in Oregon R04), and p7 in stun#665 gets 0.66 where unit 52 gave 0.26. The Clubhouse R03 flash pops had nobody in range.

**Muzzles** (flash sprite sizes in metres at 0.008 s; unit 52 drew 0.48 / 0.35 / 0.59 for every weapon, plus a 6-unit light of 2.4 m):

| round          | weapon (barrel, slot)                                | unit 59 flash                  | light              |
| -------------- | ---------------------------------------------------- | ------------------------------ | ------------------ |
| Clubhouse R03  | Commando 9 (Suppressor, 1)                           | none                           | none (was 6@2.4 m) |
| Oregon R03     | AK-74M (Suppressor, 1)                               | none                           | none               |
| Clubhouse R05  | TCSG12 (Suppressor, 1)                               | none                           | none               |
| Oregon R03/R04 | M590A1 shotgun (none, 0)                             | 0.48 / 0.35 / 0.59 (unchanged) | none               |
| Clubhouse R03  | TCSG12 shotgun (none, 0)                             | unchanged                      | none               |
| Clubhouse R03  | UZK50GI (Flash, 2; 0.28 × 0.26)                      | 0.12 / 0.15 / 0.10             | none               |
| Oregon R04     | P90 (Flash, 2)                                       | 0.12 / 0.15                    | none               |
| Oregon R03     | 9X19VSN (Compensator, 3; 0.5 × 0.43)                 | 0.21 / 0.15 / 0.25             | none               |
| Outback R02    | MPX (Heavy, 5; 0.33 × 0.35)                          | 0.17 / 0.12 / 0.21             | none               |
| Clubhouse R05  | secondary (none, 0; table 147090059544, 0.51 × 0.41) | 0.20 / 0.14 / 0.24             | none               |

**Frame cost** at the busiest moments (51 interleaved pairs over the 5 rounds, 3 per event, unit 52 / unit 59 in one session):

- fx pass 0.335 / 0.325 ms on average and 0.6 ms at most;
- CPU frame 40.49 / 40.54 ms; GPU 34.61 / 34.58 ms;
- draws equal within ±2, the same jitter as between unit 52's own repeats;
- no particle dropped in any pair.

Unit 59 adds no draw call: its lights use the same pool and its flashes the same particle batch. The stress gates are below.

## E2E evidence

`apps/desktop/e2e/59-fx-data.spec.ts`:

- **Mock**: the switch exists and changes nothing without a library.
- **Real**: one round per run (`R6_REAL=1`, `R6_SHOTS_ROUND`, `R6_SHOTS_CACHE` = a copied asset cache under `%TEMP%\r6-e2e\59\assets`, library v4).
  1. It waits for the game sprites, the characters and library v4, then logs the library: lights with candela, screens, set curves, the lamp scale and the per-weapon muzzles.
  2. It checks that `fx.unit59(false)` strips candela and curve.
  3. Per gadget kind it shoots the middle event (clouds: the earliest) from a clear viewpoint at 0.03 / 0.1 / 0.25 / 0.6 s (clouds 0.3 / 0.9 / 6 / 12.5 / 13.5 s), unit 52 then unit 59 on the same frame.
  4. For each stun or flash pop it follows players 0–9 in first person for the white-out series.
  5. It takes a suppressed weapon, a shotgun and a barrel with a non-default scale at their first shot after 50 s, side view and third-person follow, at 0.008 and 0.03 s, with the flash sprites' sizes from `fx.records`.
  6. It measures the busiest 4 events 3 × interleaved.
  7. It checks seek-back, which must be exact.

Commands (from `apps/desktop`, after `electron-vite build`): `R6_REAL=1 R6_SHOTS_ROUND=<rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\59\assets playwright test e2e/59-fx-data.spec.ts --retries=0 -g "real round"`. `R6_59_PARTS=gadgets,whiteout,muzzle,busy,seek` picks parts.

| round                                            | events with fx                                 | full run         | seek-back rerun (final build)                                                  |
| ------------------------------------------------ | ---------------------------------------------- | ---------------- | ------------------------------------------------------------------------------ |
| Oregon R04 (`Match-2026-11-26_19-44-10-3440`)    | frag, 2 nitro, 2 hard breach, 2 stun, EMP      | all parts        | passed (1.9 min): frag, nitro, hard breach at 0.1 / 0.4 s, stun at 0.3 / 1.5 s |
| Oregon R03 (same match)                          | 2 frag, 4 stun, gas, breaching round, pellets  | passed (7.1 min) | passed (1.6 min): frag, stun                                                   |
| Clubhouse R03 (`Match-2026-11-26_20-57-31-3440`) | 10 flash pops, 3 smoke, thermite               | all parts        | gadgets + seek passed (2.1 min): smoke at 0.5 / 6 / 13 s, flash pop            |
| Clubhouse R05 (same match)                       | frag, nitro, breach, hard breach, 4 concussion | all parts        | passed (1.8 min): frag, nitro, breach, hard breach                             |
| Outback R02 (`Match-2026-11-26_20-04-49-3440`)   | 2 nitro, breaching round                       | all parts        | passed (1.4 min): nitro                                                        |

The first pass stopped on four rounds at the last step, seek-back, on light intensity: within 0.05–0.5 %, which is eye adaptation. Seek-back now compares each light's game candela (exact) and checks the drawn intensity exactly only for lights still on the estimate. That step was rerun with the final build on all five rounds.

- Every check matched exactly on the particles (count and checksum), the white-out, and the lights' candela, radius and colour.
- The drawn intensity differed by at most 0.27 % (Clubhouse R05 nitro#943: 10,034 → 10,061 at the same 40,431 cd).

Screenshots (not committed), under `%TEMP%\r6-e2e\59\real\<round>\{u52,u59}\`. I read every one quoted here:

- `2026-11-26_19-44-10-3440-R04\u59\frag-942-0.03.png`: the frag lights its room orange without blowing out the view; unit 52 shows a dim spot.
- `2026-11-26_19-44-10-3440-R04\u59\stun-1016-0.10.png`: the stun floods its room white for its 0.2 s gate.
- `2026-11-26_19-44-10-3440-R03\u59\frag-745-0.03.png`: in a closet the frag whites out the closet and lights the corridor wall outside it. `stun-684-0.10.png`: the room through the wall hole is white, and the extinguisher and gadgets on this side of the wall catch rim light (Integration needs 5).
- `2026-11-26_19-44-10-3440-R03\u59\whiteout-stun-665-p7-0.30.png`: a near-white screen (0.66), where unit 52's is grey (0.23).
- `2026-11-26_20-57-31-3440-R05\u59\breach-325-0.10.png`: in daylight the breach lights the shutter and the ground orange. `nitro-943-0.03.png`: indoors the room washes out for a frame.
- `2026-11-26_20-57-31-3440-R03\u59\muzzle-suppressed-p4-side-0.008.png` and `2026-11-26_19-44-10-3440-R03\u59\muzzle-suppressed-p7-side-0.008.png`: no flash and no light. Unit 52 drew a full flash cloud and lit the wall.
- `2026-11-26_20-57-31-3440-R03\u59\muzzle-barrel-p1-side-0.008.png` (flash hider) and `2026-11-26_20-04-49-3440-R02\u59\muzzle-barrel-p0-side-0.008.png` (heavy barrel): a small flame at the muzzle. Unit 52's flash is larger and lights the floor or the operator.
- `2026-11-26_20-57-31-3440-R03\u59\flashPop-662-0.10.png`: the flash pop is about 1.8× brighter and bluer (the entity's colour).
- `2026-11-26_20-57-31-3440-R03\u59\smoke-673-0.30.png`: the cloud stands at full size at 32 % of its fade-in. Unit 52 shows a smaller cloud still spreading. Only one of the set's 31 emitters grows. `smoke-673-6.00.png`: both are full clouds of the same shape.

**Frame-cost gates** (thresholds unchanged, `--retries=0`). The base is a `phase4-wave3` build from `git archive` in `%TEMP%\r6-e2e\59\base`, with its own `@r6/*` packages. Head and base ran interleaved on a machine with no other Electron running:

| `24-engine` stress run | aerial orbit fps / synced ms | street       | inside      | draws (aerial / street / inside) |
| ---------------------- | ---------------------------- | ------------ | ----------- | -------------------------------- |
| head 1                 | 68.7 / 11.83                 | 72.1 / 11.86 | 94.1 / 9.96 | 1216 / 1271 / 881                |
| base 1                 | 62.3 / 12.78                 | 69.9 / 12.06 | 91.0 / 9.80 | 1218 / 1273 / 881                |
| head 2                 | 64.9 / 13.09                 | 71.3 / 11.89 | 97.3 / 9.51 | 1216 / 1271 / 879                |
| base 2                 | 70.6 / 11.82                 | 71.3 / 12.30 | 91.1 / 9.69 | 1216 / 1271 / 879                |
| head (full gate run)   | 65.0 / 12.59                 | 69.5 / 12.22 | 91.3 / 9.66 | 1218 / 1273 / 881                |

- Head averages 66.2 / 71.0 / 94.2 fps; base averages 66.5 / 70.6 / 91.1. The draw and triangle counts are the same sets in both.
- The stress scene runs fx in mock mode: no library, so no candela. Unit 59's per-frame work there is a few branches, within the noise.
- `24-engine`, `27-tactical` and `46-frame-cost` passed in one run (5 passed, 2 real-data tests skipped, 1.7 min).
- The owned fx specs passed on the final build: `42`, `44`, `50`, `52` and `59` (mock, 8 passed, 5 real-data tests skipped).

## Contract changes (additive)

`packages/shared/src/contracts/fx.ts`:

- `FxEffectLight.candela?`, `.multiplier?`, `.colorRaw?`;
- new `FxScreenEffect` and `FxEffectSetCurves`; `FxLibrary.screens?` and `FxLibrary.setCurves?`;
- new `FX_MUZZLE_SLOTS`, `FxMuzzleSlotName`, `FxMuzzleSlot`, `FxMuzzleTable`, `FxMuzzleRequest` and `FxMuzzleAnswer`;
- IPC `assets:fxMuzzles` (`IpcInvokeMap` augmentation in the same file).

Nothing was removed or changed type. The library is v4. The main process treats v3 as stale and rebuilds it (in about 2 minutes on Oregon R04, during the round load). The renderer draws v3 meanwhile, keeping unit 52's estimates, and swaps v4 in when it appears.

Renderer-internal changes:

- `LightSpec.cd`, `PointLightReq.cd`, `BlindSpec.curve`, `CloudSpec.envelope` and `CloudSpec.drift`, plus `MUZZLE.meshExtent`;
- `emitMuzzleFlash`'s `scale` argument;
- the `fx.unit59` hook and the exports `setFlashSpriteProvider` / `FlashSpriteProvider`.

## Integration needs

`bun run check-owned 59 --base phase4-wave3` lists the first two (one or two lines each, outside the owned paths, as for units 53–55).

1. **`apps/desktop/src/main/assets/index.ts`** (2 lines). The fx host gets `muzzles: (env, req) => fxWorker.call('muzzles', [env, req]) as never`, and the IPC map gets `'assets:fxMuzzles': (req) => fxLib.muzzles(req)`. Without them the renderer gets no muzzle tables and keeps one flash for every weapon. Nothing else changes.
2. **`packages/forge/src/index.ts`** (1 line). The root exports `resolveMuzzles` beside the other fx functions, for the fx worker.
3. **Characters system** (unit 58's `features/characters/**`). Register the third-person flash sprites with `setFlashSpriteProvider({ thirdPerson: () => sprites, setHidden: (h) => … })` from `features/fx`. Then the object name `muzzle-flash` (`character.ts:473`) is no longer a contract. Until then fx keeps unit 52's scan by name, once a second.
4. **First-person flash per barrel** (characters system, `engine/viewmodel*`). The viewmodel keeps unit 39's procedural flash for every weapon, so a suppressed weapon still flashes in first person and the flash hider's flash keeps its full size. fx has the answer per player and shot (`WeaponMuzzle.slot`, `.scale`, `.barrel`; `fx.unit59().muzzles`). The viewmodel needs a small getter to read it.
5. **Shadowed effect lights** (`engine/lighting*`, unit 57). On the lamp scale the stun is 6–96× and the frags, nitros and breaches 13–78× unit 52's estimate. The fx point lights cast no shadows, so at the peak (the first 0.1–0.2 s) objects behind a wall within the light's radius (5 / 8 m) catch it. In Oregon R03 that is the fire extinguisher and the mounted gadgets on the near side of the stun's wall (`stun-684-0.10.png`). That needs a shadowed point light (or an occlusion term) in the light pool. The leak is short, and the light inside the room is the data's.

## Dependencies

None added. `package.json` and `bun.lock` are untouched.

## Decisions and known gaps

Decisions:

- **Effect lights use the map lamps' convention**: Φ / 4π × lum(colour as stored) × the set's multiplier, times `LAMP_GI_PER_LUX × r6GiScale`. The alternative was a separate exposure for effects. That would have been one more estimate, while the lamps' factor is unit 47's measurement and carries unit 57's adaptation.
- **Applied only with GI probes.** A map without them has no lamp scale, so the estimate stays.
- **The muzzle light follows the data, which leaves it effectively off** (0.0004–0.0089 cd, below the pool's 0.01 threshold). The data gives no other value, so nothing replaces unit 52's light.
- **The white-out curve's length.** It is the curve stretched to the status effect's fade-by-time value. For the stun that is exact: the curve ends at 2.8 s, and the value is 2.8. For the flash pop (1.6 s) the same curve is compressed, which is an interpretation.
- **The smoke envelope replaces both fades** (unit 50's staggered fade-out included). Unit 50 decoded the puffs' own colour tables, and the set's gate curve matches them. With one curve the cloud's seek purity is simpler (`emit.test.ts`).
- **Barrel slots 3–5** (compensator, muzzle brake, heavy barrel) follow the barrel items' uid order. Slots 0–2 follow from the data. A wrong pick changes only the flash's size, never whether it shows.
- **v3 drawn while v4 builds.** The renderer draws the old library with unit 52's estimates and swaps v4 in on one frame when the main process has rebuilt it. The first round after an update therefore starts with the estimates for about 2 minutes.
- **check-owned.** Two files outside the owned paths are kept (see Integration needs). Without them the muzzle data could not reach the renderer.

Known gaps (still estimates or not drawn):

- **Debris meshes.** The breach charges have 7 and 4 mesh pieces with physics bodies. They are not drawn: there is no launch data and no mesh path in fx.
- **White-out law.** The facing and line-of-sight law and the peak (1 for the stun, 0.85 for the flash pop) stay unit 42's. The six other screen curves and the status effects' own curves have no known target.
- **Flash pop particles.** Set 57476737950 still does not parse, so they stay estimated.
- **Smoke puffs.** Positions, sizes and opacity come from the cloud model, not from the 31 emitters' offsets. The set's second gate curve (0 → 13 → 16 s) is unused.
- **Gas.** No lingering cloud effect was found (only the canister puff), so the cloud stays estimated.
- **Smoke fade-out on real data.** The corpus has three smokes (Clubhouse R03), all thrown with less than 14 s of the round left, so their fade from 12 s to 14 s never shows. The other 49 rounds on the three cached maps (scanned with `rec-parser dump --decoder devices`) have no smoke grenade. The fade-out is covered by `emit.test.ts` only.
- **Size-curve time base.** Unit 50's reading (age in seconds) is kept, unproven. About 20 % of the domains end past normalised life.
- **The breaching round's and the fire's lights** keep the estimate. The EMP's `IntensityExposure` 6 is not applied.
- **Seek-back of light intensity.** A light on the lamp scale follows the eye adaptation, which is engine state that settles over frames. After a seek its drawn intensity can differ by up to about 0.5 % (Clubhouse R03: 453.5 → 455.8). Its candela, radius and colour are exact. The spec checks those, plus the particles and the white-out, exactly.
- **Light leaks through walls** at the brightest moments (Integration needs 5).
