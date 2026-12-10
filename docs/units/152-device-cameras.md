# Unit 152: device cameras, closer to the game

Branch `feat/152-device-cameras`. Owned paths: `features/camera/deviceView.ts`, `features/camera/sampler.ts`,
`features/characters/devices.ts`, their tests, `e2e/128-device-cameras.spec.ts`. It works through the "Still not
like the game" list of [unit 128](128-device-cameras.md).

| Switch         | Default | What                                                                                                                                        |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `droneLookYaw` | on      | A drone view adds the possession look yaw to the drone's body yaw, while the drone has not moved since the look sample. Off: body yaw only. |
| `deviceLens`   | on      | The eye sits on the model's own lens bone, turned with a turret's head. Off: unit 128's per-kind offsets.                                   |
| `deviceHeads`  | on      | A turret head (Evil Eye) in the world turns with the look angles of the last player who looked through it. Off: bind pose.                  |

All three are `engine.experiment` switches. `engine.experiment({ reset: true })` turns them back on, and
`engine.experiment` reports them next to `deviceViews` (unit 128). `deviceViews: false` (the unit 25 model) ignores
the first two. Only device views change, plus the Evil Eye models in the world. No other map, character or effect
is touched.

## Drone look yaw

**Channel.** Possession `0x1000` (Y11S4: two bits lower, [rec-y11s4.md](../research/rec-y11s4.md)) carries f32 yaw,
f32 pitch while the player views a device. Unit 128 applied only the pitch on drones, because adding the yaw fitted
some rounds' raycasts and not others.

**Probe.** 30 rounds of the November 2026 corpus, every drone viewing span:

| Spans                 | Count | Drone pose samples | Spans where the drone moved > 0.5 m | Spans where it turned > 0.2 rad |
| --------------------- | ----- | ------------------ | ----------------------------------- | ------------------------------- |
| with ≥ 3 look samples | 166   | 634                | 3                                   | 4                               |
| without look samples  | 1122  | 140,044            | 462                                 | 455                             |

Over 60 rounds, in all 237 spans with look samples, the body yaw does not change between the look samples (range 0). The look yaw
starts at about 0 in most of them (145 of 237), stays within ±90° and carries over from span to span (0.57 at the
end of one span, 0.57 at the start of the next). So the look angles are the camera panning on a parked drone. The
body does not turn, so the view yaw is body yaw + look yaw.

**Stale pans.** `lookAnglesAt` holds the last look sample to the end of the span. If the drone drives off after a
pan, the pan would stay on top of the new heading. `ViewSampler.parkedSinceLook` drops the look yaw once the drone
has moved more than 5 cm or turned more than 2° since the held sample. The look pitch keeps unit 128's rule.

## Lens from the model

Every gadget model built by forge (unit 36) has the game's lens bone, `b_6E33F3D7`. Its bind position, in the model
frame (m):

| Model                                 | Lens bone               | Parent                                         | Unit 128 offset    |
| ------------------------------------- | ----------------------- | ---------------------------------------------- | ------------------ |
| Drone (`407956311111` and the others) | (0.0013, 0.025, −0.007) | body root                                      | (0, 0.025, −0.007) |
| Black Eye (`238373642557`)            | (0, 0, 0.059)           | `b_2697C862`                                   | 0.059 along +Z     |
| Bulletproof Camera (`238373641466`)   | (0, −0.078, 0.077)      | root                                           | 0.09 along +Z      |
| Evil Eye (`238373641564`)             | (0, 0.057, 0.214)       | head `b_998125F3` at (0, 0, 0.117), the turret | 0.09 along +Z      |

`devices.ts` reads the lens of each model as it loads (`modelLens`, `registerDeviceLens`, keyed by spawn uid), and
the sampler uses it for the viewed device (`ViewSampler.deviceAssetUid`). Until the model is in, and with
`deviceLens` off, the unit 128 offsets apply. A lens under the turret head bone turns about the head's origin by the
view's turn from rest: eye = pos + m·pivot + (G(look)·G(rest)⁻¹)·m·(lens − pivot), where G is the unit 128 gimbal.
So Evil Eye's eye stays 0.112 m from the head pivot and moves with the head.

Map security cameras have no gadget model (the dome is a map prop), so `SECURITY_LENS` stays.

## Turret heads

`headDelta(kind, mount, look)` is the head rotation in the model frame. For the gimbal kinds it is
m⁻¹·G(look)·G(rest)⁻¹·m, the same turn the view makes. For map security cameras it is Rz(yaw)·Rx(pitch).

Evil Eye's head is the bone `b_998125F3`: 4794 vertices of the ball head plus the lens glass are skinned to it and
its children. The base (`b_00F626AA`) and the shutter (`b_E680CBE2`) are not. `devices.ts` turns that bone:
bone = parent⁻¹ · delta · parent · bind. The look angles come from `deviceLookTimeline`, which collects every player's
look samples inside their viewing spans of the device:

