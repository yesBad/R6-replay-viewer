/**
 * Particle emitter decoding (unit 50). A particle effect (kind 94329D73) is a serialized object graph:
 *
 *   u32 kind, u32 2, u32 nEmitters,
 *   nEmitters × emitter { u8 0, u64 uid, u32 7B749B87, 01 01, u64 effect, u32 n, n × (02 <u64 module id>),
 *                         36 B tail },
 *   u32 nModules, modules…, trailer
 *
 * Object ids are `u16 seq, F8 FB, u32 0` (u64 `seq | 0xFBF8 << 16`); an object header is
 * `<id> <u32 class>`, a top-level module adds `01 01 <u64 owner effect> <u32 serial>` and its data starts
 * 26 bytes after the header. Module data mixes plain fields and inline sub-objects (headers without the
 * `01 01`): a float parameter, an int parameter, a vec3 parameter, each `(base, random range)`, i.e.
 * value = base + rand · range, and curves. Curves are keyed uniformly over a domain `[t0, t0 + range]`
 * (normalised particle life on colour tables, particle age in seconds on size curves), `stride` floats
 * per key: mode 1 stores (base, range) pairs per component, mode 0 plain values; the trailing float is an
 * output multiplier (1 on every colour table; 360 / 650 on rotation curves, 5…1000 on spawn-rate curves).
 *
 * Class hashes are CRC32s of names the protected exe does not reveal, so every class is named by what its
 * fields do across the 3,473 emitters of the 854 effects that parse (docs/research/fx.md has the survey).
 * Pure functions of the payload: no forge access here.
 */
import type { FxCurve, FxEmitterEvent, FxEmitterInfo, FxRand, FxRenderFlags } from '@r6/shared';
import type { EffectTextureRef } from './effect';

export const FX_EMITTER_CLASS = 0x7b749b87;

/** Module classes, named by what their fields do. */
export const FX_MODULE = {
  /** Spawn: u32 flag (1 = burst), count, rate curve, rate/s, duration, … */
  spawn: 0xd9f368a4,
  /** Emitter transform (4×4, local Z = up / surface normal) and spawn shape (type, radius, angle). */
  shape: 0x0333f5a7,
  /** Initial velocity: f32 90, u32 0, u32 0, u32 mode, f32 cone half-angle (rad), speed. */
  velocity: 0x8dad83ec,
  lifetime: 0x3f4bd8fc,
  /** Size: u32 mode, size vec3 (base + range), size curve over age in seconds (absolute metres when set). */
  size: 0x96df321c,
  /** Rotation: initial angle (deg, vec3) and angular speed (deg/s, vec3). */
  rotation: 0xcb5792f2,
  /** Colour over life: u32, u32, f32 0, f32 factor, f32 1, [A, R, G, B] curve. */
  color: 0xb60ffa90,
  /** Sheet: u32 mode (2 = animated, 0 = random variant), rate (frames/s), columns, rows, frame curve. */
  flipbook: 0xda1b8680,
  /** Renderer: TextureMapSpec slots (main first). */
  renderer: 0xebd087a1,
  /** Constant acceleration (m/s², vec3: (0, 0, −9.81) on falling debris). */
  accel: 0xa06e93a3,
  /** Velocity damping (1/s). */
  drag: 0xab5a7820,
  /** Scalar curve over life on fast dust jets (5 → 0.3); meaning not settled (speed or drag over life). */
  lifeCurve: 0x6713f006,
  /** Velocity-aligned streak (floats 5, 5, 5 on sparks). */
  stretch: 0x683b454b,
  /**
   * Event: u32 type @0 (0 none, 1 on death, 2 during life), u8 count @5, u32 event bit @17, u64 child
   * emitter @22, then a float parameter (the interval on type 2). Unit 50 called it `child`.
   */
  child: 0xb4c40b97,
} as const;

