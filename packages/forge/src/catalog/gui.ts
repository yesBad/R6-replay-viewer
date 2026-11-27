/**
 * GUI image chains (forge-format.md §5):
 *   image object 0x87CE3D94 (19 B payload, u64 descriptor uid @11)
 *     → descriptor 0x07CA0C90: after marker `77 7D 69 6F`: u32 ?, u32 w, u32 h, u32 1, u32 tierCount,
 *       u32 slots (5), slots × u32 tier byte size, slots × u64 tier data uid (smallest → largest)
 *     → tier data: CompiledLowResolutionGuiTextureMap 0x9468B9E2 (`*_guitextures0`),
 *       CompiledMediumResolutionGuiTextureMap 0x05A61FAD (`*_guitextures1`), or a plain texture.
 * Each tier is a compiled texture payload (`parseTexturePayload`). `w/h` are the largest tier's size.
 */
import { indexOfBytes, toUid } from '../core/bytes';
import type { Forge } from '../core/forge';
import { bytesPerBlock, decodeTextureRgba, parseTexturePayload, type TexturePayload } from '../core/texture';

export const KIND_GUI_IMAGE = 0x87ce3d94;
export const KIND_GUI_DESCRIPTOR = 0x07ca0c90;
export const KIND_GUI_TEX_LOW = 0x9468b9e2;
export const KIND_GUI_TEX_MEDIUM = 0x05a61fad;
/** Plain CompiledTextureMapData (some GUI tiers live in `*_textures0` forges). */
export const KIND_TEXTURE_DATA = 0xc30c4b3d;
/**
 * Resource kinds seen as descriptor tiers (ui + ondemand playgo, Y11S3): every one is a compiled texture
 * payload. Only these are accepted as bare texture uids.
 */
export const GUI_TIER_KINDS: ReadonlySet<number> = new Set([
  KIND_GUI_TEX_LOW,
  KIND_GUI_TEX_MEDIUM,
  KIND_TEXTURE_DATA,
  0xd7b5c478,
  0xf9c80707,
  0x9f492d22,
  0x59ce4d13,
  0x3876ccdf,
]);

const DESC_MARK = Uint8Array.of(0x77, 0x7d, 0x69, 0x6f);
const MAX_SLOTS = 16;

export interface GuiTier {
  uid: bigint;
  byteSize: number;
}

export interface GuiDescriptor {
  uid: bigint;
  width: number;
  height: number;
  /** Tier data, smallest → largest. */
  tiers: GuiTier[];
}

/** Parse a 0x07CA0C90 descriptor payload (payload starts with the kind). */
export function parseGuiDescriptor(payload: Uint8Array, uid: bigint): GuiDescriptor | undefined {
  const m = indexOfBytes(payload, DESC_MARK);
  if (m < 0 || m + 28 > payload.length) return undefined;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const width = dv.getUint32(m + 8, true);
  const height = dv.getUint32(m + 12, true);
  const count = dv.getUint32(m + 20, true);
  const slots = dv.getUint32(m + 24, true);
  if (!width || !height || width > 16384 || height > 16384) return undefined;
  if (!slots || slots > MAX_SLOTS) return undefined;
  const sizesAt = m + 28;
  const uidsAt = sizesAt + 4 * slots;
  const n = Math.min(count, slots);
  if (uidsAt + 8 * n > payload.length) return undefined;
  const tiers: GuiTier[] = [];
  for (let i = 0; i < n; i++) {
    const t = dv.getBigUint64(uidsAt + 8 * i, true);
    if (t === 0n) continue;
    tiers.push({ uid: t, byteSize: dv.getUint32(sizesAt + 4 * i, true) });
  }
  return tiers.length ? { uid, width, height, tiers } : undefined;
}

/** Descriptor uid referenced by a 0x87CE3D94 image object payload. */
export function parseGuiImageObject(payload: Uint8Array): bigint | undefined {
  if (payload.length < 19) return undefined;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const v = dv.getBigUint64(11, true);
  return v === 0n ? undefined : v;
}

