/**
 * Camera collision through `ctx.raycast` (the engine's BVH-accelerated raycast against the map).
 * Hits on character meshes (`userData.playerIndex`, see features/characters) are skipped so a camera
 * never collides with the pawn it is following.
 */
import type { Vec3 } from '@r6/shared';
import type * as THREE from 'three';
import type { EngineContext, RaycastHit } from '../engine/context';

function isCharacter(obj: THREE.Object3D | undefined): boolean {
  for (let o: THREE.Object3D | null | undefined = obj; o; o = o.parent) {
    if (o.userData && o.userData.playerIndex !== undefined) return true;
  }
  return false;
}

/** Raycast that ignores characters (up to 4 pass-throughs). `dir` must be unit length. */
export function castStatic(
  ctx: Pick<EngineContext, 'raycast'>,
  origin: Readonly<Vec3>,
  dir: Readonly<Vec3>,
  maxDist: number,
): RaycastHit | null {
  let o: Vec3 = [origin[0], origin[1], origin[2]];
  let travelled = 0;
  for (let k = 0; k < 5 && travelled < maxDist; k++) {
    const hit = ctx.raycast(o, [dir[0], dir[1], dir[2]], maxDist - travelled);
    if (!hit) return null;
    // own point: `ctx.raycast` reuses its hit (valid until the next ray)
    if (!isCharacter(hit.object))
      return {
        distance: hit.distance + travelled,
        point: [hit.point[0], hit.point[1], hit.point[2]],
        object: hit.object,
      };
    const step = hit.distance + 0.02;
    travelled += step;
    o = [o[0] + dir[0] * step, o[1] + dir[1] * step, o[2] + dir[2] * step];
  }
  return null;
}

/**
 * Move from `from` towards `to`, stopping `margin` before the first wall. Returns the reached point and
 * the fraction (0..1) of the way that is free.
 */
export function sweep(
  ctx: Pick<EngineContext, 'raycast'>,
  from: Readonly<Vec3>,
  to: Readonly<Vec3>,
  margin: number,
): { point: Vec3; free: number } {
  const d: Vec3 = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const len = Math.hypot(d[0], d[1], d[2]);
  if (len < 1e-5) return { point: [to[0], to[1], to[2]], free: 1 };
  const dir: Vec3 = [d[0] / len, d[1] / len, d[2] / len];
  const hit = castStatic(ctx, from, dir, len + margin);
  const reach = hit ? Math.max(0, Math.min(len, hit.distance - margin)) : len;
  return {
    point: [from[0] + dir[0] * reach, from[1] + dir[1] * reach, from[2] + dir[2] * reach],
    free: reach / len,
  };
}
