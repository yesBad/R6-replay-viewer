/**
 * BC6H (BPTC float) block decoder → IEEE half floats (RGB). Needed for the baked GI volumes, whose
 * HDR values the 8-bit `texture2ddecoder` path would clamp.
 *
 * Written from the public format description (Microsoft "BC6H format" documentation / Khronos Data
 * Format spec, BPTC). 14 modes; header bit layouts are table driven below (field, bit) in stream order.
 * Both the unsigned (UF16) and signed (SF16) variants are supported.
 */

/** Endpoint fields: index into the 12 endpoint components (E0..E3 × r,g,b) or a pseudo field. */
enum F {
  RW = 0,
  GW = 1,
  BW = 2,
  RX = 3,
  GX = 4,
  BX = 5,
  RY = 6,
  GY = 7,
  BY = 8,
  RZ = 9,
  GZ = 10,
  BZ = 11,
  D = 12,
}

type Bits = [F, number, number?];

/** Expand a field run `field[hi:lo]` (stream order lo → hi). */
function run(f: F, hi: number, lo = 0): [F, number][] {
  const out: [F, number][] = [];
  for (let b = lo; b <= hi; b++) out.push([f, b]);
  return out;
}
/** Single bit. */
const b1 = (f: F, bit: number): [F, number][] => [[f, bit]];

interface ModeDesc {
  /** Mode value as read from the stream (2 or 5 bits). */
  value: number;
  modeBits: number;
  regions: 1 | 2;
  transformed: boolean;
  /** Endpoint precision (base) and delta precision per channel. */
  ep: number;
  delta: [number, number, number];
  layout: [F, number][];
}

function mode(
  value: number,
  modeBits: number,
  regions: 1 | 2,
  transformed: boolean,
  ep: number,
  delta: [number, number, number],
  ...parts: [F, number][][]
): ModeDesc {
  return { value, modeBits, regions, transformed, ep, delta, layout: parts.flat() };
}

