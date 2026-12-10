# Unit 111: the round change's listeners

Branch `batch/111-round-listeners`. A round change sets the playback store's round, and the engine emits `round`
synchronously from that store subscription (`engine/Engine.ts` `setRound`). Every system's round listener runs in
that one task, which the frame trace shows as "outside tick". This unit measures each listener and cuts what costs,
except destruction (unit 110) and the `seeked` path (unit 115). Target: the listeners together under 30 ms on
Chalet R04.

## Measuring it (`engine/EngineRoundCost.ts`, test hook `engine.roundCost`)

- `Engine.emit('round')` times each listener. A listener is labelled with the system whose `init` registered it
  (`withListenerLabel` around `sys.init` in `syncSystems`). A listener added outside an `init` is labelled
  `engine`.
- `roundPart(id, ms)` names a part of a listener's time, for example `characters:views`, the view build inside the
  characters listener. `roundWork(id, ms)` records round work a system runs in a later task, for example
  `characters:views(models)` once the round's models arrive, or `audio:cues`.
- The test hook `engine.roundCost` returns the last round change. Spec 46's `round` flow logs it
  (`[46] hitches: round listeners …`) and writes it to `<tag>-hitches.json` as `roundCost`.

## Where the time went (before)

Real Chalet R04 (`Match-2026-11-25_20-06-26-22976`) to R05, through the round menu (spec 46
`R6_46_FLOWS=round`), master build with only the measurement added:

| Listener                               | ms        |
| -------------------------------------- | --------- |
| characters (of which the view build)   | 104 (100) |
| audio (`AudioEngine.setRound`)         | 61        |
| tactical (markers)                     | 5.9       |
| fx (`buildFxTimeline`, muzzle lookups) | 3.6       |
| decals (library refetch)               | 0.4       |
| camera, map, destruction, engine       | 0         |
| **total, one task**                    | **175.5** |

Later in the round change, the round's models arrived at +7.8 s and every view was built again in that task:
**244 ms**.

The view build was not the vertex copy the brief suspected. A synthetic benchmark (10 views of 5 models, 22 parts
of 2,000–3,000 vertices and 30–60 joints each; `vitest`, Node) gave 92 ms per 10 views when warm. The outline merge
was 25 ms of that, and `addPart` (one call per GLB part) was 90 ms. Inside `addPart`, most of the time went to the
`THREE.Bone` objects: one per joint per part, about 8,800 for 10 characters on real Chalet R04, at about 3 µs
each (an Object3D with its vectors, Euler, quaternion and matrices; 12,000 took 36 ms). The rest went to
per-joint work that depends only on the model: joint drivers by name, bind and inverse-bind matrices (inverted
twice), the grip curl and the CRC32 joint hashes.

The audio listener rebuilt the round's sound cues: `buildSoundCues` takes 20–60 ms on R04 / R05 with the real
sound map (3,800–4,200 cues), plus 1.5–13 ms for the `CueTimeline`.

## What changed

All of these are `engine.experiment` switches, **on** by default (`engine/EngineRoundSwitches.ts`). None of them
changes what is drawn (see "Same look").

### Outline geometry per model (`outlineShare`, `characters/outlineShare.ts`)

