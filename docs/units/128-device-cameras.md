# Unit 128: security cameras, drones and Black Eye

Branch `fix/128-device-cameras`. Goal: the views through map security cameras, Black Eyes, placed gadget
cameras (Bulletproof Camera, Evil Eye, …) and drones look out of the device the way the game does: the
right spot, direction, look limits and FOV. The device models should be there and in the right place.

| Switch        | Default | What                                                                                                                                                                                                |
| ------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deviceViews` | on      | Device POVs from the unit 128 model (`camera/deviceView.ts`): the eye sits on each device's lens, and Black Eyes and gadget cameras look through a gravity-levelled gimbal. Off: the unit 25 rules. |

`engine.experiment({ reset: true })` turns it back on, and `engine.experiment` reports it. It changes only the
picture while a device is viewed (`device` mode, or `fpv` while the followed player looks through a device).
The main scene is not touched.

## How it was measured

The probes ran on the local corpus, 148 rounds of the seven maps with a built map scene: Fortress, Clubhouse,
Chalet, Villa, Calypso Casino, Kanal and Outback.

- **Offline probes.** The rounds were decoded with `@r6/rec-parser`, and rays were cast from each candidate eye
  into the built map scene (`scripts/accuracy/mapRaycaster.ts`, opaque geometry).
- **Measures per viewing sample.**
  - _Blocked_: the forward ray hits the map within 1 m. A camera looking into its own wall or ceiling is
    blocked.
  - _On enemy_: the forward ray passes within 1 m of an enemy pawn before it hits the map.
- **Comparison.** Each candidate frame convention was scored over the same samples.
- **In the app.** `e2e/128-device-cameras.spec.ts` measures the views on a real round, with both models in the
  same launch.

## Findings

### Decode (no change)

- **Viewing spans resolve.** Possession `0x100` (Y11S4: `0x40`) spans resolve to a device track in nearly every
  round: 48/48 and 155/155 on two reference rounds, and 31/34 at worst.
- **No gaps on switching.** Switching between cameras leaves no gap: of 1732 gaps between consecutive spans,
  1234 are under 0.1 s, and the median is 0.
- **No zoom or FOV.** The replay carries no zoom or FOV for device views. The possession flags `0x01` and `0x02`
  carry no payload. While the player looks through a device, the pawn sends no view samples. The device FOV
  therefore stays the viewer's FOV setting, as before.

### Security cameras

**View direction (kept).** The look angles are mount-relative: mount × Rz(yaw) · Rx(pitch), pitch + = up.

| Convention                         | Forward rays blocked | Median clearance |
| ---------------------------------- | -------------------- | ---------------- |
| mount × Rz(yaw) · Rx(pitch) (kept) | 0 %                  | 7.9 m            |
| pitch flipped                      | 32 %                 | n/a              |
| world frame                        | 50 %                 | n/a              |

- The yaw sign + puts 44 samples on an enemy, against 6 for −.
- Pitch is often at its default of −10°.

**View origin (changed).** The device position is the mount point on the ceiling plate. The map's camera prop
is a dome that hangs below it:

- mesh `22439858489` reaches z −0.115;
- mesh `22439858518` reaches z −0.215;
- both are ±0.15 m wide.

The old eye sat on the ceiling plane. The new eye is the dome's centre, `SECURITY_LENS` = 0.12 m below the
mount (along the mount's −Z).

**Models (no change).** On every built map, each viewed camera has the map's dome prop at exactly the replay
position, with the same rotation. Each map has one more camera entity: it has an identity rotation, sits away
from the playable area or at the map origin, and has no prop. Examples:

- Villa `409325901323` at (53, −9.9, 34.6);
- Kanal at (−50, −120, 0);
- Chalet at (−3.7, 7.9, 0).

None of the 148 rounds views it. It is a placeholder, not a missing model.

### Black Eye

The device quaternion is the gadget stuck to a surface: device +Z points out of the surface, which lies
0.05 m along −Z. The model's lens bone `b_6E33F3D7` sits at (0, 0, 0.059).

**Old model.** The view used the full device quaternion. It looked along the surface, and on ceilings it was
upside down:

- 86 % of forward rays were blocked within 1 m;
- 0 samples were on an enemy.

**New model.** The look angles are a gravity-levelled gimbal around the rest direction +Z:

- heading = heading(+Z) + yaw;
- elevation = elevation(+Z) + pitch;
- no roll;
- when +Z is near vertical (|xy| < 0.2), the heading comes from device −Y.

| Black Eye model (3899 samples, 5 maps)            | Blocked | On enemy |
| ------------------------------------------------- | ------- | -------- |
| device quaternion (unit 25)                       | 86 %    | 0        |
| mount-relative cube-group conventions, best       | 36 %    | n/a      |
| gimbal, other heading axes on floors and ceilings | 9–18 %  | n/a      |
| gimbal, rest +Z, heading −Y (unit 128)            | 6 %     | 673      |

The pitch semantics match the gimbal:

| Surface | Pitch                                 | Yaw range |
| ------- | ------------------------------------- | --------- |
| Wall    | negative (looking down into the room) | ±90°      |
| Ceiling | +57..+77° (from straight down)        | ±180°     |
| Floor   | −90°                                  | n/a       |

The eye now sits on the lens, 0.059 m out along +Z.

### Placed gadget cameras

The cameras checked are the Bulletproof Camera (uids `238373641466`, `391047592736`, `393596493148`,
`394148827633`) and Evil Eye (`238373641564`). The same gimbal with rest +Z fits them; the old view was
mount × look.

| Gadget             | Old: blocked | Old: on enemy | New: blocked | New: on enemy |
| ------------------ | ------------ | ------------- | ------------ | ------------- |
| Bulletproof Camera | 7–93 %       | 0             | 0–9 %        | 38 / 67 / 143 |
| Evil Eye           | 73 %, 63 %   | n/a           | 5 %, 46 %    | n/a           |

The lens bone is at (0, −0.078, 0.077) on the Bulletproof Camera and about (0, 0.057, 0.214) on Evil Eye. One
generic offset, `GADGET_CAM_LENS` = 0.09 m along +Z, is used for both.

### Drones

- **Pose data.** The drone origin rides 0.067 m above the floor (median). The quaternion is yaw only.
- **View origin (changed).** The lens bone of the drone model (`407956311111`, `b_6E33F3D7`) is at
  (0.0013, 0.025, −0.007) from the body. The eye is now `DRONE_LENS` = (0, 0.025, −0.007) in the drone frame,
  about 6 cm above the floor. Unit 25 lifted it 0.12 m, to about 19 cm.
- **Look angles (unchanged).** Look angles exist in only 10–30 % of drone spans, mostly from viewers who do not
  own the drone. Their yaw stays within ±45° and their pitch within −35..+20°. Whether the game adds the look
  yaw to the body yaw does not have one answer across maps: it fits some rounds and not others. So the view
  keeps the body yaw plus the look pitch.

## In the app (spec 128)

The reference round was Villa (2026-11-22 R02; the second run, with the device position interpolated, gave the same numbers except the drone eye distances). It had 24 viewing spans: 6 per device kind, from 4 viewers. Each one
was measured with `deviceViews` off (before) and on (after) in one launch. _Blocked_ means the forward ray
(`engine.raycast`) hits within 0.5 m. _Upright_ means the view's up vector has z > 0.9. FOV was 60° throughout,
which is the viewer setting.

| Kind              | Eye to device, before → after | Upright, before → after | Blocked, before → after                          | Median clearance, before → after |
| ----------------- | ----------------------------- | ----------------------- | ------------------------------------------------ | -------------------------------- |
| Security camera   | 0 → 0.12 m                    | 5/6 → 5/6               | 6/6 → 6/6 (glass dome); from 0.2 m out 0/6 → 0/6 | 0.0004 → 0.095 m (dome)          |
| Black Eye         | 0 → 0.059 m                   | 2/6 → 6/6               | 6/6 → 2/6                                        | 0.12 → 9.5 m                     |
| Placed gadget cam | 0 → 0.09 m                    | 0/6 → 5/6               | 6/6 → 0/6                                        | 0.0014 → 5.6 m                   |
| Drone             | 0.12 → 0.027 m (max)          | 5/6 → 5/6               | 2/6 → 1/6                                        | 3.0 → 1.8 m                      |

What the numbers mean, kind by kind:

- **Security cameras.**
  - _Before_: the centre pixel was the map chunk that holds the camera's own housing (`chunk:0`), at 0.0004 m. In
    the screenshots, a flat tan surface covered half the picture or more.
  - _After_: the centre pixel is the room or the outdoor scene behind it.
  - _Why it still counts as blocked_: the forward ray now first hits the dome's glass at about 0.095 m. The glass
    is not opaque in the picture.
  - _The `clearPast` column_ in the spec measures the same ray from 0.2 m out, to skip the glass.
- **Black Eye.**
  - _Before_: the picture was rolled 90° or upside down, and looked into the surface the gadget is stuck to.
  - _After_: upright views into the room.
  - _The two remaining blocked samples_ are one floor Black Eye looking at a crate 0.45 m away.
- **Gadget cameras.** Before, every view looked into the wall the camera is mounted on. After, every view looks
  into the room.
- **Drones.**
  - _Eye height_: the eye is now about 6 cm above the floor instead of about 19 cm.
  - _Eye distance_: at most 0.027 m from the drone position interpolated at the view's time. The first run took
    the previous sample instead, up to 0.17 m behind a fast drone, and failed the 0.15 m check on that.

The screenshots were checked by eye. They show real names in the HUD unless "Hide player names" is on (the spec
turns it on) and are never committed.

## Still not like the game

[Unit 152](152-device-cameras.md) took up this list. Status:

- **Drone look yaw**: done. Look samples come only while the drone is parked, so the yaw pans the camera on the
  body (`droneLookYaw`).
- **Evil Eye lens**: done. Every gadget camera's eye is on the model's own lens bone, and Evil Eye's lens turns
  with its head (`deviceLens`).
- **Static heads**: Evil Eye's head turns in the world (`deviceHeads`). Still static:
  - the map security camera domes, which are map scene placements;
  - Black Eye and the Bulletproof Camera, which have no identifiable pan/tilt bone.
- **No camera-feed overlay**: still open. The GUI catalog has no names to find the feed art by.
- **FOV**: still the viewer's. `DEVICE_FOV_DEG` is ready for the game's values, which are not known.
- **Placeholder camera**: the placeholder map camera per map is still a device track. Nothing draws a model for
  it, since there is none.

## Tests

- **`camera/deviceView.test.ts`.** The gimbal on walls, ceilings and floors: rest direction, yaw limits, pitch
  clamp, upright with no roll. Also the lens offsets per device kind.
- **`camera/sampler.test.ts`.**
  - drone eye on the lens, and `deviceViews` off restores +0.12 m;
  - security eye below the mount, and the kind resolves to `security`;
  - a ceiling Black Eye looks down, upright, where the old model was upside down.
- **`camera/controllers.test.ts`.** A dead player on a security camera sees from the lens.
- **`e2e/128-device-cameras.spec.ts` (real data).** Covers each device kind, both models, in one launch.
  - What it measures per case: eye to device distance, up vector, forward clearance (`engine.raycast`), centre
    pick and FOV.
  - What it asserts on the new model:
    - the eye is within 0.15 m of the device;
    - the FOV is within 20–120°;
    - camera views are upright;
    - Black Eye views are blocked no more often than before.
  - How to run it:
    `R6_REAL=1 R6_128_ROUND=<.rec> R6_128_CACHE=<asset cache> bun run --cwd apps/desktop e2e 128-device-cameras.spec.ts`.
  - Its outputs: the report goes to `%TEMP%\r6-e2e\128\<round>.json`, and the screenshots (`R6_128_SHOTS=1`) are
    for local use only.
