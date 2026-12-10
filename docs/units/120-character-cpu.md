# Unit 120: character CPU and GC

Posing ten players cost 2.45 ms of CPU per played frame on Chalet R04 (the `chars` section, max 4.8 ms). The posing
path also allocated about 450 KB per frame (unit 104's table), and three's skinning did the same bone work up to nine
times per character. This unit removes that repeated work and garbage. The image stays the same: every change gives
the same numbers to the bit, and the tests compare them.

## What changed

### One skeleton per binding (`charSkinShare`, on; `characters/character.ts`)

three's glTF loader gives every primitive of a node its own `Skeleton`. A body node with 9 materials therefore
became 9 skinned meshes, each with its own copy of the node's ~93 bones: about 8,800 bones for the 10 characters of
real Chalet R04. A script over the 47 operators in the asset cache counts the bones per character:

| Part     | glTF skinned nodes | Primitives | Bones, a skeleton per primitive (mean) | Bones, a skeleton per node (mean) |
| -------- | -----------------: | ---------: | -------------------------------------: | --------------------------------: |
| body.glb |                1–2 |        7–9 |                                    733 |                                97 |
| head.glb |                  3 |        5–8 |                                    167 |                                67 |

Every pose write multiplied each copy's bones (`delta · bindWorld`). Each render then multiplied them again by their
inverse binds (`RigFrameSkeleton.update`) and uploaded one bone texture per copy. The merged outline
(`MergedRigSkeleton`, unit 46) copied and uploaded all the copies once more.

`SkinnedRig.addPart` now compares each new skin entry with the earlier ones. When the drivers, the curled bind worlds,
the inverse binds and the joints (hash, parent, bind) are equal to the bit, the new entry's meshes (and its LOD meshes)
use the earlier entry's bones and skeleton (`SkinEntry.shareOf`). The pose writes (`apply`, `applyJoints`) skip the
sharing entries. The merged outline holds each shared skeleton once: the outline geometry's bone offsets point the
sharing entries at their skeleton. Equal inputs give equal matrices, so every mesh draws with the same skin
matrices as before, and the unit tests compare them to the bit.

The rigs read the switch when they are built. Changing it through `engine.experiment` rebuilds the 3P characters'
views (`characters/index.ts`). The viewmodel and its warm-up rigs take it when they are next created.

**Bench** (`skinShare.test.ts`, `R6_120_BENCH=1`; one body node of 9 primitives × 93 joints with merged outlines,
the bone writes, the skin matrices and the outline copy per pose, median of 9 interleaved rounds, Node on the test
VM): 82 µs per pose without sharing, 11 µs with it.

### Only the bones the 3P aim and melee layers read (`characters/anim.ts`, `tpAim.ts`)

The 3P aim layer (unit 64) samples one to three aim clips per player and frame, and the melee layer one clip, with
`sampleClipWorld`. That ran forward kinematics over the whole skeleton, fingers, face and gear included, into a new
pose. The layers only read the 23 canonical bones and the socket on Spine2. `sampleClipWorld` now takes the bones to
sample (`canonChain`: the canonical bones and their ancestors, parents first, the same set the locomotion blend
already used) and a reused pose per skeleton (`worldScratch`). A canonical bone's pose depends only on its
ancestors, so the result is the same to the bit (`anim.test.ts` compares).

**Bench** (`anim.test.ts`, `R6_120_BENCH=1`; a 120-bone skeleton with a track on every bone, 23 bones in the chain):
19.7 µs per aim sample over the whole skeleton, 4.6 µs over the chain.

### Allocations on the posing path

All bit-identical; unit 104's table had them at about 450 KB per frame:

| Where                                        | Was                                                                      | Now                                                |
| -------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------- |
| `locate` (every sampled track)               | a returned `[i, j, u]` tuple, destructured (an iterator per element)     | module scalars read right after the call           |
| `sampleRotInto`, `sampleBlend`, `locoSocket` | `Math.hypot` (V8's builtin allocates an array of its arguments per call) | `hypot4`: the same algorithm in the same order     |
| `sampleClipWorld`, `sampleBlend`             | `subarray` views per bone, new scratch arrays, a `samples.map` per call  | index copies, module or per-skeleton scratch       |
| `clipCanonDeltas`                            | a conjugate array and a product array per bone, spreads                  | module scratch, index copies (the deltas stay new) |
| `deltaBlend`, `deltaMatrix`                  | spreads and destructuring                                                | index copies                                       |
| `drive.ts`                                   | `Math.hypot`, foot spreads, an options object per sample                 | `hypot2`, index copies, a module constant          |
| 3P aim ADS offset, melee and socket helpers  | four `Float64Array`s per ADS frame, one per helper call                  | module scratch                                     |
| `tpAimRecord` (per aimed player)             | a new `last` entry and key string per frame                              | the entry updated in place, cached keys            |
| 3P aim upper-body layers (`layUpper`)        | four arrays and a delta object per upper-body bone and layer             | module scratch; only the blended delta is new      |
| `sampleCurve` (melee fade curve)             | a `find` closure over the tracks per call                                | the track index cached per clip                    |

`hypot2` / `hypot3` / `hypot4` (`characters/math3.ts`) follow V8's `Math.hypot` (src/builtins/math.tq): normalise
by the largest magnitude, Kahan-sum the squares in argument order, return √sum · max, with ±∞ before NaN. The test
compares them with `Math.hypot` to the bit over 200,000 random argument sets (unit range and 40 decades) and every
combination of 0, −0, ±1, NaN, ±∞, a subnormal and 1e308. It also checks that a plain `Math.sqrt(x² + …)` differs,
so the test can fail. A plain square root would be faster, but it is not bit-identical, so it is not used.

### Per-frame bookkeeping (`characters/index.ts`, `effects.ts`)

- **Name tags.** `NameTag.set` built a `name|operator|color|state` key string per player and frame to decide
  whether to redraw. It now compares the four fields with what the texture shows. The update fills one input object
  instead of a literal per player, and a hidden tag is placed at a shared constant instead of a new `[0, 0, 0]`.
- **Team colours.** `teamColors.join()` ran twice per frame; the join now runs only when an entry changed.
- **Drive options.** `drivePlayer`'s options object is one scratch object.

### Bones in three's traversal

The task named the ~8,800 bones that `updateMatrixWorld` and `projectObject` walked per render (the comment in
`engine/matrixUpdates.ts`). They had already left the scene graph: the rigs write the bone matrices in the rig frame
and never add the bones to a group (`characters/rigSkin.ts`, rig-frame skinning). What was left of that cost was the
per-primitive skeleton copies above. The comment in `matrixUpdates.ts` now says so.

### Merging static parts per material: not done

Each skinned primitive of a body or head has its own material (7–9 primitives, 7–9 materials per body in the 8
operators checked), so merging the parts that share a material would save almost no draws. The draws per character
come from those primitives, the LODs and the held items.

## Measurements

Chalet R04 (`Match-2026-11-25_20-06-26-22976` R04), shared Quadro P2200, Windows VM at 2.2 GHz.

**Real-data timing pending coordinator run.** The GPU lock stayed with other units for two hours, so only the
baseline (master `d66d35b`) was measured. The figures in the sections above are unit benches. Still to run:

| Run (master vs this branch)                                                                                              | What to compare                                     |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| spec 104, `R6_104_WINDOWS=30,60 R6_104_VIEWS=fpv,follow3p`                                                               | KB per frame by function, minor and major GCs a min |
| spec 46 `real round: per-pass`, `R6_46_PLAY=1 R6_46_TIMES=60`, `R6_46_EXP={"noshare":{"charSkinShare":false},"same":{}}` | `chars` and `scene` CPU, CPU p50, draws             |
| spec 46 `real round: hitches`, `R6_46_FLOWS=play R6_46_PLAY_S=60`                                                        | gap p90, max, `>50` count                           |

Baseline per-pass on master (played, 240 frames per view):

| View      | Frame p50 / p90 (ms) | CPU p50 (ms) | `chars` CPU mean / p50 / max (ms) | `scene` CPU mean / p50 (ms) | Draws |
| --------- | -------------------: | -----------: | --------------------------------: | --------------------------: | ----: |
| fpv       |          36.2 / 54.5 |         29.8 |                 2.58 / 2.4 / 14.8 |                 21.8 / 21.0 |   929 |
| follow 3P |          36.1 / 54.0 |         28.0 |                  2.66 / 2.5 / 8.1 |                 20.2 / 18.9 |  1255 |
| overhead  |          18.7 / 37.0 |         24.5 |                  3.23 / 3.2 / 6.1 |                 18.9 / 18.2 |   905 |

Baseline hitches on master (play flow, 60 s): frame gap p50 18.6, p90 56, p99 163.2, max 341.4 ms; 241 gaps over 50
ms. A 5 s unit-test run overlapped this measurement, so treat it as a slightly pessimistic baseline.

## Same look

- `charSkinShare` gives every mesh the same skin matrices to the bit (unit tests, including the hidden-bone collapse,
  explicit joints and the merged outline's per-vertex matrices).
- The canonical-chain sampling gives the same deltas to the bit (unit test).
- The allocation changes give the same numbers to the bit (the `hypot` test; the rest are copies by index).

`charSkinShare` is on by default because the unit tests show the same skin matrices to the bit. The real-round image
A/B that the convention asks for is pending the same coordinator run: spec 86, or spec 46 with `R6_46_SHOTS=1` and
`R6_46_EXP={"noshare":{"charSkinShare":false},"same":{}}`, comparing the default with `noshare` and with a repeat.
If it shows a change, turn the default off in `CHAR_CPU_DEFAULTS` (`characters/poseSkip.ts`). The mock-round specs
(26, 49, 64, 103) pass with the switch on.

## Switches

| `engine.experiment` key | Default | What                                                                                       |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `charSkinShare`         | on      | a glTF node's primitives share one skeleton; changing it rebuilds the 3P characters' views |

The other changes are exact and have no switch. `engine.experiment` reports `charSkinShare` with unit 103's keys.

## Tests

- `characters/math3.test.ts`: `hypot2/3/4` against `Math.hypot` to the bit; `deltaBlend` copies and never aliases;
  `deltaMatrix` reads a typed-array quaternion as a plain one.
- `characters/anim.test.ts`: the canonical chain leaves out fingers, face and a second root, lists parents first,
  and gives the same canonical deltas as the whole skeleton over two clips through one reused pose. Opt-in bench.
- `characters/skinShare.test.ts`: three primitives of one node and one of another give 2 skeletons instead of 4; the
  skin matrices of every mesh and the merged outline's per-vertex matrices equal those without sharing, over three
  poses, a hidden-bone collapse and explicit joints (with the same joint count); a shared skeleton is written and
  recomputed once per pose. Opt-in bench.
- `characters/lod.test.ts`: the LOD test runs with sharing on and off; the outline's bone offsets follow.
- `characters/tpAim.test.ts`: `layUpper` gives the same deltas as the per-bone expression it replaced, at three
  weights, and hands out no scratch array twice.
- `characters/poseSkip.test.ts`: the switch parses, reports and resets.

e2e (mock data): specs 26 (characters), 49 (locomotion), 64 (3P aim) and 103 (character CPU) pass; their real-round
parts skip without `R6_REAL=1`. The full unit suite passes (2,852 tests).

## Known gaps

- The viewmodel and its warm-up rigs read `charSkinShare` when they are created; toggling it rebuilds only the 3P
  characters. Both settings give the same matrices, so a mixed state looks the same.
- Merging static parts per material is not done (see above).
- Garbage left on the posing path: the `Delta` objects that the rig solve, the layers and `deltaBlend` return (one
  per bone and layer), the `ik.ts` helpers, and the weapon-name strings of the held-item lookup. They need the layers
  to write into caller-owned deltas, which touches every layer's signature.
- `hypot2/3/4` are checked against the `Math.hypot` of the V8 in Node that runs the tests, not inside Electron. Both
  V8s use the same `math.tq` algorithm today; a V8 that changed it would differ in Electron before a test noticed.
