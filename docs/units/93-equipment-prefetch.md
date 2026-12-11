# Unit 93: round equipment prefetched during load

Before this unit, a round's gadgets, held items, shields and weapon attachments loaded on demand once the round was
on screen. A deployed device showed its proxy shape until its model arrived, a held gadget appeared a moment late, and
the programs of all of them were built in play: [unit 46](46-frame-cost.md) ("Not done") measured 0.06–0.25 s frames
from gadget and held-item programs in the first minute of real rounds. Now the loading screen has an **Equipment**
stage: it loads everything the round will draw in the operators' hands and on the map, compiles its programs the way
they are drawn, and only then lets the round start.

## What the round needs (`features/equipment/set.ts`, pure)

`roundEquipment(round)` derives the set from the round data alone:

- **Devices and barricades**: every device's `assetUid` (deployables, throwables, drones, reinforcements …) and the
  barricades of the misc stream (the same filter the devices system draws). Uids `0` and non-numeric ones are dropped.
- **Weapon attachments**: the players' loadouts (unit 55's `roundWeaponLoadouts` / `loadoutUids`, with skins), the
  set the optics library loads.
- **Muzzles**: the weapon and barrel uids unit 59's muzzle lookup asks for.
- **Players**: per player, the hero, the gadget ids of loadout slots 4 and 5, whether they carry a drone (slot 1) and
  whether they melee in the round.

`heldItemUids(items, players, flags)` turns a hero's first-person item list (`fpanim.json`, unit 58) into the held
models that will be drawn: gadget-slot items that match the player's gadget ids, the drone (when the drone has a
throw clip) and the drone phone, the knife when the round has melee, and the shield (held model, else the model).

## What it loads and compiles (`features/characters/equipment.ts`)

`EquipmentPrefetch` runs inside the characters system (one `setRound` call and one `step()` per frame):

1. **At once**: one `assets:ensureGadgets` for every device and barricade model, then the GLB of each one that has
   a manifest (a uid without one is settled as "without a model" at once, never asked for again). The optics library
   (unit 55) loads the attachments and the fx system (unit 59) the muzzles, as before; the prefetch counts them.
2. **Once the operators are in** and the animation library is known: each loaded hero's `fpanim.json` names the held
   items, and their models load the same way. Mock rounds and builds without first-person data skip this step.
3. **Once the map and its lighting are in** (the lit programs are keyed on the map's GI configuration, so compiling
   earlier would build programs nobody uses): every loaded model is compiled the way it is drawn, through the engine's
   `compilePrograms`, three groups at a time:
   - device and barricade templates (their instances share the template's materials) and the team light of the
     devices (`accentProbe`);
   - each barricade model once more as it draws after its first hit: an instance lit like the devices layer's,
     every mesh in a holed clone of its material (`destruction/barricadeHoles.ts` `holedClone`, which adds the
     holes patch to the program key). Without it the holed program was built in the frame of the first hit (real
     Chalet R04, warm-up off: at 59 s);
   - and once more as the loose planks it drops when it breaks, made by the destruction layer's own
     `planksFromModel` (`destruction/realBarricades.ts`) from a lit instance, so the warm-up builds whatever program
     the planks draw with (see the clone gap below). Without it real Villa R04 built it in the frame of the first
     break (52 s, a 187 ms frame);
   - every weapon (with its real attachments), held item and shield in a **third-person holder** (`WeaponHolder`
     with the character's rim material adapter) and in the **viewmodel's** (`asViewmodelMaterial`; the shield's
     window glass keeps its own material). These are different programs from the device templates: held items are
     rigid copies of the skinned gadget meshes, and each adapter adds its own defines.
   - World items (devices, barricades, third-person holders) compile their clipped variants too (overhead view,
     minimap: `clipped: 'now'`). Deferred like the map's (`'later'`, the program gate's background queue), they
     waited behind the map's own clipped variants: real Chalet R04 still built 8 of them in the first minute.
     `equipmentClip: false` defers them again. The viewmodel has none (`'never'`).
   - The devices system's own template warm-up (unit 46 `gadgetWarm`, which ran as each model arrived, often before
     the lighting and so under the wrong program key) is skipped while this one is on.
   - The characters' third-person holders (`characters/character.ts`) now hook the lighting on each material clone
     as they make it. Before, the lighting rig's scan hooked it a frame later, so an item's first draw built an
     unlit program that was never used again (real Chalet R04: a thrown gadget, unlit at 29 s, lit at 33 s), and
     the warmed lit program was not the one drawn first. The viewmodel already hooks before its draw (unit 46).
