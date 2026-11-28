/**
 * Local lights: entities (0x3ADFCF6C) carrying the light component 0x0D6DBCA9 (docs/research/lighting.md).
 *
 * Inline components start with `u16 seq, u16 0xFBF8, u32 0, u32 classId`; data follows at marker+10.
 * Field offsets below are relative to that data start. The entity matrix (payload+4) places the light;
 * a spot points along the entity's local +Y (its influence box is the +Y half-box). The last AABB
 * component (0x6B2336E6) after the light component is the artist clip box, in the entity's local frame.
 */
import type { MapLight } from '@r6/shared';
import { readMatrix, transformBox } from '../world/scan';

export const LIGHT_COMPONENT = 0x0d6dbca9;
export const AABB_COMPONENT = 0x6b2336e6;
export const COMPONENT_MARKER = 0xfbf8;

/** Byte offsets inside the light component data (marker + 10). */
export const LIGHT_FIELDS = {
  /** u8: 3 = point, 2 = spot. */
  type: 89,
  /** u8 0..2: unknown mode (most likely shadow / mobility; recorded as `raw.mode`). */
  mode: 93,
  /** f32 × 3: linear RGB. */
  color: 97,
  /** f32 0 / 1: unknown flag (`raw.flag`). */
  flag: 109,
  /** f32: luminous power, lumens. */
  lumens: 113,
  /** f32: unknown distance-like value 25..354 (`raw.fade`, likely a fade / draw distance in metres). */
  fade: 123,
  /** f32: emitter radius (m). */
  sourceRadius: 256,
  /** f32: attenuation range (m). */
  range: 260,
  /** f32: spot inner / outer half-angles (rad). */
  inner: 264,
  outer: 268,
} as const;

/** Lights above this power are GI-bake helpers (e.g. 137,325 lm window fills), not lamps. */
export const BAKE_ONLY_LUMENS = 20_000;

const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** Data offset (marker + 10) of the first inline component of `classId`, or −1. */
export function findComponent(payload: Uint8Array, classId: number, from = 64): number {
  const d = dv(payload);
  for (let o = from; o + 10 <= payload.length; o++) {
    if (
      d.getUint16(o, true) === COMPONENT_MARKER &&
      d.getUint32(o + 2, true) === 0 &&
      d.getUint32(o + 6, true) === classId
    )
      return o + 10;
  }
  return -1;
}

/** Data offset of the last inline component of `classId` at or after `from`, or −1. */
export function findLastComponent(payload: Uint8Array, classId: number, from = 64): number {
  let last = -1;
  for (let o = findComponent(payload, classId, from); o >= 0; o = findComponent(payload, classId, o - 9))
    last = o;
  return last;
}

const finite = (v: number) => Number.isFinite(v);
const round = (v: number, k = 1e4) => Math.round(v * k) / k;

/** Parse one light entity payload; undefined when it has no (sane) light component. */
export function parseLightEntity(uid: bigint, payload: Uint8Array): MapLight | undefined {
  const at = findComponent(payload, LIGHT_COMPONENT);
  if (at < 0 || at + LIGHT_FIELDS.outer + 4 > payload.length) return undefined;
  const m = readMatrix(payload);
  if (!m) return undefined;
  const d = dv(payload);
  const f = (k: number) => d.getFloat32(at + k, true);
  const typeByte = payload[at + LIGHT_FIELDS.type];
  const color: [number, number, number] = [f(97), f(101), f(105)];
  const lumens = f(LIGHT_FIELDS.lumens);
  const range = f(LIGHT_FIELDS.range);
  const pos: [number, number, number] = [m[12], m[13], m[14]];
  if (![...color, lumens, range, ...pos].every(finite) || lumens <= 0 || range <= 0) return undefined;
  const light: MapLight = {
    uid: uid.toString(),
    type: typeByte === 2 ? 'spot' : 'point',
    pos: pos.map((v) => round(v)) as [number, number, number],
    color: color.map((v) => round(Math.max(0, v))) as [number, number, number],
    lumens: round(lumens, 100),
    range: round(range),
    sourceRadius: round(Math.max(0, f(LIGHT_FIELDS.sourceRadius))),
    raw: { mode: payload[at + LIGHT_FIELDS.mode], flag: f(LIGHT_FIELDS.flag) },
  };
  const fade = f(LIGHT_FIELDS.fade);
  if (finite(fade) && light.raw) light.raw.fade = round(fade, 100);
  if (light.type === 'spot') {
    const y = [m[4], m[5], m[6]];
    const l = Math.hypot(y[0], y[1], y[2]) || 1;
    light.dir = y.map((v) => round(v / l)) as [number, number, number];
    const inner = f(LIGHT_FIELDS.inner);
    const outer = f(LIGHT_FIELDS.outer);
    if (finite(outer) && outer > 0) {
      light.outerCone = round(Math.min(outer, Math.PI / 2));
      light.innerCone = round(Math.max(0, Math.min(finite(inner) ? inner : 0, light.outerCone)));
    }
  }
  const box = findLastComponent(payload, AABB_COMPONENT, at);
  if (box >= 0 && box + 24 <= payload.length) {
    const b = [0, 1, 2, 3, 4, 5].map((i) => d.getFloat32(box + i * 4, true));
    if (b.every(finite) && b[3] > b[0] && b[4] > b[1] && b[5] > b[2]) {
      const w = transformBox(m, { min: [b[0], b[1], b[2]], max: [b[3], b[4], b[5]] });
      light.clip = {
        min: w.min.map((v) => round(v, 1e3)) as never,
        max: w.max.map((v) => round(v, 1e3)) as never,
      };
    }
  }
  if (lumens > BAKE_ONLY_LUMENS) light.bakeOnly = true;
  return light;
}

/** Every light among the given entity payloads. */
export function collectLights(entities: Iterable<[bigint, Uint8Array]>): MapLight[] {
  const out: MapLight[] = [];
  for (const [uid, payload] of entities) {
    const l = parseLightEntity(uid, payload);
    if (l) out.push(l);
  }
  return out;
}
