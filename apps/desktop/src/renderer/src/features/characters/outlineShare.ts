/**
 * Unit 111: the merged outline geometry (`SkinnedRig.mergeOutlines`, ./character.ts) is a function of the
 * character model and the LOD level only (its parts, their LOD meshes and bone counts), so it is built once per
 * (character, level) and shared by every view of that character instead of once per view: a round change built
 * ~10 views, each copying 15–25 parts vertex by vertex, and built them again when the round's models arrived.
 *
 * The geometry belongs to the cache, not to the views: `releaseOutlines` frees it with the character
 * (./assets.ts `releaseCharacter`). `engine.experiment({ outlineShare })` switches the sharing (A/B timing; the
 * geometry is the same either way).
 */
import type * as THREE from 'three';

export const outlineShareFlags = { on: true };

/** Builds, cache hits and build time (ms) since the last reset. */
export const outlineShareStats = { built: 0, shared: 0, ms: 0 };

/** Per character key: the geometry by LOD level (null: a part lacks what the outline reads). */
const cache = new WeakMap<object, (THREE.BufferGeometry | null | undefined)[]>();

/**
 * The shared geometry of `key` at `level`, built with `build` on the first request. Undefined `key` or sharing
 * off: `build` every time (the caller owns the result: `owned` is true).
 */
export function sharedOutline(
  key: object | undefined,
  level: number,
  build: () => THREE.BufferGeometry | undefined,
): { geometry: THREE.BufferGeometry | undefined; owned: boolean } {
  if (!key || !outlineShareFlags.on) return { geometry: timed(build), owned: true };
  let levels = cache.get(key);
  if (!levels) {
    levels = [];
    cache.set(key, levels);
  }
  const hit = levels[level];
  if (hit !== undefined) {
    outlineShareStats.shared++;
    return { geometry: hit ?? undefined, owned: false };
  }
  const geometry = timed(build);
  levels[level] = geometry ?? null;
  return { geometry, owned: false };
}

function timed(build: () => THREE.BufferGeometry | undefined): THREE.BufferGeometry | undefined {
  const t0 = performance.now();
  const g = build();
  outlineShareStats.built++;
  outlineShareStats.ms += performance.now() - t0;
  return g;
}

/** Free the shared outline geometries of `key` (its character was released). */
export function releaseOutlines(key: object): void {
  const levels = cache.get(key);
  if (!levels) return;
  cache.delete(key);
  for (const g of levels) g?.dispose();
}

export function resetOutlineShareStats(): void {
  outlineShareStats.built = 0;
  outlineShareStats.shared = 0;
  outlineShareStats.ms = 0;
}
