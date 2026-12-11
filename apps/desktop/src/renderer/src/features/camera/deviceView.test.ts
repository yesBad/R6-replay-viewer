import { angleBetween, type Quat, quatFromYawPitch, quatMultiply, quatRotate, type Vec3 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  applyDeviceViewExperiment,
  BLACK_EYE_LENS,
  DEVICE_FOV_DEG,
  DRONE_LENS,
  deviceFov,
  deviceLookAt,
  deviceLookTimeline,
  devicePose,
  deviceViewExperimentState,
  deviceViewFlags,
  GADGET_CAM_LENS,
  gimbalQuat,
  headDelta,
  LOOK_BLEND_GAP,
  SECURITY_LENS,
} from './deviceView';

const DEG = Math.PI / 180;
const fwd = (q: Quat): Vec3 => quatRotate(q, [0, 1, 0]);
const up = (q: Quat): Vec3 => quatRotate(q, [0, 0, 1]);
const right = (q: Quat): Vec3 => quatRotate(q, [1, 0, 0]);
const elevation = (v: Vec3) => Math.asin(v[2]) / DEG;
const heading = (v: Vec3) => Math.atan2(-v[0], v[1]) / DEG;
/** Rotation taking +Z to `n` (shortest arc), then a spin about `n`. */
function mountFor(n: Vec3, spin = 0): Quat {
  const z: Vec3 = [0, 0, 1];
  const c = z[0] * n[0] + z[1] * n[1] + z[2] * n[2];
  let q: Quat;
  if (c < -0.9999) q = [1, 0, 0, 0];
  else {
    const ax: Vec3 = [z[1] * n[2] - z[2] * n[1], z[2] * n[0] - z[0] * n[2], z[0] * n[1] - z[1] * n[0]];
    const w = 1 + c;
    const l = Math.hypot(ax[0], ax[1], ax[2], w);
    q = [ax[0] / l, ax[1] / l, ax[2] / l, w / l];
  }
  return quatMultiply(q, [0, 0, Math.sin(spin / 2), Math.cos(spin / 2)]);
}

describe('gimbalQuat (Black Eye / gadget cameras)', () => {
  it('rests along the device +Z, out of the surface', () => {
    for (const n of [
      [1, 0, 0],
      [0, -1, 0],
      [0.6, 0.8, 0],
    ] as Vec3[]) {
      const q = gimbalQuat(mountFor(n, 0.7), { yaw: 0, pitch: 0 });
      expect(angleBetween(fwd(q), n)).toBeLessThan(0.01 * DEG);
      expect(up(q)[2]).toBeGreaterThan(0.999); // level horizon
    }
  });

  it('wall: yaw turns about world up (±90° reaches the wall plane), pitch tilts from the horizon', () => {
    const m = mountFor([1, 0, 0], 1.1);
    const side = fwd(gimbalQuat(m, { yaw: 90 * DEG, pitch: 0 }));
    expect(Math.abs(side[0])).toBeLessThan(1e-6); // parallel to the wall
    expect(side[2]).toBeCloseTo(0, 6);
    const down = fwd(gimbalQuat(m, { yaw: 0, pitch: -40 * DEG }));
    expect(elevation(down)).toBeCloseTo(-40, 4);
    expect(heading(down)).toBeCloseTo(heading([1, 0, 0]), 4);
  });

  it('ceiling (+Z down): pitch raises the view from straight down, heading from the device −Y', () => {
    const m = mountFor([0, 0, -1], 0.4);
    const rest = fwd(gimbalQuat(m, { yaw: 0, pitch: 0 }));
    expect(elevation(rest)).toBeLessThan(-89);
    const q = gimbalQuat(m, { yaw: 30 * DEG, pitch: 60 * DEG });
    expect(elevation(fwd(q))).toBeCloseTo(-30, 3);
    const h0 = heading(quatRotate(m, [0, -1, 0]));
    expect(((heading(fwd(q)) - h0 - 30 + 540) % 360) - 180).toBeCloseTo(0, 3);
    expect(up(q)[2]).toBeGreaterThan(0); // upright, not upside down like the device quaternion
    expect(right(q)[2]).toBeCloseTo(0, 6); // no roll
  });

  it('floor (+Z up): pitch −90° looks along the floor; the elevation never flips over the pole', () => {
    const m = mountFor([0, 0, 1], -0.3);
    expect(elevation(fwd(gimbalQuat(m, { yaw: 0, pitch: -90 * DEG })))).toBeCloseTo(0, 3);
    expect(elevation(fwd(gimbalQuat(m, { yaw: 0, pitch: 20 * DEG })))).toBeGreaterThan(89.9);
  });
});