/** Inline sub-object classes and their data sizes (0 = an empty wrapper before a curve). */
export const FX_SUB = {
  float: 0x7b161c27,
  int: 0x046ebb40,
  vec3: 0xc39c15d6,
  curve: 0x00ea2f9c,
} as const;

const SUB_SIZE = new Map<number, number>([
  [FX_SUB.float, 13],
  [FX_SUB.int, 13],
  [FX_SUB.vec3, 29],
  [0xa56f681d, 0],
  [0x857b895f, 0],
  [0xed266bd6, 0],
  [0x1006aa41, 0],
  [0x7d53976b, 0],
  [0x96e10508, 32],
  [0x75a91f1e, 12],
  [0x7f30ca42, 32],
  [0x2c0ae1cc, 54],
]);

export interface FxSubObject {
  cls: number;
  /** Payload offset of the sub-object's data (after its 12-byte header). */
  at: number;
  data: Uint8Array;
}

export interface FxRawField {
  /** Payload offset. */
  at: number;
  raw: Uint8Array;
}

export type FxToken = FxSubObject | FxRawField;

export interface FxModule {
  seq: number;
  cls: number;
  serial: number;
  /** Payload offsets: object header, data start (header + 26) and end. */
  at: number;
  start: number;
  end: number;
  data: Uint8Array;
  toks: FxToken[];
}

export interface FxGraphEmitter {
  uid: bigint;
  refs: number[];
  modules: FxModule[];
}

export interface FxGraph {
  emitters: FxGraphEmitter[];
  modules: Map<number, FxModule>;
}

const isSub = (t: FxToken): t is FxSubObject => 'cls' in t;

function isHeader(b: Uint8Array, dv: DataView, k: number): boolean {
  return k > 0 && b[k + 2] === 0xf8 && b[k + 3] === 0xfb && dv.getUint32(k + 4, true) === 0 && b[k - 1] !== 2;
}

/** The emitter / module graph of an effect payload (undefined for the rare layouts that do not parse). */
export function parseEffectGraph(b: Uint8Array): FxGraph | undefined {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 12 || dv.getUint32(0, true) !== 0x94329d73) return undefined;
  const ne = dv.getUint32(8, true);
  if (ne > 4096) return undefined;
  let o = 12;
  const emitters: FxGraphEmitter[] = [];
  for (let e = 0; e < ne; e++) {
    if (o + 27 > b.length) return undefined;
    if (b[o] !== 0 || dv.getUint32(o + 9, true) !== FX_EMITTER_CLASS || b[o + 13] !== 1 || b[o + 14] !== 1)
      return undefined;
    const uid = dv.getBigUint64(o + 1, true);
    const n = dv.getUint32(o + 23, true);
    o += 27;
    if (o + n * 9 > b.length) return undefined;
    const refs: number[] = [];
    for (let i = 0; i < n; i++) {
      if (b[o] !== 2 || b[o + 3] !== 0xf8 || b[o + 4] !== 0xfb) return undefined;
      refs.push(dv.getUint16(o + 1, true));
      o += 9;
    }
    let t = o;
    for (; t + 14 <= b.length; t++) {
      if (b[t] === 0 && dv.getUint32(t + 9, true) === FX_EMITTER_CLASS) break;
      if (isHeader(b, dv, t) && b[t + 12] === 1 && b[t + 13] === 1) break;
    }
    emitters.push({ uid, refs, modules: [] });
    o = t;
  }
  const hs: { o: number; cls: number; top: boolean; seq: number }[] = [];
  for (let k = o; k + 14 <= b.length; k++) {
    if (!isHeader(b, dv, k)) continue;
    hs.push({
      o: k,
      cls: dv.getUint32(k + 8, true),
      top: b[k + 12] === 1 && b[k + 13] === 1,
      seq: dv.getUint16(k, true),
    });
  }
  const modules = new Map<number, FxModule>();
  for (let i = 0; i < hs.length; i++) {
    const h = hs[i];
    if (!h.top) continue;
    let j = i + 1;
    while (j < hs.length && !hs[j].top) j++;
    const end = j < hs.length ? hs[j].o : b.length;
    const start = h.o + 26;
    if (start > end) continue;
    const toks: FxToken[] = [];
    let p = start;
    for (let s = i + 1; s < j; s++) {
      const c = hs[s];
      if (c.o < p) continue; // inside a previous sub-object
      if (c.o > p) toks.push({ at: p, raw: b.subarray(p, c.o) });
      let size = SUB_SIZE.get(c.cls);
      if (c.cls === FX_SUB.curve && c.o + 12 + 29 <= b.length)
        size = 33 + 4 * dv.getUint32(c.o + 12 + 25, true);
      if (size === undefined) size = (s + 1 < j ? hs[s + 1].o : end) - c.o - 12;
      const ds = c.o + 12;
      const de = Math.min(end, ds + size);
      toks.push({ cls: c.cls, at: ds, data: b.subarray(ds, de) });
      p = de;
    }
    if (p < end) toks.push({ at: p, raw: b.subarray(p, end) });
    modules.set(h.seq, {
      seq: h.seq,
      cls: h.cls,
      serial: dv.getUint32(h.o + 22, true),
      at: h.o,
      start,
      end,
      data: b.subarray(start, end),
      toks,
    });
  }
  for (const em of emitters)
    em.modules = em.refs.map((r) => modules.get(r)).filter((m): m is FxModule => !!m);
  return { emitters, modules };
}

