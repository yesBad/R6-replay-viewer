/**
 * Byte layout of the destructible component carried by entity-channel updates (unit 33).
 * See docs/research/rec-format.md §"Destruction".
 *
 * An entity update payload (class 0xFE857360) is `u32 class, u8 compMask, …component data`. Component
 * bits follow the entity's spawn tag list: bit 0x80 is the transform, tag i owns bit `0x80 >> (1 + i)`.
 * Component data follows in descending bit order. The transform is `u8 propMask` then per prop bit
 * 0x01 pos (16 B), 0x02 rot (16 B), 0x04 (1 B), 0x08 (2 B), 0x10 (1 B).
 *
 * The destructible component (tag 0x351CA56E) is `u32 count` then `count` elements:
 *   - `u8 0xFE`: the object is destroyed (1 byte).
 *   - `u8 state` (0..3) + a 108-byte hit + `n` × 40-byte entries (all little-endian, object-local frame):
 *       +0   f32[3] origin, f32 1.0      trace start (≈1 m before the surface for shots; impact for melee)
 *       +16  f32[3] dir, f32 0           direction of travel (zero for explosions)
 *       +32  u64 instigator entity       pawn / projectile / gadget entity, 0 = none
 *       +40  u64 0
 *       +48  u64 damage resource uid     forge resource kind 0x92712E48
 *       +56  i32 k                       per-player id of the shooter, -1 = none
 *       +60  u16 a, +62 u16 b            (65535 / 65535 = none; b has a 0x8000 flag)
 *       +64  f32[9] basis                3×3 orientation (identity for bullets)
 *       +100 i32 x
 *       +104 u32 n                       entry count
 *       +108 n × { f32[3] point, f32 w, f32[3] normal, f32 0, i32 idx, f32 strength }
 *     (Y11S4: a u8 at +104, the count at +105, the entries at +109; `HitLayout`.)
 *     state 2 is the recording client's predicted copy of a hit; it is always followed by a state-3 copy
 *     with the same bytes, so hits are identified by their bytes without the state byte.
 */
import type { Vec3 } from '@r6/shared';

export const TAG_DESTRUCTIBLE = 0x351ca56e;
/** Deployable component tag (barricades, reinforcements, shields): its data sits before the destructible one. */
export const TAG_DEPLOYABLE = 0x9a86604c;
export const COMP_TRANSFORM = 0x80;
export const DESTROYED = 0xfe;
export const HIT_HEAD = 108;
export const ENTRY_SIZE = 40;

/**
 * Hit header layout of one version profile: header size and the offset of the `u32 n` entry count.
 * Y11S4 (build 10050079) adds a byte after `x` (+104, 0 in every hit seen), so its header is 109 bytes with
 * the count at +105 (docs/research/rec-y11s4.md §2).
 */
export interface HitLayout {
  hitHead: number;
  hitCountAt: number;
}
/** Y11S3 hit layout (rec-format.md §2.4). */
export const HIT_LAYOUT: HitLayout = Object.freeze({ hitHead: HIT_HEAD, hitCountAt: 104 });
/** Y11S4 hit layout. */
export const HIT_LAYOUT_Y11S4: HitLayout = Object.freeze({ hitHead: 109, hitCountAt: 105 });
/** Sanity bounds (largest seen in the corpus: 64 elements, 380 entries). */
export const MAX_ELEMENTS = 256;
export const MAX_ENTRIES = 1024;

const TRANSFORM_PROPS: readonly (readonly [number, number])[] = [
  [0x01, 16],
  [0x02, 16],
  [0x04, 1],
  [0x08, 2],
  [0x10, 1],
];

export interface HitEntry {
  /** Point on the surface (object-local). */
  p: Vec3;
  /** Surface normal (object-local). */
  n: Vec3;
  /** Piece index on pre-fractured objects, 1-based (0 = none); -1 / 0 / 1024 on runtime-cut surfaces. */
  idx: number;
  /** Remaining strength of the hit at this point (1, 0.5, 0.25 … as it goes through layers). */
  s: number;
}

export interface DestructionHit {
  destroyed: false;
  /** 0 server, 1 server (weapon), 2 recording client's prediction, 3 confirmed prediction. */
  state: number;
  origin: Vec3;
  dir: Vec3;
  /** Instigator entity id (decimal), '0' when none. */
  instigator: string;
  /** Damage resource uid (decimal). */
  damage: string;
  k: number;
  a: number;
  b: number;
  basis: number[];
  x: number;
  entries: HitEntry[];
  /** Identity of the hit: its bytes without the state byte (latin-1). */
  key: string;
}

export interface DestroyedMark {
  destroyed: true;
}

export type DestructionElement = DestructionHit | DestroyedMark;

/** Component bit of the destructible tag for an entity with these spawn tags; undefined if none. */
export function destructibleBit(tags: readonly number[]): number | undefined {
  const i = tags.indexOf(TAG_DESTRUCTIBLE);
  if (i < 0 || i > 5) return undefined;
  return COMP_TRANSFORM >> (1 + i);
}

/** Decimal string of the u64 at `o`. */
function u64(dv: DataView, o: number): string {
  const lo = dv.getUint32(o, true);
  const hi = dv.getUint32(o + 4, true);
  if (hi < 0x200000) return String(hi * 4294967296 + lo);
  return ((BigInt(hi) << 32n) | BigInt(lo)).toString(10);
}

function latin1(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 4096)
    s += String.fromCharCode.apply(null, b.subarray(i, i + 4096) as unknown as number[]);
  return s;
}

