# Unit 151: lit material clones

Unit 93 found that a clone of a lit material was never lit. The map lighting hook (`applyLightingHook`,
`apps/desktop/src/renderer/src/features/engine/lightingShader.ts`, unit 38) marked a material it wrapped with
`userData.r6Lighting`. three's `Material.copy` copies `userData` but not the hook's own `onBeforeCompile` /
`customProgramCacheKey`. So a plain `clone()` of a hooked material carried the flag without the hook, and the hook
skipped it for good: the copy kept three's own lighting (sun, hemisphere, sky env map) without the map's GI, local
lights and effect lights, and looked flat and off against the lit world around it.

Gadget templates are hooked as soon as the equipment warm-up compiles them (unit 93, unit 46 `gadgetWarm` before
it), so every copy made after that was affected:

- **barricade break planks** (`destruction/realBarricades.ts` `planksFromModel`: boards in a plain clone of the
  model's first material);
- **third-person held gadgets** (`characters/character.ts`: the holders' `cloneForCharacter` copies, rim-patched,
  `r6-rim` without `r6lit` in their program key);
- the **viewmodel's** held gadgets (`asViewmodelMaterial(m.clone())`), the same way.

Held weapons were not affected: their GLB materials are never hooked themselves, so their copies are not flagged.

## What was built

- **Per-instance mark** (`lightingShader.ts`): a `WeakSet` of the materials the hook wrapped (a clone is a new
  object, so it is never in it). With `litClones` on, a material flagged `r6Lighting` but not in the set is hooked,
  unless its own program key already carries the hook's part (`r6lit-`): the clones that copy the hook themselves
  (`destruction/barricadeHoles.ts` `holedClone`, the map's destruction variants `destruction/shader.ts`
  `composePatch`) wrap the source's `onBeforeCompile` and key, so wrapping them again would only add a second
  `r6lit` part to the key (a new program for the same shader). That key is read once per such material, then it
  joins the set.
- **Same programs as before for everything else**: the clone's key is its source's key plus the lit part, exactly
  what the same material gets when it was never flagged. A held gadget copy now keys `r6-rim|r6lit-5|…`, the key
  every held weapon copy already had, so it shares the weapon's lit program (unit test). Planks key like the hooked
  barricade model (`<three's key>|r6lit-5|…`).
- **Planks are hooked when they are made** (`planksFromModel`, switch on), not by the lighting rig's scan a frame
  after their first draw. The scan would have hooked them too, but only after a first draw that built the unlit
  program mid-round (unit 93 found the same for the holders, which already hook at once). The equipment warm-up
  builds its planks with the same function and compiles through the engine's hook, so the program it compiles is
  the one drawn.
- **Switch**: `engine.experiment({ litClones })`, state `litClones` and `litCloneCopies` (live copies hooked
  because of it). Switching it on hooks the flagged copies in the scene at once (the rig's scan visits an object
  only once); switching it off gives those copies back the `onBeforeCompile` / key they had (each recompiles once).
  `reset` restores the default.
- **Tests**: `engine/litClones.test.ts` (the old gap with the switch off; plain clones keyed like their source;
  held gadget copies keyed like held weapon copies; `holedClone` and `composePatch` copies not hooked twice; the
  switch both ways; planks lit at creation).

## Measurements

All on the development machine, shared with other workers' e2e runs (GPU behind `gpu-lock`), 2026-12-11.
Screenshots and logs stay in `%TEMP%` (real rounds show account names).

- **Spec 86 look parity** (`R6_86_EXP` = `off`, `off2`, `on` on top of the shipped look; Chalet
  `Match-2026-11-25_20-06-26-22976` R04, Clubhouse `Match-2026-11-22_17-54-36-21624` R02, Outback
  `Match-2026-11-22_15-47-23-21624` R02; 3 interior + 1 exterior view each, 960 × 540): per pixel, the largest
  channel difference.

  | pair                     | views | mean abs (0–255) | pixels > 8 | max |
  | ------------------------ | ----- | ---------------- | ---------- | --- |
  | `off` / `off2` (repeat)  | 12    | 0–0.023          | 0 %        | 1   |
  | `off` / `on` (switch)    | 12    | 0–0.015          | 0 %        | 1   |
  | `after` / `on` (default) | 12    | 0–0.027          | 0 %        | 1   |

  The switch changes no pixel beyond the repeat noise on any view. None of these free-camera views (no viewmodel)
  shows a broken barricade's planks or a third-person player holding a gadget, so the views do not capture the
  intended change either.
- **Spec 46 real round** (Chalet R04, `R6_46_EXP` `off` then `on` after the default arm, interleaved per view):
  - `litCloneCopies`: 72–75 copies hooked because of the switch in every `on` arm, 0 with it off. The switch reaches
    real materials (warm-up and live third-person holders, viewmodel copies).
  - GPU ms p10, on (default) / off / on: fpv 13.63 / 13.66 / 13.69 (t30), 15.51 / 15.62 / 15.65 (t60),
    15.14 / 14.53 / 15.25 (t90); follow3p 15.11 / 15.59 / 15.23, 15.85 / 15.71 / 15.73, 13.30 / 13.61 / 13.17;
    overhead 15.65 / 16.11 / 16.35, 17.01 / 17.02 / 17.01, 16.92 / 16.90 / 16.94. Within the machine's noise in
    both directions (the lit and unlit programs differ only for the few held-gadget and plank draws). Draw calls
    identical per view.
  - Screenshots `+off` / `+on` of fpv and follow3p at 30 / 60 / 90 s: identical (max 0–1). The followed players
    held weapons at those times, not gadgets.
  - Hitches (play / seek / camera / follow / round flows, switch on): 14 programs built in play, 0 rebuilt, 0
    first-use stalls.
- **Spec 93 equipment prefetch** (Chalet R04, 60 round seconds of play; arms on, off, off, on with `R6_93_EXP`
  before the map loads): every arm 189 / 189 warm-up groups compiled, **12 programs built in play, 0 of them
  equipment programs**, 0 in a frame, no device drawn as a proxy with a model loaded. With the switch on, the
  warm-up compiles the lit holder and plank programs instead of the unlit ones, and play draws those.

## Default

**On** (`LIT_CLONES_DEFAULT`). The image diffs show no change beyond a repeat run on any measured view (spec 86).
No program is built in play by the change (spec 93), and frame cost is unchanged within noise (spec 46). The
intended change, held gadgets and break planks under the map's lighting like the weapons and barricades around
them, follows from the program keys (unit tests: a held gadget copy now keys exactly like a held weapon copy).
No measured frame showed one of those items, so its look was not checked in an image. `engine.experiment({
litClones: false })` restores the old behaviour, also at run time.

## Known gaps

- The flag still travels with `userData` through `clone()` and `toJSON`. Code outside the hook that reads
  `userData.r6Lighting` (the sun-bounce caster test in `engine/lightingBounce.ts`, map meshes only) reads the flag,
  not whether the hook is on the instance; no map material is a plain clone today.
- Switching `litClones` at run time recompiles the affected copies once (an experiment, not a path taken in play).
- **No image of the change itself**: spec 86's views and spec 46's follow / first-person shots happened to show no
  held gadget or broken barricade. A targeted shot (follow a player while they hold a gadget, or after a barricade
  break) against the in-game look is still to do.
