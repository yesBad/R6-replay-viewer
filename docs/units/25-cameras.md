# Unit 25: Cameras

Owned paths: `apps/desktop/src/renderer/src/features/camera/**` and `apps/desktop/e2e/25-cameras.spec.ts`.

## What was built

All perspective views come from one **ViewSampler**, and every pose goes through one **CameraRig**.

| File             | Role                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `curves.ts`      | Pure math: centripetal Catmull-Rom, the hold rule, quaternion and scalar hold sampling, eased step keys, frame-rate-independent smoothing |
| `fov.ts`         | Zoom to FOV (vertical), vertical/horizontal conversion, viewport FOV for any aspect                                                       |
| `sampler.ts`     | `ViewSampler`: smoothed eye, stance heights, lean offset and roll, ADS FOV, DBNO eye, death cam, device POVs (drone, camera, Black Eye)   |
| `rig.ts`         | `CameraRig`: mode blends, player-switch blends, cuts, a wall clock that keeps running while paused                                        |
| `collide.ts`     | `ctx.raycast` wrappers that skip character meshes (`userData.playerIndex`)                                                                |
| `follow.ts`      | Followed-player resolution: device choice, transitions, death handover (spectating span, then teammate, then free cam), lean wall clamp   |
| `controllers.ts` | `fpv`, `device`, `follow3p`                                                                                                               |
| `free.ts`        | `free` cam: input, damped flight, seeding                                                                                                 |
| `index.ts`       | `register()` (system `camera`, order 10), `sampleView`, re-exports, test hook `camera`                                                    |

The kept exports `register`, `sampleView`, `eyeHeight`, `EYE_HEIGHT` and `LEAN_OFFSET` are unchanged in name and signature. New exports: `ViewSampler`, `getViewSampler`, `SampledView`, `LifeState`, `ViewSamplerOptions`, `CAMERA_TUNING`, `LEAN_OFFSETS`, `leanOffsetMeters`, `LeanMode`, `zoomToFov`, `horizontalFov` and `viewportFov`.

### The modes

- **fpv** shows what the player saw:
  - the smoothed eye at their stance height, with lean offset and roll
  - the view quaternion and the ADS FOV
  - the DBNO low eye, or the death cam
  - the drone or camera they were looking through at that moment (dead players watching cameras included)
- **device** shows the viewed drone or camera. Without one it falls back to the most recently viewed camera-like device that still exists, then to the player's own active drone or Black Eye, then to the pawn eye.
  - Drones use the device yaw plus the look pitch, 0.12 m above the device.
  - Cameras use the mount rotation times the look angles.
  - Black Eye uses its full quaternion.
  - [Unit 128](128-device-cameras.md) replaced these with lens offsets per device kind and a gravity-levelled
    gimbal for Black Eyes and placed gadget cameras (`engine.experiment({ deviceViews })`, on by default; off
    restores the rules above).
