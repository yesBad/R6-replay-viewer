# Unit 121: program re-selection and render-wrapper overheads

Branch `batch/121-render-wrapper`. Goal: cut the CPU three and the engine's render wrapper spend around the
draws themselves while a real round plays: program re-derivations, the opaque sort, the program gate's
per-item check, the clip warm-up walk, the effect-light requests, a second clear of the HDR target, and a
multisampled canvas with depth that only ever receives full-screen quads.

| Switch       | Default | What                                                                                                       |
| ------------ | ------- | ---------------------------------------------------------------------------------------------------------- |
| `keyFix`     | on      | Clip variants for clipped draws and shadow depth materials per caster kind: no program re-derivation.      |
| `renderWrap` | on      | Sort reads program ids once per render, gate pass memo, clip warm-up memo, one HDR clear.                  |
| `leanCanvas` | off     | The canvas without MSAA, depth or alpha. Read at launch only: `R6_EXPERIMENT='{"leanCanvas":true}'` (e2e). |

`engine.experiment({ reset: true })` restores `keyFix` and `renderWrap`; `engine.experiment` reports all three
(`keyFix.clip` and `keyFix.shadowKinds` count the redirected draws and the variants).

## Results

Real Chalet R04 (`Match-2026-11-25_…-R04`), 1600×900, default preset, one GPU-locked session. Spec 46
per-pass with play (`R6_46_PLAY=1`, 240 frames per view at t = 60 s, order new, old, old2, new2; "old" is
`{"renderWrap":false,"keyFix":false}`), means per frame:

| View     | Program-key derivations new / new2 | old / old2 | Minimap CPU ms new / new2 | old / old2  | Scene CPU ms new / new2 | old / old2  |
| -------- | ---------------------------------- | ---------- | ------------------------- | ----------- | ----------------------- | ----------- |
| fpv      | 1 / 1                              | 51 / 68    | 4.98 / 4.75               | 5.36 / 7.00 | 27.7 / 26.1             | 26.2 / 28.8 |
| follow3p | 0 / 1                              | 65 / 69    | 5.10 / 4.68               | 6.24 / 6.43 | 29.0 / 27.6             | 28.9 / 29.3 |
| overhead | 0 / 0                              | 0 / 0      | (no minimap)              |             | 25.0 / 27.3             | 25.0 / 28.1 |

