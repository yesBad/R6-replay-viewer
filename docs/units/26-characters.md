# Unit 26 — Characters, viewmodel & aim

Owner paths: `apps/desktop/src/renderer/src/features/characters/**`, `apps/desktop/e2e/26-characters.spec.ts`.
Branch: `worktree-agent-a534ccff89f464e1c`.

## What was built

`register()` is unchanged. It installs a `CharacterSystem` that adds a body group and an overlay group to
`ctx.world`, and the viewmodel root and flash light to `ctx.scene`. All per-frame work runs in the engine
`frame` event, after the camera controller. That way self-hiding, name tags and device hiding use the
current frame's `ctx.view` and `ctx.activeCamera`; systems update before the controller, so their view
would be a frame old.

### Tiers (`pose.ts:selectTier`)

| Quality      | Tier                                                            |
| ------------ | --------------------------------------------------------------- |
| low          | T0 — capsule + facing cone in team colour                       |
| medium       | T1 — static GLB mesh with stance poses (T0 when no body GLB)    |
| high / ultra | T2 — procedural rig: GLB skinned mesh, else the proxy mannequin |

- Mock mode has no GLBs, so T2 draws the **proxy mannequin**. It is merged capsules and ellipsoids, skinned 1:1 onto the 23 canonical (Mixamo) bones, with vertex colours for suit, vest, gloves, helmet and boots.
- If a rig fails to build, the view falls back to T0.
- Loaded characters are cached across rounds, because operators repeat within a match. Heroes known to be unavailable are not retried.
- Readiness: `markReady('characters', false)` while GLBs load, then `true` once they are loaded, failed, or after a 12 s timeout. It goes `true` immediately when nothing needs loading.

### Rig (`skeleton.ts`, `rig.ts`, `ik.ts`, `math3.ts`) — pure, no three.js, unit-tested

**Skeleton.**

- Canonical bones come from the shared `MOCK_SKELETON`.
- Asset joints are matched by exact name, then normalised name (`mixamorig:`, separators and case stripped), then a hash in the name (`0x…`, decimal, `_xxxxxxxx`), then `crc32(name)`. **Never by index.**
- A non-canonical joint (finger, twist, prop) follows its parent's driver (the manifest lists parents first), else the nearest canonical pivot.
- A manifest skeleton is used only if it passes a sanity check (hips 0.5–1.6 m, head ≥ hips + 0.3 m); otherwise the default pivots are used, scaled by hips/1.01.

**Skinning.**

- Each canonical bone gets a model-space delta `x ↦ q·(x − b) + p`.
- The joint matrix is `delta(driver) · bindWorld`, where `bindWorld` is the inverse of the glTF inverse-bind matrix.
- Bones are flat (`matrixAutoUpdate = false`, attached bind mode).
- `head.glb` and `fparms.glb` are rebound by joint name onto the same deltas.

**Two-bone IK.** Analytic (law of cosines) with a pole vector. `limbRotation` maps the bind frame (direction plus bind pole: knees +Y, elbows −Y) to the solved frame, so the GLB limb twist is preserved.

**Legs.**

- With valid replay foot targets, the legs solve to them. The convention (unit 03) is body frame, relative to the pawn root.
  - From `PlayerSnapshot.ik` when the snapshot has it, else sampled from the round's `IkTrack`.
  - Rejected when |xy| ≥ 1 m or z ∉ (−0.3, 0.9).
- Otherwise a procedural gait is driven by speed and stance.
  - The gait phase advances by `2π·v·dt / cycle`. The cycle length comes from `gaitCycleLength`: stand 0.95 + 0.38v (1.1–2.3 m), crouch 0.8 + 0.35v (0.9–1.6 m), prone 0.9 m.
  - At the unit 03 median speeds (3.12 / 1.90 / 0.73 m/s) that gives about 1.45 / 1.3 / 0.8 Hz cadence.
  - Planted feet sweep ±cycle/4, capped at 0.42 m for reach.
  - The rig and the drive code share the same cycle function, so the feet don't skate.

**Upper body.**

- Spine pitch follows view pitch, spread over Spine/Spine1/Spine2/Neck/Head.
- Yaw offset between body and view goes to spine twist and head look.
- Lean uses the enum (1 = left, 2 = right) for a 0.3 rad roll plus a hip shift. The rig applies the roll itself, because the real view quaternion has no roll (unit 03).

**Weapon.**

