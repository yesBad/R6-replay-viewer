/**
 * One pass over the entity channel collecting the destruction history of every destructible entity
 * (unit 33). Map breakables are replicated under their map entity uid (spawn class 0xFE857362) from the
 * moment they are first damaged; deployed barricades are dynamic entities (0xFE857361) pooled at
 * z = -100 and moved into place by transform updates.
 *
 * Updates re-send the latest element(s) of the list, not the whole history, so the history is the
 * ordered set of unique hits (by bytes, state byte excluded) plus the first destroyed mark.
 */
import type { Vec3 } from '@r6/shared';
import { ByteReader } from '../../core/ByteReader';
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import {
  ENT_DESPAWN,
  ENT_SPAWN,
  ENT_SPAWN_MAP,
  ENT_UPDATE,
  parseSpawnPayload,
  placed,
} from '../devices/entityScan';
import {
  COMP_TRANSFORM,
  type DestructionHit,
  destructibleBit,
  HIT_LAYOUT,
  type HitLayout,
  readDestructible,
} from './parse';

export type Quat = [number, number, number, number];

export interface TimedHit {
  t: number;
  hit: DestructionHit;
  /** Object transform when the hit happened (hit coordinates are relative to it). */
  pos: Vec3;
  q: Quat;
  /** The object was not placed yet (pooled) when the hit arrived. */
  unplaced?: boolean;
}

export interface DestructibleLife {
  entityId: string;
  /** Map-spawned: the entity id is the map entity uid of the breakable. */
  map: boolean;
  tags: number[];
  spawnT: number;
  despawnT?: number;
  /** Latest placed transform. */
  pos: Vec3;
  q: Quat;
  placedAt?: number;
  hits: TimedHit[];
  destroyedAt?: number;
  /** Index in `hits` of the hit right before the destroyed mark (same delta list, else the latest one). */
  destroyedAfter?: number;
  /** Updates that carried the component / failed to parse. */
  updates: number;
  failed: number;
  /** Identical hits re-sent (states 2→3 and server re-sends). */
  repeats: number;
}

export interface DestructionScan {
  lives: DestructibleLife[];
  failures: Record<string, number>;
  searched: number;
}

const cache = new WeakMap<PacketStream, { layout: HitLayout; scan: DestructionScan }>();

function normQuat(q: Quat): Quat | undefined {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(n) || Math.abs(n - 1) > 0.01) return undefined;
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

interface Tracking {
  life: DestructibleLife;
  dbit: number;
  /** Hit key → index in life.hits. */
  keys: Map<string, number>;
}

export function emptyDestructionScan(): DestructionScan {
  return { lives: [], failures: {}, searched: 0 };
}

