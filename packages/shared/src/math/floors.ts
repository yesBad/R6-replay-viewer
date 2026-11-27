/**
 * Generic floor selection with hysteresis (used by @r6/game-data `floorForZ` and the tactical view).
 * Floors are z-ranges in replay metres (feet height). With `prev`, the current floor is kept until z
 * leaves its range by more than `hysteresis` metres, so stairs don't flicker between floors.
 */
import type { FloorKey } from '../contracts/common';
import type { FloorInfo } from '../contracts/maps';

export function floorForZIn(
  floors: FloorInfo[],
  z: number,
  prev?: FloorKey,
  hysteresis = 0.4,
): FloorKey | undefined {
  if (!floors.length || !Number.isFinite(z)) return prev;
  if (prev) {
    const p = floors.find((f) => f.key === prev);
    if (p && z >= p.zMin - hysteresis && z < p.zMax + hysteresis) return prev;
  }
  for (const f of floors) if (z >= f.zMin && z < f.zMax) return f.key;
  // outside all ranges: clamp to nearest
  let best = floors[0];
  let bestD = Number.POSITIVE_INFINITY;
  for (const f of floors) {
    const d = z < f.zMin ? f.zMin - z : z - f.zMax;
    if (d < bestD) {
      bestD = d;
      best = f;
    }
  }
  return best.key;
}
