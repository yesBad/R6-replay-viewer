import type { Quat, Vec3 } from '../contracts/common';

export function quatNormalize(q: Quat): Quat {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  q[0] /= l;
  q[1] /= l;
  q[2] /= l;
  q[3] /= l;
  return q;
}

/** Rotate vector v by unit quaternion q. */
export function quatRotate(q: Readonly<Quat>, v: Readonly<Vec3>, out: Vec3 = [0, 0, 0]): Vec3 {
  // indexed reads: array destructuring runs the iterator protocol (an iterator and result objects per call)
  // wherever V8 does not optimise it away, e.g. on typed arrays
  const qx = q[0];
  const qy = q[1];
  const qz = q[2];
  const qw = q[3];
  const vx = v[0];
  const vy = v[1];
  const vz = v[2];
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

/** Forward vector of a replay-frame orientation (local +Y). */
export function quatForward(q: Readonly<Quat>, out: Vec3 = [0, 0, 0]): Vec3 {
  return quatRotate(q, [0, 1, 0], out);
}

/** Yaw/pitch (radians) of a view quaternion: yaw = atan2(−f.x, f.y) (0 = +Y, CCW from above), pitch = asin(f.z). */
export function yawPitchFromQuat(q: Readonly<Quat>): { yaw: number; pitch: number } {
  const f = quatForward(q);
  return { yaw: Math.atan2(-f[0], f[1]), pitch: Math.asin(Math.max(-1, Math.min(1, f[2]))) };
}

/** Quaternion for a heading: yaw radians about +Z (0 = facing +Y, CCW from above), pitch about local +X. */
export function quatFromYawPitch(yaw: number, pitch = 0, roll = 0): Quat {
  // q = Rz(yaw) * Rx(pitch) * Ry(roll)
  const rz: Quat = [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)];
  const rx: Quat = [Math.sin(pitch / 2), 0, 0, Math.cos(pitch / 2)];
  const ry: Quat = [0, Math.sin(roll / 2), 0, Math.cos(roll / 2)];
  return quatMultiply(quatMultiply(rz, rx), ry);
}

/** Spherical linear interpolation (short path). */
export function slerp(a: Readonly<Quat>, b: Readonly<Quat>, t: number, out: Quat = [0, 0, 0, 1]): Quat {
  let bx = b[0];
  let by = b[1];
  let bz = b[2];
  let bw = b[3];
  let cos = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cos < 0) {
    cos = -cos;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  let k0: number;
  let k1: number;
  if (cos > 0.9995) {
    k0 = 1 - t;
    k1 = t;
  } else {
    const theta = Math.acos(cos);
    const s = Math.sin(theta);
    k0 = Math.sin((1 - t) * theta) / s;
    k1 = Math.sin(t * theta) / s;
  }
  out[0] = a[0] * k0 + bx * k1;
  out[1] = a[1] * k0 + by * k1;
  out[2] = a[2] * k0 + bz * k1;
  out[3] = a[3] * k0 + bw * k1;
  return quatNormalize(out);
}

export function quatMultiply(a: Readonly<Quat>, b: Readonly<Quat>, out: Quat = [0, 0, 0, 1]): Quat {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const aw = a[3];
  const bx = b[0];
  const by = b[1];
  const bz = b[2];
  const bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

export function angleBetween(a: Readonly<Vec3>, b: Readonly<Vec3>): number {
  const d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const l = Math.hypot(a[0], a[1], a[2]) * Math.hypot(b[0], b[1], b[2]) || 1;
  return Math.acos(Math.max(-1, Math.min(1, d / l)));
}
