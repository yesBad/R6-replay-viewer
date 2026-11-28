/**
 * Full table of compiled-texture format codes (trailer `format @+32`, == TextureMap header p8) for the
 * Y11S3 build. Measured over 17,920 compiled textures in 33 `*textures0.forge` files + Clubhouse's 3,623
 * texture maps (header code == trailer code in 1,237/1,237 checks). Browser-safe.
 *
 * Bytes-per-pixel evidence (single mip / full chain): BC1/BC4 0.5/0.67, BC3/BC5/BC7 1.0/1.33,
 * RGBA8 4.0/5.33, RGBA16F 8.0.
 */
import type { MapTexture } from '@r6/shared';

export type TextureFormat = MapTexture['format'];

export interface FormatInfo {
  code: number;
  /** Contract format, or undefined when unsupported (the texture is reported, not returned). */
  format?: TextureFormat;
  /** 'block' = 4×4 blocks of `bytes`; 'pixel' = `bytes` per pixel. */
  layout: 'block' | 'pixel';
  bytes: number;
  name: string;
  confidence: 'verified' | 'likely' | 'unknown';
  note: string;
  /** Stored as BGRA: `resolveTextureMap` swaps B and R so `TextureData` holds the contract's RGBA. */
  bgra?: boolean;
}

const T: FormatInfo[] = [
  {
    code: 0,
    format: 'rgba8',
    layout: 'pixel',
    bytes: 4,
    name: 'BGRA8',
    confidence: 'verified',
    bgra: true,
    note: '4 B/px incl. full chains (16×16 → 1,364 B); GUI/engine textures and 256×16 colour-grading LUTs; stored BGRA (B/R swap verified by colour on GUI 357397358966 and the LUTs), returned as rgba8',
  },
  {
    code: 2,
    format: 'bc1',
    layout: 'block',
    bytes: 8,
    name: 'BC1 (DXT1)',
    confidence: 'verified',
    note: 'albedo/spec/masks; 8,212 samples',
  },
  {
    code: 3,
    format: 'bc1',
    layout: 'block',
    bytes: 8,
    name: 'BC1 (DXT1, 1-bit alpha variant)',
    confidence: 'verified',
    note: '104 samples, mostly albedo',
  },
  {
    code: 4,
    format: 'bc3',
    layout: 'block',
    bytes: 16,
    name: 'BC3 (or BC2)',
    confidence: 'likely',
    note: '16-byte blocks, rare (8 samples); colour decodes identically as BC2/BC3, alpha unverified',
  },
  {
    code: 5,
    format: 'bc3',
    layout: 'block',
    bytes: 16,
    name: 'BC3 (DXT5)',
    confidence: 'verified',
    note: 'albedo with alpha (cut-outs, decals, blend masks); 4,401 samples',
  },
  {
    code: 6,
    format: 'bc5',
    layout: 'block',
    bytes: 16,
    name: 'BC5 (ATI2)',
    confidence: 'verified',
    note: 'normal maps (texType 1): XY only, rebuild Z',
  },
  {
    code: 7,
    layout: 'pixel',
    bytes: 1,
    name: 'unknown 32-bit packed',
    confidence: 'unknown',
    note: 'spec maps only (~1 % of specs); data = w×h bytes laid out as 32-bit texels in rows of w/4 — unsupported',
  },
  {
    code: 8,
    layout: 'pixel',
    bytes: 1,
    name: 'unknown 8 bpp',
    confidence: 'unknown',
    note: '3 samples: 8×8 engine defaults in merged_playgo',
  },
  {
    code: 9,
    layout: 'pixel',
    bytes: 2,
    name: 'unknown 16 bpp',
    confidence: 'unknown',
    note: '3 samples: 4×4 engine defaults',
  },
  {
    code: 11,
    layout: 'pixel',
    bytes: 4,
    name: 'unknown 32 bpp',
    confidence: 'unknown',
    note: '1 sample: 4×4 engine default',
  },
  {
    code: 12,
    layout: 'pixel',
    bytes: 32,
    name: 'unknown 256 bpp',
    confidence: 'unknown',
    note: '1 sample: 2×2 engine default (128 B)',
  },
  {
    code: 14,
    format: 'bc4',
    layout: 'block',
    bytes: 8,
    name: 'BC4 (ATI1)',
    confidence: 'verified',
    note: 'single-channel masks (roles 5/6)',
  },
  {
    code: 15,
    format: 'rgba16f',
    layout: 'pixel',
    bytes: 8,
    name: 'RGBA16F',
    confidence: 'likely',
    note: '8 B/px for 254/270 samples (GUI/HDR); the other 16 do not match and are reported. Those are BC6H at 1 B/px: over all texture forges, 95 of 2,766 code-15 textures are one BC6H mip or a full BC6H chain (verified by decoding GUI tiers 431312594273/274; core decodes them). TextureData has no BC6H format',
  },
  {
    code: 16,
    format: 'bc7',
    layout: 'block',
    bytes: 16,
    name: 'BC7',
    confidence: 'verified',
    note: 'GUI icons/portraits, some albedo; cubemaps store 6 faces (6 B/px)',
  },
  {
    code: 17,
    layout: 'pixel',
    bytes: 4,
    name: 'unknown 32 bpp',
    confidence: 'unknown',
    note: '1 sample: 32×32 engine default',
  },
];