The merged outline geometry (`SkinnedRig.outlineGeometry`, one hull and one x-ray mesh over a character's parts)
depends only on the model and the LOD level. It is now built once per (`LoadedCharacter`, level) and shared by
every view of that model, instead of once per view. The cache owns it: a rig no longer disposes it.
`releaseCharacter` (`characters/assets.ts`) and the characters system's `dispose` free it with the model. The build
also copies plain attribute arrays with `TypedArray.set` instead of `getX` per vertex (interleaved or normalized
attributes keep the generic path; a unit test checks that both paths give the same arrays).

### Rig bindings per model and light bones (`rigShare`, `characters/character.ts`)

- `partBinding(src, skeleton, fallback)` derives a skinned source's joint drivers, bind world, curled bind, inverse
  binds and joint hashes / parents once per (source, skeleton, fallback socket) and caches them in a `WeakMap` on
  the source. Every rig of that model shares them read-only: they are only read when posing.
- Rig bones are `RigBone` records (`name`, `matrix`, `matrixAutoUpdate`, `isBone`) instead of `THREE.Bone`. Rig
  bones are out of the scene graph and only their `matrix` is read (`characters/rigSkin.ts`). three's `Skeleton`
  reads bones only in `pose`, `calculateInverses` and `toJSON`, and none of those runs for these skeletons.
- Proxy mannequins (a player whose model is not loaded yet, and the first-person proxy arms) share one geometry per
  skeleton and part list instead of building it per rig (~2.5 ms each). The rigs that use one count it, and the
  last rig's `dispose` frees it, so mannequins of released skeletons do not pile up. The characters system's
  `dispose` frees the rest (`disposeSharedMannequins`).
- With both caches warm, the synthetic 10 views took 92 → 6 ms. A first build of 5 new models took 35 ms (87 ms
  before). 10 proxy views took 30 → 1.2 ms.

### Only the changed views, a few per frame (`roundViewKeep`, `roundViewSlice`, `characters/index.ts`)

- `rebuildViews(keep)` keeps a player's view when it already shows the model, tier and team it would get
  (`characters/roundViews.ts` `sameView`). When the round's models arrive, only the players whose operator just
  loaded get a new view. Before, all of them were rebuilt a second time.
- Those views are built a few per frame: at least one, then until 8 ms (`VIEW_SLICE_MS`), each slice in its own
  task after a frame (`afterNextFrame`). A new round, a quality change or a full rebuild ends the slicing. The
  loading screen waits for it (warm-up `characterViews`).
- `rebuildViews` disposes the old views it did not keep even when a build throws.

### Cues after the change's frame (`audioRoundDefer`, `audio/engine.ts`, `audio/index.ts`)

`AudioEngine.setRound` stops the old round's voices and drops its timeline at once. With a `roundSchedule` option
(the audio system passes `afterNextFrame`), it builds the new cues in a later task. Until then:

- `warmStatus` reports a window not started yet, so the loading screen waits;
- the first `pump` that is playing builds them at once, so no cue is skipped;
- a build that happened meanwhile (a new sound map) makes the scheduled one a no-op.

Without `roundSchedule` (unit tests), or with the switch off, the cues are built in `setRound` as before.

### Markers after the change's frame (`markerDefer`, `tactical/markers.ts`, `tactical/index.ts`)

The overhead and minimap markers (a canvas disc per player, cones, trails) are built after the change's frame. The
other state the round listener resets (auto floors, the followed player, the snap) still resets at once. Until the
build, the layer holds the old round, and `MarkerLayer.update` draws nothing for the new one.

### The proxy rig's programs ahead (`proxyWarm`, `characters/index.ts` `warmProxyPrograms`)

Unit 110 traced a 1.7–2.4 s round frame on Chalet R04 → R05 to one program: the shadow (depth) program of the
proxy rig (a `SkinnedMesh` under `characters`), built and linked on first draw in the full sun-shadow refresh right
after the round change (1,417–2,070 ms of shader stall). A round change shows a proxy for every player whose
operator is not loaded yet, and that refresh draws every caster. The program gate holds a new object back from the
main view until its programs link, and compiles its shadow-depth program then (unit 114, `engine/shadowWarm.ts`),
but the shadow pass in that same render draws the object anyway and waits for the program's link, behind every
other compile queued in the GPU process. Whether a frame had drawn the proxy's depth program before depends on the
load: if the first round's models arrived before its first full shadow refresh, no proxy was ever drawn into the
shadow map, and the round change built the program. The key was never new per round: one depth program per caster
kind and material side, and three's shared depth material keeps it once built.

Now the characters system compiles the proxy rig's programs once per map and quality (high and ultra: medium and
low draw capsules) through the engine's `compilePrograms`. It compiles the main-view programs, and the depth
programs through `shadowWarm`, whose stand-in materials keep them for the shadow pass to find. It builds one proxy
view per team, compiles it, and drops the views once the programs link. Under the loading screen this is a warm-up
the loading screen waits for (`proxy`). Stats: `characters` `proxyWarms`.

