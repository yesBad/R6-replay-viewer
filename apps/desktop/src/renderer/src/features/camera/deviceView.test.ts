import { angleBetween, type Quat, quatFromYawPitch, quatMultiply, quatRotate, type Vec3 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  BLACK_EYE_LENS,
  DRONE_LENS,
  devicePose,
  GADGET_CAM_LENS,
  gimbalQuat,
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
