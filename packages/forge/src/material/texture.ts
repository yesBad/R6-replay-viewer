/**
 * TextureMap 0x07CA0C90 → TextureData: picks the best tier ≤ cap and assembles a contiguous mip chain
 * from all tiers ≤ cap. Each compiled tier payload covers mip levels `mipShift … mipShift+n-1` of the
 * full-resolution image (tier 0 = the small chain, ≈128 px…1; higher tiers add 1–3 top levels), e.g.
 * normal 1024²: t0 128²/8 mips, t1 256², t2 512², t4 1024² → cap 4 = 11 levels.
 */
import type { TextureData } from '../contracts';
import {
  type BcFormat,
  decodeTextureRgba,
  parseTexturePayload,
  swapRedBlue,
  type TexturePayload,
} from '../core/texture';
import {
  chainBytes,
  type FormatInfo,
  type FormatReport,
  formatInfo,
  formatReport,
  levelBytes,
} from './formats';
import { KIND_TEXTURE_MAP, parseTextureMapHeader, ROLE, TIER_KINDS } from './layout';
import type { ResourceSource } from './source';

interface Level {
  level: number;
  /** Byte range inside `src`. */
  offset: number;
  byteLength: number;
  width: number;
  height: number;
}

export interface TierSurface {
  tier: number;
  uid: bigint;
  formatCode: number;
  info?: FormatInfo;
  /** Full-resolution size (before mipShift). */
  rawWidth: number;
  rawHeight: number;
  src: Uint8Array;
  levels: Level[];
  /** e.g. 'cube/array ×6' when the payload holds several equally sized images. */
  note?: string;
}