describe('devicePose', () => {
  it('drone: lens bone 2.5 cm ahead and 0.7 cm below the origin, turned with the drone', () => {
    const yaw = 90 * DEG; // facing −X
    const p = devicePose('drone', [10, 20, 1.067], [0, 0, 0, 1], undefined, { yaw, pitch: -0.2 });
    expect(p.eye[0]).toBeCloseTo(10 - DRONE_LENS[1], 6);
    expect(p.eye[1]).toBeCloseTo(20, 6);
    expect(p.eye[2]).toBeCloseTo(1.067 + DRONE_LENS[2], 6); // ≈ 6 cm above a floor at z = 1
    expect(angleBetween(fwd(p.q), fwd(quatFromYawPitch(yaw, -0.2)))).toBeLessThan(1e-6);
  });

  it('security camera: eye in the dome below the mount, view = mount × look', () => {
    const mount = quatFromYawPitch(0.8, 0);
    const look = { yaw: 0.3, pitch: -0.25 };
    const p = devicePose('security', [1, 2, 3], mount, look);
    expect(p.eye).toEqual([1, 2, 3 + SECURITY_LENS[2]]);
    const expected = quatMultiply(mount, quatFromYawPitch(0.3, -0.25));
    expect(angleBetween(fwd(p.q), fwd(expected))).toBeLessThan(1e-6);
  });

  it('Black Eye / gadget camera: eye on the lens out of the surface, gimbal view', () => {
    const n: Vec3 = [0, -1, 0];
    const m = mountFor(n, 2);
    const be = devicePose('blackEye', [0, 0, 1.5], m, { yaw: 0.2, pitch: -0.3 });
    expect(be.eye[1]).toBeCloseTo(-BLACK_EYE_LENS, 6);
    expect(be.eye[2]).toBeCloseTo(1.5, 6);
    expect(elevation(fwd(be.q))).toBeCloseTo(-0.3 / DEG, 4);
    const cam = devicePose('gadgetCamera', [0, 0, 1.5], m, undefined);
    expect(cam.eye[1]).toBeCloseTo(-GADGET_CAM_LENS, 6);
    expect(angleBetween(fwd(cam.q), n)).toBeLessThan(1e-4);
  });
});