### Left as it was

- **Decals.** The library refetch costs 0.4 ms in the listener, and the fetch and parse of a 65 KB
  `library.json` run in later tasks (about 1 ms). Skipping it when the build is unchanged would also stop picking up
  a library the main process rebuilt in the background, so it stays.
- **fx.** `buildFxTimeline` and the muzzle lookup take 2.7–3.6 ms; the lookup is an IPC call answered later.
- **camera** resets cost nothing.

## Numbers

Real Chalet R04 → R05 through the round menu, spec 46 `R6_46_FLOWS=round`, 1600×900 high, one round change per
launch. `old` sets every switch of this unit off through `R6_46_HEXP`. Runs a: new, old (before the slicing, the
markers and the shared mannequins); runs b: new, old, old, new (before the shared mannequins); runs c: new, new
(the final build). The GPU was shared with other workers' runs. All times in ms.

| Run         | listeners total | characters (views) | audio | tactical | fx  | decals | models' view rebuild            | audio cues (later task) |
| ----------- | --------------- | ------------------ | ----- | -------- | --- | ------ | ------------------------------- | ----------------------- |
| baseline    | 175.5           | 104.3 (99.7)       | 61.3  | 5.9      | 3.6 | 0.4    | 243.7 in one task               | —                       |
| a: old      | 134.8           | 88.5 (83.7)        | 36.9  | 6.0      | 2.6 | 0.7    | 244.4 in one task               | —                       |
| a: new      | 35.8            | 26.8 (22.6)        | 0     | 5.7      | 2.7 | 0.5    | 188.7 in one task               | 32.6                    |
| b: old ×2   | 129.3, 131.6    | 88.9, 89.2 (85)    | 31–34 | 5.5–5.8  | 2.7 | 0.6    | 345.7, 239.0 in one task        | —                       |
| b: new ×2   | 31.4, 32.2      | 27.5, 28.7 (23–24) | 0     | 0–0.1    | 3.0 | 0.5    | 7 slices of 18–42 (sum 196–198) | 33–36                   |
| c: final ×2 | **11.5, 11.2**  | 7.9, 7.7 (3.5)     | 0.1   | 0–0.1    | 2.7 | 0.6    | 7 slices of 13–74 (sum 199–212) | 36–39                   |

The listeners went from 130–175 ms in one task to **11 ms**. The models' view rebuild went from one 240–346 ms task
to one task per view, each after a frame. A slice is one view of a model seen for the first time, which builds that
model's outline and bindings (13–43 ms, once 74 ms). The cue build (33–39 ms) runs in its own task after the change's
frame.

The round flow's longest frames are not these listeners. The 0.9–1.2 s frame of the round change is the engine tick
(shader compiles and destruction: units 110 and 114), and most of the other frames over 100 ms are "outside tick"
at the loading screen's steady 25–35 ms tick. Their counts swing with GPU load from other workers, so the flow's gap
statistics do not measure this unit:

| Run      | frames | gap p90 | gap max | >100 | >250 |
| -------- | ------ | ------- | ------- | ---- | ---- |
| baseline | 345    | 128.4   | 1092.7  | 56   | 6    |
| a: old   | 354    | 127.2   | 948.3   | 48   | 3    |
| a: new   | 351    | 127.9   | 932.8   | 44   | 5    |
| b: new   | 347    | 128.4   | 1185.4  | 47   | 3    |
| b: old   | 317    | 145.3   | 919.6   | 51   | 4    |
| b: old   | 335    | 130.9   | 1160.7  | 50   | 5    |
| b: new   | 368    | 111.7   | 950.3   | 40   | 2    |
| c: new   | 336    | 131.1   | 970.6   | 49   | 4    |
| c: new   | 355    | 131.6   | 925.8   | 50   | 4    |