// Layouts (after the mode bits), from the BC6H bit layout table.
const MODES: ModeDesc[] = [
  mode(
    0x00,
    2,
    2,
    true,
    10,
    [5, 5, 5],
    b1(F.GY, 4),
    b1(F.BY, 4),
    b1(F.BZ, 4),
    run(F.RW, 9),
    run(F.GW, 9),
    run(F.BW, 9),
    run(F.RX, 4),
    b1(F.GZ, 4),
    run(F.GY, 3),
    run(F.GX, 4),
    b1(F.BZ, 0),
    run(F.GZ, 3),
    run(F.BX, 4),
    b1(F.BZ, 1),
    run(F.BY, 3),
    run(F.RY, 4),
    b1(F.BZ, 2),
    run(F.RZ, 4),
    b1(F.BZ, 3),
    run(F.D, 4),
  ),
  mode(
    0x01,
    2,
    2,
    true,
    7,
    [6, 6, 6],
    b1(F.GY, 5),
    b1(F.GZ, 4),
    b1(F.GZ, 5),
    run(F.RW, 6),
    b1(F.BZ, 0),
    b1(F.BZ, 1),
    b1(F.BY, 4),
    run(F.GW, 6),
    b1(F.BY, 5),
    b1(F.BZ, 2),
    b1(F.GY, 4),
    run(F.BW, 6),
    b1(F.BZ, 3),
    b1(F.BZ, 5),
    b1(F.BZ, 4),
    run(F.RX, 5),
    run(F.GY, 3),
    run(F.GX, 5),
    run(F.GZ, 3),
    run(F.BX, 5),
    run(F.BY, 3),
    run(F.RY, 5),
    run(F.RZ, 5),
    run(F.D, 4),
  ),
  mode(
    0x02,
    5,
    2,
    true,
    11,
    [5, 4, 4],
    run(F.RW, 9),
    run(F.GW, 9),
    run(F.BW, 9),
    run(F.RX, 4),
    b1(F.RW, 10),
    run(F.GY, 3),
    run(F.GX, 3),
    b1(F.GW, 10),
    b1(F.BZ, 0),
    run(F.GZ, 3),
    run(F.BX, 3),
    b1(F.BW, 10),
    b1(F.BZ, 1),
    run(F.BY, 3),
    run(F.RY, 4),
    b1(F.BZ, 2),
    run(F.RZ, 4),
    b1(F.BZ, 3),
    run(F.D, 4),
  ),
  mode(
    0x06,
    5,
    2,
    true,
    11,
    [4, 5, 4],
    run(F.RW, 9),
    run(F.GW, 9),
    run(F.BW, 9),
    run(F.RX, 3),
    b1(F.RW, 10),
    b1(F.GZ, 4),
    run(F.GY, 3),
    run(F.GX, 4),
    b1(F.GW, 10),
    run(F.GZ, 3),
    run(F.BX, 3),
    b1(F.BW, 10),
    b1(F.BZ, 1),
    run(F.BY, 3),
    run(F.RY, 3),
    b1(F.BZ, 0),
    b1(F.BZ, 2),
    run(F.RZ, 3),
    b1(F.GY, 4),
    b1(F.BZ, 3),
    run(F.D, 4),
  ),
  mode(
    0x0a,
    5,
    2,
    true,
    11,
    [4, 4, 5],
    run(F.RW, 9),
    run(F.GW, 9),
    run(F.BW, 9),
    run(F.RX, 3),
    b1(F.RW, 10),
    b1(F.BY, 4),
    run(F.GY, 3),
    run(F.GX, 3),
    b1(F.GW, 10),
    b1(F.BZ, 0),
    run(F.GZ, 3),
    run(F.BX, 4),
    b1(F.BW, 10),
    run(F.BY, 3),
    run(F.RY, 3),
    b1(F.BZ, 1),
    b1(F.BZ, 2),
    run(F.RZ, 3),
    b1(F.BZ, 4),
    b1(F.BZ, 3),
    run(F.D, 4),
  ),
  mode(
    0x0e,
    5,
    2,
    true,
    9,
    [5, 5, 5],
    run(F.RW, 8),
    b1(F.BY, 4),
    run(F.GW, 8),
    b1(F.GY, 4),
    run(F.BW, 8),
    b1(F.BZ, 4),
    run(F.RX, 4),
    b1(F.GZ, 4),
    run(F.GY, 3),
    run(F.GX, 4),
    b1(F.BZ, 0),
    run(F.GZ, 3),
    run(F.BX, 4),
    b1(F.BZ, 1),
    run(F.BY, 3),
    run(F.RY, 4),
    b1(F.BZ, 2),
    run(F.RZ, 4),
    b1(F.BZ, 3),
    run(F.D, 4),
  ),
  mode(
    0x12,
    5,
    2,
    true,
    8,
    [6, 5, 5],
    run(F.RW, 7),
    b1(F.GZ, 4),
    b1(F.BY, 4),
    run(F.GW, 7),
    b1(F.BZ, 2),
    b1(F.GY, 4),
    run(F.BW, 7),
    b1(F.BZ, 3),
    b1(F.BZ, 4),
    run(F.RX, 5),
    run(F.GY, 3),
    run(F.GX, 4),
    b1(F.BZ, 0),
    run(F.GZ, 3),
    run(F.BX, 4),
    b1(F.BZ, 1),
    run(F.BY, 3),
    run(F.RY, 5),
    run(F.RZ, 5),
    run(F.D, 4),
  ),
  mode(
    0x16,
    5,
    2,
    true,
    8,
    [5, 6, 5],
    run(F.RW, 7),
    b1(F.BZ, 0),
    b1(F.BY, 4),
    run(F.GW, 7),
    b1(F.GY, 5),
    b1(F.GY, 4),
    run(F.BW, 7),
    b1(F.GZ, 5),
    b1(F.BZ, 4),
    run(F.RX, 4),
    b1(F.GZ, 4),
    run(F.GY, 3),
    run(F.GX, 5),
    run(F.GZ, 3),
    run(F.BX, 4),
    b1(F.BZ, 1),
    run(F.BY, 3),
    run(F.RY, 4),
    b1(F.BZ, 2),
    run(F.RZ, 4),
    b1(F.BZ, 3),
    run(F.D, 4),
  ),
  mode(
    0x1a,
    5,
    2,
    true,
    8,
    [5, 5, 6],
    run(F.RW, 7),
    b1(F.BZ, 1),
    b1(F.BY, 4),
    run(F.GW, 7),
    b1(F.BY, 5),
    b1(F.GY, 4),
    run(F.BW, 7),
    b1(F.BZ, 5),
    b1(F.BZ, 4),
    run(F.RX, 4),
    b1(F.GZ, 4),
    run(F.GY, 3),
    run(F.GX, 4),
    b1(F.BZ, 0),
    run(F.GZ, 3),
    run(F.BX, 5),
    run(F.BY, 3),
    run(F.RY, 4),
    b1(F.BZ, 2),
    run(F.RZ, 4),
    b1(F.BZ, 3),
    run(F.D, 4),
  ),
  mode(
    0x1e,
    5,
    2,
    false,
    6,
    [6, 6, 6],
    run(F.RW, 5),
    b1(F.GZ, 4),
    b1(F.BZ, 0),
    b1(F.BZ, 1),
    b1(F.BY, 4),
    run(F.GW, 5),
    b1(F.GY, 5),
    b1(F.BY, 5),
    b1(F.BZ, 2),
    b1(F.GY, 4),
    run(F.BW, 5),
    b1(F.GZ, 5),
    b1(F.BZ, 3),
    b1(F.BZ, 5),
    b1(F.BZ, 4),
    run(F.RX, 5),
    run(F.GY, 3),
    run(F.GX, 5),
    run(F.GZ, 3),
    run(F.BX, 5),
    run(F.BY, 3),
    run(F.RY, 5),
    run(F.RZ, 5),
    run(F.D, 4),
  ),
  mode(
    0x03,
    5,
    1,
    false,
    10,
    [10, 10, 10],
    run(F.RW, 9),
    run(F.GW, 9),
    run(F.BW, 9),
    run(F.RX, 9),
    run(F.GX, 9),
    run(F.BX, 9),
  ),
  mode(
    0x07,
    5,
    1,
    true,
    11,
    [9, 9, 9],
    run(F.RW, 9),
    run(F.GW, 9),
    run(F.BW, 9),
    run(F.RX, 8),
    b1(F.RW, 10),
    run(F.GX, 8),
    b1(F.GW, 10),
    run(F.BX, 8),
    b1(F.BW, 10),
  ),
  // modes 13 and 14 store the high base bits reversed (highest first)
  mode(
    0x0b,
    5,
    1,
    true,
    12,
    [8, 8, 8],
    run(F.RW, 9),
    run(F.GW, 9),
    run(F.BW, 9),
    run(F.RX, 7),
    b1(F.RW, 11),
    b1(F.RW, 10),
    run(F.GX, 7),
    b1(F.GW, 11),
    b1(F.GW, 10),
    run(F.BX, 7),
    b1(F.BW, 11),
    b1(F.BW, 10),
  ),
  mode(
    0x0f,
    5,
    1,
    true,
    16,
    [4, 4, 4],
    run(F.RW, 9),
    run(F.GW, 9),
    run(F.BW, 9),
    run(F.RX, 3),
    [15, 14, 13, 12, 11, 10].map((b): [F, number] => [F.RW, b]),
    run(F.GX, 3),
    [15, 14, 13, 12, 11, 10].map((b): [F, number] => [F.GW, b]),
    run(F.BX, 3),
    [15, 14, 13, 12, 11, 10].map((b): [F, number] => [F.BW, b]),
  ),
];

