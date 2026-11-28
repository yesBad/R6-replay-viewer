/**
 * Destruction histories → `destruction` and `melee` events (unit 33).
 *
 *  - every unique hit on an object → one `hole` event (`damage` when it has no impact points), with the
 *    first impact point as `pos`, the others as `points`, and the radius / cause of its damage resource;
 *  - the destroyed mark → one `break` event, attributed to the hit just before it (same delta list) when
 *    that hit is at most BREAK_ATTRIBUTION_S older;
 *  - melee-category hits by a player → one `melee` event per swing (a swing cuts several layers at once).
 *
 * Coordinates in the replay are object-local; world = object position + rotate(object quaternion, local).
 */
import { damageByUid, MELEE_CATEGORY } from '@r6/game-data';
import type { DestructionEvent, MeleeEvent, Vec3 } from '@r6/shared';
import type { DestructibleLife, Quat, TimedHit } from './scan';

/** A break is attributed to the hit right before it when that hit is this recent. */
export const BREAK_ATTRIBUTION_S = 0.25;
/**
 * One swing: melee-category hits by one player within this time of the swing's FIRST hit (unit 43).
 * A swing's hits usually arrive within 0.05 s, but one swing that cuts neighbouring cells of a soft wall
 * can replicate them up to 0.38 s apart (the same wall gives the same 0.14 / 0.31 s pattern in different
 * matches). Consecutive swings by one player are ≥ 0.66 s apart (150 intervals, first and last round of
 * every corpus match; none in 0.4–0.66 s). Was 0.1 s chained hit-to-hit in unit 33 (6 duplicate swings
 * in 272).
 */
export const MELEE_MERGE_S = 0.45;
/**
 * Entry piece indices are 1-based (piece k = `MapBreakable.fragments` pair k − 1: 635 / 635 entries inside that
 * fragment's bounds on Villa / Outback, 0-based: 74 / 577); 0 = none, and 1024 / -1 mark points on runtime-cut
 * surfaces.
 */
export const PIECE_LIMIT = 1024;