- Derivations: steady play re-derives ~0 program keys per frame (was 51–69 in the player views, all `clip`
  from the minimap's tiles). What is left is one-off: side variants' first program (`new`), the particle
  shader material's clip flips (`ShaderMaterial|6|clip`, ~0.15 per frame) and first uses of decal and foliage
  prepass materials.
- Program switches per frame are unchanged (fpv 198 / 198 vs 198 / 209, follow3p 197 / 190 vs 198 / 200,
  overhead 171 / 173 vs 171 / 173): the derivations happened on top of the switches, not instead of them.
- Spec 104 (10 s windows at t = 60 s): three's `getParameters` (~45 MB per window, ~200 KB per frame, the
  derivations' parameter objects and key strings) is gone from the top allocators. KB per frame fpv 2,283 vs
  2,270, follow3p 2,183 vs 2,554; GC counts the same (minor 63–66, major 3).
- Spec 94 (real round): 0 programs and 0 first uses at the reveal; later programs are the same destruction
  variants (`+destrH`, `+destrHF`, `+destrS`) as on the reference run before this unit.
- Spec 86 (look, Chalet R04 int1, int2, ext1, `same` vs `after` within a launch): max difference ≤ 1, 0 pixels
  above 8, with every switch on. The lean canvas needs two launches; see below.

Timings in this session are far above the batch baseline (scene CPU 25–29 ms against 19–22 ms in a diagnostic
run earlier the same day; ~22–30 fps): other workers' builds loaded the CPU while the GPU lock was held. The
minimap's CPU drops by 0.4–2.3 ms in the player views in both A/B pairs; the scene's CPU moves less than its
run-to-run spread (±1.5 ms), so this unit claims no scene-CPU gain on real data. The spec 46 hitch runs (45 s
of play, old then new) are not comparable: in the "new" run every section, including ones this unit does not
touch (audio, cull, tactical, characters), was ~1.2× slower than in the "old" run; long frames with a program
built were 5 in each.

Node micro benchmarks: opaque sort 556–573 → 326–339 µs (1,500 items), gate
filter 65–70 → 23–31 µs (1,500 items), clip warm-up walk 2.7–2.9 → 0.43–0.44 ms (8,000 drawables).

The shadow pass's depth material keeps its programs too (mock round, spec 46 `keyNames`: re-derived ×8 for
instancing and ×5 for skinning over the profiled frames with `keyFix` off, never with it on). On real Chalet
they did not show among the top 25 reasons in either state (the minimap's clip flips outnumbered everything).

## What changed

### Every program-key derivation counted, with its reason (`engine/programKeyDiag.ts`)

`engine.profile`'s `programKeysPerFrame` used to count only the lit materials' derivations (the lighting hook's
`customProgramCacheKey`). three calls `customProgramCacheKey` once in every derivation (`getProgram` →
`getParameters`, and every `renderer.compile`), so the counter now sits there for every material:

- `THREE.Material.prototype.customProgramCacheKey` is wrapped once (three's own materials, shader materials,
  variants of them); the lighting hook's override counts through the same `guarded` wrapper; a nested call
  (an override calling the method it wrapped) counts once.
- While `engine.profile` runs, unlit materials with an override of their own (decals' prepass, section caps)
  are wrapped too (`countKeysOf`), and `renderBufferDirect` is wrapped for the run to know the draw being
  prepared. Each derivation records a reason, read from the material's renderer state before three updates it:
  `new` (first program), `version` (`material.version` bumped), `inst` / `skin` / `batch` (object kind),
  `clip` (clipping-plane count), `fog`, `out` (output colour space / tone mapping), `lights?` (by elimination:
  three keeps the lights-state version private), `compile` (a `renderer.compile` outside any draw) and `other`.
- `keyNames` (spec 46 prints it) lists the top 25 as `name|id|variant|reason ×count`.

Baselines counted with the old counter (lit only) are therefore not comparable with the new one; the A/B
numbers below use the new counter in both states.

### Clip variants (`engine/EngineClipVariants.ts`, `keyFix`)

three keys a program on the number of clipping planes and keeps one current program per material. On real
Chalet R04 in the player views, every program-key derivation of steady play had reason `clip` (spec 46
`keyNames`, a diagnostic run with the new counter): the minimap's tile renders draw the map with the floor's
clipping plane, so every map material they drew re-derived twice per tile render, once in the tile and once
back in the next main view (fpv 4–21 derivations per frame on average, in bursts of hundreds whenever a tile
re-renders; follow3p 4; overhead 0).

Every draw of the main scene made while `renderer.clippingPlanes` holds a plane now goes through a clip variant
of its material (`makeVariant`, as below). The variant only ever draws clipped and the material only unclipped,
so both keep their program; their cache keys are the material's in each state, so the programs are the ones
three already has (the map's clipped programs are compiled ahead). Clipped compiles (`compileKeys`, the gate's
clipped warm-ups) build the variants' programs through a stand-in root (`view`) whose traversal hands three a
copy of each drawable holding the variants, so a compile never switches a material to its clipped program
either. The wrapper sits below the side variants: a double-sided transparent pass gets its side variant, then
that variant's clip variant. Shadow passes, other scenes and shader materials (their uniforms live on the
material and three writes `uniformsNeedUpdate` on it) are left alone.

### Shadow depth materials per caster kind (`engine/EngineShadowVariants.ts`, `keyFix`)

three's shadow pass draws every caster without a `customDepthMaterial` with one shared `MeshDepthMaterial` (or
a clone per alpha-tested source material). Instanced placements, merged chunks and skinned characters all cast
into the sun's shadow map, so that material alternates between instanced, plain and skinned draws, and each
alternation re-derives its program. Each such draw now goes through a variant per object kind
(`makeVariant`: an `Object.create` with its own id, uuid and listeners; `side` writes through and the version
follows the original). three sets the per-caster state (side, map, alpha test, clipping) on the original right
before the draw and the variant reads it through its prototype. The variant's cache key is the original's for
that kind, so the program is the one three already has: nothing compiles, and the depth written is the same.
Only `renderBufferDirect` calls without a scene (three's shadow pass) with a depth or distance material are
redirected; plain casters keep the original.

### Opaque sort: program ids read once (`EngineSort.ts` `primeProgramIds`, `renderWrap`)

`programSort` compared programs with two `renderer.properties.get` (WeakMap) lookups per comparison, ~9,000
comparisons a frame. The engine's render-list hook now reads each opaque item's program id once, after the
program gate's filter and right before three sorts (`r6Prog` on the item, with the material it was read for).
The comparator uses it only while the item still holds that material, else it looks it up as before. Same
order. Node, 1,500 items: 556–573 → 326–339 µs per sort including building the array.

### Program gate: pass memo (`EngineProgramGate.ts` `PassMemo`, `renderWrap`)

The gate's `filter` ran `originalOf`, `kindBits`, a WeakMap and a Map lookup per render item, per render, and
allocated the array of lists each call. Now each render list keeps, per position of its three arrays, what
passed last time (object, material, render-state bits, geometry and instance-colour attribute). An item that
matches passes without the lookups: a linked program stays linked, and the kind bits only read the object's
type (fixed), its geometry's morph attributes and its instance colours, compared by identity. Anything else is
checked as before. Memo entries past the list's length are dropped every render (no kept references). Node,
1,500 items: 65–70 → 23–31 µs per filter.

### Clip warm-up: objects already seen (`EngineClipWarm.ts`, `renderWrap`)

The 500 ms walk built a key string per drawable (material ids, type, attribute names). An object with a
single material is remembered with the material, geometry and instance colours its key was built from; while
they are the same its key is already known and no string is built. Objects with material arrays build the key
as before. Same objects handed to the compile queue (unit test over adds, material swaps, instance colours and
a reset). Node, 8,000 drawables: 2.7–2.9 → 0.43–0.44 ms per walk.

### Effect-light requests without spreads (`fx/index.ts`)

`lightReq` takes the kind and id and builds one object; `cd` is set only on the lamp scale, as before. Two
spread objects per active effect per frame are gone. Always on (same values).

### One HDR clear (`post/PostPipeline.ts`, `renderWrap`)

`render` cleared the HDR target with `r.clear()` and then the scene render cleared it again (`autoClear`,
three's background pass, which also sets the depth and colour masks first). The explicit clear now runs only
when `autoClear` is off. The same buffers end up cleared to the same values.

### The lean canvas (`renderWrapFlags.ts`, `leanCanvas`)

With the post chain on (every quality preset), the canvas only receives full-screen quads: the composite (or
the upscale / edge-smoothing pass) and the minimap's corner copy (`drawToSink`), all writing alpha 1. Its 4×
MSAA colour and depth buffers were never needed: the scene's multisampling and depth live in the chain's own
targets. The renderer is now created with `antialias: false, depth: false, alpha: false`: at 1600×900 that is
about 46 MB less GPU memory for the default framebuffer and no per-frame resolve of it. `engine.memory`'s
canvas estimate follows the context's attributes.

The direct path (`post.enabled: false`, only reachable through `engine.experiment`) needs a depth buffer on the
canvas. With a lean canvas, `PostPipeline.configure` keeps a bare chain instead (no MSAA, bloom, SSAO or edge
smoothing; tone mapping in the composite). It is read when the renderer is built, so the A/B needs two
launches (`R6_EXPERIMENT='{"leanCanvas":true}'`).

Look (spec 86, Chalet R04 int1, int2, ext1, three launches): every pair of launches differs in isolated pixels
on foliage, whatever the canvas, and the pattern is the same:

| Launches compared               | Mean   | Max    | Pixels > 8 |
| ------------------------------- | ------ | ------ | ---------- |
| lean vs lean (repeat)           | ≤ 0.07 | 41–173 | 24–1,397   |
| full vs lean, first lean launch | ≤ 0.16 | 88–196 | 88–3,936   |
| full vs lean, second launch     | ≤ 0.14 | 94–196 | 59–2,970   |

Within each launch `same` vs `after` stays at max 1. Exposure is identical. The full-vs-lean pairs have about
twice the scattered pixels of the repeat pair, in the same places (foliage edges, a few per tree); no edge,
surface or colour differs. The canvas receives only full-screen quads, which MSAA leaves unchanged inside the
quad. Even so, the full-vs-lean pairs show about twice the scattered pixels of a repeat run, which fails the
rule for turning a switch on by default (no visible change against a repeat run), so it stays **off** (coordinator
decision at merge) until a look run shows full-vs-lean within the repeat run's spread.

## Tests

- `engine/programKeyDiag.test.ts`: every material is counted once per derivation, overrides and the lighting
  hook included, nested calls once; the recorded reasons (`new`, `inst`, `version`, `out`, `clip`, `compile`)
  for a sequence of draws; the renderer's own `renderBufferDirect` comes back.
- `engine/EngineShadowVariants.test.ts`: instanced and skinned casters draw through two stable variants, plain
  casters, scene draws and other materials are untouched; per-caster state and real updates read through; the
  switch; disposing the original disposes the variants.
- `engine/EngineClipVariants.test.ts`: clipped main-scene draws use one stable variant per material, values and
  version bumps read through, unclipped draws keep the material; shadow passes, other scenes, shader materials
  and the switch off are untouched; the compile stand-in carries the same variants; side then clip variant for
  a double-sided transparent pass, stable across frames; disposing the material disposes its variant.
- `engine/renderWrap.test.ts`: the primed sort gives three's order with one lookup per item and falls back
  when an item's material changed; the gate memo passes and holds exactly as without it (material, render
  state, geometry and instance-colour changes at a position); the clip warm-up hands over the same objects
  with and without the memo; the canvas attributes.

## Known gaps

- No frame-time gain is shown on real data: the session ran on a loaded machine and the scene's CPU moved less
  than its spread. The derivation count, the minimap CPU and the allocation numbers are the evidence; a quiet
  interleaved spec 46 run (`R6_46_PLAY=1`, `R6_46_EXP='{"old":{"renderWrap":false,"keyFix":false}}'`) should
  repeat the timings.
- Shader materials (the particle material) still flip between clipped and unclipped programs when the minimap
  draws them: their uniforms live on the material, so a prototype variant cannot hold them apart. ~0.15
  derivations per frame on Chalet.
- A variant's first draw derives its program once (`new`) and runs the material's `onBeforeCompile` once; the
  program itself is already cached. A material first drawn clipped and not compiled ahead still compiles once,
  as before.
- Morph-target casters keep the shared depth material (three's morph state is per object, not per kind).
- The lean canvas's A/B needs a relaunch, and launches differ by themselves on foliage (table above).
- The hitch runs (spec 46 `hitches`, old then new) were taken minutes apart under changing load and are not
  comparable.
