/**
 * Floor bands from pawn-feet z histograms (browser-safe, pure). OWNER: unit 06.
 *
 * A map's floors are the dominant peaks of the feet-height histogram (players stand on floors far more
 * than on stairs). `deriveFloorLevels` keeps the N strongest peaks that are at least a storey apart and
 * names them bottom-up from the map's expected floor list; `floorsFromLevels` turns levels into
 * contiguous `FloorInfo` z-bands. `learn.ts` runs this over the local replays and commits the levels to
 * `learned.ts`; `maps.ts` builds the bands at load time.
 */
import type { FloorInfo, FloorKey } from '@r6/shared';

/** Histogram as `{ "<bin centre>": count }` (the `.fixtures/clouds` format) or `[z, count]` pairs. */
export type ZHistogram = Record<string, number> | [number, number][];

export interface FloorLevel {
  key: FloorKey;
  /** Weighted mean feet height of the peak (m). */
  z: number;
  /** Share of all samples within ±0.75 m of the level. */
  share: number;
}

export const FLOOR_LABELS: Record<FloorKey, string> = {
  B2: 'Basement 2',
  B: 'Basement',
  '1F': '1st Floor',
  '2F': '2nd Floor',
  '3F': '3rd Floor',
  R: 'Roof',
};

/** Below a floor's level by this much a player still counts as on that floor (stairs, outside dips). */
export const FLOOR_BELOW = 1.5;
/** Minimum distance between two floor levels (m). */
export const MIN_STOREY = 2.4;
/** A roof level is at least this far above the top floor (ceiling height). */
export const ROOF_MIN = 2.8;

function pairs(h: ZHistogram): [number, number][] {
  const p = Array.isArray(h)
    ? h.map(([z, c]) => [z, c] as [number, number])
    : Object.entries(h).map(([z, c]) => [Number(z), c] as [number, number]);
  // z ≤ -90: dead / parked pawns (the game moves them to z ≈ -100), never a floor
  return p.filter(([z, c]) => Number.isFinite(z) && c > 0 && z > -90 && z < 1000).sort((a, b) => a[0] - b[0]);
}

export interface Peak {
  z: number;
  count: number;
  share: number;
}

/** Local maxima of the histogram, strongest first, non-maximum-suppressed to `minSep` metres. */
export function histPeaks(h: ZHistogram, minSep = MIN_STOREY, minShare = 0.001): Peak[] {
  const p = pairs(h);
  const total = p.reduce((s, [, c]) => s + c, 0);
  if (!total) return [];
  const cand: Peak[] = [];
  for (let i = 0; i < p.length; i++) {
    const [z, c] = p[i];
    const l = i > 0 && p[i - 1][0] >= z - 0.51 ? p[i - 1][1] : 0;
    const r = i + 1 < p.length && p[i + 1][0] <= z + 0.51 ? p[i + 1][1] : 0;
    if (c < l || c < r) continue;
    // level = weighted mean of the bins within ±0.75 m
    let sw = 0;
    let sz = 0;
    for (const [z2, c2] of p)
      if (Math.abs(z2 - z) <= 0.75) {
        sw += c2;
        sz += z2 * c2;
      }
    if (sw / total < minShare) continue;
    cand.push({ z: sz / sw, count: sw, share: sw / total });
  }
  cand.sort((a, b) => b.count - a.count);
  const out: Peak[] = [];
  for (const c of cand) if (out.every((o) => Math.abs(o.z - c.z) >= minSep)) out.push(c);
  return out;
}

/**
 * Name the strongest peaks with `keys` (bottom-up, e.g. `['B', '1F', '2F']`). With `roof`, the strongest
 * further peak ≥ `ROOF_MIN` above the top floor (≥ 0.1 % of samples) becomes `R`; otherwise the roof
 * level is put 4.5 m above the top floor. Returns `[]` when the histogram has fewer peaks than `keys`
 * (naming them bottom-up would shift every label), so callers fall back to generic floors.
 */
export function deriveFloorLevels(h: ZHistogram, keys: readonly FloorKey[], roof = true): FloorLevel[] {
  const peaks = histPeaks(h);
  if (!keys.length || peaks.length < keys.length) return [];
  const main: FloorLevel[] = peaks
    .slice(0, keys.length)
    .sort((a, b) => a.z - b.z)
    .map((p, i) => ({ key: keys[i], z: round2(p.z), share: round4(p.share) }));
  if (!roof) return main;
  const top = main[main.length - 1].z;
  // strongest peak at least a ceiling height above the top floor (peaks are sorted by count)
  const above = peaks.find((p) => p.z >= top + ROOF_MIN);
  main.push(
    above
      ? { key: 'R', z: round2(above.z), share: round4(above.share) }
      : { key: 'R', z: round2(top + 3 + FLOOR_BELOW), share: 0 },
  );
  return main;
}

/** Contiguous z-bands from levels (sorted bottom-up). Band k starts `FLOOR_BELOW` under its level. */
export function floorsFromLevels(levels: readonly { key: FloorKey; z: number }[]): FloorInfo[] {
  const ls = [...levels].sort((a, b) => a.z - b.z);
  const out: FloorInfo[] = [];
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i];
    const prev = ls[i - 1];
    const next = ls[i + 1];
    const zMin = prev ? Math.max(l.z - FLOOR_BELOW, (prev.z + l.z) / 2) : l.z - 50;
    const zMax = next ? Math.max(next.z - FLOOR_BELOW, (l.z + next.z) / 2) : l.z + 200;
    out.push({ key: l.key, label: FLOOR_LABELS[l.key], zMin: round2(zMin), zMax: round2(zMax) });
  }
  return out;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}