export interface ResolvedGuiImage {
  /** The uid that was asked for. */
  uid: bigint;
  kind: number;
  /** Image object uid (0x87CE3D94), if the chain started there. */
  objectUid?: bigint;
  descriptor?: GuiDescriptor;
  /** Texture data uids, smallest → largest (one entry for a bare texture). */
  tiers: bigint[];
  width: number;
  height: number;
  /**
   * GUI textures are stored bottom-up (verified on text textures): flip rows when decoding. True for
   * every descriptor chain, whatever its tiers' kind (round-outcome icons have `0xD7B5C478` tiers in
   * `*_textures0` and are upright only when flipped). A bare texture uid has no descriptor to say so:
   * only the GUI-only kinds (Low/Medium GUI texture maps) are flipped.
   */
  flipY: boolean;
}

/**
 * Resolve any GUI uid — image object, descriptor or bare texture data — to its texture tiers.
 * Returns undefined when the uid is unknown or not a GUI image.
 */
export function resolveGuiImage(forge: Forge, uidIn: bigint | string | number): ResolvedGuiImage | undefined {
  return resolveAt(forge, toUid(uidIn), 0);
}

function resolveAt(forge: Forge, uid: bigint, depth: number): ResolvedGuiImage | undefined {
  const r = forge.read(uid);
  if (!r) return undefined;
  if (r.kind === KIND_GUI_IMAGE) {
    // an image object references a descriptor; never another object (guards against cycles)
    const d = depth === 0 ? parseGuiImageObject(r.payload) : undefined;
    const inner = d !== undefined ? resolveAt(forge, d, depth + 1) : undefined;
    return inner?.descriptor ? { ...inner, uid, kind: r.kind, objectUid: uid } : undefined;
  }
  if (r.kind === KIND_GUI_DESCRIPTOR) {
    const descriptor = parseGuiDescriptor(r.payload, uid);
    if (!descriptor) return undefined;
    return {
      uid,
      kind: r.kind,
      descriptor,
      tiers: descriptor.tiers.map((t) => t.uid),
      width: descriptor.width,
      height: descriptor.height,
      flipY: true,
    };
  }
  if (!GUI_TIER_KINDS.has(r.kind)) return undefined;
  const tex = parseTexturePayload(r.payload);
  if (!tex) return undefined;
  const gui = r.kind === KIND_GUI_TEX_LOW || r.kind === KIND_GUI_TEX_MEDIUM;
  return { uid, kind: r.kind, tiers: [uid], width: tex.width, height: tex.height, flipY: gui };
}

/** Flip an RGBA image vertically in place. */
export function flipRowsInPlace(img: { rgba: Uint8Array; width: number; height: number }): void {
  const row = img.width * 4;
  const tmp = new Uint8Array(row);
  for (let y = 0, z = img.height - 1; y < z; y++, z--) {
    const a = img.rgba.subarray(y * row, (y + 1) * row);
    const b = img.rgba.subarray(z * row, (z + 1) * row);
    tmp.set(a);
    a.set(b);
    b.set(tmp);
  }
}

export interface DecodedImage {
  rgba: Uint8Array;
  width: number;
  height: number;
  /** Texture data uid that was decoded. */
  tierUid: bigint;
  format: TexturePayload['format'];
}

/**
 * Decode one tier of a resolved image. `pick` = 'smallest' | 'largest' (default largest), or a max
 * width: the largest tier whose width ≤ that value, else the next larger ones (downsampled via mips).
 * Tiers are read lazily in descriptor order (smallest → largest; held for all 5,194 descriptors of ui
 * + ondemand playgo checked), so a thumbnail never decompresses the big tiers. Tiers that do not read
 * or decode are skipped.
 */
