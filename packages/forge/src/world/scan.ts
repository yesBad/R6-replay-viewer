/**
 * Byte-level helpers for world resources: reference scanning that also accepts the two uid forms the
 * core `scanRefs` skips, and parsers for matrices, wrappers, AABBs, visual lists and scatter lists.
 *
 * uid forms seen in map data (Y11S3):
 *   - plain:   high u32 in [1, 0xFFFFFF]                       (e.g. 0x5ECEA23ACE)
 *   - flagged: top byte 0x80..0x84, low 40 bits = base uid      (e.g. 0x8002805EED78C081, prefab
 *              instance sub-objects; 468k such entries in the index)
 *   - small:   < 2^32 (high u32 == 0), e.g. breakable groups / wrappers from older prefabs (0x16C4615E)
 */
import { COMPONENT, KIND, SCATTER_STRIDE } from './kinds';
import type { WorldSource } from './source';

export type Box = { min: [number, number, number]; max: [number, number, number] };

export interface UidRef {
  uid: bigint;
  /** Byte offset in the scanned buffer. */
  at: number;
}

function dv(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** Could the 8 bytes at `o` be a uid (cheap structural test, before the index lookup)? */
export function uidShape(hi: number, lo: number, small: boolean): boolean {
  if (hi === 0) return small && lo >= 0x10000;
  const top = hi >>> 24;
  if (top === 0) return hi <= 0xffffff;
  return top >= 0x80 && top <= 0x84;
}

/**
 * Unique uids referenced in `bytes[from..]` at any byte offset (plain, flagged and — with `small` —
 * < 2^32 forms) that exist in `src`. First-seen order.
 */
export function scanUids(
  src: Pick<WorldSource, 'has'>,
  bytes: Uint8Array,
  opts: { from?: number; small?: boolean; exclude?: bigint } = {},
): UidRef[] {
  const d = dv(bytes);
  const small = opts.small ?? true;
  const seen = new Set<bigint>();
  const out: UidRef[] = [];
  for (let o = opts.from ?? 0; o + 8 <= bytes.length; o++) {
    const hi = d.getUint32(o + 4, true);
    if (!uidShape(hi, d.getUint32(o, true), small)) continue;
    const v = d.getBigUint64(o, true);
    if (v === opts.exclude || seen.has(v)) continue;
    if (src.has(v)) {
      seen.add(v);
      out.push({ uid: v, at: o });
    }
  }
  return out;
}

/** 4×4 entity matrix at payload+4 (row-vector form == three.js column-major elements). */
export function readMatrix(payload: Uint8Array, at = 4): Float32Array | undefined {
  if (at + 64 > payload.length) return undefined;
  const d = dv(payload);
  const m = new Float32Array(16);
  for (let i = 0; i < 16; i++) m[i] = d.getFloat32(at + i * 4, true);
  return m;
}

/** Affine, finite, non-degenerate (columns 0..2 of the linear part have length in (1e-4, 1e4)). */
export function isPlacementMatrix(m: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) if (!Number.isFinite(m[i])) return false;
  if (Math.abs(m[3]) > 1e-3 || Math.abs(m[7]) > 1e-3 || Math.abs(m[11]) > 1e-3) return false;
  if (Math.abs(m[15] - 1) > 1e-3) return false;
  for (let c = 0; c < 3; c++) {
    const l = Math.hypot(m[c * 4], m[c * 4 + 1], m[c * 4 + 2]);
    if (!(l > 1e-4 && l < 1e4)) return false;
  }
  for (let i = 12; i < 15; i++) if (Math.abs(m[i]) > 1e6) return false;
  return true;
}

/** Determinant of the 3×3 linear part (negative = mirrored instance). */
export function linearDet(m: ArrayLike<number>): number {
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[4] * (m[1] * m[10] - m[2] * m[9]) +
    m[8] * (m[1] * m[6] - m[2] * m[5])
  );
}

/** First AABB component (0x6B2336E6) at or after `from`, if its six floats are sane. */
export function findAabb(payload: Uint8Array, from = 0, to = payload.length): Box | undefined {
  const d = dv(payload);
  for (let o = from; o + 28 <= Math.min(to, payload.length); o++) {
    if (d.getUint32(o, true) !== COMPONENT.AABB) continue;
    const v: number[] = [];
    for (let i = 0; i < 6; i++) v.push(d.getFloat32(o + 4 + i * 4, true));
    if (v.every(Number.isFinite) && v[0] <= v[3] && v[1] <= v[4] && v[2] <= v[5] && Math.abs(v[0]) < 1e5)
      return { min: [v[0], v[1], v[2]], max: [v[3], v[4], v[5]] };
  }
  return undefined;
}

