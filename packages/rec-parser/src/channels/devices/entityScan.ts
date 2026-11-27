/**
 * Full scan of the entity channel `E3C4A520` (rec-format.md §2) including the record classes the core
 * `entityUpdates` helper skips: spawn (`0xFE857361`), map-object spawn (`0xFE857362`) and the 4-byte
 * despawn record (`0xFE857363`). The static blob (`u16 n; n × {u64 id, u32 len, payload}`) holds the
 * spawns of everything alive at recording start (t = 0).
 *
 * Spawn payload (verified 648/648 in Villa R01, all corpus rounds parse):
 *   +0x00 u32 class   +0x04 u64 entity   +0x0c u32 0
 *   +0x10 f32 x, y, z (world; (0,0,-100) = pooled / not placed)   +0x1c f32 qx, qy, qz, qw
 *   +0x2c u8 flag     +0x2d u64 parent entity (usually id-2..: an internal sub-object, not the owner)
 *   +0x35 u32 nTags, nTags × u32 tag (archetype component hashes), u64 resource uid (forge uid), u32 0,
 *   u32 nComps, nComps × { u64 uid, u32 slotHash, u32 0 }, then 17 bytes (zero).
 * Pawns list their equipment uids in comps (slot 2F4A3E60 = drone, C2CFDC64 / 70D8A5B4 = weapons,
 * 1DA32C08 / AFB455D8 = gadgets); weapons list their attachment uids.
 */
import { ByteReader } from '../../core/ByteReader';
import { CHANNEL, type PacketStream } from '../../core/PacketStream';

export const ENT_UPDATE = 0xfe857360;
export const ENT_SPAWN = 0xfe857361;
export const ENT_SPAWN_MAP = 0xfe857362;
export const ENT_DESPAWN = 0xfe857363;

export interface SpawnInfo {
  cls: number;
  entityId: string;
  t: number;
  pos: [number, number, number];
  q: [number, number, number, number];
  flag: number;
  parent: string;
  tags: number[];
  uid: string;
  comps: { uid: string; slot: number }[];
}

/**
 * One continuous placement: samples [first, last] (indices into EntityLife.t) until the entity went back
 * to the pool position (`parked`; destroyed / picked-up pooled objects park instead of despawning).
 */
export interface Placement {
  first: number;
  last: number;
  parked?: number;
}

export interface EntityLife {
  entityId: string;
  spawn?: SpawnInfo;
  despawn?: number;
  /** Real (placed) position samples. */
  t: number[];
  pos: number[];
  /** Rotation samples (own times). */
  qt: number[];
  q: number[];
  /** Placements in time order (an entity can be placed, parked and placed again). */
  placements: Placement[];
}

export interface EntityScan {
  /** Current life per entity id. */
  lives: Map<string, EntityLife>;
  /** Earlier lives of ids that despawned and spawned again. */
  retired: EntityLife[];
  spawnCount: number;
  badSpawns: number;
}

/** Every life, retired ones included. */
export function allLives(scan: EntityScan): EntityLife[] {
  return [...scan.retired, ...scan.lives.values()];
}

/** Decimal string of the u64 at byte offset `o`. */
export function u64s(dv: DataView, o: number): string {
  const lo = dv.getUint32(o, true);
  const hi = dv.getUint32(o + 4, true);
  if (hi < 0x200000) return String(hi * 4294967296 + lo);
  return ((BigInt(hi) << 32n) | BigInt(lo)).toString(10);
}

/** Parse a spawn payload (class 0xFE857361 / 0xFE857362); undefined if malformed. */
export function parseSpawnPayload(p: Uint8Array, t = 0): SpawnInfo | undefined {
  if (p.length < 0x39 + 4) return undefined;
  const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const cls = dv.getUint32(0, true);
  if (cls !== ENT_SPAWN && cls !== ENT_SPAWN_MAP) return undefined;
  const nTags = dv.getUint32(0x35, true);
  let o = 0x39;
  if (nTags > 32 || o + nTags * 4 + 16 > p.length) return undefined;
  const tags: number[] = [];
  for (let i = 0; i < nTags; i++, o += 4) tags.push(dv.getUint32(o, true));
  const uid = u64s(dv, o);
  o += 12; // uid + u32 0
  const nComps = dv.getUint32(o, true);
  o += 4;
  if (nComps > 64 || o + nComps * 16 > p.length) return undefined;
  const comps: SpawnInfo['comps'] = [];
  for (let i = 0; i < nComps; i++, o += 16) comps.push({ uid: u64s(dv, o), slot: dv.getUint32(o + 8, true) });
  const f = (at: number) => dv.getFloat32(at, true);
  return {
    cls,
    entityId: u64s(dv, 4),
    t,
    pos: [f(0x10), f(0x14), f(0x18)],
    q: [f(0x1c), f(0x20), f(0x24), f(0x28)],
    flag: p[0x2c],
    parent: u64s(dv, 0x2d),
    tags,
    uid,
    comps,
  };
}

/** A position that is a real placement (not the pool spot or an all-zero placeholder). */
export function placed(x: number, y: number, z: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  if (z < -50 || Math.abs(x) > 2000 || Math.abs(y) > 2000 || z > 500) return false;
  return !(x === 0 && y === 0 && z === 0);
}