// ── field readers ──

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const view = (u: Uint8Array) => new DataView(u.buffer, u.byteOffset, u.byteLength);

function subs(m: FxModule | undefined, cls: number): FxSubObject[] {
  return m ? m.toks.filter((t): t is FxSubObject => isSub(t) && t.cls === cls) : [];
}

function raws(m: FxModule | undefined): FxRawField[] {
  return m ? m.toks.filter((t): t is FxRawField => !isSub(t)) : [];
}

/** Float / int parameter `[u32][u8][base][range]`. */
export function readRand(t: FxSubObject | undefined, int = false): FxRand | undefined {
  if (!t || t.data.length < 13) return undefined;
  const dv = view(t.data);
  return int
    ? [dv.getInt32(5, true), dv.getInt32(9, true)]
    : [r3(dv.getFloat32(5, true)), r3(dv.getFloat32(9, true))];
}

/** Vec3 parameter `[u32][u8][3 × base][3 × range]` → [base, range]. */
export function readVec(t: FxSubObject | undefined): [number[], number[]] | undefined {
  if (!t || t.data.length < 29) return undefined;
  const dv = view(t.data);
  const f = (i: number) => r3(dv.getFloat32(5 + i * 4, true));
  return [
    [f(0), f(1), f(2)],
    [f(3), f(4), f(5)],
  ];
}

export interface RawCurve {
  t0: number;
  range: number;
  mode: number;
  dim: number;
  stride: number;
  n: number;
  keys: Float32Array;
  k: number;
}

/** Curve sub-object: `[u32 flags][f32 t0][f32 range][f32 1/range][f32 (n−1)/range][u8 mode][u8 dim][u8 stride][u16 n][u32 nFloats][floats][f32 k]`. */
export function readCurve(t: FxSubObject | undefined): RawCurve | undefined {
  if (!t || t.cls !== FX_SUB.curve || t.data.length < 33) return undefined;
  const dv = view(t.data);
  const nf = dv.getUint32(25, true);
  if (t.data.length < 33 + nf * 4) return undefined;
  const keys = new Float32Array(nf);
  for (let i = 0; i < nf; i++) keys[i] = dv.getFloat32(29 + i * 4, true);
  return {
    t0: dv.getFloat32(4, true),
    range: dv.getFloat32(8, true),
    mode: t.data[20],
    dim: t.data[21],
    stride: t.data[22],
    n: dv.getUint16(23, true),
    keys,
    k: dv.getFloat32(29 + nf * 4, true),
  };
}

