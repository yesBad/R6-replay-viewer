/**
 * Replay decals → decal records with a precomputed removal time, and the time fold (pure, no three.js).
 *
 * Source: `RoundData.misc` kinds `impact` / `blood` / `decal` (decal channel 6F97875F, decoder unit 33).
 * Per entry the replay gives the definition (`k` / `type` → uid), the position, the surface normal
 * (`nx ny nz`), and — once the decoder exposes them (Integration needs) — the in-plane tangent
 * (`bx by bz`, the projected shot direction for stretched blood) and the 2-D scale (`cu cv`, multiplies
 * the definition size). The replay records no removal: a decal stays for the rest of the round unless
 *  - the definition is timed (fade block), or
 *  - its target goes away: a `destruction` event (`break`, or a `hole` covering the decal) on the target's
 *    map entity uid / replay entity id, a map barricade's `despawn`, or a replay device (gadget, drone…)
 *    that despawns or moves from where it was hit.
 * Decals on players (pawn entity targets) are skipped: they are not world decals. Decals on replay devices
 * (drones, gadgets) are skipped by default too: devices are not drawn as geometry, so the decal would float
 * (`deviceDecals: true` keeps them until the device moves or despawns).
 *
 * Everything is a pure function of the round, so the state at any time is exact in both seek directions:
 * visible(now) = { d : d.t ≤ now < d.removeAt }, capped to the newest `cap`.
 */
import type { DecalLibrary, DestructionEvent, MiscObject, RoundData, Vec3 } from '@r6/shared';
import { decalDefUid } from '@r6/shared';

export const DECAL_MISC_KINDS: ReadonlySet<string> = new Set(['impact', 'blood', 'decal']);

/** Visible-decal cap (the corpus maximum is 988 per round; the cap only guards pathological rounds). */
export const DEFAULT_DECAL_CAP = 2048;

/** A device target that moves more than this from where it was hit drops the decal (m). */
export const DEVICE_MOVE_EPS = 0.1;

/**
 * Corpus medians of the replay scale `c` per definition (31 rounds), used only while the decoder does not
 * expose `cu` / `cv` (Integration needs, unit 33). Bullet impacts are always [1, 1].
 */
export const FALLBACK_SCALE: Readonly<Record<string, [number, number]>> = {
  [0x03f51ceb4cn.toString()]: [1.5, 1.66], // blood splatter (b = 0 entries; stretched ones go to [1.04, 5.15])
  [0x060e39e93en.toString()]: [0.523, 0.535], // blood trail
  [0x5c65757536n.toString()]: [0.52, 0.536], // blood pool
  [0x5d1f866913n.toString()]: [0.5, 1], // timed cyan decal
};

export type DecalRemoval = 'break' | 'hole' | 'despawn' | 'moved' | 'fade';

export interface DecalRecord {
  /** Index in the time-sorted list. */
  i: number;
  t: number;
  /** Decal definition uid (decimal U64). */
  def: string;
  pos: Vec3;
  /** Unit surface normal. */
  normal: Vec3;
  /** Unit in-plane tangent (decal V axis) when the replay gives one. */
  tangent?: Vec3;
  /** Multiplier of the definition size along (U, V). */
  scale: [number, number];
  /** `scale` came from the replay (false = FALLBACK_SCALE / [1, 1]). */
  scaleKnown: boolean;
  target?: string;
  /** Stable hash (atlas variant and in-plane rotation when the replay has no tangent). */
  seed: number;
  /** First time the decal is gone (Infinity = stays to the end). */
  removeAt: number;
  removedBy?: DecalRemoval;
}