- The weapon sits on the RightHand socket. Hands are solved by IK onto the grip and foregrip.
- Hip and ADS offsets differ for 3P and 1P.
- Also driven: recoil kick, reload left-hand path (mag well → pouch → mag well) with a weapon dip, and lowering around weapon switches or while viewing a device.
- The weapon in hand is the latest `weaponSwitch.to` (unit 02), else the latest `ik.held` right-hand entity (unit 03), else `snapshot.weapon`.
- Slot 3 is drawn as a pistol; everything else as a rifle.

**Stances.**

- Stand ↔ crouch is a continuous blend (eye drop 0.3–0.6 m).
- Prone has its own solver plus a crawl.
- DBNO is a crawl: one hand on the wound, the other reaching forward, no weapon.
- Stance and lean are smoothed with replay-time exponentials and snap on seek.

**Death fall.**

- Deterministic in `deadFor`, so paused frames are stable.
- Timing: knees buckle, then the body rotates about the feet with a gravity ease-in (starts at 0.08 s, takes 0.62 s), then a damped bounce, then the limbs splay.
- The body falls away from the killer.
- After landing, a gravity "settle" swings any arm whose hand is above its shoulder down to the floor. Without it, sideways falls left an arm pointing at the sky.
- The weapon drops beside the body within 0.55 s.
- A player finished off while down stays on the floor instead of standing up to fall.
- Bodies stay visible for the rest of the round.

### Outlines (`materials.ts`), driven by `settings.render.outlines`

- **Rim:** a fresnel rim in the team colour (strength 0.4), injected into `MeshStandardMaterial` with `onBeforeCompile`.
- **Hull:** an inverted-hull outline, a constant 1.6 px wide in screen space, with skinning and clipping chunks.
- **X-ray:** shows bodies through walls (`depthFunc: GreaterDepth`, additive, 0.55 opacity).
  - Render order: x-ray at 1 → bodies at 2.
  - It is off in overhead view and for dead bodies.
  - **No stencil buffer is used.**
- **Lift:** bodies get a small emissive lift (0x16181c) so back-lit mannequins stay readable from the usual behind-the-shoulder view.

### First-person viewmodel (`viewmodel.ts`)

**Visibility.** Shown in fpv, and in device mode while the player is not on a device (that view falls back to the pawn eye). The followed player's body is hidden in exactly those cases (`isSelfHidden`).

**Placement.**

- The viewmodel root's matrix is `camera.matrixWorld · Rx(−90°)`.
- Arms and weapon sit in a depth-compressed child scaled by (1, s, 1), with s = tan(62°/2) / tan(camFov/2). The framing stays a classic 62° viewmodel at any FOV or ADS zoom.
- The flash sprite stays in the unscaled frame. Sprites take their size from the model matrix, so the scaled frame would squash it.

**Render order.**

- Everything is in the transparent list at renderOrder ≥ 1000.
- A tiny mesh at 1000 calls `renderer.clearDepth()` in `onBeforeRender`, so the weapon never clips into walls.

**Motion.**

- Bob: 11 mm sideways and 8 mm vertical, cut by 80% when aiming down sights.
- Sway: −0.025 × view yaw rate, clamped to ±0.1 rad.
- Lean cant: 0.1 × lean.
- Recoil: a kick envelope that peaks 25 ms after each shot and is gone after 0.35 s.
- Since [unit 126](126-fp-recoil.md) (`fpRecoil`, on by default) the first-person kick is per weapon class and
  has almost no pitch when aimed, and the bob, sway and lean cant are cut to 4% when aiming down sights. The
  values above are the behaviour with the switch off.
- ADS: the fraction of the last 150 ms with zoom < 0.98.
- Reload dip.

**ADS framing.** The grip goes to [0, 0.22, −sightHeight]. The proxy rifle has an open holo sight on a riser with sight line 0.135 m and a red dot, so ADS looks through the window.

**Arms.** `fparms.glb` when present, else proxy sleeves and gloves. Only clavicles, arms and hands are drawn; the other bones are collapsed.

**Flash.** The muzzle flash lasts 60 ms (a 6-spike star sprite). A point light at 18 × intensity stays in the scene permanently at intensity 0, so the light count never changes and no shaders recompile.

### Overlays

**Aim indicators** (`hud.elements.aimIndicators`):

