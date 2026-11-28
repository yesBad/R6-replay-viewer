/**
 * Compiled texture payloads (forge-format.md §4) and BCn → RGBA decoding (texture2ddecoder.js, MIT,
 * WASM, returns BGRA; we swizzle to RGBA).
 *   payload: magic bytes 3D 4B 0C C3 (u32 0xC30C4B3D), u32 size+4, u32 7, raw BCn at magic+12
 *   trailer at magic+8+size: w, h, 1, 0, mipShift @+16, 0, 1, 0, format @+32, 1, 0, texType @+44
 *   real size = w >> mipShift; images may hold one mip or a full chain.
 */
import { indexOfBytes } from './bytes';

export const TEXTURE_DATA_MAGIC = 0xc30c4b3d;
const MAGIC_BYTES = Uint8Array.of(0x3d, 0x4b, 0x0c, 0xc3);

/** Compiled texture format (the name predates the uncompressed ones). */
export type BcFormat = 'bc1' | 'bc3' | 'bc4' | 'bc5' | 'bc6h' | 'bc7' | 'bgra8' | 'rgba16f' | 'unknown';

/**
 * Measured format codes → format (forge-format.md §4).
 *   0: uncompressed BGRA8, 4 B/px. Verified by colour on GUI tier 357397358966 (only the B/R swap
 *      gives the right colours) and on the 256×16 colour-grading LUTs (byte 2 is the x = red axis).
 *   15: HDR. 8 B/px is RGBA16F; 1 B/px (16-byte 4×4 blocks) is BC6H, which `parseTexturePayload`
 *      infers from the data length (e.g. GUI tiers 431312594273/274, 696×528 and 1392×1056).
 */
export const FORMAT_CODES: Record<number, BcFormat> = {
  0: 'bgra8',
  2: 'bc1',
  3: 'bc1',
  4: 'bc3',
  5: 'bc3',
  6: 'bc5',
  14: 'bc4',
  15: 'rgba16f',
  16: 'bc7',
};

/** True for 4×4 block-compressed formats (decoded by texture2ddecoder.js). */
export function isBlockFormat(f: BcFormat): boolean {
  return f !== 'bgra8' && f !== 'rgba16f' && f !== 'unknown';
}

/** Bytes per 4×4 block (block formats only). */
export function bytesPerBlock(f: BcFormat): number {
  return f === 'bc1' || f === 'bc4' ? 8 : 16;
}

/** Byte size of one mip level. */
export function mipByteSize(f: BcFormat, w: number, h: number): number {
  if (f === 'rgba16f') return w * h * 8;
  if (f === 'bgra8') return w * h * 4;
  return Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * bytesPerBlock(f);
}

/** Byte size of a full mip chain from w×h down to 1×1. */
export function chainByteSize(f: BcFormat, w: number, h: number): number {
  let n = 0;
  for (;;) {
    n += mipByteSize(f, w, h);
    if (w <= 1 && h <= 1) return n;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
}

/** Swap bytes 0 and 2 of every 4-byte pixel in place (BGRA ↔ RGBA). */
export function swapRedBlue(px: Uint8Array): Uint8Array {
  for (let i = 0; i + 3 < px.length; i += 4) {
    const b = px[i];
    px[i] = px[i + 2];
    px[i + 2] = b;
  }
  return px;
}

export interface TexturePayload {
  format: BcFormat;
  formatCode: number;
  /** Stored (full) width/height before mipShift. */
  rawWidth: number;
  rawHeight: number;
  mipShift: number;
  width: number;
  height: number;
  texType: number;
  /** Raw block data (all stored mips). */
  data: Uint8Array;
  /** Mip levels found in `data` (offsets relative to `data`). */
  mips: { offset: number; byteLength: number; width: number; height: number }[];
}

export function parseTexturePayload(bytes: Uint8Array): TexturePayload | undefined {
  const at = indexOfBytes(bytes, MAGIC_BYTES);
  if (at < 0 || at + 12 > bytes.length) return undefined;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = dv.getUint32(at + 4, true) - 4;
  const dataAt = at + 12;
  const tr = at + 8 + dv.getUint32(at + 4, true);
  if (size <= 0 || tr + 48 > bytes.length) return undefined;
  const rawWidth = dv.getUint32(tr, true);
  const rawHeight = dv.getUint32(tr + 4, true);
  const mipShift = dv.getUint32(tr + 16, true);
  const formatCode = dv.getUint32(tr + 32, true);
  const texType = dv.getUint32(tr + 44, true);
  const width = Math.max(1, rawWidth >> mipShift);
  const height = Math.max(1, rawHeight >> mipShift);
  const data = bytes.subarray(dataAt, dataAt + size);
  let format = FORMAT_CODES[formatCode] ?? 'unknown';
  // Code 15 holds RGBA16F (8 B/px) or BC6H (1 B/px). Over every code-15 texture of the Y11S3 texture
  // forges (2,766), the 95 whose top mip does not fit as RGBA16F are exactly one BC6H mip or a full
  // BC6H chain; anything longer than a BC6H chain stays unknown rather than decoding garbage.
  if (format === 'rgba16f' && mipByteSize('rgba16f', width, height) > data.length)
    format = data.length <= chainByteSize('bc6h', width, height) ? 'bc6h' : 'unknown';
  const mips: TexturePayload['mips'] = [];
  if (format !== 'unknown') {
    let off = 0;
    let w = width;
    let h = height;
    while (off < data.length) {
      const n = mipByteSize(format, w, h);
      if (off + n > data.length) break;
      mips.push({ offset: off, byteLength: n, width: w, height: h });
      off += n;
      if (w === 1 && h === 1) break;
      w = Math.max(1, w >> 1);
      h = Math.max(1, h >> 1);
    }
  }
  return { format, formatCode, rawWidth, rawHeight, mipShift, width, height, texType, data, mips };
}

type DecoderFn = (data: Uint8Array, w: number, h: number) => Promise<Uint8Array>;
let decoders: Partial<Record<BcFormat, DecoderFn>> | undefined;

async function getDecoders(): Promise<Partial<Record<BcFormat, DecoderFn>>> {
  if (decoders) return decoders;
  const mod = (await import('texture2ddecoder.js')) as unknown as {
    Texture2DDecoder?: Record<string, DecoderFn>;
    default?: Record<string, DecoderFn> & { Texture2DDecoder?: Record<string, DecoderFn> };
  };
  const T =
    mod.Texture2DDecoder ?? mod.default?.Texture2DDecoder ?? (mod.default as Record<string, DecoderFn>);
  decoders = {
    bc1: T.decodeBc1.bind(T),
    bc3: T.decodeBc3.bind(T),
    bc4: T.decodeBc4.bind(T),
    bc5: T.decodeBc5.bind(T),
    bc6h: T.decodeBc6.bind(T),
    bc7: T.decodeBc7.bind(T),
  };
  return decoders;
}

function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * 2 ** -14 * (m / 1024);
  if (e === 31) return m ? 0 : s * 65504;
  return s * 2 ** (e - 15) * (1 + m / 1024);
}

