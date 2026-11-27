/**
 * Synthetic byte builders for unit 04's tests (entity-channel records, property-tree records, a fake
 * PacketStream). Test-only: nothing in the decoders imports this file.
 */
import type { DecodeContext } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';
import { ENT_DESPAWN, ENT_SPAWN, ENT_UPDATE } from './entityScan';

export class Bytes {
  readonly a: number[] = [];
  u8(v: number): this {
    this.a.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v).u8(v >>> 8);
  }
  u32(v: number): this {
    return this.u16(v & 0xffff).u16(v >>> 16);
  }
  u64(v: bigint | number | string): this {
    const b = BigInt(v);
    return this.u32(Number(b & 0xffffffffn)).u32(Number(b >> 32n));
  }
  f32(v: number): this {
    const dv = new DataView(new ArrayBuffer(4));
    dv.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) this.a.push(dv.getUint8(i));
    return this;
  }
  raw(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.a.push(b[i]);
    return this;
  }
  get length(): number {
    return this.a.length;
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.a);
  }
}

export interface SpawnSpec {
  entity: bigint | number;
  pos?: [number, number, number];
  q?: [number, number, number, number];
  tags: number[];
  uid?: bigint | number;
  comps?: { uid: bigint | number; slot: number }[];
  cls?: number;
  parent?: bigint | number;
}

export function spawnPayload(s: SpawnSpec): Uint8Array {
  const b = new Bytes()
    .u32(s.cls ?? ENT_SPAWN)
    .u64(s.entity)
    .u32(0);
  const [x, y, z] = s.pos ?? [0, 0, -100];
  const [qx, qy, qz, qw] = s.q ?? [0, 0, 0, 1];
  b.f32(x).f32(y).f32(z).f32(qx).f32(qy).f32(qz).f32(qw);
  b.u8(0).u64(s.parent ?? 0);
  b.u32(s.tags.length);
  for (const t of s.tags) b.u32(t);
  b.u64(s.uid ?? 0).u32(0);
  const comps = s.comps ?? [];
  b.u32(comps.length);
  for (const c of comps) b.u64(c.uid).u32(c.slot).u32(0);
  b.raw(new Uint8Array(17));
  return b.bytes();
}

export function updatePayload(
  pos?: [number, number, number],
  q?: [number, number, number, number],
): Uint8Array {
  const mask = (pos ? 0x180 : 0) | (q ? 0x280 : 0) | 0x01;
  const b = new Bytes().u32(ENT_UPDATE).u16(mask);
  if (pos) b.f32(pos[0]).f32(pos[1]).f32(pos[2]).f32(1);
  if (q) b.f32(q[0]).f32(q[1]).f32(q[2]).f32(q[3]);
  return b.bytes();
}

export function despawnPayload(): Uint8Array {
  return new Bytes().u32(ENT_DESPAWN).bytes();
}

/** Entity-channel record: u16 n; n × {u64 id, u32 len, payload}. */
export function entityRecord(items: { id: bigint | number; payload: Uint8Array }[]): Uint8Array {
  const b = new Bytes().u16(items.length);
  for (const it of items) b.u64(it.id).u32(it.payload.length).raw(it.payload);
  return b.bytes();
}

/** Property-tree token builder; `record()` wraps the tokens as `u8 4, u32 n, tokens, u32 0`. */
export class Tokens {
  private readonly b = new Bytes();
  block(ent: bigint | number, hash = 0x09e48417, count = 0): this {
    this.b.u8(0x18).u64(ent).u32(hash).u32(count);
    return this;
  }
  entProp(ent: bigint | number, hash: number, value: Uint8Array): this {
    this.b.u8(0x23).u64(ent).u32(hash).u8(value.length).raw(value);
    return this;
  }
  prop(hash: number, value: Uint8Array): this {
    this.b.u8(0x22).u32(hash).u8(value.length).raw(value);
    return this;
  }
  link(parent: bigint | number, hash: number, child: bigint | number): this {
    this.b.u8(0x1b).u64(parent).u32(hash).u64(child).u32(0);
    return this;
  }
  decl(hash: number, child: bigint | number): this {
    this.b.u8(0x1a).u32(hash).u64(child).u32(0);
    return this;
  }
  arrRef(hash: number, index: number, child: bigint | number): this {
    this.b.u8(0x1e).u32(hash).u32(index).u64(child).u32(0);
    return this;
  }
  record(): Uint8Array {
    return new Bytes().u8(4).u32(this.b.length).raw(this.b.a).u32(0).bytes();
  }
}
export const v32 = (v: number) => new Bytes().u32(v).bytes();
export const v64 = (v: bigint | number | string) => new Bytes().u64(v).bytes();
export const vf32 = (v: number) => new Bytes().f32(v).bytes();
export const v8 = (v: number) => Uint8Array.of(v);

export interface FakeStreamSpec {
  duration?: number;
  statics?: Record<number, Uint8Array>;
  packets?: Record<number, { t: number; data: Uint8Array }[]>;
}

/** Minimal PacketStream stand-in (byType / static / duration / header). */
export function fakeStream(spec: FakeStreamSpec): PacketStream {
  const fake = {
    duration: spec.duration ?? 200,
    header: [] as [string, string][],
    static: (id: number) => spec.statics?.[id],
    byType: (id: number) => (spec.packets?.[id] ?? []).map((p, i) => ({ frame: i, t: p.t, data: p.data })),
  };
  return fake as unknown as PacketStream;
}

export function fakeCtx(
  players: { id: string; team: 0 | 1 }[],
  pawnToPlayer: Record<string, number> = {},
): DecodeContext {
  return {
    header: {} as DecodeContext['header'],
    players: players.map((p, i) => ({
      index: i,
      playerId: p.id,
      profileId: `profile-${i}`,
      name: `P${i}`,
      teamIndex: p.team,
      alliance: p.team ? 4 : 3,
      operator: {},
      isRecordingPlayer: i === 0,
    })),
    playerIndexById: Object.fromEntries(players.map((p, i) => [p.id, i])),
    pawnToPlayer,
    playerEntityToPlayer: {},
    warnings: [],
  };
}
