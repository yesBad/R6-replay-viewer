/**
 * Spatial helpers for the audio engine (unit 29): distance attenuation (recipe curve or bus default),
 * occlusion (floor difference + BVH ray hits → gain and lowpass) and the replay-frame → audio-space map.
 *
 * Audio space = replay frame (metres, Z up). WebAudio derives `right = forward × up`; with the replay
 * view (forward +Y, up +Z) that is +X, matching the replay convention (yaw CCW from above). If the world
 * is ever mirrored for display (`MIRROR_X`), x is negated for the listener and every source alike, so
 * what is on screen-right is heard on the right.
 */
import {
  FLOOR_KEYS,
  type FloorInfo,
  type FloorKey,
  floorForZIn,
  MIRROR_X,
  type SoundBus,
  type SoundRecipe,
  type Vec3,
} from '@r6/shared';

export interface DistanceModel {
  /** Silent beyond this distance (m). */
  maxDistance: number;
  /** Full level up to this distance (m) (default model only). */
  refDistance: number;
  /** dB per decade beyond refDistance ÷ 20 (1 = inverse distance law). */
  rolloff: number;
  /** Recipe curve (distance m → dB), sorted by distance. */
  curve?: [number, number][];
}

/** Engine defaults per bus when a recipe has no attenuation of its own. */
export const BUS_DISTANCE: Record<SoundBus, Omit<DistanceModel, 'curve'>> = {
  weapons: { refDistance: 4, maxDistance: 150, rolloff: 0.85 },
  foley: { refDistance: 1.5, maxDistance: 30, rolloff: 1.2 },
  gadgets: { refDistance: 4, maxDistance: 100, rolloff: 0.9 },
  ui: { refDistance: 5, maxDistance: 60, rolloff: 1 },
  ambience: { refDistance: 6, maxDistance: 80, rolloff: 0.8 },
  voice: { refDistance: 2, maxDistance: 40, rolloff: 1 },
  music: { refDistance: 10, maxDistance: 200, rolloff: 0.5 },
};

const modelCache = new WeakMap<SoundRecipe, DistanceModel>();

export function distanceModelFor(recipe: SoundRecipe): DistanceModel {
  let m = modelCache.get(recipe);
  if (m) return m;
  const base = BUS_DISTANCE[recipe.bus] ?? BUS_DISTANCE.gadgets;
  const att = recipe.attenuation;
  const curve = att?.curve?.length
    ? [...att.curve].filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])).sort((a, b) => a[0] - b[0])
    : undefined;
  const maxDistance =
    att && Number.isFinite(att.maxDistance) && att.maxDistance > 0 ? att.maxDistance : base.maxDistance;
  m = {
    refDistance: Math.min(base.refDistance, maxDistance),
    maxDistance,
    rolloff: base.rolloff,
    curve: curve?.length ? curve : undefined,
  };
  modelCache.set(recipe, m);
  return m;
}

/** Attenuation in dB at distance `d` (−Infinity = inaudible). */
export function distanceDb(model: DistanceModel, d: number): number {
  if (!Number.isFinite(d) || d < 0) d = 0;
  if (d >= model.maxDistance) return Number.NEGATIVE_INFINITY;
  let db: number;
  const c = model.curve;
  if (c) {
    if (d <= c[0][0]) db = c[0][1];
    else if (d >= c[c.length - 1][0]) db = c[c.length - 1][1];
    else {
      let i = 1;
      while (c[i][0] < d) i++;
      const [d0, g0] = c[i - 1];
      const [d1, g1] = c[i];
      db = d1 > d0 ? g0 + ((g1 - g0) * (d - d0)) / (d1 - d0) : g1;
    }
  } else {
    db = d <= model.refDistance ? 0 : -20 * model.rolloff * Math.log10(d / model.refDistance);
  }
  // fade to silence over the last 20 % of the range (no hard cut at maxDistance)
  const fadeStart = model.maxDistance * 0.8;
  if (d > fadeStart) {
    const k = 1 - (d - fadeStart) / (model.maxDistance - fadeStart);
    db += 20 * Math.log10(Math.max(1e-4, k * k));
  }
  return db;
}