/** Feed one entity payload (exported for synthetic tests). */
export function feedDestruction(
  scan: DestructionScan,
  live: Map<string, Tracking>,
  entityId: string,
  payload: Uint8Array,
  t: number,
  layout: HitLayout = HIT_LAYOUT,
): void {
  if (payload.length < 4) return;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const cls = dv.getUint32(0, true);
  if (cls === ENT_SPAWN || cls === ENT_SPAWN_MAP) {
    const s = parseSpawnPayload(payload, t);
    if (!s) return;
    const dbit = destructibleBit(s.tags);
    const prev = live.get(entityId);
    if (prev && prev.life.despawnT === undefined) return; // re-sent spawn of a live entity
    if (dbit === undefined) {
      live.delete(entityId);
      return;
    }
    const q = normQuat(s.q) ?? [0, 0, 0, 1];
    const isPlaced = placed(s.pos[0], s.pos[1], s.pos[2]);
    const life: DestructibleLife = {
      entityId,
      map: cls === ENT_SPAWN_MAP,
      tags: s.tags,
      spawnT: t,
      pos: [s.pos[0], s.pos[1], s.pos[2]],
      q,
      placedAt: isPlaced ? t : undefined,
      hits: [],
      updates: 0,
      failed: 0,
      repeats: 0,
    };
    scan.lives.push(life);
    live.set(entityId, { life, dbit, keys: new Map() });
    return;
  }
  const tr = live.get(entityId);
  if (!tr) return;
  const life = tr.life;
  if (cls === ENT_DESPAWN) {
    life.despawnT ??= t;
    return;
  }
  if (cls !== ENT_UPDATE || life.despawnT !== undefined || payload.length < 5) return;
  const comps = payload[4];
  if (comps & COMP_TRANSFORM && payload.length >= 6) {
    const pm = payload[5];
    let o = 6;
    if (pm & 0x01 && o + 16 <= payload.length) {
      const x = dv.getFloat32(o, true);
      const y = dv.getFloat32(o + 4, true);
      const z = dv.getFloat32(o + 8, true);
      if (placed(x, y, z)) {
        life.pos = [x, y, z];
        life.placedAt ??= t;
      }
      o += 16;
    }
    if (pm & 0x02 && o + 16 <= payload.length) {
      const q = normQuat([
        dv.getFloat32(o, true),
        dv.getFloat32(o + 4, true),
        dv.getFloat32(o + 8, true),
        dv.getFloat32(o + 12, true),
      ]);
      if (q) life.q = q;
    }
  }
  const r = readDestructible(payload, tr.dbit, life.tags, layout);
  if (!r) return;
  life.updates++;
  if (!r.ok) {
    life.failed++;
    scan.failures[r.reason] = (scan.failures[r.reason] ?? 0) + 1;
    return;
  }
  if (r.framing === 'search') scan.searched++;
  let prev: number | undefined; // index of the previous element of this list, if a hit
  for (const e of r.elements) {
    if (e.destroyed) {
      if (life.destroyedAt === undefined) {
        life.destroyedAt = t;
        const after = prev ?? life.hits.length - 1;
        if (after >= 0) life.destroyedAfter = after;
      }
      prev = undefined;
      continue;
    }
    const seen = tr.keys.get(e.key);
    if (seen !== undefined) {
      life.repeats++;
      prev = seen;
      continue;
    }
    tr.keys.set(e.key, life.hits.length);
    prev = life.hits.length;
    const h: TimedHit = { t, hit: e, pos: [...life.pos], q: [...life.q] };
    if (life.placedAt === undefined) h.unplaced = true;
    life.hits.push(h);
  }
}

/** Feed one entity-channel record (`u16 n; n × {u64 id, u32 len, payload}`). */
export function feedDestructionRecord(
  scan: DestructionScan,
  live: Map<string, Tracking>,
  data: Uint8Array,
  t: number,
  layout: HitLayout = HIT_LAYOUT,
): void {
  const r = new ByteReader(data);
  if (r.remaining < 2) return;
  const n = r.u16();
  for (let i = 0; i < n && r.remaining >= 12; i++) {
    const id = r.u64s();
    const len = r.u32();
    if (len > r.remaining) break;
    feedDestruction(scan, live, id, r.bytes(len), t, layout);
  }
}

/** Scan the entity channel once per PacketStream (and hit layout: the version profile's, default Y11S3). */
export function scanDestruction(ps: PacketStream, layout: HitLayout = HIT_LAYOUT): DestructionScan {
  const hit = cache.get(ps);
  if (hit && hit.layout.hitHead === layout.hitHead && hit.layout.hitCountAt === layout.hitCountAt)
    return hit.scan;
  const scan = emptyDestructionScan();
  const live = new Map<string, Tracking>();
  const st = ps.static(CHANNEL.entities);
  if (st) feedDestructionRecord(scan, live, st, 0, layout);
  for (const p of ps.byType(CHANNEL.entities)) feedDestructionRecord(scan, live, p.data, p.t, layout);
  cache.set(ps, { layout, scan });
  return scan;
}
