/**
 * MapTexture → three.js texture.
 *
 * GPU path: BCn uploaded as `CompressedTexture` (s3tc / s3tc_srgb / rgtc / bptc feature-detected).
 * CPU path (extension missing, odd sizes): decode to RGBA8 `DataTexture` (bcDecode.ts).
 * rgba8 / rgba16f: `DataTexture` with the stored mips.
 *
 * V convention: every texture (BCn and rgba8 alike) is uploaded with flipY = false, so v = 0 samples the
 * first row of texture data (D3D / glTF convention, as written by unit 12). UVs are used as stored.
 */
import type { MapTexture, MapTextureMip } from '@r6/shared';
import * as THREE from 'three';
import { untracked } from '../disposeLedger';
import { tagTexture } from '../memoryStats';
import { type BcFormat, bcLevelBytes, decodeBcLevel, isBcFormat } from './bcDecode';

export interface TextureCaps {
  s3tc: boolean;
  s3tcSrgb: boolean;
  rgtc: boolean;
  bptc: boolean;
  maxAnisotropy: number;
}

interface ExtensionSource {
  getContext(): { getExtension(name: string): unknown };
  capabilities?: { getMaxAnisotropy?(): number };
}

export function detectTextureCaps(renderer: ExtensionSource): TextureCaps {
  const gl = renderer.getContext();
  const has = (n: string) => {
    try {
      return !!gl.getExtension(n);
    } catch {
      return false;
    }
  };
  return {
    s3tc: has('WEBGL_compressed_texture_s3tc'),
    s3tcSrgb: has('WEBGL_compressed_texture_s3tc_srgb'),
    rgtc: has('EXT_texture_compression_rgtc'),
    bptc: has('EXT_texture_compression_bptc'),
    maxAnisotropy: renderer.capabilities?.getMaxAnisotropy?.() ?? 1,
  };
}

const THREE_BC_FORMAT: Record<BcFormat, THREE.CompressedPixelFormat> = {
  bc1: THREE.RGBA_S3TC_DXT1_Format,
  bc3: THREE.RGBA_S3TC_DXT5_Format,
  bc4: THREE.RED_RGTC1_Format,
  bc5: THREE.RED_GREEN_RGTC2_Format,
  bc7: THREE.RGBA_BPTC_Format,
};

/** Colour formats honour `srgb`; data formats (BC4/BC5) are always linear. */
export function isColourFormat(f: MapTexture['format']): boolean {
  return f === 'bc1' || f === 'bc3' || f === 'bc7' || f === 'rgba8' || f === 'rgba16f';
}

export function gpuSupports(caps: TextureCaps, t: Pick<MapTexture, 'format' | 'srgb'>): boolean {
  switch (t.format) {
    case 'bc1':
    case 'bc3':
      return caps.s3tc && (!t.srgb || caps.s3tcSrgb);
    case 'bc4':
    case 'bc5':
      return caps.rgtc;
    case 'bc7':
      return caps.bptc;
    default:
      return true;
  }
}

function levelBytes(t: MapTexture, w: number, h: number): number {
  if (isBcFormat(t.format)) return bcLevelBytes(t.format, w, h);
  return w * h * (t.format === 'rgba16f' ? 8 : 4);
}

/**
 * Leading run of mips whose sizes form a proper chain and whose payload lengths are exact.
 * Mip 0 falls back to the texture's own size when the manifest omits mips.
 */