export interface WrapperInfo {
  mesh: bigint;
  materials: bigint[];
  localBounds?: Box;
  /** LOD selector resource (KIND.LOD_SELECTOR) at +12, when the wrapper has one. */
  lodSelector?: bigint;
}

/**
 * Parse a wrapper laid out at `at` (offset of its kind field 0x7DFEB735) inside `payload`: u64 mesh at
 * +21, u32 material count at +29, u64 materials at +33, then components (AABB). Returns undefined when
 * the mesh slot does not hold a mesh uid.
 */
export function parseWrapperAt(
  src: WorldSource,
  payload: Uint8Array,
  at: number,
  end = payload.length,
): WrapperInfo | undefined {
  if (at + 33 > payload.length) return undefined;
  const d = dv(payload);
  const mesh = d.getBigUint64(at + 21, true);
  if (src.kindOf(mesh) !== KIND.MESH) return undefined;
  const n = d.getUint32(at + 29, true);
  const materials: bigint[] = [];
  if (n <= 64 && at + 33 + n * 8 <= payload.length)
    for (let i = 0; i < n; i++) materials.push(d.getBigUint64(at + 33 + i * 8, true));
  const afterMats = at + 33 + materials.length * 8;
  // the AABB component follows within a few hundred bytes; `end` stops it before the next inline wrapper
  const localBounds = findAabb(payload, afterMats, Math.min(end, payload.length, afterMats + 256));
  const out: WrapperInfo = { mesh, materials, localBounds };
  const sel = d.getBigUint64(at + 12, true);
  if (sel && src.kindOf(sel) === KIND.LOD_SELECTOR) out.lodSelector = sel;
  return out;
}

/** Bytes per LOD selector record. */
export const LOD_SELECTOR_RECORD = 24;

/**
 * LOD selector payload → one entry per authored LOD: `ratio` is the LOD's triangle count relative to LOD0
 * (1, 0.5, 0.25, … — it matches the mesh's own LOD triangle counts), `distance` the switch threshold that
 * ends this LOD. The threshold is size-relative: one preset (e.g. 3 / 6 / 10 / 15) is shared by meshes from
 * 0.2 m to 8 m across, and single-LOD presets carry 0. Undefined for an unknown layout.
 */
export function parseLodSelector(payload: Uint8Array): { ratio: number; distance: number }[] | undefined {
  if (payload.length < 8) return undefined;
  const d = dv(payload);
  const n = d.getUint32(4, true);
  if (n < 1 || n > 16 || 8 + n * LOD_SELECTOR_RECORD > payload.length) return undefined;
  const out: { ratio: number; distance: number }[] = [];
  for (let i = 0; i < n; i++) {
    const o = 8 + i * LOD_SELECTOR_RECORD;
    if (d.getUint16(o, true) !== i || d.getUint16(o + 2, true) !== 0xfbf8) return undefined;
    const ratio = d.getFloat32(o + 12, true);
    const distance = d.getFloat32(o + 16, true);
    if (!Number.isFinite(ratio) || !Number.isFinite(distance) || ratio <= 0 || distance < 0) return undefined;
    out.push({ ratio, distance });
  }
  return out;
}

/** Wrapper resource → mesh + materials. Falls back to a reference scan for the rare other layouts. */
export function parseWrapper(src: WorldSource, payload: Uint8Array): WrapperInfo | undefined {
  const w = parseWrapperAt(src, payload, 0);
  if (w) return w;
  const refs = scanUids(src, payload, { from: 4 });
  const mesh = refs.find((r) => src.kindOf(r.uid) === KIND.MESH);
  if (!mesh) return undefined;
  const materials = refs
    .filter((r) => r.at > mesh.at && src.kindOf(r.uid) === KIND.MATERIAL)
    .map((r) => r.uid);
  return { mesh: mesh.uid, materials, localBounds: findAabb(payload, mesh.at + 8) };
}

/** Inline wrappers (breakable pieces) inside a resource payload, in order. */
export function inlineWrappers(
  src: WorldSource,
  payload: Uint8Array,
  from = 1,
): (WrapperInfo & { at: number })[] {
  const d = dv(payload);
  const marks: number[] = [];
  for (let o = from; o + 33 <= payload.length; o++) if (d.getUint32(o, true) === KIND.WRAPPER) marks.push(o);
  const out: (WrapperInfo & { at: number })[] = [];
  let next = 0; // first offset a new wrapper may start at
  for (let i = 0; i < marks.length; i++) {
    const o = marks[i];
    if (o < next) continue;
    // a piece's components end where the next wrapper marker past its header begins
    let j = i + 1;
    while (j < marks.length && marks[j] < o + 33) j++;
    const w = parseWrapperAt(src, payload, o, marks[j] ?? payload.length);
    if (!w) continue;
    out.push({ ...w, at: o });
    next = o + 33;
  }
  return out;
}

