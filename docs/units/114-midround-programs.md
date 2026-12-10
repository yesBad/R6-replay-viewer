# Unit 114: programs still built mid-round

Goal: no shader program built after the loading screen reveals the round. Each program built in play costs 15–75 ms of
main-thread compile plus its translation in the GPU process, and the frame that first draws it waits for both. On
master (`d66d35b`, Chalet R04, spec 46) the `play` flow built 13 programs in 60 s, `seek` 2 and the round change 14.

## What was built, and why (spec 46 with `R6_46_KEYS=1`)

Spec 46 now lists, per hitch flow, every program the flow built and the key fields that made it new against the
closest program of the same name built before (`R6_46_KEYS=1`, `keys` in the report; unnamed programs also carry their
whole key). Real Chalet R04, master behaviour (`R6_EXPERIMENT='{"midroundWarm":false}'`, run `u114-off1`):

| Flow  | Programs                                                                             | Frame      | Why new                                                                                                            | Owner                 |
| ----- | ------------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------ | --------------------- |
| play  | 12 destruction variants (`mat281:glass+destrH`, `mat448+destrHF`, … two shapes each) | 22–39 ms   | the **next** round's variants, compiled on purpose 6 s into the round (unit 101)                                   | unit 101 / 110 (kept) |
| play  | 1 unnamed shadow depth program (`?:depth`, no map)                                   | **116 ms** | the shadow pass's depth material for a caster drawn there for the first time                                       | this unit             |
| seek  | 2 × `g417911061563_0_m0_…+holes` (the wall reinforcement, metal-style holed clone)   | **418 ms** | first Thermite cut on a reinforcement: its holed clone had never been compiled                                     | this unit             |
| round | `decal:tint` ×4, two gadget templates ×2 (lit) and one unlit ×2, `head_2` ×4         | 41–155 ms  | the next round's decals (one without a normal map), gadgets and a head: **behind** the round-change loading screen | units 110 / 111       |

The round change's programs all build before its reveal (the last one at 162.3 s, the reveal at about 166 s in
`u114-off1`), so they are not mid-round programs; its 1.8 s frame builds none (units 110 / 111). The next round's
destruction variants in `play` are compiled ahead by design (`nextRoundWarm`, unit 101) with `compileAsync`, two per
batch, and their frames stay at 22–39 ms; moving them behind the loading screen is the round-change units' call.

Three more sources of mid-round programs come from reading the code and the mock (spec 94 listed `fx-particles` as a
known late program):

- the effect **particle batch** and the **screen overlay** (`fx/render.ts`) are hidden until their first effect, and
  the overlay is a child of the scene, not of the world, so the scene sweep (unit 94) never reaches it;
- a barricade's holed clone was compiled for its parts, while the devices layer draws the **merged** copy of the model
  (unit 105, `characters/deviceMerge.ts`);
- **every** shadow-pass program: the sweep and the program gate compile the main view's and the clipped views' keys
  only.

## What changed

All behind one switch, `engine.experiment({ midroundWarm })`, on by default (`engine/warmFlags.ts`).

### Reinforcement holes (`characters/equipment.ts`, `destruction/reinforcements.ts`)

