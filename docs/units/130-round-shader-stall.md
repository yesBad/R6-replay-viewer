# Unit 130: the round change's shader stall

Branch `fix/130-round-shader-stall`. The round change's longest frame on master (1ddda4f) was about 1 s: 1,033 /
1,035 ms in the full spec 46 flows, with 3–4 frames over 250 ms. Unit 111 traced it to unit 110's
`destruction-depth-holes` program, drawn before it had linked. The goal: no draw waits on a program that has not
linked, and no frame over 250 ms.

| Switch                   | Default | What                                                                                                         |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------------------------ |
| `destructionMapDepth`    | on      | The shadow-pass depth programs of every state a breakable chunk can take, compiled once per map at load.     |
| `destructionDepthDirect` | on      | Depth stand-ins compiled with the shadow pass's exact state and waited for until linked; no clipped copies.  |
| `destructionPace`        | on      | The rebind's new variants held in the program gate and compiled through `compilePrograms` (main key, clip).  |
| `compilePace`            | on      | After the map's reveal, `compilePrograms` builds one new program per step; a step ends when a fence signals. |

All four are `engine.experiment` switches (`destruction/rebindFlags.ts`, `engine/EngineCompilePace.ts`). They
change when programs are built, not what is drawn: a chunk whose new program has not linked is held back by the
program gate for a few frames, as every other new program already is. `destructionMapDepth` acts at map load, so
an A/B run sets it at launch: `R6_EXPERIMENT='{"destructionMapDepth":false}'` (e2e).

## Measuring

Spec 46 `real round: hitches` with `R6_46_FLOWS=round R6_46_KEYS=1`, on real Chalet R04
(`Match-2026-11-25_20-06-26-22976`), switching to R05 through the round menu. `R6_46_HPROF=raw` now also writes the
flow's CPU profile (`<tag>-round.cpuprofile`).

**`R6_46_HPROF` adds its own hitch.** Starting the CDP profiler stalls the renderer: the first frame of every
flow measured with `R6_46_HPROF=1` or `raw` is a 490–730 ms gap "outside tick" before anything happens (main
thread idle in the profile). With `R6_46_HPROF=0` it is gone. The A/B below therefore runs without the profiler.

## Cause

Two separate things, both at R05's bind (`precompile` in `destruction/index.ts`):

1. **A depth program drawn before it linked.** The bind compiled the round's new programs in one go: six lit
   destruction variants (`mat281:glass+destrH`, `mat448+destrHF`, … `mat839+destrS`), plus two shadow-pass depth
   programs, `destruction-depth-holes` (a holed chunk without a colour map: a new `mapUv: false` key) and
   `destruction-depth-solid` (double-sided). The static sun shadow refresh drew the depth program 30–180 ms later,
   before it had linked: that draw waited **780–809 ms** in GL shader calls (`gl:shader`).
2. **The burst itself.** ANGLE on D3D builds each new program in Chromium's GPU process (0.5–1 s for a lit
   destruction variant), and the main thread's next synchronous GL call waits for everything queued before it. The
   program gate's poll finished the first linked program (`getProgramInfoLog`) in a timer task, so the frame after
   the depth wait was a **910–950 ms** gap outside the tick.

The old depth warm-up also went through the engine's `compileAsync` override, which queued every depth stand-in a
second time for the clipped key with fog: two more depth programs per round change that nothing ever draws.

## What changed

- **Map-load depth warm-up (`destructionMapDepth`).** `DestructionRuntime.mapCasters()` lists every caster state a
  breakable chunk can be in: intact, solid variant, and holes variant where an element has a procedural object.
  `warmMapDepth` compiles their shadow-depth programs once per map, under the map's loading screen (the
  `destruction` warm-up), so no round change builds one. A unit test checks that `mapCasters` covers every
  round's caster states.
- **Direct depth compile (`destructionDepthDirect`).** `compileShadowDepth` compiles the stand-ins with
  `renderer.compile` against the shadow map's own target (a 1×1 stand-in target before the first shadow pass made
  one), with no clipping planes, fog or environment: the shadow pass's exact keys, and no clipped copies. It then
  waits for KHR completion (`whenLinked`) on the programs it built, and the shadow refresh stays held until then.
- **Bind pacing (`destructionPace`).** The variants no earlier round compiled (`freshItems`: one per material
  and mesh shape) are held in the program gate (`ctx.holdPrograms`, `ProgramGate.hold`): their chunks don't draw,
  and the gate doesn't compile them itself. `BindCompile` (`destruction/bindWarm.ts`) hands them to
  `compilePrograms`, the main view's key first and then the clipped key, and releases the hold when both are done
  or after 30 s. The loading screen waits for it.
