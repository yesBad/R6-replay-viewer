/**
 * CPU fallback for BCn textures when the GPU lacks the matching WebGL extension.
 *
 * Order: texture2ddecoder.js (MIT, WASM, all of BC1–BC7) → the built-in TypeScript decoders below
 * (BC1/BC3/BC4/BC5; written for this project from the public D3D block-compression spec) → null.
 * Output is RGBA8 in data (row) order. Channel layout matches GPU sampling of the native format:
 * BC4 → (r,0,0,1), BC5 → (r,g,0,1).
 */
import type { TextureFormat } from '@r6/shared';

export type BcFormat = 'bc1' | 'bc3' | 'bc4' | 'bc5' | 'bc7';

export const BC_BLOCK_BYTES: Record<BcFormat, number> = { bc1: 8, bc3: 16, bc4: 8, bc5: 16, bc7: 16 };

export function isBcFormat(f: TextureFormat): f is BcFormat {
  return f === 'bc1' || f === 'bc3' || f === 'bc4' || f === 'bc5' || f === 'bc7';
}

/** Exact byte size of one BCn mip level. */
export function bcLevelBytes(format: BcFormat, width: number, height: number): number {
  return Math.max(1, Math.ceil(width / 4)) * Math.max(1, Math.ceil(height / 4)) * BC_BLOCK_BYTES[format];
}

const PAL = new Uint8Array(16); // 4 colours × RGBA
const VAL = new Uint8Array(8);

function expand565(c: number, o: number) {
  const r = (c >> 11) & 31;
  const g = (c >> 5) & 63;
  const b = c & 31;
  PAL[o] = (r << 3) | (r >> 2);
  PAL[o + 1] = (g << 2) | (g >> 4);
  PAL[o + 2] = (b << 3) | (b >> 2);
  PAL[o + 3] = 255;
}

/** Decode a BC1 colour block (also the colour half of BC3, where `fourColour` is forced). */
function colourBlock(src: Uint8Array, at: number, fourColour: boolean) {
  const c0 = src[at] | (src[at + 1] << 8);
  const c1 = src[at + 2] | (src[at + 3] << 8);
  expand565(c0, 0);
  expand565(c1, 4);
  if (fourColour || c0 > c1) {
    for (let k = 0; k < 3; k++) {
      PAL[8 + k] = ((2 * PAL[k] + PAL[4 + k] + 1) / 3) | 0;
      PAL[12 + k] = ((PAL[k] + 2 * PAL[4 + k] + 1) / 3) | 0;
    }
    PAL[11] = 255;
    PAL[15] = 255;
  } else {
    for (let k = 0; k < 3; k++) PAL[8 + k] = (PAL[k] + PAL[4 + k] + 1) >> 1;
    PAL[11] = 255;
    PAL[12] = 0;
    PAL[13] = 0;
    PAL[14] = 0;
    PAL[15] = 0;
  }
}

/** Fill VAL with the 8-entry BC4 palette for endpoints at src[at], src[at+1]. */
function alphaPalette(src: Uint8Array, at: number) {
  const a0 = src[at];
  const a1 = src[at + 1];
  VAL[0] = a0;
  VAL[1] = a1;
  if (a0 > a1) {
    for (let i = 1; i < 7; i++) VAL[i + 1] = (((7 - i) * a0 + i * a1 + 3) / 7) | 0;
  } else {
    for (let i = 1; i < 5; i++) VAL[i + 1] = (((5 - i) * a0 + i * a1 + 2) / 5) | 0;
    VAL[6] = 0;
    VAL[7] = 255;
  }
}

/** 3-bit index of texel i (0..15) in the 48-bit field starting at src[at+2]. */
function alphaIndex(src: Uint8Array, at: number, i: number): number {
  const bit = i * 3;
  const byte = at + 2 + (bit >> 3);
  const shift = bit & 7;
  const v = src[byte] | ((src[byte + 1] ?? 0) << 8);
  return (v >> shift) & 7;
}