`cutReinforcementUids(round)` lists the model uids of the round's reinforcements that a hard breach cuts (the same
plan the destruction layer builds: hits by Thermite, Hibana, Ace or Maverick). The equipment prefetch (unit 93)
queues a `rholes:<uid>` group for each: an instance of the model with every mesh in a metal-style `holedClone`, as
`ReinforcementHoles.patch` draws it from the first cut. It is found again whenever more gadget models settle, since a
reinforcement is known by its manifest's category (before that, only by a uid range). A reinforcement only shot (no
visible effect) or only opened (a hatch's break) gets none.

`holedGadget(uid, style)` replaces unit 93's `holedBarricade` and compiles the **merged** device shape next to the
parts (with the switch on), for barricades too.

### Effect programs (`fx/render.ts`, `fx/index.ts`)

When a map loads, the fx system compiles stand-ins of the particle batch and the screen overlay (`programProxy`: the
mesh's own geometry and material, never drawn) with `compilePrograms(…, { clipped: 'load' })`: the main view now and
the clipped key with the scene sweep, counted by the scene gate as the `fx` warm-up.

### Shadow-pass programs (`engine/shadowWarm.ts`, `Engine.ts` `compileKeys`)

three's shadow pass draws each caster with its `customDepthMaterial` or with a shared `MeshDepthMaterial`, writing the
caster material's `side` (flipped, or its `shadowSide`), `map`, `alphaMap`, `alphaTest` and `displacementMap` onto
it before each draw (`WebGLShadowMap.getDepthMaterial`). A program is found by its cache key, so `ShadowWarm.compile`
builds the one the shadow pass will ask for:

- per caster among the objects compiled (`castShadow`, or `receiveShadow` with VSM), a stand-in `MeshDepthMaterial`
  with those inputs (placeholder textures with the same uv channel: a program depends on a map's presence and channel
  only), or the caster's custom depth material with the inputs set on it for the compile and put back after;
- drawn the way the shadow pass draws: into a render target (linear output, no tone mapping), without fog and without
  clipping planes, lit by the scene's lights; each object's material is swapped for the depth material during one
  `renderer.compile` and restored;
- one compile per distinct input set and object kind (instancing, skinning, morphs, attributes).

The engine calls it next to every main-view compile (`compileKeys`): the scene sweep, every `compilePrograms` warm-up
(equipment, gadget templates, decals, effects) and the program gate. Under the loading screen the scene gate waits for
the depth programs to link (`shadow` warm-up); in play nothing waits for them (the gate draws on the main key). The
stand-ins stay alive (one per input set, a handful per map): disposing one would release its programs. Stats:
`engine.warmups().shadow`.

On the mock round, with the switch on, the shadow pass built no depth program the warm-up had not (all six of master's
keys were among the eight compiled); the two extra are for casters that draw later (a destruction depth material on a
new shape, a plain caster without a map).

## Results

Real Chalet R04, spec 46 `play` (60 s at 1×) and `seek`, `R6_46_KEYS=1`. `off` is `{"midroundWarm":false}` (master
behaviour), `on` the default. Frame gaps in ms:

| Run    | Flow | Frames |  p50 |  p90 |   max | >50 | >100 | >250 | Programs built                       | Tick p50 / p90 / max |
| ------ | ---- | -----: | ---: | ---: | ----: | --: | ---: | ---: | ------------------------------------ | -------------------- |
| off    | play |   2100 | 18.6 | 37.4 | 218.9 | 164 |   36 |    0 | 13: 12 next-round variants + 1 depth | 21.8 / 36 / 214      |
| **on** | play |   2250 | 18.5 | 37.5 | 259.7 | 165 |   27 |    2 | **12**: the next-round variants only | 20.6 / 34 / 255      |
| off    | seek |    237 | 38.0 |  131 | 586.6 | 107 |   40 |    8 | 2: the reinforcement's holed clone   | 40.2 / 128 / 577     |
| **on** | seek |    404 | 36.0 | 73.2 | 544.9 |  75 |   22 |    5 | **0**                                | 24.2 / 70 / 516      |

The program counts are the result: with the switch on, the only programs built after the reveal in `play` are unit
101's next-round variants, and `seek` (which jumps across the first Thermite cut) builds none. The 116 ms frame of the
depth program and the 418 ms frame of the holed reinforcement are gone. The frame times are one A/B pair on a GPU shared
with other workers' runs (a drift-balanced repeat was queued behind eight other workers' runs on the GPU lock and dropped),
so the remaining `seek` spikes (544 ms) and `play` maxima are not attributed here. They build no program, so they come
from other per-frame work (unit 111 and the batch's other units).

Spec 94 (real round, switch on, run `u114-on`): after the reveal, only next-round destruction variants are built (play
4, follow3p 1, free 4, overhead 2, fpv 0, follow 0). No holed clone, effect program or depth program is among them.
Under the loading screen the warm-ups add `shadow` (127 compiles over 389 casters, 13 depth programs), `fx` (1) and
`decals` (2). Loading took 61.6 s ("smooth after" 4.8 s), within this shared machine's usual range. On the mock round,
spec 94 passes with no late program other than the first-person weapon and arms (`MOCK_LATE`), and `fx-particles` is
no longer allowed.

No texture is held: the shadow stand-ins use 1×1 placeholders, and the reinforcement and merged clones are released
with the prefetch's other groups. So no memory run (spec 83) was needed.

## Switches and defaults

| Switch                               | Default | Off                                                                                                                       |
| ------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------- |
| `midroundWarm`                       | on      | No reinforcement-hole or merged-shape groups, no fx stand-ins, no shadow-pass compile: those programs build on first draw |
| `R6_EXPERIMENT='{"midroundWarm":…}'` | —       | Sets it at launch (the reinforcement and fx warm-ups are planned when the round and map are set up)                       |

The switch changes only when programs are built: the stand-ins are never drawn, and the shadow pass reuses a program
by its key, so the image is the same. It is on by default without a spec 86 diff.

## Tests

- `engine/shadowWarm.test.ts`: the inputs three copies (map channels, alpha test, the flipped side, `shadowSide`, VSM),
  which objects cast, the compile state (target, no clipping, no fog) and everything restored after it (also when the
  compile throws), stand-ins kept per input set, placeholder textures, multi-material casters, custom depth materials
  compiled once per input set with the inputs put back, an object listed twice.
- `destruction/reinforcements.test.ts`: `cutReinforcementUids` (cut, only shot, only opened, not a reinforcement).
- `characters/equipment.test.ts`: a cut reinforcement is compiled holed, metal style (the template keeps its
  material), and nothing of the kind with the switch off.
- `fx/render.test.ts`: the particle and overlay stand-ins.
- `apps/desktop/e2e/94-scene-gate.spec.ts`: `fx-particles` is no longer an allowed late program on the mock.
- `apps/desktop/e2e/46-frame-cost.spec.ts`: `R6_46_KEYS=1`.

## Known gaps

- **The next round's destruction variants** still build during the current round (12 programs in 60 s of play on
  Chalet R04, in 22–39 ms frames): unit 101's `nextRoundWarm`, kept as designed. Planning them behind the first
  loading screen belongs to the round-change units.
- **The round change** builds the next round's decals, gadget templates and a head behind its own loading screen; one
  `decal:tint` program is new because that decal has no normal map. Not mid-round, not touched here.
- **Point-light shadows** (`MeshDistanceMaterial`) are not warmed: no light in the viewer casts one.
- **Material-local clipping planes** on a caster are not part of the shadow compile (none are used).
- **Objects that first appear in play** (a device spawned mid-round whose model or proxy shape no warm-up saw) still
  compile their main and depth programs then, through the program gate.