describe('unit 152: drone look yaw, model lenses, turret heads', () => {
  it('drone: the look yaw pans the camera on the body; the eye stays on the body lens', () => {
    const body = 30 * DEG;
    const still = devicePose('drone', [0, 0, 1], quatFromYawPitch(body), undefined, { yaw: body, pitch: 0 });
    const p = devicePose('drone', [0, 0, 1], quatFromYawPitch(body), undefined, {
      yaw: body,
      pitch: -0.1,
      lookYaw: 0.5,
    });
    expect(heading(fwd(p.q))).toBeCloseTo((body + 0.5) / DEG, 4);
    expect(elevation(fwd(p.q))).toBeCloseTo(-0.1 / DEG, 4);
    expect(p.eye).toEqual(still.eye);
  });

  it('gadget camera without a pivot: the eye on the model lens in the mount frame', () => {
    const m = mountFor([1, 0, 0], 0.4);
    const lens: Vec3 = [0, -0.078, 0.077]; // Bulletproof Camera lens bone
    const p = devicePose('gadgetCamera', [1, 2, 3], m, { yaw: 0.6, pitch: -0.2 }, undefined, { lens });
    const o = quatRotate(m, lens);
    for (let k = 0; k < 3; k++) expect(p.eye[k]).toBeCloseTo([1, 2, 3][k] + o[k], 6);
  });

  it('turret (Evil Eye): the lens turns about the head pivot with the view', () => {
    const m = mountFor([0, 1, 0], 0.9); // on a wall facing +Y
    const lens = { lens: [0, 0.057, 0.214] as Vec3, pivot: [0, 0, 0.117] as Vec3 };
    const rest = devicePose('gadgetCamera', [0, 0, 0], m, { yaw: 0, pitch: 0 }, undefined, lens);
    const restLens = quatRotate(m, lens.lens);
    for (let k = 0; k < 3; k++) expect(rest.eye[k]).toBeCloseTo(restLens[k], 6);
    const look = { yaw: 70 * DEG, pitch: -30 * DEG };
    const p = devicePose('gadgetCamera', [0, 0, 0], m, look, undefined, lens);
    const pivot = quatRotate(m, lens.pivot);
    const arm = Math.hypot(0, 0.057, 0.214 - 0.117);
    expect(Math.hypot(p.eye[0] - pivot[0], p.eye[1] - pivot[1], p.eye[2] - pivot[2])).toBeCloseTo(arm, 6);
    // the arm turned by the view's turn from rest
    const turned = quatRotate(headDelta('gadgetCamera', m, look), [0, 0.057, 0.097]);
    const expected = quatRotate(m, turned);
    for (let k = 0; k < 3; k++) expect(p.eye[k]).toBeCloseTo(pivot[k] + expected[k], 6);
  });

  it('headDelta turns the rest axis onto the view (gimbal kinds) and is mount × look for security cameras', () => {
    for (const n of [
      [1, 0, 0],
      [0, 0, -1],
      [0.6, 0, 0.8],
    ] as Vec3[]) {
      const m = mountFor(n, 1.3);
      const look = { yaw: -0.7, pitch: 0.3 };
      const d = headDelta('gadgetCamera', m, look);
      const restView = quatRotate(
        m,
        quatRotate(d, quatRotate([-m[0], -m[1], -m[2], m[3]], fwd(gimbalQuat(m, undefined)))),
      );
      expect(angleBetween(restView, fwd(gimbalQuat(m, look)))).toBeLessThan(1e-5);
    }
    const sec = headDelta('security', quatFromYawPitch(1), { yaw: 0.4, pitch: -0.2 });
    expect(angleBetween(fwd(sec), fwd(quatFromYawPitch(0.4, -0.2)))).toBeLessThan(1e-6);
    expect(headDelta('gadgetCamera', mountFor([1, 0, 0]), undefined)).toEqual([0, 0, 0, 1]);
    expect(headDelta('drone', undefined, { yaw: 1, pitch: 0 })).toEqual([0, 0, 0, 1]);
  });

  it('deviceLookTimeline: every viewer of a device, inside their spans, in time order', () => {
    const f = (a: number[]) => Float32Array.from(a);
    const tracks = [
      {
        viewing: [{ start: 10, end: 12, entityId: 'A' }],
        lookAngles: { t: f([9, 10.5, 11.5, 13]), yaw: f([9, 1, 2, 9]), pitch: f([0, 0.1, 0.2, 0]) },
      },
      {
        viewing: [
          { start: 5, end: 6, entityId: 'A' },
          { start: 20, entityId: 'B' },
        ],
        lookAngles: { t: f([5.5, 21]), yaw: f([0.5, 3]), pitch: f([0, 0.3]) },
      },
      { viewing: [{ start: 1, end: 2, entityId: 'C' }] },
    ] as unknown as Parameters<typeof deviceLookTimeline>[0]['tracks'];
    const tl = deviceLookTimeline({ tracks });
    expect(tl.get('A')?.t).toEqual([5.5, 10.5, 11.5]);
    expect(tl.get('A')?.yaw).toEqual([0.5, 1, 2]);
    expect(tl.get('B')?.t).toEqual([21]);
    expect(tl.has('C')).toBe(false);
  });

  it('deviceLookTimeline: two viewers at once, the later one holds the device while it stays on', () => {
    const f = (a: number[]) => Float32Array.from(a);
    const tracks = [
      {
        viewing: [{ start: 10, end: 20, entityId: 'A' }],
        lookAngles: { t: f([11, 12.05, 13.05, 16]), yaw: f([0.2, 0.2, 0.2, 0.3]), pitch: f([0, 0, 0, 0]) },
      },
      {
        viewing: [{ start: 12, end: 14, entityId: 'A' }],
        lookAngles: { t: f([12.1, 13.1]), yaw: f([1.5, 1.5]), pitch: f([0, 0]) },
      },
    ] as unknown as Parameters<typeof deviceLookTimeline>[0]['tracks'];
    const tl = deviceLookTimeline({ tracks });
    expect(tl.get('A')?.t.map((x) => +x.toFixed(2))).toEqual([11, 12.1, 13.1, 16]);
    expect(tl.get('A')?.yaw.map((x) => +x.toFixed(2))).toEqual([0.2, 1.5, 1.5, 0.3]);
  });

  it('deviceLookAt: at rest before, blended between close samples, held across gaps', () => {
    const tr = { t: [1, 1.1, 5], yaw: [0, 0.2, 1], pitch: [0, -0.1, 0.5] };
    expect(deviceLookAt(tr, 0)).toBeUndefined();
    const mid = deviceLookAt(tr, 1.05);
    expect(mid?.yaw).toBeCloseTo(0.1, 6);
    expect(mid?.pitch).toBeCloseTo(-0.05, 6);
    expect(5 - 1.1).toBeGreaterThan(LOOK_BLEND_GAP);
    expect(deviceLookAt(tr, 3)).toEqual({ yaw: 0.2, pitch: -0.1 });
    expect(deviceLookAt(tr, 9)).toEqual({ yaw: 1, pitch: 0.5 });
    expect(deviceLookAt(undefined, 1)).toBeUndefined();
  });

  it('switches and FOV', () => {
    applyDeviceViewExperiment({
      droneLookYaw: false,
      deviceLens: false,
      deviceHeads: false,
      deviceViews: false,
    });
    expect(deviceViewExperimentState()).toEqual({
      deviceViews: false,
      droneLookYaw: false,
      deviceLens: false,
      deviceHeads: false,
    });
    applyDeviceViewExperiment({ reset: true });
    expect(deviceViewFlags).toEqual({ model: true, droneLookYaw: true, lens: true, heads: true });
    expect(deviceFov('drone', 75)).toBe(75);
    DEVICE_FOV_DEG.drone = 50;
    try {
      expect(deviceFov('drone', 75)).toBe(50);
      expect(deviceFov('security', 75)).toBe(75);
    } finally {
      delete DEVICE_FOV_DEG.drone;
    }
  });
});
