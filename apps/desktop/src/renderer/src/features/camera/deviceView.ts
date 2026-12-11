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
 * Unit 152 (docs/units/152-device-cameras.md) on top:
 *
 *  - **Drone look yaw**: possession look angles on a drone come only while the drone body is parked (its yaw
 *    never changes in those spans, 166 spans of 30 rounds), start near 0 and stay within ±90°: the camera pans
 *    on the parked drone. The view yaw is the body yaw + the look yaw.
 *  - **Lens from the model**: each gadget model has the game's lens bone (`b_6E33F3D7`); its bind position is
 *    the eye (`registerDeviceLens`, read when the model loads). A turret (Evil Eye) has its lens under the head
 *    bone (`b_998125F3`): the head turns about its pivot with the view, and the lens with it.
 *  - **Heads**: the same rotation (`headDelta`) turns the head bone of the 3D model in the world view, held
 *    from the device's last look sample (`deviceLookTimeline`) while nobody looks through it.
 *  - **FOV**: `DEVICE_FOV_DEG` per device kind; empty, since neither the replay nor the files we decode carry
 *    the game's device FOV, so device views keep the viewer's FOV.
 *
 * Everything here is pure; `deviceViewFlags.model = false` (`engine.experiment({ deviceViews: false })`)
 * restores the previous model for A/B comparisons, and the unit 152 switches (`droneLookYaw`, `deviceLens`,
 * `deviceHeads`) turn off one change each.
 */
import {
  lerpAngle,
  lowerIndex,
  type Quat,
  quatFromYawPitch,
  quatMultiply,
  quatRotate,
  type RoundData,
  type U64,
  type Vec3,
} from '@r6/shared';

export const deviceViewFlags = {
  /** Unit 128 device model (false: unit 25's). */
  model: true,
  /** Unit 152: a drone view adds the possession look yaw to the body yaw. */
  droneLookYaw: true,
  /** Unit 152: the eye on the model's own lens bone (and turret pivot) when the model is loaded. */
  lens: true,
  /** Unit 152: turret heads of the world models turn with the look angles. */
  heads: true,
};

const FLAG_DEFAULTS = { ...deviceViewFlags };

/** `engine.experiment` switches of the device views: `deviceViews`, `droneLookYaw`, `deviceLens`, `deviceHeads`. */
export function applyDeviceViewExperiment(o: Record<string, unknown>): void {
  if (o.reset === true) Object.assign(deviceViewFlags, FLAG_DEFAULTS);
  if (typeof o.deviceViews === 'boolean') deviceViewFlags.model = o.deviceViews;
  if (typeof o.droneLookYaw === 'boolean') deviceViewFlags.droneLookYaw = o.droneLookYaw;
  if (typeof o.deviceLens === 'boolean') deviceViewFlags.lens = o.deviceLens;
  if (typeof o.deviceHeads === 'boolean') deviceViewFlags.heads = o.deviceHeads;
}

/** The device view switches as `engine.experiment` reports them. */
export function deviceViewExperimentState(): Record<string, boolean> {
  return {
    deviceViews: deviceViewFlags.model,
    droneLookYaw: deviceViewFlags.droneLookYaw,
    deviceLens: deviceViewFlags.lens,
    deviceHeads: deviceViewFlags.heads,
  };
}

/** The game's lens bone in every device model (drone, Black Eye, Bulletproof Camera, Evil Eye …). */
export const LENS_BONE = 'b_6E33F3D7';
/** The head bone of a turret camera (Evil Eye): the lens hangs under it and it turns about its own origin. */
export const TURRET_HEAD_BONE = 'b_998125F3';

/** Where a device model's lens is, in the model frame (m): the lens bone and, for a turret, the head pivot. */
export interface DeviceLens {
  lens: Vec3;
  pivot?: Vec3;
}

const lenses = new Map<U64, DeviceLens>();

/** Records the lens of a loaded gadget model (spawn resource uid). */
export function registerDeviceLens(assetUid: U64, lens: DeviceLens): void {
  lenses.set(assetUid, lens);
}

/** The lens of a loaded gadget model, if known. */
export function deviceLens(assetUid: U64 | undefined): DeviceLens | undefined {
  return assetUid ? lenses.get(assetUid) : undefined;
}

export function clearDeviceLenses(): void {
  lenses.clear();
}

/**
 * The game's vertical FOV (deg) per device view kind. Empty: the replay has no device FOV (unit 128), and the
 * value is not in any record we decode, so every device view uses the viewer's FOV. Fill it once it is known.
 */
export const DEVICE_FOV_DEG: Partial<Record<DeviceViewKind, number>> = {};

/** Vertical FOV of a device view: the game's for the kind when known, else the viewer's. */
export function deviceFov(kind: DeviceViewKind, viewerFovDeg: number): number {
  return DEVICE_FOV_DEG[kind] ?? viewerFovDeg;
}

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
const conj = (q: Readonly<Quat>): Quat => [-q[0], -q[1], -q[2], q[3]];
const IDENTITY: Readonly<Quat> = [0, 0, 0, 1];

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

/**
 * The rotation a device's turning head makes for look angles, in the device (model) frame: map security camera
 * Rz(yaw) · Rx(pitch); Black Eye and gadget cameras the gimbal turn from rest, m⁻¹ · G(look) · G(rest)⁻¹ · m.
 * Identity without look angles and for other kinds.
 */
export function headDelta(
  kind: DeviceViewKind,
  mount: Readonly<Quat> | undefined,
  look: LookAngles | undefined,
): Quat {
  if (!look) return [0, 0, 0, 1];
  const m: Readonly<Quat> = mount ?? IDENTITY;
  switch (kind) {
    case 'security':
      return quatFromYawPitch(look.yaw, look.pitch);
    case 'blackEye':
    case 'gadgetCamera': {
      const turn = quatMultiply(gimbalQuat(m, look), conj(gimbalQuat(m, undefined)));
      return quatMultiply(quatMultiply(conj(m), turn), m);
    }
    default:
      return [0, 0, 0, 1];
  }
}