### On master with units 110–122, with `proxyWarm`

Two more runs of the same flow with `R6_46_KEYS=1` (k4, k5), on master with every other unit of the batch merged.
Three earlier runs (before the last merge) ran while a stray Electron process from an interrupted spec 99 run was
still drawing on the GPU, so their numbers are left out. In both runs the listeners took 16 ms. No new shadow-depth
program of a character was built in the flow (no unnamed program among the new keys), and the round change's
frame drew the full shadow refresh in 7 ms. The longest tick was the round change's frame: 252.7 and 223.5 ms
(minimap 73–84 ms, destruction 59–62 ms, scene 47–54 ms).

| Run | frames | gap p90 | gap max | >250 | tick max | round listeners | longest frame (cause)                           |
| --- | ------ | ------- | ------- | ---- | -------- | --------------- | ----------------------------------------------- |
| k4  | 331    | 127.1   | 926.1   | 5    | 252.7    | 16.0            | first draw of `destruction-depth-holes`: 778 ms |
| k5  | 338    | 129.3   | 802.3   | 4    | 223.5    | 16.1            | first draw of `destruction-depth-holes`: 656 ms |

The 1.7–2.4 s character shadow-depth frame did not come back. The frames still over 250 ms are not this unit's.
Unit 110's `destruction-depth-holes` program is compiled with the round's destruction variants (224–253 ms for 9
programs) and is first drawn 30–180 ms later, before it has linked, so that draw waits 656–778 ms in GL shader
calls. The other frames are gaps outside the tick, at 250–360 ms, while the GPU process links those variants.
[Unit 130](130-round-shader-stall.md) builds the depth programs at map load and paces the variants.

## Same look

Every switch builds the same objects:

- `outlineShare` builds the same geometry, shared. A unit test checks the arrays against a rig's own build, for
  plain and interleaved / normalized attributes.
- `rigShare` gives the same skin matrices. A unit test compares the bone matrices of shared-binding rigs with light
  bones against per-rig bindings with `THREE.Bone`, and posing one rig leaves the other's unchanged. A unit test
  checks that the shared mannequin has the same arrays as one built for a single rig.
- `roundViewKeep` and `roundViewSlice` keep a view only when it already matches the player; the rest are rebuilt
  as before, during the loading screen, which waits for them (unit tests for `sameView`, `replaceStale` and
  `runSliced`).
- `audioRoundDefer` and `markerDefer` delay a build by a frame or so, during the loading screen.
- `proxyWarm` only compiles programs ahead, from views that are never drawn.

So no spec 86 look run was needed to turn them on. Mock e2e specs 22, 25, 27, 92 and 99 and the spec 46 stress test
pass, and so do the real specs 92 (Chalet R05) and 99 (Chalet R04, same round, same map R05).

`proxyWarm` runs under the first loading screen, before a spec can call `engine.experiment`, so spec 46's
`R6_46_HEXP` cannot switch it off for an A/B run. Switching it off only stops later warm-ups (a new map or quality).

## Known gaps

- The first view of a model not seen before still builds that model's outline and bindings in one task (13–43 ms,
  once 74 ms on real Chalet models). The slices work per view, so that task is not split further.
- Views are rebuilt on every round change, not reused across rounds: they carry weapon, held-item and pose state.
  With the caches above, the 10 views of the round listener take 3.5 ms.
- The deferred marker build is not timed in `engine.roundCost`.
- The first-person proxy arms resolve a new skeleton on each configure, so their mannequin is built per rig as
  before (and freed with it).
- `engine.roundCost` labels a `round` listener added outside a system's `init` as `engine`.
- The decal library is still fetched again on every round change (see above).