export interface DecalModelStats {
  entries: number;
  decals: number;
  invalid: number;
  pawnTargets: number;
  deviceTargets: number;
  byKind: Record<string, number>;
  removed: Partial<Record<DecalRemoval, number>>;
  scaleFromReplay: number;
  tangentFromReplay: number;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function unit(x: unknown, y: unknown, z: unknown): Vec3 | undefined {
  const a = num(x);
  const b = num(y);
  const c = num(z);
  if (a === undefined || b === undefined || c === undefined) return undefined;
  const l = Math.hypot(a, b, c);
  return l > 0.5 && l < 2 ? [a / l, b / l, c / l] : undefined;
}

/** FNV-1a over the definition, millimetre position and time (stable across loads). */
export function decalSeed(def: string, pos: Readonly<Vec3>, t: number): number {
  let h = 0x811c9dc5;
  const s = `${def}|${Math.round(pos[0] * 1000)}|${Math.round(pos[1] * 1000)}|${Math.round(pos[2] * 1000)}|${Math.round(t * 1000)}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Parse one misc object into a decal (without removal); undefined when it is not a usable decal. */
export function decalFromMisc(m: MiscObject): Omit<DecalRecord, 'i' | 'removeAt'> | undefined {
  if (!DECAL_MISC_KINDS.has(m.kind) || !m.pos || !m.data) return undefined;
  const d = m.data;
  const k = num(d.k);
  const def = k !== undefined && typeof d.type === 'string' ? decalDefUid(k, d.type) : undefined;
  const pos = m.pos;
  const normal = unit(d.nx, d.ny, d.nz);
  if (!def || !normal || !pos.every(Number.isFinite) || !Number.isFinite(m.t)) return undefined;
  let tangent = unit(d.bx, d.by, d.bz);
  if (tangent) {
    // orthogonalise against the normal (the replay values are rounded)
    const dot = tangent[0] * normal[0] + tangent[1] * normal[1] + tangent[2] * normal[2];
    tangent = unit(tangent[0] - dot * normal[0], tangent[1] - dot * normal[1], tangent[2] - dot * normal[2]);
  }
  const cu = num(d.cu);
  const cv = num(d.cv);
  const scaleKnown = cu !== undefined && cv !== undefined && cu > 0 && cv > 0 && cu < 50 && cv < 50;
  const scale: [number, number] = scaleKnown ? [cu, cv] : (FALLBACK_SCALE[def] ?? [1, 1]);
  const out: Omit<DecalRecord, 'i' | 'removeAt'> = {
    t: Math.max(0, m.t),
    def,
    pos: [pos[0], pos[1], pos[2]],
    normal,
    scale: [scale[0], scale[1]],
    scaleKnown,
    seed: decalSeed(def, pos, m.t),
  };
  if (tangent) out.tangent = tangent;
  if (m.entityId) out.target = m.entityId;
  return out;
}

// ── removal sources ──

export interface RemovalIndex {
  destruction: Map<string, DestructionEvent[]>;
  barricadeDespawn: Map<string, number>;
  devices: Map<string, { t: Float32Array; pos: Float32Array; spawn: number; despawn?: number }>;
  pawns: Set<string>;
}

export function buildRemovalIndex(
  round: Pick<RoundData, 'events' | 'misc' | 'devices' | 'tracks'>,
): RemovalIndex {
  const destruction = new Map<string, DestructionEvent[]>();
  const push = (k: string | undefined, e: DestructionEvent) => {
    if (!k) return;
    const l = destruction.get(k);
    if (l) l.push(e);
    else destruction.set(k, [e]);
  };
  for (const e of round.events ?? []) {
    if (e.kind !== 'destruction') continue;
    const d = e as DestructionEvent;
    push(d.target, d);
    if (d.entityId !== d.target) push(d.entityId, d);
  }
  for (const l of destruction.values()) l.sort((a, b) => a.t - b.t);
  const barricadeDespawn = new Map<string, number>();
  for (const m of round.misc ?? []) {
    const ds = num(m.data?.despawn);
    if (m.kind === 'barricade' && m.entityId && ds !== undefined) barricadeDespawn.set(m.entityId, ds);
  }
  const devices: RemovalIndex['devices'] = new Map();
  for (const d of round.devices ?? []) if (d.entityId) devices.set(d.entityId, d);
  const pawns = new Set<string>();
  for (const tr of round.tracks ?? [])
    for (const p of tr.presence ?? []) if (p.pawnEntityId) pawns.add(p.pawnEntityId);
  return { destruction, barricadeDespawn, devices, pawns };
}

const dist = (a: Readonly<Vec3>, b: Readonly<Vec3>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * When does the decal's surface go away? `halfSize` is half the decal's physical extent (m): a hole made by
 * the very shot that left the decal (same time and place, smaller than the decal) keeps the decal's rim.
 */
export function removalOf(
  d: Pick<DecalRecord, 't' | 'pos' | 'target'>,
  halfSize: number,
  idx: RemovalIndex,
): { t: number; by: DecalRemoval } | undefined {
  if (!d.target) return undefined;
  let best: { t: number; by: DecalRemoval } | undefined;
  const take = (t: number, by: DecalRemoval) => {
    if (!best || t < best.t) best = { t: Math.max(t, d.t), by };
  };
  for (const e of idx.destruction.get(d.target) ?? []) {
    if (e.t < d.t) continue;
    if (e.action === 'break' && !e.pieces?.length) {
      take(e.t, 'break');
      break;
    }
    if (e.action === 'hole' && e.pos && num(e.radius) !== undefined) {
      const r = e.radius as number;
      const dd = dist(d.pos, e.pos);
      const ownShot = Math.abs(e.t - d.t) < 1e-3 && dd < 0.02 && r < halfSize;
      if (dd <= r && !ownShot) {
        take(e.t, 'hole');
        break;
      }
    }
  }
  const bd = idx.barricadeDespawn.get(d.target);
  if (bd !== undefined) take(bd, 'despawn');
  const dev = idx.devices.get(d.target);
  if (dev) {
    if (dev.despawn !== undefined) take(dev.despawn, 'despawn');
    const moved = deviceMovedAfter(dev, d.t, d.pos);
    if (moved !== undefined) take(moved, 'moved');
  }
  return best;
}

/** First sample time after `t` at which the device is more than DEVICE_MOVE_EPS from where it was at `t`. */
export function deviceMovedAfter(
  dev: { t: Float32Array; pos: Float32Array },
  t: number,
  _hit: Readonly<Vec3>,
): number | undefined {
  const n = dev.t.length;
  if (!n || dev.pos.length < n * 3) return undefined;
  let i = 0;
  while (i + 1 < n && dev.t[i + 1] <= t) i++;
  const x = dev.pos[i * 3];
  const y = dev.pos[i * 3 + 1];
  const z = dev.pos[i * 3 + 2];
  for (let j = i + 1; j < n; j++) {
    if (dev.t[j] <= t) continue;
    if (Math.hypot(dev.pos[j * 3] - x, dev.pos[j * 3 + 1] - y, dev.pos[j * 3 + 2] - z) > DEVICE_MOVE_EPS)
      return dev.t[j];
  }
  return undefined;
}

/** Physical half extent of a decal (m) for a definition size. */
export function halfExtent(size: number, scale: readonly [number, number]): number {
  return 0.5 * size * Math.max(scale[0], scale[1]);
}

export interface DecalModel {
  decals: DecalRecord[];
  stats: DecalModelStats;
}

/**
 * All decals of a round (plus `extra` misc objects, e.g. injected test data), sorted by time, with removal
 * times. `lib` gives definition sizes and timed fades (without it holes use a 3 cm half size).
 */
export interface DecalModelOptions {
  /** Keep decals on replay devices (removed when the device moves or despawns). Default false. */
  deviceDecals?: boolean;
}

export function buildDecalModel(
  round: Pick<RoundData, 'events' | 'misc' | 'devices' | 'tracks'>,
  lib?: Pick<DecalLibrary, 'defs'> | null,
  extra: readonly MiscObject[] = [],
  opts: DecalModelOptions = {},
): DecalModel {
  const idx = buildRemovalIndex(round);
  const defs = new Map((lib?.defs ?? []).map((d) => [d.uid, d]));
  const stats: DecalModelStats = {
    entries: 0,
    decals: 0,
    invalid: 0,
    pawnTargets: 0,
    deviceTargets: 0,
    byKind: {},
    removed: {},
    scaleFromReplay: 0,
    tangentFromReplay: 0,
  };
  const list: DecalRecord[] = [];
  const all = extra.length ? [...(round.misc ?? []), ...extra] : (round.misc ?? []);
  for (const m of all) {
    if (!DECAL_MISC_KINDS.has(m.kind)) continue;
    stats.entries++;
    const d = decalFromMisc(m);
    if (!d) {
      stats.invalid++;
      continue;
    }
    if (d.target && idx.pawns.has(d.target)) {
      stats.pawnTargets++;
      continue;
    }
    if (d.target && !opts.deviceDecals && idx.devices.has(d.target)) {
      stats.deviceTargets++;
      continue;
    }
    stats.byKind[m.kind] = (stats.byKind[m.kind] ?? 0) + 1;
    if (d.scaleKnown) stats.scaleFromReplay++;
    if (d.tangent) stats.tangentFromReplay++;
    const def = defs.get(d.def);
    const rec: DecalRecord = { ...d, i: 0, removeAt: Number.POSITIVE_INFINITY };
    const r = removalOf(rec, halfExtent(def?.size ?? 0.06, rec.scale), idx);
    if (r) {
      rec.removeAt = r.t;
      rec.removedBy = r.by;
    }
    if (def?.fade) {
      const end = rec.t + def.fade.in + def.fade.hold + def.fade.out;
      if (end < rec.removeAt) {
        rec.removeAt = end;
        rec.removedBy = 'fade';
      }
    }
    if (rec.removedBy) stats.removed[rec.removedBy] = (stats.removed[rec.removedBy] ?? 0) + 1;
    list.push(rec);
  }
  // stable sort by time (ties keep replay order)
  const order = list.map((_, i) => i).sort((a, b) => list[a].t - list[b].t || a - b);
  const decals = order.map((k, i) => ({ ...list[k], i }));
  stats.decals = decals.length;
  return { decals, stats };
}

/** Opacity of a timed decal at `now` (1 for untimed). */
export function fadeAlpha(
  t0: number,
  fade: { in: number; hold: number; out: number } | undefined,
  now: number,
): number {
  if (!fade) return 1;
  const a = now - t0;
  if (a < 0) return 0;
  if (a < fade.in) return fade.in > 0 ? a / fade.in : 1;
  const b = a - fade.in - fade.hold;
  if (b <= 0) return 1;
  return fade.out > 0 ? Math.max(0, 1 - b / fade.out) : 0;
}

function upperBound(a: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Time fold over time-sorted decals: which decals are visible at `now` (seek-exact), and a key that changes
 * exactly when that set changes (so per-frame work only happens on a change).
 */
export class DecalTimeline {
  private readonly starts: Float64Array;
  private readonly changes: Float64Array;

  constructor(
    readonly decals: readonly DecalRecord[],
    readonly cap = DEFAULT_DECAL_CAP,
  ) {
    this.starts = Float64Array.from(decals, (d) => d.t);
    const ch: number[] = [];
    for (const d of decals) {
      ch.push(d.t);
      if (Number.isFinite(d.removeAt)) ch.push(d.removeAt);
    }
    this.changes = Float64Array.from(ch).sort();
  }

  /** Changes whenever `visibleAt(now)` would return a different set. */
  keyAt(now: number): number {
    return Number.isFinite(now) ? upperBound(this.changes, now) : -1;
  }

  /** Indices of the visible decals at `now`, oldest first, at most `cap` (the newest win). */
  visibleAt(now: number): number[] {
    if (!Number.isFinite(now)) return [];
    const n = upperBound(this.starts, now);
    const out: number[] = [];
    for (let i = n - 1; i >= 0 && out.length < this.cap; i--) {
      if (this.decals[i].removeAt > now) out.push(i);
    }
    return out.reverse();
  }
}