- Line from the eye along the view direction, clipped by `ctx.raycast` up to 60 m, with a dot at the hit and a 3 m translucent cone.
- Brightens on shots.
- Casts are round-robin, at most 3 per frame, cached per replay time and refreshed when time moves more than 0.1 s.

**Muzzle flashes (3P):** a 0.42 m sprite at the weapon muzzle for every firing player. Shot `count` > 1 is expanded backwards from `t` with `interval`, else 0.08 s.

**Kill lines:**

- From the killer's eye to the victim, at the victim's head on headshots, else 0.35 m lower.
- 3 px wide, in the killer's team colour, fading over 3 s.

**Name tags** (`hud.elements.nameTags`):

- Canvas sprites, 26 px tall at any distance: name, operator, team bar, and "DOWN" when DBNO.
- Fade out between 45 and 65 m, except in overhead.
- Hidden for dead players and for the followed player in fpv.

**Device proxies** (from `snapshot.devices`):

- Device kinds:
  - drone: body, wheels that spin with distance travelled, lens
  - Black Eye
  - camera
  - gadget
  - projectile
  - unknown
- Accents use the owner's team colour, else amber.
- The device being viewed in device mode is hidden.

### Test hook

`__r6test.call('characters')` returns:

```
{ players, tiers, visible, poses, viewmodel: {visible, flash, weapon}, flashes, aimRays, killLines, devices, nameTags, assets }
```

## Key findings and numbers

**Conventions in the coordinator notes that held up:**

- Mock bind pose: hips z 1.010, head 1.641, eye 1.728. The mannequin's eye drops 0.3–0.6 m when crouched.
- A-pose arms: the IK grip offsets work for both the mock skeleton and the scaled fallback.

**Unit tests:** 54 tests in 6 files.