- **Engine pacing (`compilePace`).** After the map's reveal, `compilePrograms` sends each representative through
  one queue (`CompilePace`). A step compiles representatives until one of them builds a new program or 8 ms pass.
  The queue then waits for a fence after the step to signal (`gpuCaughtUp`: `fenceSync`, then `clientWaitSync` with
  a zero timeout every 16 ms, never blocking) or for the step's programs to link, whichever comes first. A first
  version waited for each link and made the round change's loading screen 16 s longer. The first load of a map is
  not paced: hundreds of programs compile behind its loading screen.

## Results

Real Chalet R04 → R05, round flow, `R6_46_HPROF=0`, drift-balanced (old, new, new, old) under the GPU lock, with
no other Electron running. "old" = all four switches off (`R6_EXPERIMENT` and `R6_46_HEXP`), which is master's
behaviour.

| Run  | frames | gap p90 | max frame | >100 ms | >250 ms | tick max | slow first uses       | programs | wall (s) |
| ---- | ------ | ------- | --------- | ------- | ------- | -------- | --------------------- | -------- | -------- |
| old1 | 376    | 111.4   | 909.6     | 45      | 7       | 218.2    | depth-holes 780 + 276 | 30       | 19.4     |
| new1 | 558    | 90.0    | 492.1     | 43      | 4       | 400.3    | none                  | 26       | 22.5     |
| new2 | 536    | 75.1    | 470.7     | 43      | 5       | 432.1    | none                  | 26       | 22.0     |
| old2 | 412    | 108.0   | 945.9     | 42      | 2       | 197.0    | depth-holes 781 + 118 | 30       | 19.0     |

- The longest frame halves, from 910–946 ms to 471–492 ms. No draw waits on an unlinked program any more (no slow
  first uses), and the round change builds 26 programs instead of 30 (no depth programs, no clipped depth copies).
- The tick max rises from about 200 to about 400–430 ms. The heaviest variant's GPU time now lands in a
  minimap section of the tick instead of a gap outside it (see below).
- The loading screen of the round change lasts about 3 s longer: the six variants and their clipped keys are
  built one after another (about 0.6–1 s each) instead of together.
- The count over 250 ms does not go down in a reliable way (old 2–7, new 4–5). In the new runs three of them come
  at play start, after the loading screen (next section).

## What remains (max < 250 ms not reached)

1. **One program's GPU time, 0.47–0.49 s.** The first variant built at the bind, `mat281:glass+destrH` (glass
   with holes), keeps Chromium's GPU process busy for about half a second. Nothing on the renderer side shortens
   that.
   - While it builds, the minimap's tile re-renders (the round change makes 8 new tiles) fill the command buffer.
     Their `activeTexture`, `uniform4f` and `bindTexture` calls block for 150–230 ms of self time (raw profile),
     giving a 300–460 ms minimap section. The next frame then waits 400–500 ms to present.
   - One experiment drew no minimap tiles while such a step was in flight under the loading screen. The minimap
     section went away (tick max 208 ms), but the present gap grew to 600 ms, so the experiment was dropped.
   - The fix is to build these variants before the round change. Unit 101's next-round warm-up does that after
     6 s of play. Spec 46's flow pauses and changes round right after the load, so it finds the warm-up still
     `waiting` with 0 variants.
   - Building the next round's variants under the current round's loading screen would close the gap. It needs
     the next round's `.rec` loaded during the current load. Not done here.
2. **One more 280–290 ms present gap** while the later variants build, under the loading screen.
3. **A texture-upload burst at play start, 290–350 ms gaps.** 12–29 textures in one frame, with 205–247 ms inside
   `texImage`. It shows only in the new runs, after the loading screen, about 5 s into play. The compile log holds
   no new program there. A GPU process still busy at that moment would explain it, but the cause is not pinned down.

## Tests

- `destruction/bindWarm.test.ts`:
  - `freshItems` deduplicates by material and mesh shape and skips compiled materials.
  - `BindCompile` holds, then compiles the main key, then the clip key, then releases.
  - It also covers the case without a clip key, a cancel or restart, nothing to compile, the timeout, and a
    compile that throws.
- `destruction/depthWarm.test.ts`: the direct compile's target, clipping, fog and environment during the compile.
  It also checks the programs it waits for, the state restored afterwards, the 1×1 fallback target, and that
  nothing compiles without one.
- `destruction/runtime.test.ts`: `mapCasters` covers every round's caster states, and every changing object's.
- `engine/EngineProgramGate.test.ts`: `hold` keeps objects out of a draw until `markReady`. Release returns them to
  the gate, and a disabled gate holds nothing.
- `engine/EngineCompilePace.test.ts`:
  - One new program per step; cached representatives ride along in the same step.
  - The step's main-thread budget; compiles that throw or reject; a fence ending a step before its link.
  - `gpuCaughtUp` polls without blocking, deletes the sync, and returns null without fences.
