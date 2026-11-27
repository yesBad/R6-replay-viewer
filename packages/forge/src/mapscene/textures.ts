/**
 * Texture format facts for the MapScene (mip byte sizes per format, tier caps) and the sanitiser that
 * turns a unit-11 `TextureData` into a payload the renderer can upload as-is (three.js
 * `CompressedTexture` / `DataTexture`): exact mip sizes, halving chain, block-aligned level 0, tier cap.
 */
import type { MapTextureMip, TextureFormat } from '@r6/shared';
import type { TextureData } from '../contracts';

export const TEXTURE_FORMATS: readonly TextureFormat[] = [
  'bc1',
  'bc3',
  'bc4',
  'bc5',
  'bc7',
  'rgba8',
  'rgba16f',
];

/** Largest edge allowed per texture tier (tier0 ≈128 px … tier4 ≤4096 px, map3d.md §1). */
export const TIER_MAX_PX: readonly number[] = [256, 512, 1024, 2048, 4096];

export function isBlockCompressed(f: TextureFormat): boolean {
  return f !== 'rgba8' && f !== 'rgba16f';
}

/** Byte size of one mip level of `format` at `w × h`. */
export function mipByteLength(format: TextureFormat, w: number, h: number): number {
  switch (format) {
    case 'rgba8':
      return w * h * 4;
    case 'rgba16f':
      return w * h * 8;
    case 'bc1':
    case 'bc4':
      return Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * 8;
    default:
      return Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * 16;
  }
}

export interface SanitizedTexture {
  format: TextureFormat;
  width: number;
  height: number;
  srgb: boolean;
  /** Compacted payload: the kept mips back to back. */
  data: Uint8Array;
  mips: MapTextureMip[];
  /** Top mips dropped by the tier cap. */
  trimmed: number;
  /** Trailing mips dropped because they were malformed. */
  truncated: number;
}

export type SanitizeResult = { ok: true; tex: SanitizedTexture } | { ok: false; reason: string };

export function sanitizeTexture(t: TextureData, tierCap: number): SanitizeResult {
  if (!TEXTURE_FORMATS.includes(t.format)) return { ok: false, reason: `format ${String(t.format)}` };
  if (!t.mips?.length) return { ok: false, reason: 'no mips' };
  const data = t.data;
  // 1. longest valid prefix of the chain
  const valid: { byteOffset: number; byteLength: number; width: number; height: number }[] = [];
  for (let i = 0; i < t.mips.length; i++) {
    const m = t.mips[i];
    const prev = valid[valid.length - 1];
    const okDims =
      Number.isInteger(m.width) &&
      Number.isInteger(m.height) &&
      m.width > 0 &&
      m.height > 0 &&
      (!prev || (m.width === Math.max(1, prev.width >> 1) && m.height === Math.max(1, prev.height >> 1)));
    const okRange =
      Number.isInteger(m.byteOffset) && m.byteOffset >= 0 && m.byteOffset + m.byteLength <= data.length;
    const okSize = m.byteLength === mipByteLength(t.format, m.width, m.height);
    if (!okDims || !okRange || !okSize) {
      if (i === 0) return { ok: false, reason: `mip0 invalid (${m.width}x${m.height}, ${m.byteLength} B)` };
      break;
    }
    valid.push(m);
  }
  const truncated = t.mips.length - valid.length;
  // 2. tier cap: drop top mips that exceed the largest edge for the tier
  const maxPx = TIER_MAX_PX[Math.max(0, Math.min(TIER_MAX_PX.length - 1, tierCap))];
  let first = 0;
  while (first < valid.length - 1 && Math.max(valid[first].width, valid[first].height) > maxPx) first++;
  const kept = valid.slice(first);
  const top = kept[0];
  // 3. WebGL: compressed level 0 must be block aligned
  if (isBlockCompressed(t.format) && (top.width % 4 !== 0 || top.height % 4 !== 0))
    return { ok: false, reason: `level 0 ${top.width}x${top.height} not a multiple of 4` };
  // 4. compact
  const total = kept.reduce((s, m) => s + m.byteLength, 0);
  const out = new Uint8Array(total);
  const mips: MapTextureMip[] = [];
  let off = 0;
  for (const m of kept) {
    out.set(data.subarray(m.byteOffset, m.byteOffset + m.byteLength), off);
    mips.push({ byteOffset: off, byteLength: m.byteLength, width: m.width, height: m.height });
    off += m.byteLength;
  }
  return {
    ok: true,
    tex: {
      format: t.format,
      width: top.width,
      height: top.height,
      srgb: !!t.srgb,
      data: out,
      mips,
      trimmed: first,
      truncated,
    },
  };
}