| File               | Tests | What it covers                                                                                                                                                          |
| ------------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ik.test.ts`       | 9     | Reach and clamping, pole side, degenerate input, `frameQuat` / `limbRotation` consistency                                                                               |
| `rig.test.ts`      | 16    | See below                                                                                                                                                               |
| `pose.test.ts`     | 10    | Stance enum, pose kind priority, lean enum, tiers, self-hide incl. device fallback, body persistence, death curves, smoothing, gait cadence                             |
| `timeline.test.ts` | 8     | Shot expansion with count/interval, reload spans with fallbacks, kill / DBNO / revive windows, held weapon (switch, then `ik.held`), flash, recoil and switch envelopes |
| `skeleton.test.ts` | 8     | Canonical skeleton equals `MOCK_SKELETON`, name and hash matching, inverse bind with rotation, missing-bone scaling, sanity rejection, finger drivers                   |
| `drive.test.ts`    | 3     | Downed-then-killed body stays on the floor; standing and revived deaths fall from standing                                                                              |

`rig.test.ts` covers:

- stand and crouch heights
- feet landing on IK targets, and the fallback when the IK is invalid
- gait
- hands on the weapon, ADS and pitch
- lean, prone and DBNO
- the death fall, and sideways deaths keeping every limb on the floor
- static T1 input
- a 300-case fuzz checking that every delta is finite
- the viewmodel at hip and in ADS

**Gates:**

- `bun run typecheck` passed.
- `bun run lint`: the only error is the known `docs/units/BRIEF.md` format error, and none of the 10 warnings is in a unit 26 file.
- `R6_WORKER=1 bun run test` passed: 88 tests and 4 skipped.
- `bun run check-owned 26` passed.

## E2E evidence

`bun run --cwd apps/desktop e2e 26-characters.spec.ts` → 2 passed. Screenshots are in
`apps/desktop/e2e/artifacts/26-characters/` (gitignored).

| Screenshot      | Shows                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `3p.png`        | t = 66 s, follow3p. Posed mannequins: attackers moving, Valkyrie leaning. Team outlines and rim, x-ray through walls, name tags, aim rays and cones.   |
| `overhead.png`  | The same moment from above: tags and aim rays across the mock house.                                                                                   |
| `fpv-hip.png`   | fpv at the hip: arms (sleeves and gloves) plus the proxy rifle with its holo sight. The followed player's body is hidden (`visible` count drops by 1). |
| `fpv-shot.png`  | t = 81.63 s, fpv in ADS during a 6-round burst: target framed in the holo window, muzzle flash and flash light (`viewmodel.flash > 0`).                |
| `3p-shot.png`   | The same shot in 3P: shoulder-mounted rifle and muzzle flash.                                                                                          |
| `3p-kill.png`   | t = 83.1 s: kill line from the killer to MockGolf and the kill feed. `poses[6] === 'dead'`.                                                            |
| `3p-victim.png` | Following the victim: the body lies where it fell (arms settled, rifle dropped beside it).                                                             |

Each test also asserts:

- the canvas is non-blank
- there are no console errors
- 10 players, all T2
- at least 8 visible
- aim rays > 0 and name tags > 0
- kill lines > 0 after the kill

## Contract changes

None. `@r6/shared` and all frozen files are untouched. The extra exports from `features/characters/index.ts` (`CharactersStats`, re-exports of `selectPoseKind`, `selectTier`, `solveTwoBone`) are additive and module-local.

## Integration needs

- **Unit 22 (`getSceneAt`)**
  - Fill `PlayerSnapshot.ik` with body-frame foot targets. Today the rig samples the round's `IkTrack` itself.
  - Make `PlayerSnapshot.weapon` the weapon in hand.
  - Keep `deadFor`, `dbno`, `present` and `snapshot.devices` populated.
- **Unit 25 (cameras)**
  - Relies on `sampleView(ctx, i)` and `eyeHeight(stance)` exported from `features/camera`.
  - Relies on `ViewState.mode` being `'pawn'` when device mode falls back to the pawn eye. That drives self-hide and the viewmodel.
  - Relies on `ViewState.viewing` naming the viewed device.
  - Characters run in the engine `frame` event, after the controller.
- **Unit 24 (render / lighting / post)**
  - renderOrder plan: x-ray 1, bodies 2, tags 10, viewmodel depth clear 1000, viewmodel 1001, flash 1002.
  - The viewmodel relies on the transparent pass running in renderOrder order, and on `renderer.clearDepth()` inside `onBeforeRender`. A post-processing chain must keep a depth buffer that this clear can reach.
  - No stencil buffer is used.
  - The current hemisphere ground colour is dark, so back-lit bodies rely on a small emissive lift. Keep a fill light if the rig is replaced.
- **Unit 13 (character assets)**
  - GLB joint node names must equal the manifest bone names, or carry the bone hash.
  - Weapon GLBs: origin at the grip, +Y towards the muzzle, +Z up. Otherwise the bbox heuristic in `assets.ts:weaponFrame` guesses grip, muzzle and sight height.
  - `fparms.glb` must be in the manifest skeleton's bind pose.
  - `heights.eye` is used for the eye point.
- **Unit 02 (decoder) / coordinator**
  - Shot `interval` and reload `start`/`end` are read through an optional cast, because `ShotEvent` and `ReloadEvent` don't declare them yet.
  - Suggest adding `interval?: number` and `start?: number; end?: number` to the contracts.
- **`renderer/src/data` owner**
  - `assets.ts:loadRoundCharacters` repeats the `useCharacters` chain (ensure, fetch manifest), because engine systems can't use hooks and the asset loader needs each `manifestUrl` to resolve relative GLB paths.
  - A non-hook `loadCharacters(heroes)` that returns `{ asset, manifestUrl }`, like `loadMapScene`, would let both share one implementation.

## Dependencies needed

None. `GLTFLoader`, `LineSegments2`/`LineMaterial` and `BufferGeometryUtils` come from the existing `three` package's `examples/jsm`.

## Known gaps

**Real assets**

- No real character GLB was exercised: the mock has none, so e2e covers only the T2 proxy mannequin. The GLB skinning, T1 and fparms paths are typechecked and their math is unit-tested, but they have not been seen on screen.
- Weapons have no attachments, and gadgets and melee weapons have no models (unit 13), so those use the proxy rifle or pistol.
- The left hand goes to a generic foregrip point, not the real foregrip of a GLB weapon.

**Animation**

- No dedicated poses for:
  - shields
  - rappel or vaulting
  - gadget throws
  - melee
  - the Skopós idle shell (skipped, per unit 03)
- The death fall is procedural, with no physics. A body can clip into walls or stairs, and the floor is taken to be at foot height at the moment of death.
- A player killed while DBNO switches from the crawl pose to a relaxed prone pose in a single frame.
- T1 uses fixed stance poses only: no gait, aim or lean.

**Overlays**

- Aim rays are limited to 3 raycasts per frame, so with many players moving a ray can lag by 1–4 frames.
- Aim rays that hit nothing run the full 60 m off the mock map.