const MODE_BY_VALUE = new Map<number, ModeDesc>(MODES.map((m) => [m.value, m]));

/** BC6H/BC7 two-subset partitions 0..31 (bit i = subset of texel i). */
const PARTITIONS = [
  0xcccc, 0x8888, 0xeeee, 0xecc8, 0xc880, 0xfeec, 0xfec8, 0xec80, 0xc800, 0xffec, 0xfe80, 0xe800, 0xffe8,
  0xff00, 0xfff0, 0xf000, 0xf710, 0x008e, 0x7100, 0x08ce, 0x008c, 0x7310, 0x3100, 0x8cce, 0x088c, 0x3110,
  0x6666, 0x366c, 0x17e8, 0x0ff0, 0x718e, 0x399c,
];
/** Anchor texel of subset 1 per partition. */
const ANCHOR2 = [
  15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8,
  2, 2,
];
const W3 = [0, 9, 18, 27, 37, 46, 55, 64];
const W4 = [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64];

function signExtend(v: number, bits: number): number {
  const s = 1 << (bits - 1);
  return (v & (s - 1)) - (v & s);
}

function unquantize(c: number, bits: number, signed: boolean): number {
  if (!signed) {
    if (bits >= 15) return c;
    if (c === 0) return 0;
    if (c === (1 << bits) - 1) return 0xffff;
    return ((c << 16) + 0x8000) >> bits;
  }
  if (bits >= 16) return c;
  let neg = false;
  if (c < 0) {
    neg = true;
    c = -c;
  }
  let u: number;
  if (c === 0) u = 0;
  else if (c >= (1 << (bits - 1)) - 1) u = 0x7fff;
  else u = ((c << 15) + 0x4000) >> (bits - 1);
  return neg ? -u : u;
}

function finish(c: number, signed: boolean): number {
  if (!signed) return (c * 31) >> 6;
  return c < 0 ? ((-c * 31) >> 5) | 0x8000 : (c * 31) >> 5;
}