/** Visual list 0x49191185: `u32 kind, u32 ?, u32 count, count × u64` (falls back to a scan). */
export function parseVisualList(src: WorldSource, payload: Uint8Array): bigint[] {
  const d = dv(payload);
  if (payload.length >= 12) {
    const n = d.getUint32(8, true);
    if (n > 0 && n <= 256 && 12 + n * 8 <= payload.length) {
      const out: bigint[] = [];
      for (let i = 0; i < n; i++) out.push(d.getBigUint64(12 + i * 8, true));
      if (out.every((u) => src.has(u))) return out;
    }
  }
  return scanUids(src, payload, { from: 4 }).map((r) => r.uid);
}

/** Layer 0xFAEB9AB4: `u32 kind, u32 count, count × u64`. */
export function parseLayer(payload: Uint8Array): bigint[] {
  if (payload.length < 8) return [];
  const d = dv(payload);
  const n = d.getUint32(4, true);
  const out: bigint[] = [];
  for (let i = 0; i < n && 8 + i * 8 + 8 <= payload.length; i++) out.push(d.getBigUint64(8 + i * 8, true));
  return out;
}

export interface ScatterList {
  at: number;
  wrapper: bigint;
  /** World matrices (column-major, 16 floats each). */
  matrices: Float32Array[];
}

/**
 * Scatter lists in an entity (component 0xEE3E2373): u64 wrapper at +4, u32 byte size at +13, items at
 * +17 with a 144-byte stride whose first 64 bytes are a world matrix. Lists with other item layouts
 * (36-byte multiples) are reported in `skipped`.
 */
export function parseScatterLists(
  src: WorldSource,
  payload: Uint8Array,
  from: number,
): { lists: ScatterList[]; skipped: number } {
  const d = dv(payload);
  const lists: ScatterList[] = [];
  let skipped = 0;
  for (let o = from; o + 17 <= payload.length; o++) {
    if (d.getUint32(o, true) !== COMPONENT.SCATTER) continue;
    const wrapper = d.getBigUint64(o + 4, true);
    if (src.kindOf(wrapper) !== KIND.WRAPPER) continue;
    const size = d.getUint32(o + 13, true);
    if (size === 0 || size % SCATTER_STRIDE !== 0 || o + 17 + size > payload.length) {
      skipped++;
      continue;
    }
    // every item of a 144-byte list starts with a valid matrix (all 291 lists on Clubhouse + Villa); one
    // bad item means another layout whose size happens to be a multiple of 144 (e.g. 4k × 36 B)
    const matrices: Float32Array[] = [];
    for (let b = o + 17; b < o + 17 + size; b += SCATTER_STRIDE) {
      const m = readMatrix(payload, b);
      if (!m || !isPlacementMatrix(m)) break;
      matrices.push(m);
    }
    if (matrices.length !== size / SCATTER_STRIDE) {
      skipped++;
      continue;
    }
    lists.push({ at: o, wrapper, matrices });
    o += 16 + size;
  }
  return { lists, skipped };
}

/**
 * Material swaps of an entity (component 0x73F86CAC): `u64 original, u64 replacement` after the class id.
 * Only pairs whose replacement resolves to a material are kept; the original may live in a forge that is
 * not loaded (it is only compared against wrapper slots). Swaps are keyed by the original material: the
 * u16 before each entry is a sequential sub-object id, not a slot index, and no entity on Clubhouse or
 * Villa swaps one original to two different replacements.
 */
export function parseMaterialSwaps(src: WorldSource, payload: Uint8Array, from: number): Map<bigint, bigint> {
  const d = dv(payload);
  const out = new Map<bigint, bigint>();
  for (let o = from; o + 20 <= payload.length; o++) {
    if (d.getUint32(o, true) !== COMPONENT.MATERIAL_SWAP) continue;
    const original = d.getBigUint64(o + 4, true);
    const replacement = d.getBigUint64(o + 12, true);
    if (original === 0n || original === replacement || src.kindOf(replacement) !== KIND.MATERIAL) continue;
    out.set(original, replacement);
    o += 19;
  }
  return out;
}

/** World-space AABB of a local box under a column-major matrix. */
export function transformBox(m: ArrayLike<number>, b: Box): Box {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? b.max[0] : b.min[0];
    const y = i & 2 ? b.max[1] : b.min[1];
    const z = i & 4 ? b.max[2] : b.min[2];
    const p = [
      m[0] * x + m[4] * y + m[8] * z + m[12],
      m[1] * x + m[5] * y + m[9] * z + m[13],
      m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return { min, max };
}
