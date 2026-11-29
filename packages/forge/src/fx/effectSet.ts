/**
 * Effect sets (kind 5903F0D0, unit 52): what a detonation, a weapon or a surface response places when an
 * effect plays. A set references its FX entities (3ADFCF6C → particle effect 94329D73) and, for gadgets
 * and weapons, a light entity: a 3ADFCF6C carrying the light component 0x0D6DBCA9 (docs/research/
 * lighting.md). The light entities are shared templates (spot, 137,325 lm, range 5 or 8 m), so the set
 * animates them with its own named parameters and keyed curves. Read here (layout: docs/research/fx.md
 * § Effect lights):
 *
 *  - parameter declarations `EB 0D E0 6C <u32 name hash> <u8>`; a parameter's value follows its hash as
 *    `<u32 hash> <6 × 00> <u8 type> <5 × 00> <value>`: type 0x0A f32, 0x0D four f32 (a colour or a vector);
 *    the name hashes are CRC32s of plain names (`Light Color`, `Light Radius`, `Light Intensity` …);
 *  - keyed curves `<u32 class> 00 <u16 n> <u16 n> <n × u16 key> <n × f32 value>`, keys in 1/120 s ticks
 *    from the event (the smoke grenade's fade 113 → 1445 → 1678 ticks = 0.94 → 12.0 → 14.0 s matches its
 *    particles' 14 s life and their fade over the last 20 %; 120 ends most short curves = 1 s).
 */

import { crc32, type FxEffectLight } from '@r6/shared';
import { findComponent, LIGHT_COMPONENT, parseLightEntity } from '../lighting/lights';
import { effectTextureRefs, type FxRefSource } from './effect';

export const KIND_EFFECT_SET = 0x5903f0d0;
export const KIND_ENTITY = 0x3adfcf6c;
export const KIND_MESH_BINDING = 0x7dfeb735;
export const KIND_MATERIAL = 0x505a2021;
/** Parameter declaration tag. */
const DECL = 0x6ce00deb;
/** Keyed-curve classes seen in effect sets (shaped intensity curves first, step gates second). */
export const CURVE_CLASSES = { shaped: 0xb99ea01c, gate: 0x9c95630f } as const;
/** Key ticks per second of effect-set curves. */
export const EFFECT_SET_TICKS = 120;

/** Parameter names recovered from their CRC32 (only these are given a name; the rest stay hashes). */
export const EFFECT_SET_NAMES = [
  'Light Color',
  'Light Radius',
  'Light Intensity',
  'Light_Intensity_Multiplier',
  'IntensityExposure',
  'Intensity',
  'INTENSITY',
  'RADIUS',
  'Offset',
  'Velocity',
  'Enable',
  'Start',
  'ParticleSize',
  'SphereSize',
  'Min_Z',
  'Max_Z',
  'Global Direction',
  // unit 59
  'Intensity Mult',
  'Fade Distance',
  'White',
  'Black',
  'Min',
  'Max',
] as const;

const crc = (s: string) => crc32(s);
const NAME_OF = new Map<number, string>(EFFECT_SET_NAMES.map((n) => [crc(n), n]));

export interface EffectSetParam {
  hash: number;
  name?: string;
  type: number;
  value: number[];
}

export interface EffectSetCurve {
  cls: number;
  at: number;
  /** Key times in s and values. */
  t: number[];
  v: number[];
}

