/**
 * Ammo state machine for one ammo object (rec-format.md §4.2, corrected on the Y11S3 corpus).
 *
 * Per property record the game sends the changed fields of M = magazine (incl. chamber), L = reserve and
 * T = total (always M + L). Observed transitions (6400 shots / 1155 reloads over 16 rounds):
 *   shot     M −n, L 0, T −n          (n > 1 when several rounds land in one ~35 ms record)
 *   mag out  M −k, L +k, T 0          tactical reload: magazine pulled, the chambered round stays (M → 1)
 *   refill   M +r, L −r, T 0          magazine inserted / shell loaded
 *   refill + shot in one record       M 0→3, L −4, T −1
 * So a shot is a drop of the TOTAL, never just a magazine decrement (a tactical reload drops M to 1).
 */
import { clamp } from '@r6/shared';
import type { AmmoStep } from './graph';

export interface ShotOut {
  t: number;
  count: number;
  /** Magazine after the shot(s). */
  magazine: number;
  reserve: number;
  /** Estimated seconds between rounds (set when count > 1). */
  interval?: number;
}

export interface ReloadOut {
  /** Time of the first refill (magazine inserted / first shell). */
  t: number;
  /** Time the old magazine was pulled (tactical reloads only). */
  start?: number;
  /** Last refill of a shell-by-shell reload. */
  end?: number;
  /** Magazine after the reload. */
  magazine: number;
  reserve: number;
  /** Rounds moved from reserve into the magazine. */
  rounds: number;
  /** The magazine was not empty when the reload began. */
  tactical: boolean;
}

export interface AmmoSeries {
  t: number[];
  magazine: number[];
  reserve: number[];
  capacity?: number;
  /** Seconds per round inside bursts (auto fire), when at least 3 such rounds were seen. */
  cadence?: number;
  shots: ShotOut[];
  reloads: ReloadOut[];
  /** Ammo gained without a refill (resupply / pickup), in rounds. */
  resupplied: number;
  /** Steps whose deltas do not decompose into shot / reload / resupply. */
  inconsistent: number;
}

/** Shell inserts closer than this (and without a shot in between) merge into one reload. */
export const RELOAD_CHAIN_GAP = 1.5;
/** Shots closer than this belong to one burst (cadence estimation). */
export const BURST_GAP = 0.3;
/** Fallback round spacing for multi-round events (≈ 800 RPM). */
export const DEFAULT_INTERVAL = 0.075;
export const MIN_INTERVAL = 0.03;
export const MAX_INTERVAL = 0.3;

export function deriveAmmo(steps: readonly AmmoStep[]): AmmoSeries {
  const out: AmmoSeries = {
    t: [],
    magazine: [],
    reserve: [],
    shots: [],
    reloads: [],
    resupplied: 0,
    inconsistent: 0,
  };
  let M: number | undefined;
  let L = 0;
  let T = 0;
  /** The object sends TOTAL: a record without it means the total did not change (no shot). */
  let hasTotal = false;
  let pendingOut: { t: number; magBefore: number } | undefined;
  let lastReload: ReloadOut | undefined;
  let chainOpen = false;
  for (const s of steps) {
    if (s.capacity !== undefined) out.capacity = s.capacity;
    if (s.total !== undefined) hasTotal = true;
    const m = s.mag ?? M;
    const l = s.reserve ?? L;
    if (m === undefined) {
      // no magazine seen yet: keep reserve/total so the first full sample has a baseline
      L = l;
      T = s.total ?? T;
      continue;
    }
    const tot = s.total ?? (hasTotal ? T : m + l);
    if (M === undefined) {
      M = m;
      L = l;
      T = tot;
      out.t.push(s.t);
      out.magazine.push(m);
      out.reserve.push(l);
      continue;
    }
    const dL = l - L;
    const dT = tot - T;
    const refill = Math.max(0, -dL);
    const fired = clamp(-dT, 0, M + refill);
    const resupply = Math.max(0, dT);
    const returned = Math.max(0, dL - resupply);
    // T must equal M + L, and a step cannot fire more than the magazine (plus a refill) held
    if (tot !== m + l || -dT > M + refill) out.inconsistent++;
    out.resupplied += resupply;

    // refill and mag-out exclude each other; a refill precedes a shot in the same record, a mag-out follows it
    if (refill > 0) {
      const magAfter = M - returned + refill;
      if (chainOpen && lastReload && s.t - (lastReload.end ?? lastReload.t) <= RELOAD_CHAIN_GAP) {
        lastReload.end = s.t;
        lastReload.magazine = magAfter;
        lastReload.reserve = l;
        lastReload.rounds += refill;
      } else {
        lastReload = {
          t: s.t,
          ...(pendingOut ? { start: pendingOut.t } : {}),
          magazine: magAfter,
          reserve: l,
          rounds: refill,
          tactical: (pendingOut ? pendingOut.magBefore : M) > 0,
        };
        out.reloads.push(lastReload);
        chainOpen = true;
      }
      pendingOut = undefined;
    }
    if (fired > 0) {
      out.shots.push({ t: s.t, count: fired, magazine: m, reserve: l });
      pendingOut = undefined;
      chainOpen = false;
    }
    if (returned > 0 && refill === 0) {
      // magazine pulled (tactical reload start), possibly right after a shot in the same record
      pendingOut ??= { t: s.t, magBefore: M - fired };
      chainOpen = false;
    }
    if (m !== M || l !== L) {
      out.t.push(s.t);
      out.magazine.push(m);
      out.reserve.push(l);
    }
    M = m;
    L = l;
    T = tot;
  }
  out.cadence = estimateCadence(out.shots);
  const interval = out.cadence ?? DEFAULT_INTERVAL;
  for (const sh of out.shots) if (sh.count > 1) sh.interval = interval;
  return out;
}

/**
 * Seconds per round inside bursts: Σ burst duration / Σ rounds after each burst's first event.
 * (Rounds of a multi-round event were fired during the preceding record interval.)
 */
export function estimateCadence(shots: readonly { t: number; count: number }[]): number | undefined {
  let dur = 0;
  let rounds = 0;
  let i = 0;
  while (i < shots.length) {
    let j = i;
    let n = 0;
    while (j + 1 < shots.length && shots[j + 1].t - shots[j].t <= BURST_GAP) {
      j++;
      n += shots[j].count;
    }
    if (j > i) {
      dur += shots[j].t - shots[i].t;
      rounds += n;
    }
    i = j + 1;
  }
  if (rounds < 3 || dur <= 0) return undefined;
  return clamp(dur / rounds, MIN_INTERVAL, MAX_INTERVAL);
}