/** Bit reader over one 16-byte block (LSB first). */
class BlockBits {
  private lo: bigint;
  pos = 0;
  constructor(b: Uint8Array, o: number) {
    let v = 0n;
    for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]);
    this.lo = v;
  }
  bit(): number {
    return Number((this.lo >> BigInt(this.pos++)) & 1n);
  }
  bits(n: number): number {
    const v = Number((this.lo >> BigInt(this.pos)) & ((1n << BigInt(n)) - 1n));
    this.pos += n;
    return v;
  }
}

/**
 * Decode one 4×4 BC6H block into 16 × RGB half-float bit patterns (`out[o + texel * 3 + c]`).
 * Reserved modes decode to zero (as the spec requires).
 */
export function decodeBc6hBlock(src: Uint8Array, at: number, signed: boolean, out: Uint16Array, o = 0): void {
  const r = new BlockBits(src, at);
  let mv = r.bits(2);
  if (mv > 1) mv |= r.bits(3) << 2;
  const m = MODE_BY_VALUE.get(mv);
  if (!m) {
    out.fill(0, o, o + 48);
    return;
  }
  const e = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const [f, bit] of m.layout) e[f] |= r.bit() << bit;
  const part = e[F.D];
  const nEp = m.regions === 2 ? 4 : 2;
  // endpoints: [E][c]
  const ep: number[][] = [];
  for (let k = 0; k < nEp; k++) ep.push([e[k * 3], e[k * 3 + 1], e[k * 3 + 2]]);
  const mask = (1 << m.ep) - 1;
  if (signed) for (let c = 0; c < 3; c++) ep[0][c] = signExtend(ep[0][c], m.ep);
  for (let k = 1; k < nEp; k++)
    for (let c = 0; c < 3; c++) {
      if (m.transformed) {
        const d = signExtend(ep[k][c], m.delta[c]);
        ep[k][c] = (ep[0][c] + d) & mask;
        if (signed) ep[k][c] = signExtend(ep[k][c], m.ep);
      } else if (signed) ep[k][c] = signExtend(ep[k][c], m.ep);
    }
  for (let k = 0; k < nEp; k++) for (let c = 0; c < 3; c++) ep[k][c] = unquantize(ep[k][c], m.ep, signed);
  const pmask = m.regions === 2 ? PARTITIONS[part] : 0;
  const anchor2 = m.regions === 2 ? ANCHOR2[part] : -1;
  const ib = m.regions === 2 ? 3 : 4;
  const w = m.regions === 2 ? W3 : W4;
  for (let t = 0; t < 16; t++) {
    const anchor = t === 0 || t === anchor2;
    const idx = r.bits(anchor ? ib - 1 : ib);
    const s = (pmask >> t) & 1;
    const a = ep[s * 2];
    const b = ep[s * 2 + 1];
    const wt = w[idx];
    for (let c = 0; c < 3; c++) {
      const v = (a[c] * (64 - wt) + b[c] * wt + 32) >> 6;
      out[o + t * 3 + c] = finish(v, signed) & 0xffff;
    }
  }
}

/** Half-float bit pattern → number. */
export function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const ex = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (ex === 0) return s * m * 2 ** -24;
  if (ex === 31) return m ? Number.NaN : s * Number.POSITIVE_INFINITY;
  return s * (1 + m / 1024) * 2 ** (ex - 15);
}

/** Decode `count` consecutive blocks to half floats (count × 16 texels × RGB). */
export function decodeBc6hBlocks(src: Uint8Array, at: number, count: number, signed: boolean): Uint16Array {
  const out = new Uint16Array(count * 48);
  for (let i = 0; i < count; i++) decodeBc6hBlock(src, at + i * 16, signed, out, i * 48);
  return out;
}

export type { Bits };

/** IEEE half (round to nearest even; clamps to ±65504, flushes tiny values to 0). */
export function floatToHalf(v: number): number {
  if (Number.isNaN(v)) return 0x7e00;
  const s = v < 0 || Object.is(v, -0) ? 0x8000 : 0;
  const a = Math.abs(v);
  if (a >= 65520) return s | 0x7c00;
  if (a < 2 ** -24) return s;
  if (a < 2 ** -14) return s | Math.round(a / 2 ** -24);
  let e = Math.floor(Math.log2(a));
  let m = a / 2 ** e - 1;
  let mi = Math.round(m * 1024);
  if (mi === 1024) {
    mi = 0;
    e++;
  }
  m = mi;
  return s | ((e + 15) << 10) | m;
}