export interface EffectSetInfo {
  params: EffectSetParam[];
  curves: EffectSetCurve[];
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** Declared parameters and keyed curves of an effect-set payload. */
export function parseEffectSet(b: Uint8Array): EffectSetInfo {
  const dv = view(b);
  const declared = new Set<number>();
  for (let o = 0; o + 9 <= b.length; o++)
    if (dv.getUint32(o, true) === DECL) declared.add(dv.getUint32(o + 4, true));
  const params: EffectSetParam[] = [];
  const seen = new Set<number>();
  for (let o = 0; o + 16 <= b.length; o++) {
    const h = dv.getUint32(o, true);
    if (!declared.has(h) || seen.has(h)) continue;
    if (dv.getUint32(o + 4, true) !== 0 || dv.getUint16(o + 8, true) !== 0) continue;
    const type = b[o + 10];
    const at = o + 16;
    const n = type === 0x0a ? 1 : type === 0x0d ? 4 : 0;
    if (!n || at + n * 4 > b.length) continue;
    const value = Array.from({ length: n }, (_, i) => dv.getFloat32(at + i * 4, true));
    if (!value.every(Number.isFinite)) continue;
    seen.add(h);
    const p: EffectSetParam = { hash: h, type, value: value.map(r4) };
    const name = NAME_OF.get(h);
    if (name) p.name = name;
    params.push(p);
  }
  const curves: EffectSetCurve[] = [];
  const classes = new Set<number>(Object.values(CURVE_CLASSES));
  for (let o = 0; o + 9 <= b.length; o++) {
    const cls = dv.getUint32(o, true);
    if (!classes.has(cls) || b[o + 4] !== 0) continue;
    const n = dv.getUint16(o + 5, true);
    if (n < 2 || n > 64 || dv.getUint16(o + 7, true) !== n || o + 9 + n * 6 > b.length) continue;
    const keys = Array.from({ length: n }, (_, i) => dv.getUint16(o + 9 + i * 2, true));
    if (keys[0] !== 0 || keys.some((k, i) => i > 0 && k <= keys[i - 1])) continue;
    const v = Array.from({ length: n }, (_, i) => dv.getFloat32(o + 9 + n * 2 + i * 4, true));
    if (!v.every((x) => Number.isFinite(x) && Math.abs(x) < 1e5)) continue;
    curves.push({ cls, at: o, t: keys.map((k) => r4(k / EFFECT_SET_TICKS)), v: v.map(r4) });
  }
  return { params, curves };
}

const hex = (v: number) => v.toString(16).padStart(8, '0');

/** u64 references of a payload that are resources of `kind` (uids below 2^32 included), the first `limit`. */
export function refsOfKind(
  src: FxRefSource,
  b: Uint8Array,
  kind: number,
  self: bigint,
  limit = Infinity,
): bigint[] {
  const dv = view(b);
  const out: bigint[] = [];
  const seen = new Set<bigint>();
  for (let o = 0; o + 8 <= b.length; o++) {
    const hi = dv.getUint32(o + 4, true);
    if (hi > 0x00ffffff) continue;
    const lo = dv.getUint32(o, true);
    if (hi === 0 && lo < 1 << 22) continue;
    const uid = (BigInt(hi) << 32n) | BigInt(lo);
    if (uid === self || seen.has(uid) || !src.has(uid)) continue;
    seen.add(uid);
    const r = src.read(uid, kind);
    if (r?.kind === kind && out.push(uid) >= limit) break;
  }
  return out;
}

/** Max component → 1 (light colours are stored at arbitrary scale on some templates). */
function normalise(c: readonly number[]): [number, number, number] {
  const m = Math.max(c[0], c[1], c[2]);
  return m > 0 ? [r4(c[0] / m), r4(c[1] / m), r4(c[2] / m)] : [1, 1, 1];
}

/**
 * The light an effect set places (first referenced light entity), with the set's parameters and curves.
 * Undefined when the set is unknown or places no light.
 */
export function effectSetLight(src: FxRefSource, set: bigint, role: string): FxEffectLight | undefined {
  const r = src.read(set, KIND_EFFECT_SET);
  if (!r || r.kind !== KIND_EFFECT_SET) return undefined;
  let entity: bigint | undefined;
  let light: ReturnType<typeof parseLightEntity>;
  for (const uid of refsOfKind(src, r.payload, KIND_ENTITY, set)) {
    const e = src.read(uid, KIND_ENTITY);
    if (!e || findComponent(e.payload, LIGHT_COMPONENT) < 0) continue;
    light = parseLightEntity(uid, e.payload);
    if (light) {
      entity = uid;
      break;
    }
  }
  if (!light || entity === undefined) return undefined;
  const info = parseEffectSet(r.payload);
  const named = new Map(info.params.filter((p) => p.name).map((p) => [p.name as string, p.value]));
  const params: Record<string, number> = {};
  for (const p of info.params) if (p.name && p.value.length === 1) params[p.name] = p.value[0];
  const color = named.get('Light Color');
  const radius = named.get('Light Radius')?.[0];
  const curve =
    info.curves.find((c) => c.cls === CURVE_CLASSES.shaped) ??
    info.curves.find((c) => c.cls === CURVE_CLASSES.gate);
  // unit 59: luminous intensity at a curve value of 1, as the map's lamps: Φ / 4π × lum(colour as stored)
  const colorRaw: [number, number, number] = color
    ? [r4(color[0]), r4(color[1]), r4(color[2])]
    : [light.color[0], light.color[1], light.color[2]];
  const multiplier = params['Light Intensity'] ?? params.Light_Intensity_Multiplier ?? 1;
  const candela = (light.lumens / (4 * Math.PI)) * luminance(colorRaw) * multiplier;
  const out: FxEffectLight = {
    role,
    set: set.toString(),
    entity: entity.toString(),
    color: normalise(color ?? light.color),
    radius: r4(radius && radius > 0 ? radius : light.range),
    lumens: light.lumens,
    entityColor: light.color,
    params,
    curves: info.curves.map((c) => ({ cls: hex(c.cls), t: c.t, v: c.v })),
    candela: Math.round(candela * 1e4) / 1e4,
    multiplier,
    colorRaw,
  };
  if (curve) out.curve = { t: curve.t, v: curve.v };
  return out;
}

/** Rec. 709 luminance of a linear colour. */
export function luminance(c: readonly number[]): number {
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** Surface response (impact profile) and response table kinds (docs/research/fx.md § How effects are reached). */
export const KIND_SURFACE_RESPONSE = 0x2fde1a62;
export const KIND_RESPONSE_TABLE = 0x37d814c2;
const KIND_PARTICLE_EFFECT = 0x94329d73;

/**
 * The bullet-impact effect of a surface response: its response table (u64 @12) → slot 0 (the first effect
 * set it names) → that set's first FX entity → the entity's particle effect. Undefined when a link is
 * missing.
 */
export function responseImpactEffect(
  src: FxRefSource,
  response: Uint8Array,
  memo: Map<bigint, bigint | undefined> = new Map(),
): bigint | undefined {
  if (response.length < 20) return undefined;
  const table = view(response).getBigUint64(12, true);
  if (memo.has(table)) return memo.get(table);
  let out: bigint | undefined;
  const t = src.has(table) ? src.read(table, KIND_RESPONSE_TABLE) : undefined;
  const set =
    t?.kind === KIND_RESPONSE_TABLE ? refsOfKind(src, t.payload, KIND_EFFECT_SET, table, 1)[0] : undefined;
  const s = set !== undefined ? src.read(set, KIND_EFFECT_SET) : undefined;
  if (s && set !== undefined)
    for (const ent of refsOfKind(src, s.payload, KIND_ENTITY, set)) {
      const e = src.read(ent, KIND_ENTITY);
      out = e ? refsOfKind(src, e.payload, KIND_PARTICLE_EFFECT, ent, 1)[0] : undefined;
      if (out !== undefined) break;
    }
  memo.set(table, out);
  return out;
}

/** TextureMaps of the materials an effect set's meshes use (set → mesh binding → material → spec → map). */
export function effectSetMeshMaps(src: FxRefSource, set: bigint): bigint[] {
  const out: bigint[] = [];
  for (const m of effectSetMeshMaterials(src, set)) {
    const mat = src.read(m, KIND_MATERIAL);
    if (mat) for (const t of effectTextureRefs(src, mat.payload, m)) out.push(t.map);
  }
  return out;
}

/** Material uids (kind 505A2021) of an effect set's meshes (binding 7DFEB735), in payload order. */
export function effectSetMeshMaterials(src: FxRefSource, set: bigint): bigint[] {
  const r = src.read(set, KIND_EFFECT_SET);
  if (!r || r.kind !== KIND_EFFECT_SET) return [];
  const out: bigint[] = [];
  for (const b of refsOfKind(src, r.payload, KIND_MESH_BINDING, set)) {
    const binding = src.read(b, KIND_MESH_BINDING);
    if (!binding) continue;
    for (const m of refsOfKind(src, binding.payload, KIND_MATERIAL, b)) if (!out.includes(m)) out.push(m);
  }
  return out;
}
