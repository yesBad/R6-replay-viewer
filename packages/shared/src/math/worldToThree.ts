/**
 * Replay world frame (metres, Z up, right-handed as far as verified) → three.js frame (Y up).
 *
 * Mapping: (x, y, z) → (x, z, −y). This is a proper rotation (−90° about X), so triangle winding is
 * preserved. Equivalent to putting replay-frame content inside a group with `rotation.x = -Math.PI/2`.
 *
 * OWNER: unit 09 (map world & placement) verifies mirroring with readable in-game signs and may set
 * MIRROR_X = true if the game frame turns out to be left-handed; every helper below follows it.
 */
import type { Quat, Vec3 } from '../contracts/common';

/** Set to true if verified that the game frame is mirrored relative to three.js (unit 09). */
export const MIRROR_X = false;

/** Rotation to apply to a root group so children can use replay coordinates directly. */
export const WORLD_ROOT_ROTATION_X = -Math.PI / 2;
/** Scale to apply to that root group (x = −1 when mirrored). */
export const WORLD_ROOT_SCALE: Vec3 = [MIRROR_X ? -1 : 1, 1, 1];
/** True when the conversion flips triangle winding (mirroring). */
export const WORLD_FLIPS_WINDING = MIRROR_X;

export function worldToThree(v: Readonly<Vec3>, out: Vec3 = [0, 0, 0]): Vec3 {
  const x = MIRROR_X ? -v[0] : v[0];
  const y = v[1];
  const z = v[2];
  out[0] = x;
  out[1] = z;
  out[2] = -y;
  return out;
}

export function threeToWorld(v: Readonly<Vec3>, out: Vec3 = [0, 0, 0]): Vec3 {
  const x = v[0];
  const y = v[1];
  const z = v[2];
  out[0] = MIRROR_X ? -x : x;
  out[1] = -z;
  out[2] = y;
  return out;
}

/**
 * Convert a replay-frame rotation quaternion to the three.js frame: q' = C q C⁻¹ where C is the
 * frame rotation. For the −90° X rotation the axis maps like a vector: (qx, qz, −qy, qw).
 * With mirroring (improper transform M), the rotation axis is a pseudovector: axis' = det(M)·M·axis
 * = −(−x, z, −y) = (x, −z, y), angle unchanged.
 */
export function quatWorldToThree(q: Readonly<Quat>, out: Quat = [0, 0, 0, 1]): Quat {
  if (MIRROR_X) {
    out[0] = q[0];
    out[1] = -q[2];
    out[2] = q[1];
    out[3] = q[3];
    return out;
  }
  out[0] = q[0];
  out[1] = q[2];
  out[2] = -q[1];
  out[3] = q[3];
  return out;
}