4. **The fx and decal libraries** that the fx and decal systems fetch once the map is in must have settled (loaded,
   off in mock mode, or missing after two fetches), and the **muzzle lookup** must have answered.
   - The lookup (`assets:fxMuzzles`, run in the fx worker) followed each weapon's appearance → visual set → entity
     chain through a 64 MB forge cache. The chains share ~150–250 MB of decompressed containers, so every weapon
     read them again: real Chalet R04's 18 weapons took **130 s** (5–12 s each), longer than the whole load, and
     the stage waited for it until the 15 s stall cap in every real run. The worker now opens the forge with a
     256 MB cache for the lookup (the forge is closed after it, so the memory is held for the lookup only): 18
     weapons in **1.9 s** (128 MB: 28 s; 512 MB: 1.1 s), with 76 attachment uids as barrel candidates 2.1 s.

Compiled groups stay alive while a round uses them (their holders keep the programs, independent of unit 46's
program keep-alive). A round switch on the same map reuses the groups the new round needs, compiles only what is new
(on the mock same-map switch the Equipment stage went from 0.85 s to 0 s), and releases the groups only earlier
rounds used once the new round's warm-up is through, so the weapons of operators who left the match can be freed.
When the map changes under a round (another map, or the same one reloaded with other lighting), every group is
dropped and compiled again for the new map, in the background if the stage has ended. After the stage ends, the
prefetch looks for late models once a second and costs nothing per frame otherwise.

### Never blocking

- The stage never ends before the map is in (the map stage holds the screen meanwhile; the models load in
  parallel). The warm-up waits for the lighting too, but not longer than `stallMs` after the map. From the map on,
  the stage ends after **60 s** at most (`warmMs`), or as soon as nothing has progressed for **15 s** (`stallMs`: no
  model, library or shader group settled, and no `gadgets` / `attachments` extraction job reported progress; while
  the operators load and their held items are being looked up, the stall clock does not run). A slow machine that
  keeps compiling keeps the screen up; a hung load or compile does not. A map that never arrives ends the stage after
  10 min (`mapMs`; the map stage itself ends on the ghost map long before). The caps live in `engine/warmFlags.ts`
  (`equipmentCaps`); `engine.experiment({ equipmentCaps: { warmMs, stallMs, mapMs } })` sets them (spec 93 relaxes
  them on a loaded machine).
- After the stage ends, whatever is left keeps loading, and compiles one group every 150 ms in play.
- A capped stage ends with the note "Continuing, N still loading" and a console warning.
- A model without a build counts as settled ("12 items, 2 without a model"): its proxy stays, as before.
- A failed `gadgets` or `attachments` extraction job **of this round's own models** (the prefetch matches the job's
  uid list against its devices, held items and attachments; another lookup's failure does not count) ends the stage
  as **failed**: the loading screen holds with the map-failure panel, titled **Equipment unavailable**, with the
  reason, **Watch with stand-ins** and Back, and continues by itself after 10 s. Afterwards a toast with the same
  title repeats the reason (not the ghost-map toast: the map is there).

## Loading screen (`features/loading/stages.ts`, `equipment/progress.ts`)

- The stage sits between **Operators** and **Renderer**; the renderer's smooth-frames gate waits for it.
- Progress is determinate: items settled / total fill 60 % of the stage's bar, shader groups compiled / planned the
  rest (planned once the map is in; the bar never moves back, and stays below 99 % until complete). Details:
  "Gadget models 3 / 12", "Weapon attachments 10 / 14", "Muzzle effects", "Held items 2 / 6", "Effects library",
  "Decal library", "Compiling equipment shaders 18 / 40", and "Extracting gadget models 3 / 9" or "Weapon
  attachments queued" while a job runs.
- Weight 4, or 15 while gadget or attachment models are extracted.
- The prefetch publishes one signal per round (`publishEquipment`); the fx and decal library loaders and the muzzle
  lookup report into the same module, since they belong to other systems.

## Warm-up registry for the scene gate (`features/engine/warmups.ts`)

A minimal registry: `registerWarmup(id, { pending })`, `pendingWarmups()` and `whenWarm(timeoutMs)`. The prefetch
registers as `equipment` (pending is at least 1 until the stage is complete). Unit 94 (scene gate) is expected to
take this over or fold it into its own registry; `vmWarm` and `decalWarm` can register the same way.

## Switch and hooks