/** Split a compiled payload into mip levels (absolute level numbers). Undefined for unknown formats. */
export function surfaceLevels(
  tex: Pick<TexturePayload, 'data' | 'rawWidth' | 'rawHeight' | 'mipShift'>,
  info: Pick<FormatInfo, 'layout' | 'bytes'>,
): { levels: Level[]; note?: string } {
  const data = tex.data;
  const levels: Level[] = [];
  let level = tex.mipShift;
  let w = Math.max(1, tex.rawWidth >> level);
  let h = Math.max(1, tex.rawHeight >> level);
  const first = levelBytes(info, w, h);
  const chain = chainBytes(info, w, h);
  let note: string | undefined;
  if (data.length > chain) {
    // Several images (cubemap faces / array slices). Face-major full chains: the walk below takes
    // face 0's chain. Single-mip faces (e.g. BC7 cubemaps at 6 B/px): keep face 0's level only.
    if (data.length % chain === 0) note = `cube/array ×${data.length / chain}`;
    else if (data.length % first === 0) {
      levels.push({ level, offset: 0, byteLength: first, width: w, height: h });
      return { levels, note: `cube/array ×${data.length / first} (single mip)` };
    }
  }
  let off = 0;
  for (;;) {
    const n = levelBytes(info, w, h);
    if (off + n > data.length) break;
    levels.push({ level, offset: off, byteLength: n, width: w, height: h });
    off += n;
    if (w <= 1 && h <= 1) break;
    level++;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  return { levels, note };
}

const isTierKind = (k: number) => TIER_KINDS[k] !== undefined;

/** Read one compiled tier surface (`tier` < 0 = derive the tier from the resource kind). */
export function readSurface(
  src: ResourceSource,
  uid: bigint,
  tier: number,
  report: FormatReport = formatReport,
): TierSurface | undefined {
  // Prefer a known compiled-texture kind (uids collide across forges); other compiled kinds (e.g. the
  // medium GUI tier) are accepted when the payload parses as a texture.
  const r = src.read(uid, isTierKind) ?? src.read(uid);
  if (!r) return undefined;
  const tex = parseTexturePayload(r.payload);
  if (!tex) return undefined;
  const info = formatInfo(tex.formatCode);
  report.note(tex.formatCode);
  const s: TierSurface = {
    tier: tier >= 0 ? tier : (TIER_KINDS[r.kind] ?? 0),
    uid,
    formatCode: tex.formatCode,
    info,
    rawWidth: tex.rawWidth,
    rawHeight: tex.rawHeight,
    src: tex.data,
    levels: [],
  };
  if (!info?.format) {
    report.reportUnknown(tex.formatCode, `0x${uid.toString(16)} ${tex.width}x${tex.height}`);
    return s;
  }
  const { levels, note } = surfaceLevels(tex, info);
  s.levels = levels;
  s.note = note;
  if (!levels.length)
    report.reportMismatch(
      tex.formatCode,
      `0x${uid.toString(16)} ${tex.width}x${tex.height} ${tex.data.length} B`,
    );
  return s;
}

export interface ResolveTextureOptions {
  report?: FormatReport;
  /** Role hint used for the sRGB flag when the header doesn't carry one (direct compiled uids). */
  role?: number;
}

/**
 * Resolve a TextureMap (or a compiled tier uid) to the best tier ≤ `tierCap` (0..4) with a contiguous
 * mip chain, largest first. Undefined when nothing is readable or the format is unsupported (reported).
 */
export function resolveTextureMap(
  src: ResourceSource,
  uid: bigint,
  tierCap: number,
  opts: ResolveTextureOptions = {},
): TextureData | undefined {
  const report = opts.report ?? formatReport;
  const cap = Number.isFinite(tierCap) ? Math.max(0, Math.min(4, Math.floor(tierCap))) : 0;
  let surfaces: TierSurface[] = [];
  let srgb: boolean;
  const tm = src.read(uid, KIND_TEXTURE_MAP);
  if (tm) {
    const head = parseTextureMapHeader(tm.payload);
    if (!head) return undefined;
    srgb = head.srgb;
    for (const [k, t] of head.tiers.entries()) {
      if (!t || !src.has(t)) continue; // tier forge not installed (e.g. no HD pack) or absent
      const s = readSurface(src, t, k, report);
      if (s) surfaces.push(s);
    }
  } else {
    // A compiled tier uid passed directly.
    const s = readSurface(src, uid, -1, report);
    if (!s) return undefined;
    surfaces.push(s);
    srgb = opts.role === ROLE.albedo;
  }
  if (!surfaces.length) return undefined;
  const main = surfaces[0];
  if (!main.info?.format) return undefined; // unknown format (already reported)
  surfaces = surfaces.filter((s) => s.formatCode === main.formatCode && s.levels.length);
  if (!surfaces.length) return undefined;

  const allowed = surfaces.filter((s) => s.tier <= cap);
  const use = allowed.length ? allowed : [surfaces.reduce((a, b) => (a.tier <= b.tier ? a : b))];
  // Top level = the highest-resolution level any usable tier provides.
  let top = Number.POSITIVE_INFINITY;
  let topTier = use[0].tier;
  for (const s of use)
    if (s.levels[0].level < top) {
      top = s.levels[0].level;
      topTier = s.tier;
    }
  const chain: { s: TierSurface; l: Level }[] = [];
  for (let level = top; ; level++) {
    let hit: { s: TierSurface; l: Level } | undefined;
    for (const s of use) {
      const l = s.levels.find((x) => x.level === level);
      if (l && (!hit || s.tier > hit.s.tier)) hit = { s, l };
    }
    if (!hit) break;
    chain.push(hit);
    if (hit.l.width <= 1 && hit.l.height <= 1) break;
  }
  const total = chain.reduce((n, c) => n + c.l.byteLength, 0);
  const data = new Uint8Array(total);
  const mips: TextureData['mips'] = [];
  let off = 0;
  for (const { s, l } of chain) {
    data.set(s.src.subarray(l.offset, l.offset + l.byteLength), off);
    mips.push({ byteOffset: off, byteLength: l.byteLength, width: l.width, height: l.height });
    off += l.byteLength;
  }
  if (main.info.bgra) swapRedBlue(data);
  return {
    uid,
    tier: topTier,
    format: main.info.format,
    width: mips[0].width,
    height: mips[0].height,
    srgb,
    data,
    mips,
  };
}

/**
 * Decode one mip of a TextureData to RGBA8 (BCn via texture2ddecoder.js; BC5 → normal map with
 * rebuilt Z; BC4 → grey; RGBA16F → Reinhard preview; RGBA8 → copy, already RGBA: `resolveTextureMap`
 * swaps the stored BGRA of format code 0). Big BCn mips are strip-decoded by core.
 */
export async function decodeTextureData(
  t: TextureData,
  mip = 0,
): Promise<{ rgba: Uint8Array; width: number; height: number } | undefined> {
  const m = t.mips[mip];
  if (!m) return undefined;
  if (t.format === 'rgba8') {
    return {
      rgba: t.data.slice(m.byteOffset, m.byteOffset + m.byteLength),
      width: m.width,
      height: m.height,
    };
  }
  const payload: TexturePayload = {
    format: t.format as BcFormat,
    formatCode: -1,
    rawWidth: t.width,
    rawHeight: t.height,
    mipShift: 0,
    width: t.width,
    height: t.height,
    texType: 0,
    data: t.data,
    mips: t.mips.map((x) => ({
      offset: x.byteOffset,
      byteLength: x.byteLength,
      width: x.width,
      height: x.height,
    })),
  };
  return decodeTextureRgba(payload, mip);
}

/** Index of the largest mip whose longest side is ≤ `maxSize`. */
export function mipForSize(t: TextureData, maxSize: number): number {
  const i = t.mips.findIndex((m) => Math.max(m.width, m.height) <= maxSize);
  return i < 0 ? t.mips.length - 1 : i;
}