/**
 * Max decoded pixels per decoder call. texture2ddecoder.js has a fixed 16 MB WASM heap: one call near
 * 2048² aborts with OOM and the cached instance stays dead for the rest of the process, so block
 * formats decode in strips of block rows of at most this many pixels (4 MB of output per call).
 */
export const STRIP_PIXELS = 1 << 20;

/**
 * Decode a block-compressed mip to RGBA8 in horizontal strips of block rows (blocks are independent
 * and stored row-major), so no decoder call exceeds `STRIP_PIXELS`. Undefined when `src` is short.
 */
async function decodeBlocks(
  dec: DecoderFn,
  format: BcFormat,
  src: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array | undefined> {
  const blocksW = Math.max(1, Math.ceil(width / 4));
  const blocksH = Math.max(1, Math.ceil(height / 4));
  const rowBytes = blocksW * bytesPerBlock(format);
  if (src.length < blocksH * rowBytes) return undefined;
  const bw = blocksW * 4; // decoders need block-aligned dimensions
  const rowsPerStrip = Math.max(1, Math.floor(STRIP_PIXELS / (bw * 4)));
  const rgba = new Uint8Array(width * height * 4);
  for (let by = 0; by < blocksH; by += rowsPerStrip) {
    const rows = Math.min(rowsPerStrip, blocksH - by);
    const bgra = await dec(src.subarray(by * rowBytes, (by + rows) * rowBytes), bw, rows * 4);
    const y0 = by * 4;
    const y1 = Math.min(height, y0 + rows * 4);
    for (let y = y0; y < y1; y++) {
      let s = (y - y0) * bw * 4;
      let d = y * width * 4;
      for (let x = 0; x < width; x++, s += 4, d += 4) {
        rgba[d] = bgra[s + 2];
        rgba[d + 1] = bgra[s + 1];
        rgba[d + 2] = bgra[s];
        rgba[d + 3] = bgra[s + 3];
      }
    }
  }
  return rgba;
}

/**
 * Decode one mip (default: the first/largest) to RGBA8. BC5 → (R, G, reconstructed Z, 255) as a normal
 * map; BC4 → grey; BC6H → the decoder's clamped 8-bit output; RGBA16F → Reinhard preview; BGRA8 → B/R
 * swap. Block formats decode in strips (`STRIP_PIXELS`), so any size decodes and the WASM decoder stays
 * healthy. Branches on `format` only (callers build BCn payloads with a placeholder `formatCode`).
 * Returns undefined for unknown formats or truncated data.
 */
export async function decodeTextureRgba(
  tex: TexturePayload,
  mip = 0,
): Promise<{ rgba: Uint8Array; width: number; height: number } | undefined> {
  const m = tex.mips[mip];
  if (!m) return undefined;
  const src = tex.data.subarray(m.offset, m.offset + m.byteLength);
  const { width, height } = m;
  if (tex.format === 'bgra8') {
    if (src.length < width * height * 4) return undefined;
    return { rgba: swapRedBlue(src.slice(0, width * height * 4)), width, height };
  }
  if (tex.format === 'rgba16f') {
    if (src.length < width * height * 8) return undefined;
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      for (let c = 0; c < 4; c++) {
        const v = halfToFloat(dv.getUint16(i * 8 + c * 2, true));
        const lin = c === 3 ? v : v / (1 + v); // simple Reinhard for preview
        rgba[i * 4 + c] = Math.max(0, Math.min(255, Math.round(lin * 255)));
      }
    }
    return { rgba, width, height };
  }
  if (!isBlockFormat(tex.format)) return undefined;
  const dec = (await getDecoders())[tex.format];
  if (!dec) return undefined;
  const rgba = await decodeBlocks(dec, tex.format, src, width, height);
  if (!rgba) return undefined;
  if (tex.format === 'bc5') {
    for (let i = 0; i < width * height; i++) {
      const nx = rgba[i * 4] / 127.5 - 1;
      const ny = rgba[i * 4 + 1] / 127.5 - 1;
      const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
      rgba[i * 4 + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      rgba[i * 4 + 3] = 255;
    }
  } else if (tex.format === 'bc4') {
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4 + 1] = rgba[i * 4];
      rgba[i * 4 + 2] = rgba[i * 4];
      rgba[i * 4 + 3] = 255;
    }
  }
  return { rgba, width, height };
}