- `engine.experiment({ equipmentCaps: { … } })`: the caps above; `{ reset: true }` restores them.
- `engine.experiment({ equipmentClip: false })`: the world items' clipped variants compile later in the background
  (as the map's) instead of during the load. Default **on** (no pixel changes; the load compiles more).
- `engine.experiment({ equipmentWarm: false })`: the models still load before the reveal, but nothing is compiled
  ahead, and the third-person holders leave their clones to the lighting scan (as before this unit). Default
  **on**: compiling ahead changes no pixel, only when programs are built; hooking the holders' clones at once
  changes only an item's first frame (lit instead of unlit for one frame), which is the scan's own look.
- `__r6test.call('characters.equipment')`: the signal plus every model's state, the attachments, muzzles and
  libraries, the warm-up (`queued`, `inflight`, `compiled`, `failed`, `keys`, live `groups`, compile `timing`), the
  material names planned or compiled for this map, `pending` and the time to complete (`ms`).

## Measurements

Spec 93 on real rounds (`R6_REAL=1`, warm asset cache, 1600×900), one A/B run each, back to back, with the
shipped caps. **Default**: this unit as shipped. **Off**: `equipmentWarm: false` (nothing is compiled ahead, as
before this unit; the models are still prefetched and the muzzle fix applies, so the off arm has no proxies). The play
runs until the round clock has advanced 60 s after the reveal. Equipment programs are programs whose material is
one the warm-up compiles (the off runs classify by the default run's names, `R6_93_NAMES_FROM`).

| Round      | Run     | Ready  | Map    | Equipment stage after the map | Groups compiled at the reveal                        | Equipment programs built in the first 60 s of play |
| ---------- | ------- | ------ | ------ | ----------------------------- | ---------------------------------------------------- | -------------------------------------------------- |
| Chalet R04 | default | 52.4 s | 26.7 s | 24.2 s                        | 187 / 187 (over 19.8 s; mean 0.27 s, slowest 4.6 s)  | **0**                                              |
| Chalet R04 | off     | 40.1 s | 24.8 s | 7.7 s                         | –                                                    | 22, in 18 frames (20–206 ms), from 3 s to 58 s     |
| Villa R04  | default | 73.8 s | 30.0 s | 42.1 s                        | 199 / 199 (over 38.8 s; mean 0.51 s, slowest 12.9 s) | **0**                                              |
| Villa R04  | off     | 57.8 s | 36.4 s | 12.8 s                        | –                                                    | 17, in 16 frames (31–184 ms), from 1 s to 52 s     |

- **No proxies, nothing missing**: devices drawn as their proxy although their model was loaded: **0** in every
  run, at the reveal and after 60 s; every model, attachment, held item, library and the muzzle lookup had settled
  at the reveal (Equipment stage "179 items" / "191 items", nothing left pending).
- **Load cost**: the warm-up adds 10–22 s after the map (Chalet 25.7 s against 15.3 s from the map to the reveal,
  Villa 43.8 s against 21.4 s). Part of it comes back in the Renderer stage: with the warm-up off, the
  smooth-frames gate held the screen 6.6 / 7.5 s while those programs were built; with it on, 0.5 / 0.6 s.
- **What the off runs built in frames**: gadget templates on first deploy or throw (15 per round), weapons and
  attachments as they were first drawn (Chalet: 3 weapons, 4 sight lenses; Villa: 2 attachments), and the barricade
  planks at the first break.
- **The muzzle fix** (step 4) shortened the stage for both arms: before it, every real run waited for the lookup
  until the 15 s stall cap (Equipment stage after the map: Chalet 45.7 s default / 22.8 s off, Villa 51.7 s / 30.5 s,
  the same machine an hour earlier).
- **How the in-play builds were found** (`R6_93_KEYS=1`, see e2e): earlier versions of the warm-up still let a few
  programs through, which the key diffs traced to the clipped variants queued behind the map's (8 on Chalet), the
  unlit first draw of the third-person holders, the holed barricade and the break planks (1 on Villa, 187 ms);
  each is now part of step 3.
- The other programs built in play belong to the map (destruction, decal and glass variants still compiling after
  the reveal) and to the characters (body and head): Chalet 18 / 41, Villa 43 / 34 (default / off), not this unit's.
- Mock round (spec 93): ready in 6.0 s (map 1.9 s; 60.7 s and 42 s on the saturated machine), the Equipment stage
  done 2.5 s after the map with its one group (the team light, 1.7 s); the same-map switch's Equipment stage takes
  0 s (0.85 s before groups were reused).

## e2e

- `apps/desktop/e2e/93-equipment-prefetch.spec.ts`
  - Mock: the Equipment stage is done before the reveal, the warm-up is complete with nothing pending and nothing
    failed; a round switch with `equipmentWarm: false` still loads and plans no warm-up. No console errors.
  - Real (`R6_REAL=1`, `R6_SHOTS_ROUND`): plays until the round clock has advanced `R6_93_PLAY_S` (60) round seconds
    after the reveal (at most `R6_93_PLAY_WALL_MS`, 15 min: a slow machine's long frames advance the round less than
    the wall clock, so a wall-clock minute can stop short of the events an A/B compares), and reports the programs
    built in play with the round time of each, which of them are equipment materials (in a frame, or between
    frames by the background compile), the devices drawn as proxies although their model is loaded, and the load
    time. `R6_93_EXP` for A/B, `R6_93_NAMES_FROM` to classify an A/B run by a warm run's material names,
    `R6_93_WAIT_MS` for the reveal (15 min). A progress line every 30 s while loading. Output `%TEMP%\r6-e2e\93\`.
  - `R6_93_KEYS=1` explains each equipment program built in play: the closest program key that existed at the reveal
    and the fields that differ (three's key: clipping planes, `mask1` / `mask2` bits such as skinning, alpha test,
    double side, shadow map), and the scene paths of the meshes drawing that material
    (`__r6test.call('characters.equipmentUsers', names)`: up to 40 scene users plus the templates). This is how the
    clipped variants, the unlit holder clones, the holed barricade and the break planks below were found.
- Unit tests: `equipment/set.test.ts` (the set), `characters/equipment.test.ts` (completion, caps, same-map reuse and
  release, map change, failure scoping, the lighting fallback, the switch, the holed barricade and planks groups,
  the clip modes, compile timings), `equipment/progress.test.ts`, `engine/warmups.test.ts`, the Equipment cases in
  `loading/stages.test.ts` and `loading/session.test.ts`.

## Known gaps

- **One machine, shared, one run per arm.** The measurements come from the development machine while other units'
  e2e runs came and went (load times swing by run: the Villa map took 30–44 s across the last three default runs).
  The earlier runs on a saturated machine (CPU at 100 %, ~76 Electron processes) took 100–494 s for the Chalet map
  and reached the 60 s cap with 48 / 177 groups compiled. A low-end machine was not measured: there the cap is
  reached first and the rest compiles in play, between frames (one group every 150 ms).
- **The warm-up compiles everything the round can draw**, not just the first minute: every player's weapons in
  both holders, every held item and every device (Chalet R04: 187 groups, Villa R04: 199), which costs 10–22 s of
  load after the map on this machine. Most groups reuse programs another group built. It competes with the map's
  own clipped variants, which the program gate starts compiling 15 s after the map. Ordering the queue by what is
  drawn first (followed player, first devices) and revealing once that part is through is not done. [Unit
145](145-load-robustness.md) orders it (weapons and device templates, then held items, then planks); the reveal
  rule is unchanged.
- **Overlap with unit 46's viewmodel warm-up** (`vmWarm`): both compile the players' weapons for the viewmodel.
  The second compile of a program is a cache hit (no GPU work), but both keep their own material clones for the
  round. Folding `vmWarm` into the prefetch is left for later.
- **A clone of a lit material is never lit** (engine, found here; fixed by [unit 151](151-lit-clones.md),
  `engine.experiment({ litClones })`, which tells hooked materials apart per instance): the lighting hook marks a material
  with `userData.r6Lighting`, and three's `Material.copy` copies `userData` but not the hook's `onBeforeCompile` /
  `customProgramCacheKey`. A plain `clone()` of a hooked material therefore looks hooked, and
  `applyLightingHook` skips it for good. Gadget templates are hooked as soon as they are compiled (this unit and
  unit 46's `gadgetWarm` before it), so later clones stay on three's own lighting: the third-person holders'
  copies of a held gadget (`r6-rim` without `r6lit` in their program key) and the barricade's break planks
  (`destruction/realBarricades.ts`, a plain `material.clone()`). The warm-up makes both the same way, so it
  compiles the unlit programs they draw with and nothing is built in play, but they still do not match the lit
  world around them. `holedClone` and the map's destruction variants copy the hook themselves. A fix in
  `applyLightingHook` (treat a flagged material whose key lacks `r6lit` as unhooked) changes how those items look,
  so it needs its own switch and a look check (spec 86).
- **Reinforcement holes** (metal style, `destruction/reinforcements.ts`) are map-side and not part of the set.
- **The muzzle answer is not cached on disk**: main keeps it per uid for the session, so the first round of each
  session runs the lookup (about 2 s for a full round, see step 4). Before the 256 MB cache it was the item that held
  every real run's stage to the stall cap.
- **Scene gate**: `engine/warmups.ts` is registered but nothing awaits it yet (unit 94).