export const TEXTURE_FORMATS: Readonly<Record<number, FormatInfo>> = Object.fromEntries(
  T.map((f) => [f.code, f]),
);

export function formatInfo(code: number): FormatInfo | undefined {
  return TEXTURE_FORMATS[code];
}

/** Byte size of one mip level of `w`×`h`. */
export function levelBytes(info: Pick<FormatInfo, 'layout' | 'bytes'>, w: number, h: number): number {
  if (info.layout === 'pixel') return Math.max(1, w) * Math.max(1, h) * info.bytes;
  return Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * info.bytes;
}

/** Bytes of a full chain from w×h down to 1×1. */
export function chainBytes(info: Pick<FormatInfo, 'layout' | 'bytes'>, w: number, h: number): number {
  let n = 0;
  for (;;) {
    n += levelBytes(info, w, h);
    if (w <= 1 && h <= 1) return n;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
}

/** Collects texture formats that could not be returned (unknown codes, size mismatches). */
export class FormatReport {
  readonly unknown = new Map<number, { count: number; examples: string[] }>();
  readonly mismatched = new Map<number, { count: number; examples: string[] }>();
  readonly seen = new Map<number, number>();

  note(code: number): void {
    this.seen.set(code, (this.seen.get(code) ?? 0) + 1);
  }

  private add(m: Map<number, { count: number; examples: string[] }>, code: number, example: string): void {
    const e = m.get(code) ?? { count: 0, examples: [] };
    e.count++;
    if (e.examples.length < 5) e.examples.push(example);
    m.set(code, e);
  }

  reportUnknown(code: number, example: string): void {
    this.add(this.unknown, code, example);
  }

  reportMismatch(code: number, example: string): void {
    this.add(this.mismatched, code, example);
  }

  clear(): void {
    this.unknown.clear();
    this.mismatched.clear();
    this.seen.clear();
  }

  summary(): string {
    const fmt = (m: Map<number, { count: number; examples: string[] }>) =>
      [...m]
        .sort((a, b) => a[0] - b[0])
        .map(([c, e]) => `${c}×${e.count} (${e.examples.join(', ')})`)
        .join('; ') || 'none';
    return `unknown codes: ${fmt(this.unknown)}; size mismatches: ${fmt(this.mismatched)}`;
  }
}

/** Process-wide report used by `readTextureMap` (CLI/tests read and clear it). */
export const formatReport = new FormatReport();