- When two players are on the device at once, the one who came on last holds it. Their samples do not mix.
- Samples up to 0.25 s apart are blended. Across longer gaps the last one is held.
- Before anyone looks through the device, the head is at rest.

The gadget merge (unit 105) leaves skinned models alone; the head bone is also passed as a spin node, so a static
turret model would keep its head out of the merge.

**Not turned:**

- Black Eye: the bones under the lens (`b_49488526` → `b_2697C862`) are not a pan/tilt pair we can identify.
- Bulletproof Camera: its lens is not under its one small bone (`b_71F7C1FF`).
- Map security camera domes: they are map scene placements (meshes `22439858489` / `22439858518`), drawn in the map
  batches. Turning one would need a per-camera copy of the prop outside the batches. `headDelta('security', …)` is
  ready for it.

## FOV and the feed overlay

- **FOV.** `DEVICE_FOV_DEG` (per device view kind) and `deviceFov()` are in place, and empty. The replay has no
  device FOV (unit 128). We found no FOV value in any record we decode, and no settings file with one. Device views
  keep the viewer's FOV.
- **Overlay.** The game's camera feed (HUD frame, tint, noise) is not drawn. The GUI catalog (unit 08) holds the
  game's GUI images by uid only, with no names; finding the feed's art means going through the contact sheets by
  eye. That is not done. Its draw state (tint strength, noise) is not in the files we decode either.

## In the app (spec 128)

Measured on real rounds, with all three runs per case in one launch:

- unit 25: `deviceViews` off;
- unit 128: `deviceViews` on, the unit 152 switches off;
- unit 152: everything on.

Two rounds, 6 cases per device kind (mid-span times, spans with look angles first):

- **Evil Eye round**: Match-2026-11-24_19-34-47 R04 (24 cases; the gadget cameras are all Evil Eyes). Passed,
  4.8 min.
- **Drone pan round**: Match-2026-11-22_16-44-50 R01 (6 drone cases; the 3 gadget cameras are Bulletproof Cameras).
  Passed, 4.1 min.

| Kind                       | Eye to device, unit 128 → 152       | Heading change from unit 128  | Blocked, 128 → 152 | Median clearance, 128 → 152 | Heads turned   |
| -------------------------- | ----------------------------------- | ----------------------------- | ------------------ | --------------------------- | -------------- |
| Evil Eye                   | 0.090 → 0.198 m (median, max 0.228) | 0 of 6                        | 0 → 0              | 5.93 → 5.92 m               | 5 of 6         |
| Bulletproof Camera         | 0.090 → 0.109 m (max)               | 0 of 3                        | 0 → 0              | 4.61 → 4.36 m               | none (no head) |
| Drone (pan round)          | 0.026 → 0.026 m                     | 5 of 6, up to 20°             | 2 → 2              | 1.16 → 1.16 m               | n/a            |
| Drone (Evil Eye round)     | 0.026 → 0.026 m                     | 0 of 6 (no pans in its spans) | 0 → 0              | 4.18 → 4.18 m               | n/a            |
| Black Eye, security camera | unchanged                           | 0                             | unchanged          | unchanged                   | n/a            |

How the views changed (the screenshots were checked by eye; they stay in `%TEMP%` and are never committed):

- **Evil Eye.** Unit 128 and 152 show the same view, moved slightly by the parallax of the new lens position.
- **Drones.** The view pans sideways, the way the player panned the parked drone.
- Nothing else in the picture changed.

The heads switch only changes Evil Eye models in the world, and only two corpus rounds have one (the two above;
none of spec 86's look-parity rounds). So spec 86 was not rerun for this unit.

## Tests

- **`camera/deviceView.test.ts`**:
  - drone pan: body yaw + look yaw, with the eye still on the body lens;
  - the lens without a pivot, and the turret lens about its pivot;
  - `headDelta` turns the rest axis onto the view (wall, ceiling, tilted mounts);
  - `deviceLookTimeline`, including two viewers at once;
  - `deviceLookAt`: at rest before the first sample, blended, held;
  - the switches, and `deviceFov`.
- **`camera/sampler.test.ts`**:
  - a parked drone pans (switch off: body yaw);
  - a pan from before the drone drove off is dropped;
  - the eye moves onto a registered model lens (switch off: unit 128's offset).
- **`characters/devices.test.ts`**: `modelLens` on an Evil Eye-like bone tree (lens and pivot) and on a fixed camera.
- **`e2e/128-device-cameras.spec.ts`**: a third run per case (unit 128 without the unit 152 switches). It reports the
  heading change from unit 128, the eye distance and the head turn (`devices` hook `head`, deg). It checks that the
  head is at rest with the switches off and that the eye stays within 0.3 m of a gadget camera (Evil Eye's lens is
  0.21 m out).
