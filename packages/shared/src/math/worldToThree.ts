/**
 * Replay world frame (metres, Z up, right-handed — verified by unit 09) → three.js frame (Y up).
 *
 * Mapping: (x, y, z) → (x, z, −y). This is a proper rotation (−90° about X), so triangle winding is
 * preserved. Equivalent to putting replay-frame content inside a group with `rotation.x = -Math.PI/2`.
 *
 * OWNER: unit 09 (map world & placement). Mirroring verification (Y11S3, docs/units/09-map-world.md):
 *  1. Map placements vs replay: entity matrices and replay pawn positions share one frame — Clubhouse
 *     pawn samples stand on placement tops 92 % as-is vs ≤ 73 % for any mirrored hypothesis
 *     (Villa 89 % vs ≤ 61 %). No mirror between map and replay data.
 *  2. Handedness of that frame: text textures (signs, labels, "Override Me Flag") are stored bottom row
 *     first, so UV v grows upward in the authored image. Over 397 Clubhouse meshes the tangent frame
 *     det[dP/du, dP/dv, N] is positive for 88 % of textured area (288 meshes > 90 %), which is exactly
 *     what readable (non-mirrored) texturing gives in a right-handed frame. → MIRROR_X stays false.
 *  V: BCn data is stored bottom row first and mesh v indexes those rows directly (v = 0 → first stored
 *     row), which is already the GL convention. In terms of DecodedMesh.uv0 (forge contracts): the source
 *     does not store D3D v, so its "v' = 1 − v" clause does not apply — keep v as stored, and upload BCn
 *     raw (three.js ignores flipY for compressed textures anyway). Flipping only one of the two turns
 *     textures upside down. Tools that write the first stored row at the top of a PNG show textures
 *     upside down; that is an export artefact, not a reason to flip at runtime.
 */
import type { Quat, Vec3 } from '../contracts/common';

/** False: verified right-handed (see header). True would mirror X for a left-handed game frame. */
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