export function validMips(t: MapTexture, byteLength: number): MapTextureMip[] {
  const list: MapTextureMip[] = t.mips?.length
    ? t.mips
    : [{ byteOffset: 0, byteLength: levelBytes(t, t.width, t.height), width: t.width, height: t.height }];
  const out: MapTextureMip[] = [];
  let w = list[0]?.width ?? t.width;
  let h = list[0]?.height ?? t.height;
  for (const m of list) {
    if (m.width !== w || m.height !== h) break;
    const need = levelBytes(t, w, h);
    if (m.byteLength < need || m.byteOffset < 0 || m.byteOffset + need > byteLength) break;
    out.push({ ...m, byteLength: need });
    if (w === 1 && h === 1) break;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  return out;
}

export type TexturePath = 'gpu' | 'cpu-wasm' | 'cpu-ts' | 'raw';

export interface BuiltTexture {
  texture: THREE.Texture;
  path: TexturePath;
  bytes: number;
}

export interface TextureBuildOptions {
  caps: TextureCaps;
  anisotropy: number;
  /** Force the CPU path (tests / fallback verification). */
  forceCpu?: boolean;
}

function finish(tex: THREE.Texture, t: MapTexture, opts: TextureBuildOptions, mipped: boolean): void {
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = mipped ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  tex.colorSpace = t.srgb && isColourFormat(t.format) ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = Math.max(1, Math.min(opts.anisotropy, opts.caps.maxAnisotropy));
  tex.flipY = false;
  tex.name = `tex${t.id}`;
  tex.userData.mapTextureId = t.id;
  tex.userData.role = t.role;
  tagTexture(tex, 'map');
  tex.needsUpdate = true;
}

/** Build a texture from its payload; null when the format cannot be decoded at all. */
export async function buildMapTexture(
  t: MapTexture,
  payload: ArrayBuffer,
  opts: TextureBuildOptions,
): Promise<BuiltTexture | null> {
  const mips = validMips(t, payload.byteLength);
  if (!mips.length) return null;
  const w0 = mips[0].width;
  const h0 = mips[0].height;
  const bytes = mips.reduce((s, m) => s + m.byteLength, 0);

  if (t.format === 'rgba8' || t.format === 'rgba16f') {
    const half = t.format === 'rgba16f';
    const view = (m: MapTextureMip) =>
      half
        ? new Uint16Array(payload.slice(m.byteOffset, m.byteOffset + m.byteLength))
        : new Uint8Array(payload, m.byteOffset, m.byteLength);
    const tex = new THREE.DataTexture(
      view(mips[0]),
      w0,
      h0,
      THREE.RGBAFormat,
      half ? THREE.HalfFloatType : THREE.UnsignedByteType,
    );
    if (mips.length > 1) {
      tex.mipmaps = mips.map((m) => ({ data: view(m), width: m.width, height: m.height }) as never);
      tex.generateMipmaps = false;
    } else {
      tex.generateMipmaps = !half;
    }
    finish(tex, t, opts, mips.length > 1 || !half);
    return { texture: tex, path: 'raw', bytes };
  }

  if (!isBcFormat(t.format)) return null;
  const fmt = t.format;
  // WebGL requires BCn level 0 to be a multiple of 4 in both dimensions.
  const gpuOk = !opts.forceCpu && gpuSupports(opts.caps, t) && w0 % 4 === 0 && h0 % 4 === 0;
  if (gpuOk) {
    const levels = mips.map((m) => ({
      data: new Uint8Array(payload, m.byteOffset, m.byteLength),
      width: m.width,
      height: m.height,
    }));
    const tex = new THREE.CompressedTexture(levels as never, w0, h0, THREE_BC_FORMAT[fmt]);
    tex.generateMipmaps = false;
    finish(tex, t, opts, levels.length > 1);
    return { texture: tex, path: 'gpu', bytes };
  }

  // CPU fallback: decode every valid level.
  const decoded: { data: Uint8Array; width: number; height: number }[] = [];
  let via: 'wasm' | 'ts' = 'ts';
  for (const m of mips) {
    const lvl = await decodeBcLevel(
      fmt,
      new Uint8Array(payload, m.byteOffset, m.byteLength),
      m.width,
      m.height,
    );
    if (!lvl) break;
    via = lvl.via;
    decoded.push({ data: lvl.data, width: m.width, height: m.height });
  }
  if (!decoded.length) return null;
  const tex = new THREE.DataTexture(decoded[0].data, w0, h0, THREE.RGBAFormat, THREE.UnsignedByteType);
  if (decoded.length > 1) {
    tex.mipmaps = decoded as never;
    tex.generateMipmaps = false;
  } else {
    tex.generateMipmaps = true;
  }
  finish(tex, t, opts, true);
  return { texture: tex, path: via === 'wasm' ? 'cpu-wasm' : 'cpu-ts', bytes: w0 * h0 * 4 };
}

/**
 * Drop the CPU copy once the texture is on the GPU (textures are the bulk of map memory). The map
 * is reloaded on context restore, so nothing needs the payload again.
 *
 * Without its CPU copy the texture can never be uploaded again, yet a disposed one can still be
 * bound: three's shared shadow depth material keeps the last `map` it was given, so after a map
 * reload (a quality change) a device or character casting a shadow drew with the old map's texture,
 * and three re-uploaded it from the empty mip list ("reading 'width'", the shadow pass cut short).
 * Version 0 on dispose makes three bind its empty texture for it instead.
 */
export function releaseAfterUpload(tex: THREE.Texture): void {
  const prev = tex.onUpdate;
  tex.onUpdate = (t: THREE.Texture) => {
    prev?.call(tex, t);
    tex.onUpdate = null as never;
    if (tex.mipmaps?.length) tex.mipmaps = [];
    const img = tex.image as { data?: unknown } | undefined;
    if (img && 'data' in img) img.data = null;
    // the texture's own (unit 146: kept when the engine that uploaded it goes, ../disposeLedger.ts)
    untracked(() =>
      tex.addEventListener('dispose', () => {
        tex.version = 0;
      }),
    );
  };
}