export function dbToGain(db: number): number {
  return db === Number.NEGATIVE_INFINITY ? 0 : 10 ** (db / 20);
}

export interface Occlusion {
  db: number;
  cutoffHz: number;
}

export const OPEN_CUTOFF_HZ = 20000;
export const NO_OCCLUSION: Occlusion = { db: 0, cutoffHz: OPEN_CUTOFF_HZ };

const FLOOR_OCC: Occlusion[] = [
  { db: 0, cutoffHz: OPEN_CUTOFF_HZ },
  { db: -8, cutoffHz: 1500 },
  { db: -14, cutoffHz: 900 },
];
const RAY_OCC: Occlusion[] = [
  { db: 0, cutoffHz: OPEN_CUTOFF_HZ },
  { db: -4, cutoffHz: 5000 },
  { db: -8, cutoffHz: 2500 },
  { db: -12, cutoffHz: 1500 },
];

/**
 * L1 (floor difference, ~3 m bands) + L2 (map hits along listener→source, ≤ 3) occlusion.
 * Ray hits through a different floor mostly hit that slab, so they count half when floors differ.
 */
export function occlusionFor(floorDiff: number, hits: number): Occlusion {
  const f = FLOOR_OCC[Math.max(0, Math.min(2, Math.round(floorDiff)))];
  const r = RAY_OCC[Math.max(0, Math.min(3, Math.round(hits)))];
  const db = Math.max(-24, f.db + (floorDiff > 0 ? 0.5 : 1) * r.db);
  return { db, cutoffHz: Math.min(f.cutoffHz, r.cutoffHz) };
}

/** Index of a floor key bottom → top. */
export function floorIndex(key: FloorKey | undefined): number | undefined {
  if (!key) return undefined;
  const i = FLOOR_KEYS.indexOf(key);
  return i < 0 ? undefined : i;
}

const floorOrders = new WeakMap<FloorInfo[], FloorKey[]>();

/**
 * Number of floors between a listener and a source. Uses floor keys when known (snapshot / map floor
 * bands), otherwise ~3 m height bands of the feet-height difference.
 */
export function floorDifference(
  floors: FloorInfo[] | undefined,
  listenerFeetZ: number,
  sourceFeetZ: number,
  listenerFloor?: FloorKey,
  sourceFloor?: FloorKey,
): number {
  let lk = listenerFloor;
  let sk = sourceFloor;
  if (floors?.length) {
    lk ??= floorForZIn(floors, listenerFeetZ);
    sk ??= floorForZIn(floors, sourceFeetZ);
    // count the map's own floors (a map without 3F has 1F → R = 2 floors)
    let order = floorOrders.get(floors);
    if (!order) {
      order = [...floors].sort((a, b) => a.zMin - b.zMin).map((f) => f.key);
      floorOrders.set(floors, order);
    }
    const li = lk ? order.indexOf(lk) : -1;
    const si = sk ? order.indexOf(sk) : -1;
    if (li >= 0 && si >= 0) return Math.abs(li - si);
  }
  const li = floorIndex(lk);
  const si = floorIndex(sk);
  if (li !== undefined && si !== undefined) return Math.abs(li - si);
  const dz = Math.abs(sourceFeetZ - listenerFeetZ);
  return dz < 2.2 ? 0 : Math.floor((dz + 0.8) / 3);
}

/** Replay frame → audio space (mirrors x when the display is mirrored). */
export function toAudio(v: Readonly<Vec3>, out: Vec3 = [0, 0, 0]): Vec3 {
  out[0] = MIRROR_X ? -v[0] : v[0];
  out[1] = v[1];
  out[2] = v[2];
  return out;
}

export function dist3(a: Readonly<Vec3>, b: Readonly<Vec3>): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
