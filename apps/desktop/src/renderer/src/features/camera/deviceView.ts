/**
 * Device POV geometry (unit 128): where a drone, security camera, Black Eye or placed gadget camera looks
 * from and which way, given the replay device pose and the possession look angles (rec-format.md §3).
 *
 * Measured on corpus rounds of 5 maps against the real map geometry (docs/units/128-device-cameras.md):
 *
 *  - **Map security cameras** (spawned with the map, `gadget: 'security_camera'`): the mount is a yaw-only
 *    quaternion and the view is mount × Rz(yaw) · Rx(pitch), pitch + = up. The dome prop of the map hangs
 *    below the mount point (mesh z −0.215 … 0), so the lens sits inside the dome, `SECURITY_LENS` below
 *    the mount instead of on the ceiling plane.
 *  - **Black Eye and placed gadget cameras** (Bulletproof Camera, Evil Eye …): the device sits on a surface
 *    with its +Z axis out of it (the model's lens bone is on +Z). The look angles are a gravity-aligned
 *    gimbal around that rest direction: heading = heading(+Z) + yaw, elevation = elevation(+Z) + pitch,
 *    no roll (when +Z is vertical, the heading comes from the device's −Y axis). The full device quaternion
 *    (the previous model) looks along the surface, rolled upside down on ceilings.
 *  - **Drones**: the replay quaternion is yaw only; the camera pitch is the look pitch when the viewer sends
 *    one. The lens bone of the drone model (`b_6E33F3D7`) sits 2.5 cm forward of and 0.7 cm below the
 *    drone origin, which rides 6–7 cm above the floor: the drone camera is ≈ 6 cm above the floor.
 *
 * Everything here is pure; `deviceViewFlags.model = false` (`engine.experiment({ deviceViews: false })`)
 * restores the previous model for A/B comparisons.
 */
import { type Quat, quatFromYawPitch, quatMultiply, quatRotate, type Vec3 } from '@r6/shared';

export const deviceViewFlags = { model: true };

/** Drone lens bone in the drone frame (x right, y forward, z up), m. */
export const DRONE_LENS: Readonly<Vec3> = [0, 0.025, -0.007];
/** Previous model: drone camera this far above the drone origin (m). */
export const DRONE_EYE_LEGACY = 0.12;
/** Security camera lens in the mount frame: the centre of the dome below the ceiling plate (m). */
export const SECURITY_LENS: Readonly<Vec3> = [0, 0, -0.12];
/** Black Eye lens: on the +Z pole of the 6.2 cm sphere (model bone `b_6E33F3D7`), m along the rest axis. */
export const BLACK_EYE_LENS = 0.059;
/** Placed gadget cameras (Bulletproof Camera 0.08 m, Evil Eye 0.21 m): lens out along the rest axis (m). */
export const GADGET_CAM_LENS = 0.09;
/** The rest axis counts as vertical below this horizontal length: heading from the device's −Y axis. */
export const REST_VERTICAL_XY = 0.2;
/** Elevation limit of the gimbal (just short of straight up / down, no flip over the pole). */
const MAX_ELEVATION = Math.PI / 2 - 1e-3;

export type DeviceViewKind = 'drone' | 'security' | 'blackEye' | 'gadgetCamera' | 'other';

export interface LookAngles {
  yaw: number;
  pitch: number;
}

const heading = (v: Readonly<Vec3>): number => Math.atan2(-v[0], v[1]);

/**
 * Gravity-aligned gimbal around a rest direction: heading(rest) + yaw, elevation(rest) + pitch, no roll.
 * `mount` gives the rest axis (+Z) and, when that is vertical, the heading axis (−Y).
 */
export function gimbalQuat(mount: Readonly<Quat>, look: LookAngles | undefined): Quat {
  const rest = quatRotate(mount, [0, 0, 1]);
  const h = Math.hypot(rest[0], rest[1]);
  const h0 = h > REST_VERTICAL_XY ? heading(rest) : heading(quatRotate(mount, [0, -1, 0]));
  const e0 = Math.asin(Math.max(-1, Math.min(1, rest[2])));
  const yaw = look?.yaw ?? 0;
  const pitch = look?.pitch ?? 0;
  const e = Math.max(-MAX_ELEVATION, Math.min(MAX_ELEVATION, e0 + pitch));
  return quatFromYawPitch(h0 + yaw, e);
}

/** Eye and view quaternion of a device POV (new model). `bodyYaw` is the drone's heading. */
export function devicePose(
  kind: DeviceViewKind,
  pos: Readonly<Vec3>,
  mount: Readonly<Quat> | undefined,
  look: LookAngles | undefined,
  drone?: { yaw: number; pitch: number },
): { eye: Vec3; q: Quat } {
  const m: Quat = mount ? [mount[0], mount[1], mount[2], mount[3]] : [0, 0, 0, 1];
  const add = (o: Readonly<Vec3>): Vec3 => [pos[0] + o[0], pos[1] + o[1], pos[2] + o[2]];
  switch (kind) {
    case 'drone': {
      const yaw = drone?.yaw ?? 0;
      return {
        eye: add(quatRotate(quatFromYawPitch(yaw, 0), DRONE_LENS)),
        q: quatFromYawPitch(yaw, drone?.pitch ?? 0),
      };
    }
    case 'security':
      return {
        eye: add(quatRotate(m, SECURITY_LENS)),
        q: look ? quatMultiply(m, quatFromYawPitch(look.yaw, look.pitch)) : m,
      };
    case 'blackEye':
    case 'gadgetCamera': {
      const rest = quatRotate(m, [0, 0, 1]);
      const lens = kind === 'blackEye' ? BLACK_EYE_LENS : GADGET_CAM_LENS;
      return { eye: add([rest[0] * lens, rest[1] * lens, rest[2] * lens]), q: gimbalQuat(m, look) };
    }
    default:
      return { eye: add([0, 0, 0.1]), q: m };
  }
}