/** Curve value at normalised life u, component c (`which` 0 = base / value, 1 = range), × k. */
export function curveAt(c: RawCurve, u: number, comp: number, which = 0): number {
  if (!c.n || !c.stride) return 0;
  const per = c.mode === 1 ? 2 : 1;
  const idx = c.range > 0 ? ((u - c.t0) / c.range) * (c.n - 1) : 0;
  const f = Math.min(c.n - 1, Math.max(0, idx));
  const i = Math.min(c.n - 2, Math.floor(f));
  const at = (k: number) => c.keys[k * c.stride + comp * per + (per === 2 ? which : 0)] ?? 0;
  if (c.n === 1 || i < 0) return at(0) * c.k;
  const w = f - i;
  return (at(i) * (1 - w) + at(i + 1) * w) * c.k;
}

/**
 * Samples of a curve (k applied) over normalised life u ∈ [0, 1], or, given `age`, over particle age
 * 0 … age s: per sample, per component `[base, range]` (mode 1) or `[v]`.
 */
export function sampleCurve(c: RawCurve, count: number, comps = c.dim, age?: number): FxCurve {
  const rand = c.mode === 1;
  const span = age ?? 1;
  const samples: number[][] = [];
  for (let s = 0; s < count; s++) {
    const u = count > 1 ? (s / (count - 1)) * span : 0;
    const row: number[] = [];
    for (let k = 0; k < comps; k++) {
      row.push(r3(curveAt(c, u, k, 0)));
      if (rand) row.push(r3(curveAt(c, u, k, 1)));
    }
    samples.push(row);
  }
  return {
    dim: comps,
    rand,
    t0: r3(c.t0),
    t1: r3(c.t0 + c.range),
    k: r3(c.k),
    n: c.n,
    samples,
    ...(age !== undefined ? { age: r3(age) } : {}),
  };
}

/** The default size curve (every key `(1, 0.5)`): the size comes from the size vector then. */
function isDefaultCurve(c: RawCurve): boolean {
  if (c.mode !== 1) return false;
  for (let i = 0; i < c.keys.length; i += 2) if (c.keys[i] !== 1 || c.keys[i + 1] !== 0.5) return false;
  return true;
}

// ── emitter decoding ──

/** Curve samples kept per curve in the library (sizes, colours). */
export const FX_CURVE_SAMPLES = 16;

/** TextureMapSpec uid → map uid of an effect's references (a spec is reported once, at its first use). */
export function specMaps(textures: readonly EffectTextureRef[]): Map<bigint, bigint> {
  return new Map(textures.map((t) => [t.spec, t.map]));
}

/** First TextureMapSpec named in a module's bytes (the renderer's main slot comes first). */
function firstSpec(m: FxModule, specs: ReadonlyMap<bigint, bigint>): bigint | undefined {
  const d = m.data;
  const dv = view(d);
  for (let o = 0; o + 8 <= d.length; o++) {
    const hi = dv.getUint32(o + 4, true);
    if (hi > 0x00ffffff) continue;
    const v = (BigInt(hi) << 32n) | BigInt(dv.getUint32(o, true));
    const map = specs.get(v);
    if (map !== undefined) return map;
  }
  return undefined;
}

/**
 * Decoded parameters of one emitter. `specs` maps the effect's TextureMapSpec uids to their maps
 * (`specMaps`); the first spec inside the emitter's renderer module is its sheet.
 */
/** Byte offsets in the renderer module data (unit 52; docs/research/fx.md § Renderer flags). */
export const FX_RENDER_FIELDS = { blend: 63, distortion: 75, emissive: 79, soft: 80 } as const;
/** Blend enum values drawn additively (1: fireballs, glows; 6: sparks, petals, flecks — opaque BC1 sheets). */
export const FX_ADDITIVE_BLENDS: readonly number[] = [1, 6];