export function rotate(q: Quat, v: Vec3): Vec3 {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r4 = (v: number) => Math.round(v * 10000) / 10000;

function toWorld(h: TimedHit, p: Vec3): Vec3 {
  const r = rotate(h.q, p);
  return [r3(h.pos[0] + r[0]), r3(h.pos[1] + r[1]), r3(h.pos[2] + r[2])];
}

function unitWorld(h: TimedHit, d: Vec3): Vec3 | undefined {
  const n = Math.hypot(d[0], d[1], d[2]);
  if (!Number.isFinite(n) || n < 0.5) return undefined;
  const r = rotate(h.q, [d[0] / n, d[1] / n, d[2] / n]);
  return [r4(r[0]), r4(r[1]), r4(r[2])];
}

/** Player attribution: pawn instigator, else the per-player id `k` learned from this round's pawn hits. */
export interface Attribution {
  pawnToPlayer: Record<string, number>;
  kToPlayer: Map<number, number>;
}

/** Learn `k` (per-player id in hits) → player index from hits whose instigator is a known pawn. */
export function learnShooterIds(
  lives: DestructibleLife[],
  pawnToPlayer: Record<string, number>,
): Map<number, number> {
  const seen = new Map<number, Map<number, number>>();
  for (const l of lives)
    for (const h of l.hits) {
      const p = pawnToPlayer[h.hit.instigator];
      if (p === undefined || h.hit.k < 0) continue;
      const m = seen.get(h.hit.k) ?? new Map<number, number>();
      m.set(p, (m.get(p) ?? 0) + 1);
      seen.set(h.hit.k, m);
    }
  const out = new Map<number, number>();
  const taken = new Set<number>();
  for (const [k, m] of seen) {
    if (m.size !== 1) continue; // ambiguous id
    const [p, n] = [...m][0];
    if (n < 2 || taken.has(p)) continue;
    taken.add(p);
    out.set(k, p);
  }
  return out;
}

function attribute(h: TimedHit, a: Attribution): number | undefined {
  return a.pawnToPlayer[h.hit.instigator] ?? (h.hit.k >= 0 ? a.kToPlayer.get(h.hit.k) : undefined);
}

function identify(l: DestructibleLife, e: DestructionEvent): void {
  if (l.map) e.target = l.entityId;
  else e.entityId = l.entityId;
}

/** The `hole` / `damage` event of one hit. */
export function hitEvent(l: DestructibleLife, h: TimedHit, a: Attribution): DestructionEvent {
  const hit = h.hit;
  const dmg = damageByUid(hit.damage);
  const e: DestructionEvent = { kind: 'destruction', t: h.t, action: hit.entries.length ? 'hole' : 'damage' };
  identify(l, e);
  if (!h.unplaced) {
    const pts: Vec3[] = [];
    const keys = new Set<string>();
    for (const en of hit.entries) {
      if (![...en.p].every(Number.isFinite)) continue;
      const w = toWorld(h, en.p);
      const key = w.join(',');
      if (keys.has(key)) continue;
      keys.add(key);
      pts.push(w);
    }
    if (pts.length) {
      e.pos = pts[0];
      if (pts.length > 1) e.points = pts.slice(1);
    } else if ([...hit.origin].every(Number.isFinite)) e.pos = toWorld(h, hit.origin);
    const travel = unitWorld(h, hit.dir);
    const normal = hit.entries.length ? unitWorld(h, hit.entries[0].n) : undefined;
    if (travel) e.dir = travel;
    else if (normal) e.dir = normal;
    if (normal) e.normal = normal;
  }
  if (dmg) e.radius = dmg.radius;
  e.cause = dmg?.cause ?? 'unknown';
  const pieces = [...new Set(hit.entries.map((en) => en.idx).filter((i) => i >= 1 && i < PIECE_LIMIT))].map(
    (i) => i - 1,
  );
  if (pieces.length) e.pieces = pieces.sort((x, y) => x - y);
  const player = attribute(h, a);
  if (player !== undefined) e.player = player;
  if (hit.instigator !== '0') e.instigator = hit.instigator;
  e.damageUid = hit.damage;
  return e;
}

/** The `break` event of a destroyed object. */
export function breakEvent(l: DestructibleLife, a: Attribution): DestructionEvent | undefined {
  if (l.destroyedAt === undefined) return undefined;
  const e: DestructionEvent = { kind: 'destruction', t: l.destroyedAt, action: 'break' };
  identify(l, e);
  const by = l.destroyedAfter !== undefined ? l.hits[l.destroyedAfter] : undefined;
  if (by && l.destroyedAt - by.t <= BREAK_ATTRIBUTION_S) {
    const hole = hitEvent(l, by, a);
    if (hole.pos) e.pos = hole.pos;
    if (hole.dir) e.dir = hole.dir;
    if (hole.radius !== undefined && (hole.cause === 'explosion' || hole.cause === 'breach'))
      e.radius = hole.radius;
    e.cause = hole.cause;
    if (hole.player !== undefined) e.player = hole.player;
    if (hole.instigator) e.instigator = hole.instigator;
    e.damageUid = hole.damageUid;
  }
  return e;
}

/**
 * One `melee` event per swing: melee-category hits by one player within MELEE_MERGE_S of the swing's
 * first hit. The event carries the first hit's time, target and impact point (`source: 'destruction'`).
 */
export function meleeEvents(holes: DestructionEvent[]): MeleeEvent[] {
  const swings: MeleeEvent[] = [];
  const open = new Map<number, MeleeEvent>();
  const melee = holes
    .filter(
      (h) => h.player !== undefined && h.damageUid && damageByUid(h.damageUid)?.category === MELEE_CATEGORY,
    )
    .sort((x, y) => x.t - y.t);
  for (const h of melee) {
    const p = h.player as number;
    const cur = open.get(p);
    if (cur && h.t - cur.t <= MELEE_MERGE_S) continue;
    const e: MeleeEvent = { kind: 'melee', t: h.t, player: p, hit: true, source: 'destruction' };
    const target = h.target ?? h.entityId;
    if (target) e.target = target;
    if (h.pos) e.pos = h.pos;
    open.set(p, e);
    swings.push(e);
  }
  return swings;
}
