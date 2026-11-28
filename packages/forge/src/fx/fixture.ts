/**
 * Synthetic forge records for the unit 52 readers (no game data): effect sets with named parameters and
 * keyed curves, light entities, surface responses with their response tables, mesh bindings and
 * materials. Layouts as in docs/research/fx.md § Effect lights and § How effects are reached.
 */
import { crc32 } from '@r6/shared';
import { COMPONENT_MARKER, LIGHT_COMPONENT } from '../lighting/lights';
import { KIND_TEXTURE_SPEC } from '../material/layout';
import type { FxRefSource, FxSubFile } from './effect';
import { KIND_EFFECT_SET, KIND_ENTITY, KIND_RESPONSE_TABLE, KIND_SURFACE_RESPONSE } from './effectSet';

export class FixtureBytes {
  private b: number[] = [];
  get length(): number {
    return this.b.length;
  }
  u8(...v: number[]): this {
    for (const x of v) this.b.push(x & 0xff);
    return this;
  }
  u16(...v: number[]): this {
    for (const x of v) this.u8(x, x >> 8);
    return this;
  }
  u32(v: number): this {
    const d = new DataView(new ArrayBuffer(4));
    d.setUint32(0, v >>> 0, true);
    return this.u8(...new Uint8Array(d.buffer));
  }
  u64(v: bigint): this {
    const d = new DataView(new ArrayBuffer(8));
    d.setBigUint64(0, v, true);
    return this.u8(...new Uint8Array(d.buffer));
  }
  f32(...v: number[]): this {
    for (const x of v) {
      const d = new DataView(new ArrayBuffer(4));
      d.setFloat32(0, x, true);
      this.u8(...new Uint8Array(d.buffer));
    }
    return this;
  }
  zeros(n: number): this {
    for (let i = 0; i < n; i++) this.u8(0);
    return this;
  }
  pad(to: number): this {
    return this.zeros(Math.max(0, to - this.b.length));
  }
  done(): Uint8Array {
    return Uint8Array.from(this.b);
  }
}

export interface FixtureSetParam {
  name: string;
  /** One value: f32 (type 0x0A); four: vec4 (type 0x0D). */
  value: number[];
}

export interface FixtureSetCurve {
  cls: number;
  /** Key times in 1/120 s ticks. */
  ticks: number[];
  values: number[];
}

/** An effect-set payload: declarations, values, keyed curves, then the referenced uids. */
export function effectSetPayload(
  o: { params?: FixtureSetParam[]; curves?: FixtureSetCurve[]; refs?: bigint[]; undeclared?: number } = {},
): Uint8Array {
  const w = new FixtureBytes().u32(KIND_EFFECT_SET).zeros(4);
  for (const p of o.params ?? []) w.u32(0x6ce00deb).u32(crc32(p.name)).u8(0);
  for (const p of o.params ?? [])
    w.u32(crc32(p.name))
      .zeros(6)
      .u8(p.value.length === 1 ? 0x0a : 0x0d)
      .zeros(5)
      .f32(...p.value)
      .zeros(4);
  if (o.undeclared !== undefined) w.u32(o.undeclared).zeros(6).u8(0x0a).zeros(5).f32(99).zeros(4);
  for (const c of o.curves ?? [])
    w.u32(c.cls)
      .u8(0)
      .u16(c.ticks.length, c.ticks.length)
      .u16(...c.ticks)
      .f32(...c.values)
      .zeros(4);
  for (const r of o.refs ?? []) w.u64(r).zeros(4);
  return w.done();
}

/** A light entity (identity placement) with the light component's colour, power and range. */
export function lightEntityPayload(o: {
  color: [number, number, number];
  lumens: number;
  range: number;
}): Uint8Array {
  const w = new FixtureBytes().u32(KIND_ENTITY);
  for (const v of [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) w.f32(v);
  w.pad(64).zeros(2).u16(COMPONENT_MARKER).u32(0).u32(LIGHT_COMPONENT);
  const at = w.length;
  w.pad(at + 89).u8(2); // spot
  w.pad(at + 97).f32(...o.color, 1, o.lumens);
  w.pad(at + 123).f32(25);
  w.pad(at + 256).f32(0.1, o.range, 0.5, 1);
  return w.zeros(8).done();
}

/** A payload of `kind` that references `refs` (u64 each, 12 B apart). */
export function refsPayload(kind: number, refs: bigint[]): Uint8Array {
  const w = new FixtureBytes().u32(kind).zeros(4);
  for (const r of refs) w.u64(r).zeros(4);
  return w.done();
}

/** A surface response (56 B): sound switch @4, response table @12, decal set @20. */
export function responsePayload(table: bigint): Uint8Array {
  return new FixtureBytes().u32(KIND_SURFACE_RESPONSE).u64(0n).u64(table).u64(0n).pad(56).done();
}

/** A response table whose slot 0 names `set`. */
export function responseTablePayload(set: bigint): Uint8Array {
  return refsPayload(KIND_RESPONSE_TABLE, [set]);
}

/** A TextureMapSpec (role @4, map @11). */
export function textureSpecPayload(role: number, map: bigint): Uint8Array {
  const p = new Uint8Array(24);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_TEXTURE_SPEC, true);
  dv.setUint32(4, role, true);
  dv.setBigUint64(11, map, true);
  return p;
}

/** A reference source over synthetic records (a `kind` filter returns only records of that kind). */
export function recordSource(records: ReadonlyMap<bigint, FxSubFile>): FxRefSource {
  return {
    has: (u) => records.has(u),
    read: (u, kind) => {
      const r = records.get(u);
      return r && (kind === undefined || r.kind === kind) ? r : undefined;
    },
  };
}
