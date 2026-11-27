/**
 * Floor logic for the tactical overhead and the minimap (pure, unit-tested).
 *
 * Floors come from the loaded MapScene manifest (`ctx.map.manifest.floors`) when present, otherwise from
 * the @r6/game-data table by map key. Auto selection follows the followed player's FEET z with
 * hysteresis (`floorForZ` / `floorForZIn`), so walking up stairs doesn't flicker between floors.
 */
import { floorForZ, floorsFor } from '@r6/game-data';
import { type FloorInfo, type FloorKey, floorForZIn } from '@r6/shared';

export interface FloorSource {
  /** Floors sorted bottom → top. */
  floors: FloorInfo[];
  /** True when the floors come from the MapScene manifest (else the game-data table). */
  fromManifest: boolean;
  mapKey?: string;
  /** Walking surface per floor (see `estimateSurfaces`), when known. */
  surfaces?: Map<FloorKey, number>;
}

/** Bands taller than this are open-ended (roof / outside): no clip. */
const OPEN_BAND_M = 20;

export function sortFloors(floors: readonly FloorInfo[]): FloorInfo[] {
  return [...floors].sort((a, b) => a.zMin - b.zMin || a.zMax - b.zMax);
}

/** Floors for the current map: MapScene manifest floors when present, else game-data's table. */
export function resolveFloors(
  manifestFloors: readonly FloorInfo[] | undefined,
  mapKey?: string,
): FloorSource {
  if (manifestFloors?.length) return { floors: sortFloors(manifestFloors), fromManifest: true, mapKey };
  return { floors: sortFloors(floorsFor(mapKey)), fromManifest: false, mapKey };
}

/**
 * Floor for feet height `z`, keeping `prev` until z leaves its band by the hysteresis margin.
 * Without manifest floors this deliberately goes through game-data's `floorForZ(mapKey, …)` (not just
 * the equivalent band lookup): unit 06 refines that function with per-world derived bands, and this
 * picks them up unchanged once merged.
 */
export function autoFloor(src: FloorSource, z: number, prev?: FloorKey): FloorKey | undefined {
  if (src.fromManifest || !src.mapKey) return floorForZIn(src.floors, z, prev);
  return floorForZ(src.mapKey, z, prev) ?? floorForZIn(src.floors, z, prev);
}

/** Plain band lookup (no hysteresis) for markers; clamps to the nearest band. */
export function floorAt(floors: readonly FloorInfo[], z: number, prev?: FloorKey): FloorKey | undefined {
  return floorForZIn(floors as FloorInfo[], z, prev);
}

/**
 * Next floor one step up (+1) or down (−1), clamped to the ends. When `current` is unknown, stepping
 * starts from the bottom (up) or the top (down).
 */
export function stepFloor(
  floors: readonly FloorInfo[],
  current: FloorKey | undefined,
  dir: 1 | -1,
): FloorKey | undefined {
  const sorted = sortFloors(floors);
  if (!sorted.length) return undefined;
  const i = sorted.findIndex((f) => f.key === current);
  if (i < 0) return (dir > 0 ? sorted[0] : sorted[sorted.length - 1]).key;
  return sorted[Math.max(0, Math.min(sorted.length - 1, i + dir))].key;
}

/** The floor to show: the manual selection when it exists on this map, else the auto floor. */
export function selectFloor(
  floors: readonly FloorInfo[],
  selection: FloorKey | 'auto',
  auto: FloorKey | undefined,
): FloorKey | undefined {
  if (selection !== 'auto' && floors.some((f) => f.key === selection)) return selection;
  return auto;
}

/** Section cut height above a floor's walking surface (plan-view convention: doors / windows read as gaps). */
export const CUT_HEIGHT = 1.6;
/** Generic bands start this far below the walking surface (`genericFloors`, the mock layout). */
const BAND_BELOW_SURFACE = 1.2;

/**
 * Walking surface of each floor = the most common feet height (0.1 m bins) of the round's player samples
 * inside that band. Floors with fewer than `minSamples` samples are omitted.
 */
export function estimateSurfaces(
  floors: readonly FloorInfo[],
  tracks: readonly { pos: ArrayLike<number> }[],
  step = 6,
  minSamples = 20,
): Map<FloorKey, number> {
  const hist = new Map<FloorKey, Map<number, number>>();
  for (const tr of tracks) {
    const n = Math.floor(tr.pos.length / 3);
    for (let i = 0; i < n; i += step) {
      const z = tr.pos[i * 3 + 2];
      if (!Number.isFinite(z)) continue;
      const f = floors.find((x) => z >= x.zMin && z < x.zMax);
      if (!f) continue;
      let h = hist.get(f.key);
      if (!h) {
        h = new Map();
        hist.set(f.key, h);
      }
      const bin = Math.round(z * 10);
      h.set(bin, (h.get(bin) ?? 0) + 1);
    }
  }
  const out = new Map<FloorKey, number>();
  for (const [key, h] of hist) {
    let total = 0;
    let best = 0;
    let bestN = -1;
    for (const [bin, c] of h) {
      total += c;
      if (c > bestN || (c === bestN && bin < best)) {
        best = bin;
        bestN = c;
      }
    }
    if (total >= minSamples) out.set(key, best / 10);
  }
  return out;
}

/**
 * Clip height (replay z) for viewing floor `key`: a section cut `CUT_HEIGHT` above its walking surface
 * (estimated from player positions, else the generic band convention), never above the top of its band,
 * so the floor above (its slab and everything higher) is always cut away while doors and windows of the
 * viewed floor read as gaps. Roof / open-ended bands and unknown floors return Infinity (no clip).
 */
export function clipZForFloor(
  floors: readonly FloorInfo[],
  key: FloorKey | undefined,
  surfaces?: ReadonlyMap<FloorKey, number>,
): number {
  const f = floors.find((x) => x.key === key);
  if (!f || f.key === 'R' || f.zMax - f.zMin > OPEN_BAND_M) return Number.POSITIVE_INFINITY;
  const surface = surfaces?.get(f.key) ?? f.zMin + BAND_BELOW_SURFACE;
  return Math.min(f.zMax, Math.max(f.zMin, surface) + CUT_HEIGHT);
}

/** Height below which everything is "another floor" (dimmed): the bottom of the selected band. */
export function dimZForFloor(floors: readonly FloorInfo[], key: FloorKey | undefined): number {
  const f = floors.find((x) => x.key === key);
  if (!f) return Number.NEGATIVE_INFINITY;
  const sorted = sortFloors(floors);
  return sorted[0]?.key === f.key ? Number.NEGATIVE_INFINITY : f.zMin;
}

/** Short label for the floor indicator. */
export function floorShortLabel(key: FloorKey): string {
  return key === 'R' ? 'Roof' : key;
}
