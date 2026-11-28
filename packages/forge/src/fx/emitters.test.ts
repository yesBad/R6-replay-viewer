import { describe, expect, it } from 'vitest';
import {
  curveAt,
  decodeEmitter,
  effectEmitters,
  emitterEvents,
  FX_EMITTER_CLASS,
  FX_MODULE,
  FX_SUB,
  parseEffectGraph,
  readCurve,
  renderFlags,
  specMaps,
} from './emitters';

/** Little-endian byte writer for synthetic effect payloads (layout of docs/research/fx.md). */
class W {
  private b: number[] = [];
  get length(): number {
    return this.b.length;
  }
  u8(...v: number[]): this {
    this.b.push(...v.map((x) => x & 0xff));
    return this;
  }
  u16(v: number): this {
    return this.u8(v, v >> 8);
  }
  u32(v: number): this {
    const a = new Uint8Array(4);
    new DataView(a.buffer).setUint32(0, v >>> 0, true);
    return this.u8(...a);
  }
  u64(v: bigint): this {
    const a = new Uint8Array(8);
    new DataView(a.buffer).setBigUint64(0, v, true);
    return this.u8(...a);
  }
  f32(...v: number[]): this {
    for (const x of v) {
      const a = new Uint8Array(4);
      new DataView(a.buffer).setFloat32(0, x, true);
      this.u8(...a);
    }
    return this;
  }
  /** Object id `u16 seq, F8 FB, u32 0`. */
  id(seq: number): this {
    return this.u16(seq).u8(0xf8, 0xfb).u32(0);
  }
  /** Top-level module header: id, class, `01 01`, owner, serial (data starts 26 B after the id). */
  module(seq: number, cls: number, serial = seq): this {
    return this.id(seq).u32(cls).u8(1, 1).u64(EFFECT).u32(serial);
  }
  /** Inline float / int parameter `[u32][u8][base][range]`. */
  rand(seq: number, base: number, range: number, int = false): this {
    this.id(seq)
      .u32(int ? FX_SUB.int : FX_SUB.float)
      .u32(0)
      .u8(0);
    return int ? this.u32(base).u32(range) : this.f32(base, range);
  }
  vec(seq: number, base: number[], range: number[]): this {
    return this.id(seq)
      .u32(FX_SUB.vec3)
      .u32(0)
      .u8(0)
      .f32(...base, ...range);
  }
  /** Curve over life: n keys of `stride` floats, mode 1 = (base, range) pairs per component. */
  curve(
    seq: number,
    o: { t0?: number; range?: number; mode: number; dim: number; keys: number[][]; k?: number },
  ): this {
    const n = o.keys.length;
    const stride = o.keys[0].length;
    const range = o.range ?? 1;
    this.id(seq).u32(FX_SUB.curve).u32(0);
    this.f32(o.t0 ?? 0, range, 1 / range, (n - 1) / range)
      .u8(o.mode, o.dim, stride)
      .u16(n)
      .u32(n * stride);
    for (const k of o.keys) this.f32(...k);
    return this.f32(o.k ?? 1);
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.b);
  }
}

const EFFECT = 0x99_0000_0001n;
const SPEC = 0x20_0000_0001n;
const MAP = 0x77_0000_0001n;

/**
 * One burst emitter with every module the decoder reads, plus a sub-emitter without a spawn module. `ext`
 * (unit 52) gives the renderer module its full flag block and the first emitter an event module that
 * spawns the second.
 */
