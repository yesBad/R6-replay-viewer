# Unit 121: program re-selection and render-wrapper overheads

Branch `batch/121-render-wrapper`. Goal: cut the CPU three and the engine's render wrapper spend around the
draws themselves while a real round plays: program re-derivations, the opaque sort, the program gate's
per-item check, the clip warm-up walk, the effect-light requests, a second clear of the HDR target, and a
multisampled canvas with depth that only ever receives full-screen quads.

| Switch       | Default | What                                                                                                       |
| ------------ | ------- | ---------------------------------------------------------------------------------------------------------- |
| `keyFix`     | on      | Shadow depth materials per caster kind: the shadow pass no longer re-derives its depth programs.           |
| `renderWrap` | on      | Sort reads program ids once per render, gate pass memo, clip warm-up memo, one HDR clear.                  |
| `leanCanvas` | off     | The canvas without MSAA, depth or alpha. Read at launch only: `R6_EXPERIMENT='{"leanCanvas":true}'` (e2e). |

`engine.experiment({ reset: true })` restores `keyFix` and `renderWrap`; `engine.experiment` reports all three
(`keyFix.shadowKinds` counts the redirected shadow draws and the variants).

## Regression after the merge (#79), and the fix (`fix/121-regression`)

The first version of this unit also had **clip variants** (`EngineClipVariants.ts`, under `keyFix`): every draw
of the main scene with a clipping plane (the minimap's tile renders) went through an `Object.create` variant of
its material, so the map's materials stopped re-deriving their program at each tile render. After the merge
master was much slower, and the bisect of the master merges pointed at #79. Reproduced on real Chalet R04, fpv
at t = 30.04 s with play, GPU lock held, drift-balanced:

| Build (spec 46 per-pass, fpv t30.04)                           | fps   | Scene CPU ms / frame |
| -------------------------------------------------------------- | ----- | -------------------- |
| 271697c (before #79), two launches                             | 46    | 14.6, 14.6           |
| a7facee (master with #79), six launches                        | 29–33 | 21.3–23.5            |
| a7facee, `{"renderWrap":false,"keyFix":false}` in-launch       | 32–34 | 21.1–21.7            |
| a7facee with #79's source reverted                             | 47–50 | 13.2, 14.2           |
| a7facee without key diagnostics (`startKeyDiag`, counter)      | 32–35 | 20.4, 21.1           |
| a7facee with the gate, sort, clip warm-up, HDR clear as before | 31–34 | 20.6, 22.3           |
| a7facee without clip and shadow variants                       | 47–51 | 12.9, 14.3           |
| a7facee without clip variants (shadow variants kept)           | 51–52 | 12.4, 12.8           |
| a7facee without shadow variants (clip variants kept)           | 27–31 | 22.2, 24.5           |

So the clip variants alone, and the cost stayed when they were switched off at runtime. A V8 CPU profile without
`engine.profile`'s instrumentation (`R6_46_CPUPROF=1`, 4 s of the same replay time) put the extra time in three's
per-draw path, spread over every function: `projectObject` 123 → 280 ms self, `refreshUniformsCommon` 220 → 336,
`setProgram` 210 → 316, `setMaterial` 57 → 149, `renderObject` 23 → 82 (over ~4.5 s, with fewer frames on master).
The cause is V8's object shapes: every object that becomes a prototype gets a hidden class of its own, and the
clip variants made ~2,100 of the map's materials prototypes (`keyFix.clip.variants` 2,084). three's per-draw reads
of material properties then see thousands of shapes and go megamorphic, for every draw of every view, and an
object that was a prototype stays one. The profile's instrumentation was not the cause (the CPU profile shows the
same, and a build without it stayed slow). The larger `visibleInstances` and draw counts in the slow runs were an
effect, not a cause: a slower build covers more replay time in its 240 frames, and the player walks into a view
with more of the map in it (a per-frame trace of the culler gives the same sequence on both builds).

The fix removes the clip variants (wrapper, clipped-compile stand-in, stats). The clipped compiles build the
materials' own clipped programs again, and the minimap's tile renders re-derive programs as before this unit.
The shadow-kind variants stay (one shared depth material, ~20 variants). `makeVariant` (`EngineVariants.ts`) now
documents the limit.

## Results

With the fix (on master ce9d296), real Chalet R04, 1600×900, default preset, GPU lock held, nothing else
running. Spec 46 per-pass with play (`R6_46_PLAY=1`, 240 frames per view, `R6_46_BENCH=0`), launches in the order
base, fix, master, master, fix, base, then fix, base, base, fix for overhead and fpv at t = 60 s. Base is 271697c
(master before #79), master is ce9d296 (with #79). Scene CPU in ms per frame, one value per launch:

| View         | 271697c                | fix                    | master ce9d296 |
| ------------ | ---------------------- | ---------------------- | -------------- |
| fpv t30      | 13.0, 14.8             | 13.6, 13.9             | 22.9, 22.0     |
| follow3p t30 | 15.3, 16.5             | 15.8, 12.8             | 23.2, 22.8     |
| overhead t30 | 12.6, 13.6             | 13.4, 11.2             | 19.2, 17.9     |
| fpv t60      | 16.4, 18.6, 18.3, 17.3 | 18.8, 16.2, 19.0, 17.6 | 26.3, 27.4     |
| follow3p t60 | 16.0, 17.7             | 17.6, 15.0             | 26.3, 26.2     |
| overhead t60 | 14.5, 15.4, 12.7, 14.1 | 14.2, 20.1, 12.7, 14.6 | 21.6, 19.4     |

- fps (the window's average): fpv t30 50.1 / 45.2 base, 49.1 / 47.7 fix, 29.9 / 31.2 master; overhead t30 55 /
  54 base, 54 / 55 fix, 41 / 44 master.
- Draws and triangles (the profile's last frame) are back at base: fpv t30 837 / 718 draws, 4.13 / 3.80 M
  triangles base; 749 / 732 and 3.93 / 3.92 M fix; 1,178 / 1,304 and 4.81 / 4.95 M master. The overhead draws
  the same 889 / 5.99 M in all three.
- The fix's one high value (overhead t60, 20.1 ms) did not repeat: in the same launch the in-launch "old"
  variant measured 13.0, and two more launches gave 12.7 and 14.6.
- What remains of this unit does not show on real data. In-launch "old" (`{"renderWrap":false,"keyFix":false}`)
  against the fix: fpv t30 16.4 / 13.5 vs 13.6 / 13.9, follow3p t60 17.9 / 18.1 vs 17.6 / 15.0, overhead t30
  14.9 / 11.2 vs 13.4 / 11.2. That is within run-to-run spread (±2 ms). Node micro benchmarks: opaque sort
  556–573 → 326–339 µs (1,500 items), gate filter 65–70 → 23–31 µs (1,500 items), clip warm-up walk 2.7–2.9 →
  0.43–0.44 ms (8,000 drawables).
- Program-key derivations per frame are back to before this unit: fpv / follow3p 13 at t30 and 27–31 at t60
  (the minimap's clip flips), overhead 0. The new counter counts every material.
- The shadow pass's depth material keeps its programs (mock round, spec 46 `keyNames`: re-derived ×8 for
  instancing and ×5 for skinning over the profiled frames with `keyFix` off, never with it on).
- The numbers measured for #79 (derivations 0–1 per frame, spec 104's `getParameters` allocations gone, scene
  CPU 25–29 ms) were the regressed build: the derivations it saved cost much less than the megamorphic
  per-draw reads it caused. The 25–29 ms was put down to machine load at the time. It was the regression.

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

### The minimap's clip flips (found, not fixed)

three keys a program on the number of clipping planes and keeps one current program per material. On real
Chalet R04 in the player views, every program-key derivation of steady play has reason `clip` (spec 46
`keyNames`): the minimap's tile renders draw the map with the floor's clipping plane, so every map material
they draw re-derives twice per tile render, once in the tile and once back in the next main view (fpv 4–21
derivations per frame on average, in bursts of hundreds whenever a tile re-renders; follow3p 4; overhead 0).
The clip variants that removed them were taken out again (see the regression above): a fix must not make the
map's materials prototypes, e.g. tiles drawn without a clipping plane (the live minimap already cuts with its
near plane), or clipped copies made with `clone()` and kept in step.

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
- `engine/renderWrap.test.ts`: the primed sort gives three's order with one lookup per item and falls back
  when an item's material changed; the gate memo passes and holds exactly as without it (material, render
  state, geometry and instance-colour changes at a position); the clip warm-up hands over the same objects
  with and without the memo; the canvas attributes.

## Known gaps

- No frame-time gain from `renderWrap` or `keyFix` shows on real data (in-launch A/B within ±2 ms); only the
  Node micro benchmarks and the mock round's shadow derivations show their effect.
- The minimap's clip flips still re-derive the map's programs (13–31 derivations per frame in the player views,
  in bursts at tile renders). A fix must not make the map's materials prototypes (see the regression above).
- A shadow-kind variant's first draw derives its program once (`new`) and runs the depth material's
  `onBeforeCompile` once; the program itself is already cached.
- Morph-target casters keep the shared depth material (three's morph state is per object, not per kind).
- The lean canvas's A/B needs a relaunch, and launches differ by themselves on foliage (table above).