export async function decodeGuiImage(
  forge: Forge,
  img: ResolvedGuiImage,
  pick: 'smallest' | 'largest' | number = 'largest',
): Promise<DecodedImage | undefined> {
  const cache = new Map<bigint, TexturePayload | null>();
  const texOf = (uid: bigint): TexturePayload | undefined => {
    if (!cache.has(uid)) {
      let tex: TexturePayload | undefined;
      try {
        const r = forge.read(uid);
        tex = r ? parseTexturePayload(r.payload) : undefined;
      } catch {
        tex = undefined;
      }
      cache.set(uid, tex && (tex.mips.length || tex.formatCode === 0) ? tex : null);
    }
    return cache.get(uid) ?? undefined;
  };
  const tiers = img.tiers;
  let order: bigint[];
  if (pick === 'smallest') order = tiers;
  else if (pick === 'largest') order = [...tiers].reverse();
  else {
    const fit: bigint[] = [];
    let over = tiers.length;
    for (let i = 0; i < tiers.length; i++) {
      const t = texOf(tiers[i]);
      if (!t) continue;
      if (t.width > pick) {
        over = i;
        break;
      }
      fit.push(tiers[i]);
    }
    order = [...fit.reverse(), ...tiers.slice(over)];
  }
  const maxWidth = typeof pick === 'number' ? pick : undefined;
  for (const uid of order) {
    const tex = texOf(uid);
    if (!tex) continue;
    const d = await decodeTextureSafe(tex, maxWidth).catch(() => undefined);
    if (!d) continue;
    if (img.flipY) flipRowsInPlace(d);
    return { ...d, tierUid: uid, format: tex.format };
  }
  return undefined;
}

/**
 * Format code 0 (not in core's FORMAT_CODES): uncompressed 8-bit, 4 bytes per pixel, one mip — seen on
 * a few GUI tiers (e.g. 80x80 357729108926). Returns undefined for anything else.
 */
export function decodeUncompressed(
  tex: TexturePayload,
): { rgba: Uint8Array; width: number; height: number } | undefined {
  const { width, height } = tex;
  if (tex.formatCode !== 0 || tex.data.length < width * height * 4) return undefined;
  const rgba = tex.data.slice(0, width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    const b = rgba[i];
    rgba[i] = rgba[i + 2];
    rgba[i + 2] = b;
  }
  return { rgba, width, height };
}

/** Max decoded pixels per decoder call: texture2ddecoder.js aborts (OOM) around 2048² and stays dead. */
export const STRIP_PIXELS = 1 << 20;

/**
 * `decodeTextureRgba` in horizontal strips of block rows (BCn blocks are independent and stored
 * row-major) so large GUI images never exceed the WASM decoder's heap. Picks the largest stored mip
 * whose width ≤ `maxWidth` (default: mip 0).
 */
export async function decodeTextureSafe(
  tex: TexturePayload,
  maxWidth?: number,
): Promise<{ rgba: Uint8Array; width: number; height: number } | undefined> {
  if (!tex.mips.length) return decodeUncompressed(tex);
  let mip = 0;
  if (maxWidth !== undefined) {
    const k = tex.mips.findIndex((m) => m.width <= maxWidth);
    mip = k >= 0 ? k : tex.mips.length - 1;
  }
  const m = tex.mips[mip];
  if (tex.format === 'rgba16f' || tex.format === 'unknown' || m.width * m.height <= STRIP_PIXELS)
    return decodeTextureRgba(tex, mip);
  const bpb = bytesPerBlock(tex.format);
  const blocksW = Math.ceil(m.width / 4);
  const rowBytes = blocksW * bpb;
  const rowsPerStrip = Math.max(1, Math.floor(STRIP_PIXELS / (blocksW * 16)));
  const rgba = new Uint8Array(m.width * m.height * 4);
  const src = tex.data.subarray(m.offset, m.offset + m.byteLength);
  for (let y0 = 0; y0 < m.height; y0 += rowsPerStrip * 4) {
    const h = Math.min(rowsPerStrip * 4, m.height - y0);
    const off = (y0 / 4) * rowBytes;
    const len = Math.ceil(h / 4) * rowBytes;
    const strip: TexturePayload = {
      ...tex,
      data: src.subarray(off, off + len),
      mips: [{ offset: 0, byteLength: len, width: m.width, height: h }],
    };
    const d = await decodeTextureRgba(strip, 0);
    if (!d) return undefined;
    rgba.set(d.rgba, y0 * m.width * 4);
  }
  return { rgba, width: m.width, height: m.height };
}