/** Renderer flags of a renderer module, when its leading field block is there. */
export function renderFlags(m: FxModule | undefined): FxRenderFlags | undefined {
  const r0 = raws(m)[0];
  if (!m || !r0 || r0.at !== m.start || r0.raw.length <= FX_RENDER_FIELDS.soft) return undefined;
  const d = r0.raw;
  const blend = d[FX_RENDER_FIELDS.blend];
  return {
    blend,
    additive: FX_ADDITIVE_BLENDS.includes(blend),
    emissive: d[FX_RENDER_FIELDS.emissive] === 1,
    distortion: d[FX_RENDER_FIELDS.distortion] === 1,
    soft: d[FX_RENDER_FIELDS.soft] === 1,
  };
}

/** Sub-emitter links of an emitter's event modules (type 0 = no event, skipped). */
export function emitterEvents(
  em: FxGraphEmitter,
  index: ReadonlyMap<bigint, number> = new Map(),
): FxEmitterEvent[] {
  const out: FxEmitterEvent[] = [];
  for (const m of em.modules) {
    if (m.cls !== FX_MODULE.child) continue;
    const r0 = raws(m)[0];
    if (!r0 || r0.raw.length < 30) continue;
    const dv = view(r0.raw);
    const type = dv.getUint32(0, true);
    if (type !== 1 && type !== 2) continue;
    const uid = dv.getBigUint64(22, true);
    const ev: FxEmitterEvent = { type, childUid: uid.toString(), count: Math.max(1, r0.raw[5]) };
    const k = index.get(uid);
    if (k !== undefined) ev.child = k;
    const p = readRand(subs(m, FX_SUB.float)[0]);
    if (p) ev.param = p;
    out.push(ev);
  }
  return out;
}

