/**
 * Operator icon / portrait extraction (forge-format.md §5). OWNER: unit 07.
 * Chain: roleimage/roleportrait uid (0x87CE3D94) → 0x07CA0C90 descriptor (tiers) → GUI texture tiers
 * (layouts in ./descriptor.ts). Icons: 192×192 (tiers 96 + 192); portraits: 436×736 (1 tier).
 */
import fs from 'node:fs';
import path from 'node:path';
import { cacheUrl, type ImageEntry } from '@r6/shared';
import { toUid } from '../core/bytes';
import type { Forge } from '../core/forge';
import { writePng } from '../core/png';
import { decodeTextureRgba, type TexturePayload } from '../core/texture';
import { readTexture, resolveImageChain } from './descriptor';

export * from './descriptor';
export * from './heroes';

export interface OperatorImageResult {
  uid: string;
  tiers: (ImageEntry & { file: string })[];
}

/** Width/height from a PNG's IHDR (first 24 bytes), or undefined. */
export function readPngSize(file: string): { w: number; h: number } | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(24);
    if (fs.readSync(fd, b, 0, 24, 0) < 24) return undefined;
    if (b.readUInt32BE(0) !== 0x89504e47 || b.toString('latin1', 12, 16) !== 'IHDR') return undefined;
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export interface ExtractOperatorImageOptions {
  /** Re-decode even when a cached PNG of the right size exists. */
  force?: boolean;
  /**
   * Vertical flip. 'auto' (default): flip non-square images. Measured: square UI icons (operator icons
   * 192², 256², 400²) are stored top-down, while the photographic renders (portraits 436×736 / 328×552,
   * full body 1040×1776, 1720×1300, 400×224, ~440×424) are stored bottom-up. No flag in the image object,
   * descriptor or texture trailer distinguishes them (all 8 hero slots diffed).
   */
  flipY?: boolean | 'auto';
  log?: (msg: string) => void;
}

/** Flip RGBA rows in place. */
export function flipRowsInPlace(rgba: Uint8Array, width: number, height: number): void {
  const stride = width * 4;
  const tmp = new Uint8Array(stride);
  for (let y = 0; y < height >> 1; y++) {
    const a = y * stride;
    const b = (height - 1 - y) * stride;
    tmp.set(rgba.subarray(a, a + stride));
    rgba.copyWithin(a, b, b + stride);
    rgba.set(tmp, b);
  }
}

/** Relative cache path of an operator image tier (matches `operatorImageUrl`). */
export function operatorImageFile(uid: string, tier: number): string {
  return `ui/operators/${uid}_${tier}.png`;
}

/**
 * Extract every tier of an operator image uid to `<cacheDir>/ui/operators/<uid>_<tier>.png`.
 * Tiers are numbered 0..n-1 from smallest to largest over the tiers that decoded (so tier 0 is always the
 * smallest available). `file` is relative to the cache dir. Cached PNGs whose size matches are reused.
 */
export async function extractOperatorImage(
  forge: Forge,
  uid: string,
  cacheDir: string,
  opts: ExtractOperatorImageOptions = {},
): Promise<OperatorImageResult> {
  const uidStr = toUid(uid).toString();
  const result: OperatorImageResult = { uid: uidStr, tiers: [] };
  const chain = resolveImageChain(forge, uidStr);
  if (!chain) {
    opts.log?.(`operator image ${uidStr}: not in the index`);
    return result;
  }
  const textures: { tex: TexturePayload; order: number }[] = [];
  chain.tierUids.forEach((t, order) => {
    const tex = readTexture(forge, t);
    if (tex?.mips.length) textures.push({ tex, order });
    else opts.log?.(`operator image ${uidStr}: tier texture ${t} missing or unsupported`);
  });
  textures.sort((a, b) => a.tex.width * a.tex.height - b.tex.width * b.tex.height || a.order - b.order);
  const largest = textures[textures.length - 1]?.tex;
  const fullW = chain.width ?? largest?.width ?? 0;
  const fullH = chain.height ?? largest?.height ?? 0;
  const flip = opts.flipY === undefined || opts.flipY === 'auto' ? fullW !== fullH : opts.flipY;
  let tier = 0;
  for (const { tex } of textures) {
    const file = operatorImageFile(uidStr, tier);
    const abs = path.join(cacheDir, ...file.split('/'));
    const cached = opts.force ? undefined : readPngSize(abs);
    let w = tex.width;
    let h = tex.height;
    if (!cached || cached.w !== w || cached.h !== h) {
      const img = await decodeTextureRgba(tex, 0);
      if (!img) {
        opts.log?.(`operator image ${uidStr}: cannot decode ${tex.format} (${tex.formatCode})`);
        continue;
      }
      if (flip) flipRowsInPlace(img.rgba, img.width, img.height);
      writePng(abs, img.rgba, img.width, img.height);
      w = img.width;
      h = img.height;
    }
    result.tiers.push({ url: cacheUrl(file), w, h, file });
    tier++;
  }
  return result;
}
