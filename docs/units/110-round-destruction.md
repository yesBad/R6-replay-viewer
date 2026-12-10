# Unit 110: round change, destruction side

Goal: no round-change frame over 250 ms on real Chalet R04 (spec 46 `round` flow). On master the round change's long
frame had a 1,816 ms engine tick. Its CPU sections were `scene` 1,475 ms, GL buffer calls 1,388 ms and
`sys:destruction` 99–119 ms. This unit traces that frame, takes the destruction system's part out of it, and names
what is left.

## The trace

Spec 46 with the hitch tracer (`engine.trace`) and the compile log (`engine.compileLog`) on the round flow, with a
temporary breakdown of the destruction rebind and stacks on slow first uses (not committed):

| Part of the round frame                                          | Master      | Owner                        |
| ---------------------------------------------------------------- | ----------- | ---------------------------- |
| One shadow-pass depth program linked at its first draw           | 1.43–1.81 s | characters (units 111 / 120) |
| `sys:destruction`: barricade layer bind (doorway fits, raycasts) | 93–122 ms   | destruction (this unit)      |
| `sys:destruction`: `bindRound` reset + upload, atlas clear       | ~8 ms       | destruction (this unit)      |
| Variant `precompile` (already warm since unit 101)               | 2–4 ms      | destruction                  |

The 1.4–1.8 s is `getProgramInfoLog` ← `onFirstUse` ← `setProgram` ← `renderBufferDirect` ←
`WebGLShadowMap.renderObject`: the static sun shadow refresh after the round change builds a depth program at its
first draw and then waits for it to link. Its cache key is three's plain depth material with the skinning bit set. The
object is `SkinnedMesh` under `rig < pawn1 < characters < world`, drawn with `r6-proxy/MeshStandardMaterial`: the
character proxy rig of the new round. It is not a destruction chunk. The destruction depth programs were all linked
before the round change.

## What changed

### Lean rebind (`destructionRebind`)

`runtime.ts`, `holes.ts`, `barricades.ts`.

- `bindRound` used to reset every element record, every object's state texture row and the 2048² hole atlas, then
  upload all of them. Now the runtime remembers which objects it wrote since the last bind (`written`). A rebind
  resets and gates only those objects, clears only the atlas tiles that held stamps, and plans the new atlas on the
  zeroed data (`HoleAtlas.plan(entries, zeroed)`), without a full-texture upload.
- The chunk visibility change (`takeVisibilityChange`, which marks the static shadow map) is raised only when a write
  or a material change touched the map. A rebind to the same state no longer forces a shadow refresh.
- `assignChunkMaterials` reuses the variant list resolved by the next-round warm-up (`RoundPlan.variants`).
- Barricade doorway fits (`fitDoorway`, up to 72 raycasts each) are cached per map by position and yaw (`fitKey`).
  They are always fitted against the intact map: a bind fits right after the runtime reset every object. The
  next-round warm-up's plan lists the coming round's barricades. They are fitted ahead, 2 ms a frame, never during a
  drag (`BarricadeLayer.prefit`). They use `DestructionRuntime.rayIntact`, a raycast that sees the map as it was
  before any destruction. So the round change's layer bind finds every fit in the cache.

A lean rebind leaves the same state as a full one. `runtime.test.ts` compares every element record, state row, atlas
byte and visibility flag after rebinds between rounds and times, after a bind and after an update. The barricade
tests check that a cached or prefitted fit is the one a bind computes.

### Shadow-pass depth warm-up (`destructionShadowWarm`)

`depthWarm.ts`, `shader.ts` `depthStandIn`.

three's shadow pass draws each caster with a shared depth material. It copies side, alpha test, map, displacement
and clipping from the caster's material (`getDepthMaterial`). A caster whose state makes a key that no draw built
compiles that program inside the pass. A round change rebinds the chunk materials and can make such keys.