export function decodeBcSoftware(
  format: BcFormat,
  src: Uint8Array,
  width: number,
  height: number,
): Uint8Array | null {
  if (format === 'bc7') return null;
  const bw = Math.max(1, Math.ceil(width / 4));
  const bh = Math.max(1, Math.ceil(height / 4));
  const bb = BC_BLOCK_BYTES[format];
  if (src.length < bw * bh * bb) return null;
  const out = new Uint8Array(width * height * 4);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const at = (by * bw + bx) * bb;
      if (format === 'bc1') colourBlock(src, at, false);
      else if (format === 'bc3') colourBlock(src, at + 8, true);
      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) break;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) break;
          const i = py * 4 + px;
          const o = (y * width + x) * 4;
          if (format === 'bc1' || format === 'bc3') {
            const ca = format === 'bc1' ? at + 4 : at + 12;
            const ci = (src[ca + (i >> 2)] >> ((i & 3) * 2)) & 3;
            out[o] = PAL[ci * 4];
            out[o + 1] = PAL[ci * 4 + 1];
            out[o + 2] = PAL[ci * 4 + 2];
            out[o + 3] = PAL[ci * 4 + 3];
          }
        }
      }
      if (format === 'bc3' || format === 'bc4' || format === 'bc5') {
        // alpha (bc3) / red (bc4, bc5) then green (bc5)
        const channels: [number, number][] =
          format === 'bc3'
            ? [[at, 3]]
            : format === 'bc4'
              ? [[at, 0]]
              : [
                  [at, 0],
                  [at + 8, 1],
                ];
        for (const [base, ch] of channels) {
          alphaPalette(src, base);
          for (let py = 0; py < 4; py++) {
            const y = by * 4 + py;
            if (y >= height) break;
            for (let px = 0; px < 4; px++) {
              const x = bx * 4 + px;
              if (x >= width) break;
              const o = (y * width + x) * 4;
              out[o + ch] = VAL[alphaIndex(src, base, py * 4 + px)];
              if (format !== 'bc3') out[o + 3] = 255;
            }
          }
        }
      }
    }
  }
  return out;
}

// ── texture2ddecoder.js (WASM) ──

type WasmDecode = (data: Uint8Array, width: number, height: number) => Promise<Uint8Array>;
type WasmDecoder = Record<'decodeBc1' | 'decodeBc3' | 'decodeBc4' | 'decodeBc5' | 'decodeBc7', WasmDecode>;

let wasm: Promise<WasmDecoder | null> | null = null;

/** Lazily load + self-test the WASM decoder; resolves null when it cannot run here. */
export function loadWasmDecoder(): Promise<WasmDecoder | null> {
  if (!wasm) {
    wasm = (async () => {
      try {
        const mod = await import('texture2ddecoder.js');
        const dec = mod.Texture2DDecoder as unknown as WasmDecoder;
        // 4×4 BC1 block of pure red: proves the module + wasm binary actually load.
        const probe = await dec.decodeBc1(Uint8Array.from([0, 0xf8, 0, 0xf8, 0, 0, 0, 0]), 4, 4);
        return probe.length === 64 ? dec : null;
      } catch {
        return null;
      }
    })();
  }
  return wasm;
}

/** Test hook: forget the cached WASM decoder (or force-disable it with `disabled = true`). */
export function resetWasmDecoder(disabled = false): void {
  wasm = disabled ? Promise.resolve(null) : null;
}

const WASM_FN: Record<BcFormat, keyof WasmDecoder> = {
  bc1: 'decodeBc1',
  bc3: 'decodeBc3',
  bc4: 'decodeBc4',
  bc5: 'decodeBc5',
  bc7: 'decodeBc7',
};

/** texture2ddecoder emits BGRA; convert in place to RGBA and match GPU channel layout. */
function fromWasm(format: BcFormat, bgra: Uint8Array): Uint8Array {
  const out = new Uint8Array(bgra.length);
  for (let i = 0; i < bgra.length; i += 4) {
    const b = bgra[i];
    const g = bgra[i + 1];
    const r = bgra[i + 2];
    const a = bgra[i + 3];
    if (format === 'bc4') {
      out[i] = r;
      out[i + 3] = 255;
    } else if (format === 'bc5') {
      out[i] = r;
      out[i + 1] = g;
      out[i + 3] = 255;
    } else {
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = a;
    }
  }
  return out;
}

export interface DecodedLevel {
  data: Uint8Array;
  via: 'wasm' | 'ts';
}

/** Decode one BCn level to RGBA8, preferring WASM. Null when no decoder handles the format. */
export async function decodeBcLevel(
  format: BcFormat,
  src: Uint8Array,
  width: number,
  height: number,
): Promise<DecodedLevel | null> {
  const dec = await loadWasmDecoder();
  if (dec) {
    try {
      const bgra = await dec[WASM_FN[format]](src, width, height);
      if (bgra.length >= width * height * 4) return { data: fromWasm(format, bgra), via: 'wasm' };
    } catch {
      /* fall through to the TS decoder */
    }
  }
  const sw = decodeBcSoftware(format, src, width, height);
  return sw ? { data: sw, via: 'ts' } : null;
}
