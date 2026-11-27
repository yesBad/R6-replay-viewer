/**
 * UI image chain (forge-format.md §5), shared by operator extraction and hero-record scanning.
 * OWNER: unit 07.
 *
 * Measured layouts (Y11S3, all 156 corpus uids):
 *   image object 0x87CE3D94 payload: `u32 kind, u32 3, u8, u8, u8, u64 descriptorUid @11`
 *     (the descriptor is usually its sibling in the same asset, sometimes in `datapc64.forge`;
 *     uids may be < 2^32)
 *   descriptor 0x07CA0C90 payload, after marker `77 7D 69 6F` (m):
 *     m+4 u32 8 | m+8 u32 width | m+12 u32 height | m+16 u32 1 | m+20 u32 tierCount | m+24 u32 cap (5)
 *     m+28 cap × u32 tier byte size | then cap × u64 tier texture uid (a second copy follows)
 *   tiers: Low GUI (0x9468B9E2, `…guitextures0`) / Medium GUI (0x05A61FAD, `…guitextures1`) texture
 *   resources holding a CompiledTextureMapData payload (BC7 code 16, some BC3 code 5).
 */
import { indexOfBytes, toUid } from '../core/bytes';
import type { Forge } from '../core/forge';
import { parseTexturePayload, type TexturePayload } from '../core/texture';
import { indexedSize, kindExact, readExact, scanU64 } from '../extract/subfiles';

export const ROLE_IMAGE_KIND = 0x87ce3d94;
export const IMAGE_DESCRIPTOR_KIND = 0x07ca0c90;
export const DESCRIPTOR_MARKER = Uint8Array.of(0x77, 0x7d, 0x69, 0x6f);

export interface ImageDescriptor {
  /** Size of the largest tier. */
  width: number;
  height: number;
  /** Tier textures as listed (byteSize = BCn bytes of that tier). */
  tiers: { uid: bigint; byteSize: number }[];
}

/** Parse a 0x07CA0C90 image descriptor payload (see header). */
export function parseImageDescriptor(payload: Uint8Array): ImageDescriptor | undefined {
  const m = indexOfBytes(payload, DESCRIPTOR_MARKER);
  if (m < 0 || m + 28 > payload.length) return undefined;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const width = dv.getUint32(m + 8, true);
  const height = dv.getUint32(m + 12, true);
  const tierCount = dv.getUint32(m + 20, true);
  const cap = dv.getUint32(m + 24, true);
  if (!width || !height || width > 16384 || height > 16384) return undefined;
  if (tierCount < 1 || cap < tierCount || cap > 16) return undefined;
  const sizesAt = m + 28;
  const uidsAt = sizesAt + cap * 4;
  if (uidsAt + tierCount * 8 > payload.length) return undefined;
  const tiers: ImageDescriptor['tiers'] = [];
  for (let i = 0; i < tierCount; i++) {
    const uid = dv.getBigUint64(uidsAt + i * 8, true);
    if (uid === 0n) return undefined;
    tiers.push({ uid, byteSize: dv.getUint32(sizesAt + i * 4, true) });
  }
  return { width, height, tiers };
}

/** Parse the compiled texture payload of `uid` (exact read; undefined when it is not a texture). */
export function readTexture(forge: Forge, uid: bigint): TexturePayload | undefined {
  const r = readExact(forge, uid);
  return r ? parseTexturePayload(r.payload) : undefined;
}

/**
 * Descriptor uid referenced by an image object: the u64 at offset 11, else the first referenced uid
 * (any offset) that is a descriptor. Never an unreferenced sibling.
 */
export function descriptorUidOf(forge: Forge, imageUid: bigint): bigint | undefined {
  const res = readExact(forge, imageUid);
  if (!res) return undefined;
  const p = res.payload;
  if (res.kind === ROLE_IMAGE_KIND && p.length >= 19) {
    const d = new DataView(p.buffer, p.byteOffset, p.byteLength).getBigUint64(11, true);
    if (kindExact(forge, d) === IMAGE_DESCRIPTOR_KIND) return d;
  }
  return scanU64(p, (v) => forge.has(v), { exclude: imageUid })
    .slice(0, 16)
    .find((r) => kindExact(forge, r.uid) === IMAGE_DESCRIPTOR_KIND)?.uid;
}

export interface ImageChain {
  uid: bigint;
  descriptorUid?: bigint;
  /** From the descriptor (largest tier). */
  width?: number;
  height?: number;
  tierUids: bigint[];
}

/**
 * Resolve an operator image uid to its descriptor and tier texture uids. Accepts the image object
 * (roleimage / roleportrait), a descriptor uid, or a texture uid. Undefined when the uid is unknown.
 */
export function resolveImageChain(forge: Forge, uidIn: bigint | string | number): ImageChain | undefined {
  const uid = toUid(uidIn);
  const res = readExact(forge, uid);
  if (!res) return undefined;
  if (res.kind !== ROLE_IMAGE_KIND && res.kind !== IMAGE_DESCRIPTOR_KIND && parseTexturePayload(res.payload))
    return { uid, tierUids: [uid] };
  const descriptorUid = res.kind === IMAGE_DESCRIPTOR_KIND ? uid : descriptorUidOf(forge, uid);
  if (descriptorUid === undefined) return { uid, tierUids: [] };
  const desc = readExact(forge, descriptorUid);
  if (!desc) return { uid, descriptorUid, tierUids: [] };
  const parsed = parseImageDescriptor(desc.payload);
  if (parsed) {
    const tierUids = [...new Set(parsed.tiers.map((t) => t.uid))];
    return { uid, descriptorUid, width: parsed.width, height: parsed.height, tierUids };
  }
  // unknown descriptor layout: any referenced uid that holds a texture payload
  const tierUids = scanU64(desc.payload, (v) => forge.has(v), { exclude: descriptorUid })
    .map((r) => r.uid)
    .filter((u) => (indexedSize(forge, u) ?? 0) > 64 && readTexture(forge, u));
  return { uid, descriptorUid, tierUids };
}

/** Width/height an image object declares (its descriptor), without reading the textures. */
export function imageSizeOf(forge: Forge, imageUid: bigint): { w: number; h: number } | undefined {
  const d = descriptorUidOf(forge, imageUid);
  const desc = d === undefined ? undefined : readExact(forge, d);
  const parsed = desc ? parseImageDescriptor(desc.payload) : undefined;
  return parsed ? { w: parsed.width, h: parsed.height } : undefined;
}
