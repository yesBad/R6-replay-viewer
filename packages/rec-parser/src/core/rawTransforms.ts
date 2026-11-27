/**
 * Raw entity transforms from the entity channel `E3C4A520` (rec-format.md §2): per entity, the
 * position (mask & 0x180 == 0x180) and body quaternion (mask & 0x280 == 0x280) samples, plus the mask
 * and payload sizes. No pawn/player semantics — unit 03 builds PlayerTracks on top of this.
 */
import { ByteReader } from './ByteReader';
import { CHANNEL, type PacketStream } from './PacketStream';

export const ENTITY_CLASS_UPDATE = 0xfe857360;
export const ENTITY_CLASS_SPAWN = 0xfe857361;

export interface EntityUpdate {
  entityId: string;
  t: number;
  frame: number;
  cls: number;
  mask: number;
  /** Payload range in the packet buffer. */
  payload: Uint8Array;
}

export interface RawEntityTransforms {
  entityId: string;
  /** Position samples. */
  t: Float32Array;
  pos: Float32Array; // x,y,z
  /** Rotation samples. */
  qt: Float32Array;
  q: Float32Array; // x,y,z,w
  updates: number;
  spawnAt?: number;
  masks: Map<number, number>;
}

/** Iterate every entity update in the entity channel (zero-copy payload views). */
export function* entityUpdates(ps: PacketStream): Generator<EntityUpdate> {
  for (const p of ps.byType(CHANNEL.entities)) {
    const r = new ByteReader(p.data);
    if (r.remaining < 2) continue;
    const n = r.u16();
    for (let i = 0; i < n && r.remaining >= 12; i++) {
      const entityId = r.u64s();
      const len = r.u32();
      if (len > r.remaining) break;
      const payload = r.bytes(len);
      if (len < 6) continue;
      const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      yield {
        entityId,
        t: p.t,
        frame: p.frame,
        cls: dv.getUint32(0, true),
        mask: dv.getUint16(4, true),
        payload,
      };
    }
  }
}

function plausible(x: number, y: number, z: number): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z) &&
    Math.abs(x) < 2000 &&
    Math.abs(y) < 2000 &&
    Math.abs(z) < 500
  );
}

/** Collect raw transforms for all entities (or a filter). */
export function readRawTransforms(
  ps: PacketStream,
  filter?: (entityId: string) => boolean,
): Map<string, RawEntityTransforms> {
  type Acc = {
    t: number[];
    pos: number[];
    qt: number[];
    q: number[];
    updates: number;
    spawnAt?: number;
    masks: Map<number, number>;
  };
  const acc = new Map<string, Acc>();
  for (const u of entityUpdates(ps)) {
    if (filter && !filter(u.entityId)) continue;
    let a = acc.get(u.entityId);
    if (!a) {
      a = { t: [], pos: [], qt: [], q: [], updates: 0, masks: new Map() };
      acc.set(u.entityId, a);
    }
    a.updates++;
    a.masks.set(u.mask, (a.masks.get(u.mask) ?? 0) + 1);
    if (u.cls === ENTITY_CLASS_SPAWN && a.spawnAt === undefined) a.spawnAt = u.t;
    const dv = new DataView(u.payload.buffer, u.payload.byteOffset, u.payload.byteLength);
    let off = 6;
    if ((u.mask & 0x180) === 0x180 && u.payload.length >= off + 16) {
      const x = dv.getFloat32(off, true);
      const y = dv.getFloat32(off + 4, true);
      const z = dv.getFloat32(off + 8, true);
      if (plausible(x, y, z)) {
        a.t.push(u.t);
        a.pos.push(x, y, z);
      }
      off += 16;
    }
    if ((u.mask & 0x280) === 0x280 && u.payload.length >= off + 16) {
      const qx = dv.getFloat32(off, true);
      const qy = dv.getFloat32(off + 4, true);
      const qz = dv.getFloat32(off + 8, true);
      const qw = dv.getFloat32(off + 12, true);
      const n = Math.hypot(qx, qy, qz, qw);
      if (Math.abs(n - 1) < 0.01) {
        a.qt.push(u.t);
        a.q.push(qx / n, qy / n, qz / n, qw / n);
      }
    }
  }
  const out = new Map<string, RawEntityTransforms>();
  for (const [entityId, a] of acc) {
    out.set(entityId, {
      entityId,
      t: Float32Array.from(a.t),
      pos: Float32Array.from(a.pos),
      qt: Float32Array.from(a.qt),
      q: Float32Array.from(a.q),
      updates: a.updates,
      spawnAt: a.spawnAt,
      masks: a.masks,
    });
  }
  return out;
}

/** Heuristic: entities that look like pawns (many position updates with a camera block). */
export function likelyPawns(ps: PacketStream, minSamples = 200): string[] {
  const counts = new Map<string, { pos: number; cam: number }>();
  for (const u of entityUpdates(ps)) {
    let c = counts.get(u.entityId);
    if (!c) {
      c = { pos: 0, cam: 0 };
      counts.set(u.entityId, c);
    }
    if ((u.mask & 0x180) === 0x180) c.pos++;
    if (u.mask & 0x08) c.cam++;
  }
  return [...counts.entries()]
    .filter(([, c]) => c.pos >= minSamples && c.cam > minSamples / 4)
    .sort((a, b) => b[1].pos - a[1].pos)
    .map(([id]) => id);
}