function payload(ext = false): Uint8Array {
  const w = new W().u32(0x94329d73).u32(2).u32(2);
  const emitter = (uid: bigint, mods: number[]) => {
    w.u8(0).u64(uid).u32(FX_EMITTER_CLASS).u8(1, 1).u64(EFFECT).u32(mods.length);
    for (const m of mods) w.u8(2).id(m);
    for (let i = 0; i < 36; i++) w.u8(0); // tail
  };
  emitter(1001n, ext ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  emitter(1002n, [11]);
  w.u32(ext ? 12 : 11);
  // spawn: flag 1 (burst), count 12 + 4, rate 0, [1, duration 0.5], extra (1, 0)
  w.module(1, FX_MODULE.spawn).u32(1).rand(100, 12, 4, true).rand(101, 0, 0).f32(1, 0.5);
  w.rand(102, 0, 0).rand(103, 1, 0);
  // shape: 162 B, sphere (type 3) of radius 0.25, 30°, offset (0, 0, 0.1), axis (0, 0, 1)
  w.module(2, FX_MODULE.shape);
  const sh = new Uint8Array(162);
  const dv = new DataView(sh.buffer);
  dv.setFloat32(40, 1, true);
  dv.setFloat32(56, 0.1, true);
  dv.setFloat32(64, 1, true);
  sh[77] = 3;
  dv.setFloat32(85, 0.25, true);
  dv.setFloat32(105, 30, true);
  w.u8(...sh);
  // velocity: raw {90, 0, 0, mode 0, cone 0.5}, speed 3 + 4
  w.module(3, FX_MODULE.velocity).f32(90).u32(0).u32(0).u32(0).f32(0.5).rand(104, 3, 4);
  w.module(4, FX_MODULE.lifetime).u32(0).rand(105, 0.5, 0.5);
  // size: mode 1, vec (0.2, 0.1, 0) + (0.1, 0.05, 0), curve 0.1 → 0.4 (x and y, no range)
  w.module(5, FX_MODULE.size).u32(1).vec(106, [0.2, 0.1, 0], [0.1, 0.05, 0]);
  w.curve(107, {
    mode: 1,
    dim: 2,
    keys: [
      [0.1, 0, 0.1, 0],
      [0.4, 0.2, 0.4, 0.2],
    ],
    k: 1,
  });
  // rotation: initial (0, 180, 0) + (0, 360, 0), spin (0, 90, 0) + 0
  w.module(6, FX_MODULE.rotation).vec(108, [0, 180, 0], [0, 360, 0]).vec(109, [0, 90, 0], [0, 0, 0]);
  // colour: raw {u32, u32, f32 0, factor 2, f32 1}, ARGB curve (1, 1, .5, 0) → (0, 1, .5, 0)
  w.module(7, FX_MODULE.color).u32(0).u32(0).f32(0, 2, 1);
  w.curve(110, {
    mode: 0,
    dim: 4,
    keys: [
      [1, 1, 0.5, 0],
      [0, 1, 0.5, 0],
    ],
  });
  // flipbook: mode 2 (animated), {1, 4 cols, 2 rows}, 24 fps
  w.module(8, FX_MODULE.flipbook).u32(2).rand(111, 24, 0).f32(1).u32(4).u32(2);
  // accel (0, 0, −9.81), drag 2 + 1
  w.module(9, FX_MODULE.accel).u32(0).vec(112, [0, 0, -9.81], [0, 0, 0]);
  if (ext) {
    // renderer flags: blend 4 (alpha) @63, emissive @79, soft @80
    const r = new Uint8Array(96);
    new DataView(r.buffer).setBigUint64(4, SPEC, true);
    r[63] = 4;
    r[79] = 1;
    r[80] = 1;
    w.module(10, FX_MODULE.renderer).u8(...r);
  } else w.module(10, FX_MODULE.renderer).u32(0).u64(SPEC).u32(0);
  w.module(11, FX_MODULE.drag).u32(0).rand(113, 2, 1);
  if (ext) {
    // event: type 2 (during life), count 3 @5, event bit @17, child emitter uid @22, interval 0.05 s
    const e = new Uint8Array(30);
    const dv = new DataView(e.buffer);
    dv.setUint32(0, 2, true);
    e[5] = 3;
    dv.setUint32(17, 1 << 4, true);
    dv.setBigUint64(22, 1002n, true);
    w.module(12, FX_MODULE.child)
      .u8(...e)
      .rand(114, 0.05, 0);
  }
  for (let i = 0; i < 8; i++) w.u8(0); // trailer
  return w.bytes();
}

describe('effect emitter graph', () => {
  it('parses emitters and their modules', () => {
    const g = parseEffectGraph(payload());
    expect(g).toBeDefined();
    expect(g?.emitters.map((e) => e.uid)).toEqual([1001n, 1002n]);
    expect(g?.emitters[0].modules.map((m) => m.cls)).toEqual([
      FX_MODULE.spawn,
      FX_MODULE.shape,
      FX_MODULE.velocity,
      FX_MODULE.lifetime,
      FX_MODULE.size,
      FX_MODULE.rotation,
      FX_MODULE.color,
      FX_MODULE.flipbook,
      FX_MODULE.accel,
      FX_MODULE.renderer,
    ]);
    expect(g?.emitters[1].modules.map((m) => m.cls)).toEqual([FX_MODULE.drag]);
  });

  it('rejects payloads of other kinds and broken emitter records', () => {
    const b = payload();
    expect(parseEffectGraph(b.subarray(0, 8))).toBeUndefined();
    const other = b.slice();
    other[0] = 0;
    expect(parseEffectGraph(other)).toBeUndefined();
    const broken = b.slice();
    broken[12 + 9] = 0; // first emitter's class
    expect(parseEffectGraph(broken)).toBeUndefined();
  });

  it('decodes every module of an emitter', () => {
    const g = parseEffectGraph(payload());
    if (!g) throw new Error('no graph');
    const e = decodeEmitter(g.emitters[0], new Map([[SPEC, MAP]]));
    expect(e.uid).toBe('1001');
    expect(e.map).toBe(MAP.toString());
    expect(e.child).toBeUndefined();
    expect(e.spawn).toEqual({ burst: true, count: [12, 4], rate: [0, 0], duration: 0.5, extra: [1, 0] });
    expect(e.life).toEqual([0.5, 0.5]);
    expect(e.velocityMode).toBe(0);
    expect(e.cone).toBe(0.5);
    expect(e.speed).toEqual([3, 4]);
    expect(e.accel).toEqual([
      [0, 0, -9.81],
      [0, 0, 0],
    ]);
    expect(e.size).toEqual({ base: [0.2, 0.1], range: [0.1, 0.05] });
    expect(e.sizeMode).toBe(1);
    expect(e.sizeCurve?.rand).toBe(true);
    expect(e.sizeCurve?.age).toBe(1); // size curves run on age (s) over their domain
    expect(e.sizeCurve?.samples[0]).toEqual([0.1, 0, 0.1, 0]);
    expect(e.sizeCurve?.samples.at(-1)).toEqual([0.4, 0.2, 0.4, 0.2]);
    expect(e.rotation).toEqual([180, 360]);
    expect(e.spin).toEqual([90, 0]);
    expect(e.color?.dim).toBe(4);
    expect(e.color?.samples[0]).toEqual([1, 1, 0.5, 0]);
    expect(e.color?.samples.at(-1)).toEqual([0, 1, 0.5, 0]);
    expect(e.colorFactor).toBe(2);
    expect(e.sheet).toEqual({ animated: true, rate: [24, 0], grid: [4, 2], overLife: false });
    expect(e.shape).toEqual({ type: 3, radius: 0.25, angle: 30, offset: [0, 0, 0.1], axis: [0, 0, 1] });
  });

  it('reads the renderer flags (unit 52)', () => {
    const [e] = effectEmitters(payload(true), [{ at: 0, spec: SPEC, role: 3, map: MAP }]);
    expect(e.map).toBe(MAP.toString());
    expect(e.render).toEqual({ blend: 4, additive: false, emissive: true, distortion: false, soft: true });
    // a renderer module too short for the flag block has none
    expect(effectEmitters(payload())[0].render).toBeUndefined();
    const g = parseEffectGraph(payload(true));
    expect(renderFlags(g?.emitters[0].modules.find((m) => m.cls === FX_MODULE.renderer))?.blend).toBe(4);
    expect(renderFlags(undefined)).toBeUndefined();
  });

  it('links sub-emitters through event modules (unit 52)', () => {
    const [parent, child] = effectEmitters(payload(true), []);
    expect(parent.events).toEqual([{ type: 2, childUid: '1002', child: 1, count: 3, param: [0.05, 0] }]);
    expect(parent.spawnsChild).toBe(true);
    expect(child.child).toBe(true);
    expect(child.events).toBeUndefined();
    // without the uid index the link keeps its uid only
    const g = parseEffectGraph(payload(true));
    if (!g) throw new Error('no graph');
    expect(emitterEvents(g.emitters[0])[0].child).toBeUndefined();
    expect(effectEmitters(payload())[0].spawnsChild).toBeUndefined();
  });

  it('marks emitters without a spawn module as sub-emitters', () => {
    const [, sub] = effectEmitters(payload(), []);
    expect(sub.child).toBe(true);
    expect(sub.spawn).toBeUndefined();
    expect(sub.drag).toEqual([2, 1]);
    expect(sub.map).toBeUndefined();
  });

  it('names the sheet through the effect texture references', () => {
    const refs = [{ at: 0, spec: SPEC, role: 3, map: MAP }];
    expect(specMaps(refs).get(SPEC)).toBe(MAP);
    expect(effectEmitters(payload(), refs)[0].map).toBe(MAP.toString());
    expect(effectEmitters(new Uint8Array(4))).toEqual([]);
  });

  it('samples curves over normalised life with the output multiplier', () => {
    const w = new W().curve(1, {
      t0: 0.5,
      range: 0.5,
      mode: 0,
      dim: 1,
      keys: [[1], [3]],
      k: 2,
    });
    const b = w.bytes();
    const c = readCurve({ cls: FX_SUB.curve, at: 12, data: b.subarray(12) });
    if (!c) throw new Error('no curve');
    expect(c.n).toBe(2);
    expect(curveAt(c, 0, 0)).toBe(2); // held before t0
    expect(curveAt(c, 0.75, 0)).toBe(4);
    expect(curveAt(c, 1, 0)).toBe(6);
  });
});