function newLife(entityId: string): EntityLife {
  return { entityId, t: [], pos: [], qt: [], q: [], placements: [] };
}

/** Append a placed position sample, opening a new placement after a park (or at the first sample). */
function addPosition(life: EntityLife, t: number, x: number, y: number, z: number): void {
  const n = life.t.length;
  const cur = life.placements[life.placements.length - 1];
  const open = cur !== undefined && cur.parked === undefined;
  // drop exact duplicates within a placement (positions are re-sent on unrelated mask bits)
  if (
    open &&
    life.pos[n * 3 - 3] === x &&
    life.pos[n * 3 - 2] === y &&
    life.pos[n * 3 - 1] === z &&
    t - life.t[n - 1] < 1
  )
    return;
  life.t.push(t);
  life.pos.push(x, y, z);
  if (open) cur.last = n;
  else life.placements.push({ first: n, last: n });
}

function addRotation(life: EntityLife, t: number, qx: number, qy: number, qz: number, qw: number): void {
  const n = Math.hypot(qx, qy, qz, qw);
  if (Math.abs(n - 1) >= 0.01) return;
  life.qt.push(t);
  life.q.push(qx / n, qy / n, qz / n, qw / n);
}

/** Feed one entity payload into the scan (exported for synthetic tests). */
export function feedEntityPayload(scan: EntityScan, entityId: string, payload: Uint8Array, t: number): void {
  if (payload.length < 4) return;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const cls = dv.getUint32(0, true);
  let life = scan.lives.get(entityId);
  if (!life) {
    life = newLife(entityId);
    scan.lives.set(entityId, life);
  }
  if (cls === ENT_DESPAWN) {
    life.despawn ??= t;
    return;
  }
  if (cls === ENT_SPAWN || cls === ENT_SPAWN_MAP) {
    scan.spawnCount++;
    const s = parseSpawnPayload(payload, t);
    if (!s) {
      scan.badSpawns++;
      return;
    }
    if (life.despawn !== undefined) {
      // id reused after a despawn: start a new life (not seen in the corpus, handled defensively)
      scan.retired.push(life);
      life = newLife(entityId);
      scan.lives.set(entityId, life);
    }
    life.spawn ??= s;
    if (placed(s.pos[0], s.pos[1], s.pos[2])) {
      addPosition(life, t, s.pos[0], s.pos[1], s.pos[2]);
      addRotation(life, t, s.q[0], s.q[1], s.q[2], s.q[3]);
    }
    return;
  }
  if (cls !== ENT_UPDATE || payload.length < 6) return;
  const mask = dv.getUint16(4, true);
  let off = 6;
  if ((mask & 0x180) === 0x180 && payload.length >= off + 16) {
    const x = dv.getFloat32(off, true);
    const y = dv.getFloat32(off + 4, true);
    const z = dv.getFloat32(off + 8, true);
    if (placed(x, y, z)) addPosition(life, t, x, y, z);
    else if (z < -50) {
      const cur = life.placements[life.placements.length - 1];
      if (cur && cur.parked === undefined) cur.parked = t;
    }
    off += 16;
  }
  if ((mask & 0x280) === 0x280 && payload.length >= off + 16)
    addRotation(
      life,
      t,
      dv.getFloat32(off, true),
      dv.getFloat32(off + 4, true),
      dv.getFloat32(off + 8, true),
      dv.getFloat32(off + 12, true),
    );
}

/** Feed one entity-channel record (`u16 n; n × {u64 id, u32 len, payload}`). */
export function feedEntityRecord(scan: EntityScan, data: Uint8Array, t: number): void {
  const r = new ByteReader(data);
  if (r.remaining < 2) return;
  const n = r.u16();
  for (let i = 0; i < n && r.remaining >= 12; i++) {
    const id = r.u64s();
    const len = r.u32();
    if (len > r.remaining) break;
    feedEntityPayload(scan, id, r.bytes(len), t);
  }
}

export function emptyScan(): EntityScan {
  return { lives: new Map(), retired: [], spawnCount: 0, badSpawns: 0 };
}

const cache = new WeakMap<PacketStream, EntityScan>();

/** Scan the whole entity channel once per PacketStream (~150 ms for a 70 MB round). */
export function scanEntities(ps: PacketStream): EntityScan {
  const hit = cache.get(ps);
  if (hit) return hit;
  const scan = emptyScan();
  const st = ps.static(CHANNEL.entities);
  if (st) feedEntityRecord(scan, st, 0);
  for (const p of ps.byType(CHANNEL.entities)) feedEntityRecord(scan, p.data, p.t);
  cache.set(ps, scan);
  return scan;
}

/** Position of an entity at time t (hold last sample); undefined before the first sample. */
export function positionAt(life: EntityLife, t: number): [number, number, number] | undefined {
  const ts = life.t;
  if (!ts.length || t < ts[0] - 0.05) return undefined;
  let lo = 0;
  let hi = ts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (ts[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return [life.pos[lo * 3], life.pos[lo * 3 + 1], life.pos[lo * 3 + 2]];
}