The warm-up builds one stand-in depth material per distinct key of the round's casters (`shadowStateKey`), with the
same program. It compiles them with `compileAsync` under the pass's state: the shadow map bound (linear output),
no global clipping planes, no fog or environment. This happens in two places: in the next-round warm-up (unit 101)
and at the bind. If a stand-in is still linking at the bind, destruction's own shadow refresh waits for it, up to 3 s
(`shadowHold`). Stats: `__r6test.call('destruction').shadowWarm` (`standIns`, `waiting`, `holds`, `lastMs`).

On Chalet R04 this found no new destruction key at the round change. It guards rounds whose chunk states make a
depth key the earlier rounds did not.

## Switches

`engine.experiment({ … })`, both on by default; `{ reset: true }` restores them (`destruction/rebindFlags.ts`).

| Switch                  | Default | Off                                                                                           |
| ----------------------- | ------- | --------------------------------------------------------------------------------------------- |
| `destructionRebind`     | on      | Every rebind resets and uploads every record and the whole atlas; every bind fits every door. |
| `destructionShadowWarm` | on      | Depth programs of new caster states compile in the shadow pass, as before.                    |

Neither switch changes the image. The lean rebind writes the same records as the full one (unit tests above). The
warm-up compiles the programs the pass would build anyway, with the same keys (`depthWarm.test.ts` checks the
stand-in's cache key against the depth material's). Spec 84 (destruction parity) passes with both on.

## Measurements

Real Chalet R04, spec 46 `-g "real round: hitches"`, flows `play,round` (20 s of play, then the change to R05).
The four runs were interleaved in one GPU-lock hold, old / new / new / old. "Old" is
`R6_46_HEXP={"destructionRebind":false,"destructionShadowWarm":false}`. The machine was shared with other units'
apps. The round flow's longest frame:

| Run | Switches | Tick (ms) | `scene` | GL shader | `sys:destruction` | Frames > 250 ms (round flow) |
| --- | -------- | --------- | ------- | --------- | ----------------- | ---------------------------- |
| 1   | old      | 1,732     | 1,495   | 1,417     | 99.2              | 4                            |
| 2   | new      | 1,686     | 1,531   | 1,452     | 6.5               | 4                            |
| 3   | new      | 2,415     | 2,182   | 2,070     | 9.6               | 7                            |
| 4   | old      | 1,780     | 1,510   | 1,433     | 126.7             | 3                            |

- **`sys:destruction` in the round frame:** 99–127 ms becomes 6.5–9.6 ms.
- **What is left of the frame:** one program, the character skinned depth program. It links in the shadow pass in
  every run, old and new: GL shader 1.4–2.1 s. Run 3's larger stall is that same link under heavier load from the
  other apps.
- **Barricade layer bind:** 93–122 ms becomes 1 ms. This is from an earlier traced run with a per-step breakdown.
- **Spec 84 real** (destruction parity, both switches on) passes.

Mock e2e: spec 101 (scrub systems), 35 (destruction render, main and stress) and 94 (scene gate: no program built
after the reveal; the warm-up registry shows `destruction` done) pass. Unit tests: 12 destruction files, 80 tests.

## Not done

- The round target (no frame over 250 ms) is not met. The remaining 1.4 s is the character proxy rig's skinned depth
  program, built in the shadow refresh after the round change. That is outside the destruction side: units 111
  (round-change listeners), 112 (shadow refresh) and 120 (character CPU). `compileShadowDepth` in `depthWarm.ts`
  compiles any list of (mesh, depth material) under the shadow pass's state. A character warm-up can reuse it with
  three's skinned depth material on the new round's rigs.
- The shadow hold only delays destruction's own refresh trigger. Another system that refreshes the shadow map in the
  same frame does not wait.
- The user-driven round switch (round picker) takes the same path: the runtime rebinds on `ctx.round` changing. When
  it switches to a round the warm-up did not plan, the barricade fits are computed at the bind, as before.