/**
 * Parse `count` elements starting at `o`. Undefined when they do not fit or a state byte is not a
 * known one (the caller then tries another framing).
 */
export function parseElements(
  bytes: Uint8Array,
  o: number,
  end: number,
  count: number,
  layout: HitLayout = HIT_LAYOUT,
): { elements: DestructionElement[]; end: number } | undefined {
  if (count > MAX_ELEMENTS) return undefined;
  const { hitHead, hitCountAt } = layout;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const elements: DestructionElement[] = [];
  for (let i = 0; i < count; i++) {
    if (o >= end) return undefined;
    const state = bytes[o++];
    if (state === DESTROYED) {
      elements.push({ destroyed: true });
      continue;
    }
    if (state > 3 || o + hitHead > end) return undefined;
    const n = dv.getUint32(o + hitCountAt, true);
    if (n > MAX_ENTRIES || o + hitHead + ENTRY_SIZE * n > end) return undefined;
    const f = (k: number) => dv.getFloat32(o + k, true);
    const entries: HitEntry[] = [];
    for (let j = 0; j < n; j++) {
      const b = o + hitHead + ENTRY_SIZE * j;
      const g = (k: number) => dv.getFloat32(b + k, true);
      entries.push({
        p: [g(0), g(4), g(8)],
        n: [g(16), g(20), g(24)],
        idx: dv.getInt32(b + 32, true),
        s: g(36),
      });
    }
    const size = hitHead + ENTRY_SIZE * n;
    elements.push({
      destroyed: false,
      state,
      origin: [f(0), f(4), f(8)],
      dir: [f(16), f(20), f(24)],
      instigator: u64(dv, o + 32),
      damage: u64(dv, o + 48),
      k: dv.getInt32(o + 56, true),
      a: dv.getUint16(o + 60, true),
      b: dv.getUint16(o + 62, true),
      basis: Array.from({ length: 9 }, (_, q) => f(64 + 4 * q)),
      x: dv.getInt32(o + 100, true),
      entries,
      key: latin1(bytes.subarray(o, o + size)),
    });
    o += size;
  }
  return { elements, end: o };
}

/** Size of the transform component data starting at the prop mask byte. */
function transformSize(propMask: number): number {
  let s = 1;
  for (const [bit, size] of TRANSFORM_PROPS) if (propMask & bit) s += size;
  return s;
}

/**
 * Size of the deployable component data at `o`: `u8 fieldMask` (bits 0x01, 0x02, 0x04), then one value per
 * set bit, each a u64 — except in full updates (transform prop mask 0x1F), where the lowest set field is a
 * compact 3-byte value (`cf 00 02`, `ce 00 00` …). -1 if the mask has unknown bits.
 */
export function deployableSize(bytes: Uint8Array, o: number, full: boolean): number {
  if (o >= bytes.length) return -1;
  const sub = bytes[o];
  if (sub & ~0x07) return -1;
  const n = (sub & 1) + ((sub >> 1) & 1) + ((sub >> 2) & 1);
  return 1 + (full && n ? 3 + 8 * (n - 1) : 8 * n);
}

export type ComponentRead =
  | { ok: true; elements: DestructionElement[]; framing: 'exact' | 'search' }
  | { ok: false; reason: string };

/**
 * Read the destructible component of an update payload. `dbit` is the entity's destructible bit and
 * `tags` its spawn tags (to size the components before it). Returns undefined when the update does not
 * carry the component.
 */
export function readDestructible(
  payload: Uint8Array,
  dbit: number,
  tags: readonly number[],
  layout: HitLayout = HIT_LAYOUT,
): ComponentRead | undefined {
  if (payload.length < 5) return undefined;
  const comps = payload[4];
  if (!(comps & dbit)) return undefined;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let start = 5;
  let full = false;
  if (comps & COMP_TRANSFORM) {
    if (payload.length < 6) return { ok: false, reason: 'short transform' };
    start += transformSize(payload[5]);
    full = (payload[5] & 0x10) !== 0;
  }
  const lowerBits = (comps & (dbit - 1)) !== 0;
  let known = true;
  // Components before ours; the deployable widths are tried as predicted first, then the other layout.
  for (const c of [full, !full]) {
    let o = start;
    known = true;
    let sized = false;
    for (let bit = COMP_TRANSFORM >> 1; bit > dbit; bit >>= 1) {
      if (!(comps & bit)) continue;
      const tag = tags[Math.log2(COMP_TRANSFORM / bit) - 1];
      const size = tag === TAG_DEPLOYABLE ? deployableSize(payload, o, c) : -1;
      if (size < 0) {
        known = false;
        break;
      }
      sized = true;
      o += size;
    }
    if (known && o + 4 <= payload.length) {
      const count = dv.getUint32(o, true);
      const r = parseElements(payload, o + 4, payload.length, count, layout);
      if (r && (lowerBits || r.end === payload.length))
        return { ok: true, elements: r.elements, framing: 'exact' };
    }
    if (!sized) break; // nothing width-dependent before the component
  }
  // Unknown component before ours: find the count whose list ends exactly at the payload end.
  if (!lowerBits)
    for (let at = 6; at + 4 <= payload.length; at++) {
      const count = dv.getUint32(at, true);
      if (count < 1 || count > 64) continue;
      const r = parseElements(payload, at + 4, payload.length, count, layout);
      if (r && r.end === payload.length) return { ok: true, elements: r.elements, framing: 'search' };
    }
  return { ok: false, reason: known ? 'bad element list' : 'unknown component before destructible' };
}