- **free**:
  - W/A/S/D move along the view; X goes up, Z or Ctrl down ([unit 147](147-free-camera.md) added Ctrl).
  - Shift moves ×4; Alt (unit 147) or the held move-slow key (`settings.camera.freeCamSlowKey`, default Caps Lock, rebindable in Settings › Camera; the game's Y11S1 move-slow) moves ×0.25; the mouse wheel scales the base speed from ×0.1 to ×16.
  - Right-drag gives mouse look with pointer lock; left-drag gives look without the lock.
  - `settings.camera.mouseSensitivity`, `invertY` and `freeCamSpeed` apply.
  - Movement and look are critically damped on the wall clock, so it works while paused.
  - Entering free mode continues from the last perspective pose. Coming from overhead (or at start-up), it starts 4 m behind and 2 m above the followed player.
- **follow3p** is an over-the-shoulder boom: 0.5 m right, 0.2 m up, 2.4 m back.
  - It sweeps the shoulder and casts the boom against the map BVH, skipping characters.
  - The boom snaps in at once and eases back out over 0.35 s.
  - Yaw and pitch are smoothed with τ = 0.09 s.
  - The view converges on the player's aim point (a raycast, smoothed), so the screen centre is where they aim.

### Transitions

| Transition           | Behaviour                                                                               |
| -------------------- | --------------------------------------------------------------------------------------- |
| Mode switch          | 0.35 s smootherstep blend from the last drawn pose (position lerp, rotation slerp, FOV) |
| Player switch        | 0.25 s + 0.006 s/m, up to 0.5 s; a cut beyond 40 m                                      |
| Device enter or exit | Cut, like the game                                                                      |
| Seek or new round    | `rig.invalidate()` plus a controller reset, so no blend starts from before the jump     |

## Key findings and numbers

### Calibration from unit 03 (211 kills, median aim error 2.36°)

- `EYE_HEIGHT = [1.64, 1.23, 0.66]` for stand, crouch and prone. Prone is low confidence (12 kills).
- Stance changes ease with smoothstep: stand↔crouch 0.25 s, crouch↔prone 0.6 s, stand↔prone 0.8 s. Chained changes start from the current height, so there are no jumps.
- **Lean:**
  - Value 1 = left, offset −0.10 m. Value 2 = right, offset +0.13 m. The offset is along the view's right vector.
  - `LEAN_OFFSET = 0.115` is the mean, kept for older callers.
  - The view quaternion carries no lean roll, so the sampler adds a smoothed roll of ±0.113 rad (≈6.5°) over 0.18 s. It is skipped when the quaternion already carries more than 1.5° of roll; the mock data does, so there is no double roll.
  - Lean values 1 and 2 also follow ADS in real data. In `'auto'` mode, lean therefore applies only when 0 makes up at least half of a player's samples, and blips under 0.12 s are dropped. `'classic'` always applies it and `'off'` never does (`CAMERA_TUNING.leanMode`).
- **Zoom:** FOV = baseFov × zoom, in vertical degrees (`ZOOM_MODEL = 'linear'`). Ironsights and red dots are about 0.9–1.0; scopes are about 0.42. Zoom is smoothed with a centred 5-tap window over 0.1 s, which adds no lag. The alternatives `'tan'` (2·atan(tan(base/2)·z)) and `'linear-h'` (scale the 16:9 horizontal FOV) stay in `fov.ts` for recalibration.
- Median speeds are 3.12 / 1.90 / 0.73 m/s (stand / crouch / prone). View yaw matches body yaw 95.4% of the time. Both are consistent with the smoothing window (no visible lag at these speeds).

### FOV convention

Siege's `DefaultFOV` in `GameSettings.ini` is **vertical** and uses Hor+ scaling. That maps 1:1 to three.js `camera.fov`.

- Viewports at 16:9 or wider keep the vertical FOV.
- Narrower viewports keep the 16:9 horizontal FOV instead, so portrait or docked layouts do not zoom in.

### Eye smoothing

- The eye uses centripetal Catmull-Rom (Barry–Goldman) through the feet keys, plus the stance height.
- The window is `settings.camera.eyeSmoothingMs`, applied as a centred 5-tap binomial blend, so it adds no lag.
- **Hold rule:** values are only sent when they change. A gap longer than max(0.25 s, 4 ticks) holds the earlier value until one tick before the next key, then interpolates, so there is no slow glide across gaps. The nominal tick is the median key delta (≈1/28.6 s).
- A move of 3 m or more within one key interval is treated as a teleport and cut.
- Orientation uses slerp with the same hold rule.

### DBNO and death

- **DBNO:** the eye drops to 0.35 m over 0.5 s and rises again over 0.7 s on revive. DBNO spans merge the kill-feed events with the `HealthTrack.dbno` flags.
- **Death cam (killcam-style):**
  - The eye falls to feet + 0.3 m over 0.7 s.
  - After a 0.25 s delay, the view turns toward the killer over 0.9 s, with a roll of 0.2 rad scaled by the fall.
- **Handover:**
  - Timing: at the start of the recorded `PlayerTrack.spectating` span (at least 0.8 s after the death), else 3 s after the death.
  - Conditions: it happens only while playing, only if the player was seen alive or within the hold since the last seek or switch, and never while they watch a camera.
  - Target, in order: the recorded spectate target, then the teammate whose pawn they view, then the nearest alive teammate, then the killer. With nobody left, the camera switches to free cam.
  - Each death hands over once; a seek re-arms it. Hand-picking a dead player while paused keeps the death cam.

### Free-cam key choices

- **Space** is not bound: it is the frozen `playback.toggle` hotkey.
- **Q and E** are not bound: they switch players.
- **Ctrl and Alt** were not bound at first, because the default Electron menu took them (Ctrl+W closed the window, Ctrl+R reloaded, Alt focused the menu bar). [Unit 147](147-free-camera.md) removed the menu; Ctrl is now down (with Z) and Alt the 0.25× slow mode.
- X/Z stay for up/down.

### Tests

46 camera tests across `curves.test.ts`, `sampler.test.ts` and `controllers.test.ts`. They cover:

- **Walk +X:** player 0 walks +X facing +X, so forward ≈ +X and the eye follows the feet.
- **Stance:** eye height by stance, with smooth transitions.
- **FOV:** 54° at zoom 0.9 and 25.2° at zoom 0.42 from a 60° base; viewport FOV at 4:3 and 21:9.
- **Lean:** offsets of −0.10 / +0.13, the synthesised roll, and the auto/classic/off filters.
- **DBNO and dead:** the low eye, and the death cam turning toward the killer.
- **Handover:** auto-follow to the nearest teammate, the spectating span's target and timing, no handover when paused, hand-picked or watching cameras.
- **Device:** drone and camera with look angles, and the device fallback.
- **follow3p:** boom geometry, the wall boom, and skipping character meshes.
- **free:** flight, look, wheel and keys.
- **Rig:** blends, and the cut on seek.
- **Registration:** `register()` with the test hook, and `sampleView`.

The full suite: 80 passed, 4 skipped.

## E2E evidence

`bun run --cwd apps/desktop e2e 25-cameras.spec.ts` passed: 1 test in 11.0 s.

The spec uses mock data with the `player` screen, round `mock:1`, paused at seek 60. Every step checks `canvasNonBlank`, and the run ends with `expectNoConsoleErrors`.

Screenshots are in `%TEMP%\r6-e2e\25\` (also `apps/desktop/e2e/artifacts/25-cameras/`, which is git-ignored). I read all of them:

| Screenshot      | Shows                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `fpv.png`       | Player 0 in first person at standing height (eye z ≈ 1.64), base FOV                                                        |
| `follow3p.png`  | Behind and above player 0's shoulder, their pawn in frame, the view converging on their aim point                           |
| `free.png`      | After 0.9 s of W and 0.5 s of X: moved more than 3 m and risen more than 1 m (from the test hook)                           |
| `device.png`    | Seek to t=20 (a drone-viewed time): device mode, drone POV near the floor (eye z < 0.4)                                     |
| `fpv-drone.png` | fpv at the same time shows the drone feed the player was watching                                                           |
| `dbno.png`      | Seek 96, player 2 (key 3) DBNO: low eye (< 0.6 m)                                                                           |
| `dead.png`      | Seek 72, player 1 (key 2) dead: fallen, rolled, looking up at the killer (forward x > 0.3, y < −0.3); kill-feed entry shown |
| `fpv-ads.png`   | Seek 81.6, player 0 aiming down sights just before their kill: zoom < 0.95, narrower FOV, crosshair on the enemy            |

## Contract changes

None.

The optional `PlayerTrack.spectating` (unit 03) is read structurally, through an intersection type in `follow.ts`. It works with or without that additive field.

## Integration needs

- **Unit 27 (tactical):** floor selection uses `v.eye[2] − 1.5`. That is too low for a DBNO or dead player. Use `SampledView.feet`; `sampleView` returns a `SampledView`.
- **Unit 26 (characters):** the followed pawn is hidden whenever `cameraMode === 'fpv'`, including while fpv shows a drone or camera feed. In both `fpv` and `device` modes, hide it only while the view is the pawn's own (`ctx.view?.mode !== 'device'`).
- ~~**Unit 18 or the coordinator:** call `Menu.setApplicationMenu(null)` (or install a custom menu) so Ctrl and Alt can be bound in free cam.~~ Done in [unit 147](147-free-camera.md). Space stays reserved for play/pause.
- **Units 03 and 22:**
  - Populating `PlayerTrack.spectating` drives the handover timing and target. Without it, the camera uses the 3 s hold and the nearest teammate.
  - A confirmed lean mapping (are 1 and 2 left/right, or ADS states?) would let `leanMode` move from `'auto'` to a fixed value.
- **Unit 22:** `HealthTrack.dbno` flags are merged with the kill-feed DBNO events. Either source is enough.
- **Coordinator (post-merge):** a real-data e2e pass to check the eye height, lean and ADS FOV against the game's own replay view.

## Dependencies needed

None.

## Known gaps

- Space is not bound in free cam (see above). Ctrl and Alt are bound since [unit 147](147-free-camera.md), so neither can be the move-slow key (`freeCamSlowKeyAllowed`).
- The lean mapping in real data is uncertain. `'auto'` mode disables lean for players whose values are rarely 0.
- The DBNO eye height (0.35 m) and the death-cam timings are not calibrated against real data.
- Prone height is low confidence (12 kills).
- The zoom model is linear per unit 03. If scopes look wrong in real replays, switch `ZOOM_MODEL` to `'tan'` or `'linear-h'`.
- The e2e runs on mock data only. Real-data e2e happens post-merge.
- Follow3p does not collide with characters, by design, so the boom can pass through another player standing behind the followed one.