/** Eye and view quaternion of a device POV (new model). `drone.yaw` is the drone's heading. */
export function devicePose(
  kind: DeviceViewKind,
  pos: Readonly<Vec3>,
  mount: Readonly<Quat> | undefined,
  look: LookAngles | undefined,
  drone?: { yaw: number; pitch: number; lookYaw?: number },
  lens?: DeviceLens,
): { eye: Vec3; q: Quat } {
  const m: Quat = mount ? [mount[0], mount[1], mount[2], mount[3]] : [0, 0, 0, 1];
  const add = (o: Readonly<Vec3>): Vec3 => [pos[0] + o[0], pos[1] + o[1], pos[2] + o[2]];
  switch (kind) {
    case 'drone': {
      const yaw = drone?.yaw ?? 0;
      return {
        // the lens is on the body: it turns with the body, the camera pans on it
        eye: add(quatRotate(quatFromYawPitch(yaw, 0), lens?.lens ?? DRONE_LENS)),
        q: quatFromYawPitch(yaw + (drone?.lookYaw ?? 0), drone?.pitch ?? 0),
      };
    }
    case 'security':
      return {
        eye: add(quatRotate(m, SECURITY_LENS)),
        q: look ? quatMultiply(m, quatFromYawPitch(look.yaw, look.pitch)) : m,
      };
    case 'blackEye':
    case 'gadgetCamera': {
      const q = gimbalQuat(m, look);
      if (lens?.pivot) {
        // turret: the head turns about its pivot by the view's turn from rest, the lens with it
        const turn = quatMultiply(q, conj(gimbalQuat(m, undefined)));
        const arm: Vec3 = [
          lens.lens[0] - lens.pivot[0],
          lens.lens[1] - lens.pivot[1],
          lens.lens[2] - lens.pivot[2],
        ];
        const p = quatRotate(m, lens.pivot);
        const a = quatRotate(turn, quatRotate(m, arm));
        return { eye: add([p[0] + a[0], p[1] + a[1], p[2] + a[2]]), q };
      }
      if (lens) return { eye: add(quatRotate(m, lens.lens)), q };
      const rest = quatRotate(m, [0, 0, 1]);
      const l = kind === 'blackEye' ? BLACK_EYE_LENS : GADGET_CAM_LENS;
      return { eye: add([rest[0] * l, rest[1] * l, rest[2] * l]), q };
    }
    default:
      return { eye: add([0, 0, 0.1]), q: m };
  }
}

/** Look samples of one device over the round, from every player who looked through it (time order). */
export interface DeviceLookTrack {
  t: number[];
  yaw: number[];
  pitch: number[];
}

/**
 * Unit 152: per device entity, the possession look angles of the players viewing it (rec-format.md §3), in
 * time order: what turns the device's head in the world view.
 */
export function deviceLookTimeline(round: Pick<RoundData, 'tracks'>): Map<U64, DeviceLookTrack> {
  type Span = { start: number; end: number; samples: { t: number; yaw: number; pitch: number }[] };
  const spans = new Map<U64, Span[]>();
  for (const tr of round.tracks) {
    const la = tr?.lookAngles;
    if (!la?.t.length || !tr.viewing?.length) continue;
    for (const s of tr.viewing) {
      if (!s.entityId || s.entityId === '0') continue;
      const span: Span = { start: s.start, end: s.end ?? Number.POSITIVE_INFINITY, samples: [] };
      for (
        let i = Math.max(0, lowerIndex(la.t, s.start - 1e-3) + 1);
        i < la.t.length && la.t[i] < span.end;
        i++
      )
        span.samples.push({ t: la.t[i], yaw: la.yaw[i], pitch: la.pitch[i] });
      if (!span.samples.length) continue;
      const list = spans.get(s.entityId);
      if (list) list.push(span);
      else spans.set(s.entityId, [span]);
    }
  }
  const out = new Map<U64, DeviceLookTrack>();
  for (const [id, list] of spans) {
    // two players on the same device at once: the one who came on last holds it (no blending between them)
    const kept: { t: number; yaw: number; pitch: number }[] = [];
    for (const sp of list)
      for (const x of sp.samples)
        if (!list.some((o) => o !== sp && o.start > sp.start && o.start <= x.t && x.t < o.end)) kept.push(x);
    kept.sort((a, b) => a.t - b.t);
    out.set(id, { t: kept.map((x) => x.t), yaw: kept.map((x) => x.yaw), pitch: kept.map((x) => x.pitch) });
  }
  return out;
}

/** Look samples further apart than this are not blended (another viewer, another span): hold the earlier one. */
export const LOOK_BLEND_GAP = 0.25;

/**
 * The device's look angles at t: blended between close samples, else held from the last one; undefined (the
 * head at rest) before anyone has looked through it.
 */
export function deviceLookAt(track: DeviceLookTrack | undefined, t: number): LookAngles | undefined {
  if (!track?.t.length) return undefined;
  const i = lowerIndex(track.t, t);
  if (i < 0) return undefined;
  const j = i + 1;
  if (j >= track.t.length || track.t[j] - track.t[i] > LOOK_BLEND_GAP)
    return { yaw: track.yaw[i], pitch: track.pitch[i] };
  const u = Math.max(0, Math.min(1, (t - track.t[i]) / (track.t[j] - track.t[i])));
  return {
    yaw: lerpAngle(track.yaw[i], track.yaw[j], u),
    pitch: track.pitch[i] + (track.pitch[j] - track.pitch[i]) * u,
  };
}