export function decodeEmitter(
  em: FxGraphEmitter,
  specs: ReadonlyMap<bigint, bigint> = new Map(),
  index: ReadonlyMap<bigint, number> = new Map(),
): FxEmitterInfo {
  const mod = (cls: number) => em.modules.find((m) => m.cls === cls);
  const out: FxEmitterInfo = {
    uid: em.uid.toString(),
    modules: em.modules.map((m) => m.cls.toString(16).padStart(8, '0')),
  };

  const rend = mod(FX_MODULE.renderer);
  const map = rend ? firstSpec(rend, specs) : undefined;
  if (map !== undefined) out.map = map.toString();
  const flags = renderFlags(rend);
  if (flags) out.render = flags;

  const sp = mod(FX_MODULE.spawn);
  if (sp) {
    const r = raws(sp);
    const f = subs(sp, FX_SUB.float);
    const cnt = readRand(subs(sp, FX_SUB.int)[0], true);
    out.spawn = {
      burst: (r[0]?.raw[0] ?? 0) === 1,
      count: cnt ?? [1, 0],
      rate: readRand(f[0]) ?? [0, 0],
      duration: r[1] && r[1].raw.length >= 8 ? r3(view(r[1].raw).getFloat32(4, true)) : 0,
    };
    const f3 = readRand(f[2]);
    if (f3) out.spawn.extra = f3;
  } else out.child = true;

  const life = readRand(subs(mod(FX_MODULE.lifetime), FX_SUB.float)[0]);
  if (life) out.life = life;

  const vel = mod(FX_MODULE.velocity);
  if (vel) {
    const r0 = raws(vel)[0];
    if (r0 && r0.raw.length >= 20) {
      const dv = view(r0.raw);
      out.velocityMode = dv.getUint32(12, true);
      out.cone = r3(dv.getFloat32(16, true));
    }
    const s = readRand(subs(vel, FX_SUB.float)[0]);
    if (s) out.speed = s;
  }

  const acc = readVec(subs(mod(FX_MODULE.accel), FX_SUB.vec3)[0]);
  if (acc) out.accel = acc;
  const drag = readRand(subs(mod(FX_MODULE.drag), FX_SUB.float)[0]);
  if (drag) out.drag = drag;
  const lc = readCurve(subs(mod(FX_MODULE.lifeCurve), FX_SUB.curve)[0]);
  if (lc?.n) out.lifeCurve = sampleCurve(lc, FX_CURVE_SAMPLES, 1);
  const st = mod(FX_MODULE.stretch);
  if (st) {
    const r0 = raws(st)[0];
    if (r0 && r0.raw.length >= 4) out.stretch = r3(view(r0.raw).getFloat32(0, true));
  }
  const events = emitterEvents(em, index);
  if (events.length) {
    out.events = events;
    out.spawnsChild = true;
  }

  const size = mod(FX_MODULE.size);
  if (size) {
    const v = readVec(subs(size, FX_SUB.vec3)[0]);
    if (v) out.size = { base: [v[0][0], v[0][1]], range: [v[1][0], v[1][1]] };
    const c = readCurve(subs(size, FX_SUB.curve)[0]);
    // size curves run on the particle's age in seconds: sampled over their whole domain
    if (c?.n && c.dim >= 2 && !isDefaultCurve(c))
      out.sizeCurve = sampleCurve(c, FX_CURVE_SAMPLES, 2, Math.max(1e-3, c.t0 + c.range));
    const r0 = raws(size)[0];
    if (r0) out.sizeMode = r0.raw[0];
  }

  const rot = mod(FX_MODULE.rotation);
  if (rot) {
    const v = subs(rot, FX_SUB.vec3);
    const pick = (x: [number[], number[]] | undefined): FxRand | undefined => {
      if (!x) return undefined;
      // the sprite roll is the component that carries a value (y on most sheets, x on some chips)
      let best = 0;
      for (let k = 1; k < 3; k++)
        if (Math.abs(x[0][k]) + Math.abs(x[1][k]) > Math.abs(x[0][best]) + Math.abs(x[1][best])) best = k;
      return [x[0][best], x[1][best]];
    };
    const a = pick(readVec(v[0]));
    const w = pick(readVec(v[1]));
    if (a) out.rotation = a;
    if (w && (w[0] || w[1])) out.spin = w;
  }

  const col = mod(FX_MODULE.color);
  if (col) {
    const r0 = raws(col)[0];
    const c = readCurve(subs(col, FX_SUB.curve)[0]);
    if (c?.n && c.dim === 4) {
      out.color = sampleCurve(c, FX_CURVE_SAMPLES, 4);
      if (r0 && r0.raw.length >= 20) out.colorFactor = r3(view(r0.raw).getFloat32(12, true));
    }
  }

  const fb = mod(FX_MODULE.flipbook);
  if (fb) {
    const r = raws(fb);
    const rate = readRand(subs(fb, FX_SUB.float)[0]);
    const g = r[1] && r[1].raw.length >= 12 ? view(r[1].raw) : undefined;
    const fc = readCurve(subs(fb, FX_SUB.curve)[0]);
    out.sheet = {
      animated: (r[0]?.raw[0] ?? 0) === 2,
      rate: rate ?? [0, 0],
      grid: g ? [g.getUint32(4, true), g.getUint32(8, true)] : [1, 1],
      overLife: !!fc?.n,
    };
  }

  const sh = mod(FX_MODULE.shape);
  if (sh && sh.data.length >= 162) {
    const dv = view(sh.data);
    const f = (o: number) => r3(dv.getFloat32(o, true));
    out.shape = {
      type: sh.data[77],
      radius: f(85),
      angle: f(105),
      offset: [f(48), f(52), f(56)],
      axis: [f(32), f(36), f(40)],
    };
  }
  return out;
}

/** Every emitter of an effect payload, decoded (empty when the layout does not parse). */
export function effectEmitters(
  payload: Uint8Array,
  textures: readonly EffectTextureRef[] = [],
): FxEmitterInfo[] {
  const g = parseEffectGraph(payload);
  if (!g) return [];
  const specs = specMaps(textures);
  const index = new Map(g.emitters.map((e, i) => [e.uid, i]));
  return g.emitters.map((e) => decodeEmitter(e, specs, index));
}
