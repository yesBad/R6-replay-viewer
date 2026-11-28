/**
 * Binding material slots → glTF material inputs, through unit 11's `readMaterial` / `readTextureMap`
 * (albedo + normal, capped at the job's texture tier, embedded as PNG). Without a material
 * definition a slot gets a neutral default colour.
 */
import type { DecodedMesh, MaterialDef, TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { encodePng } from '../core/png';
import { decodeTextureRgba, type TexturePayload } from '../core/texture';
import type { MaterialInput } from './glb';

export interface CharacterDeps {
  decodeMesh: (forge: Forge, uid: bigint) => Promise<DecodedMesh | undefined>;
  readMaterial: (forge: Forge, uid: bigint) => Promise<MaterialDef | undefined>;
  readTextureMap: (forge: Forge, uid: bigint, tierCap: number) => Promise<TextureData | undefined>;
}

/** Largest PNG edge embedded in a GLB (keeps per-character GLBs in the tens of MB). */
export const MAX_TEXTURE_EDGE = 2048;

/** Neutral fallback for untextured character materials whose header colour is an ID colour. */
export const NEUTRAL_CHARACTER_COLOR: [number, number, number] = [0.3, 0.31, 0.3];

/** Largest edge of a texture that can be a flat placeholder (layered character materials bind 8×8 ones). */
const PLACEHOLDER_MAX_EDGE = 64;

/**
 * A flat placeholder: a tiny single-colour texture (8×8 mid-grey albedo / flat normal). Layered character
 * materials bind these in the albedo / normal roles; their look lives in layers that are not decoded, so
 * the placeholder is dropped (the material falls back to `characterColor`) instead of being embedded.
 */
export function isPlaceholderTexture(rgba: Uint8Array, width: number, height: number): boolean {
  if (Math.max(width, height) > PLACEHOLDER_MAX_EDGE) return false;
  for (let i = 4; i + 3 < rgba.length; i += 4)
    if (rgba[i] !== rgba[0] || rgba[i + 1] !== rgba[1] || rgba[i + 2] !== rgba[2]) return false;
  return true;
}

/**
 * glTF base-colour factor for a character material. Character shaders keep an ID-like colour in the
 * material header (magenta, pure green, blue…: customisation mask / editor colours, not appearance);
 * glTF multiplies the albedo by the factor, which tinted every glove, face and uniform. Textured
 * materials therefore get white; untextured ones keep their colour only when it is a muted, near-grey
 * flat paint (bright pastel ID colours are not), else a neutral grey. Alpha (glass / blend opacity) is kept.
 */
export function characterColor(
  c: [number, number, number, number],
  textured: boolean,
): [number, number, number, number] {
  if (textured) return [1, 1, 1, c[3]];
  const sat = Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);
  return sat < 0.25 && Math.max(c[0], c[1], c[2]) < 0.7 ? c : [...NEUTRAL_CHARACTER_COLOR, c[3]];
}

export async function textureToPng(
  td: TextureData,
  maxEdge = MAX_TEXTURE_EDGE,
): Promise<Uint8Array | undefined> {
  const mips = td.mips.map((m) => ({
    offset: m.byteOffset,
    byteLength: m.byteLength,
    width: m.width,
    height: m.height,
  }));
  let mip = mips.findIndex((m) => Math.max(m.width, m.height) <= maxEdge);
  if (mip < 0) mip = mips.length - 1;
  const m = mips[mip];
  if (!m) return undefined;
  if (td.format === 'rgba8') {
    const rgba = td.data.subarray(m.offset, m.offset + m.width * m.height * 4);
    if (rgba.length !== m.width * m.height * 4 || isPlaceholderTexture(rgba, m.width, m.height))
      return undefined;
    return encodePng(rgba, m.width, m.height);
  }
  const payload: TexturePayload = {
    format: td.format,
    formatCode: 0,
    rawWidth: td.width,
    rawHeight: td.height,
    mipShift: 0,
    width: td.width,
    height: td.height,
    texType: 0,
    data: td.data,
    mips,
  };
  const img = await decodeTextureRgba(payload, mip);
  if (!img || isPlaceholderTexture(img.rgba, img.width, img.height)) return undefined;
  return encodePng(img.rgba, img.width, img.height);
}

export class MaterialLoader {
  private materials = new Map<bigint, Promise<MaterialInput | undefined>>();
  private textures = new Map<bigint, Promise<Uint8Array | undefined>>();
  stats = { materials: 0, defined: 0, textures: 0, textureErrors: 0 };

  constructor(
    private readonly forge: Forge,
    private readonly tierCap: number,
    private readonly deps: Pick<CharacterDeps, 'readMaterial' | 'readTextureMap'>,
    private readonly log: (msg: string) => void = () => {},
  ) {}

  private texture(uid: bigint | undefined): Promise<Uint8Array | undefined> {
    if (!uid) return Promise.resolve(undefined);
    let p = this.textures.get(uid);
    if (!p) {
      p = (async () => {
        try {
          const td = await this.deps.readTextureMap(this.forge, uid, this.tierCap);
          const png = td ? await textureToPng(td) : undefined;
          if (png) this.stats.textures++;
          return png;
        } catch (e) {
          this.stats.textureErrors++;
          this.log(`texture ${uid}: ${(e as Error).message}`);
          return undefined;
        }
      })();
      this.textures.set(uid, p);
    }
    return p;
  }

  material(uid: bigint, name: string): Promise<MaterialInput | undefined> {
    let p = this.materials.get(uid);
    if (!p) {
      p = (async () => {
        this.stats.materials++;
        let def: MaterialDef | undefined;
        try {
          def = await this.deps.readMaterial(this.forge, uid);
        } catch (e) {
          this.log(`material ${uid}: ${(e as Error).message}`);
        }
        if (!def) return undefined;
        this.stats.defined++;
        const [baseColorPng, normalPng] = await Promise.all([
          this.texture(def.albedo),
          this.texture(def.normal),
        ]);
        return {
          name,
          color: characterColor(def.color, !!baseColorPng),
          alphaMode: def.alphaMode,
          alphaCutoff: def.alphaCutoff,
          doubleSided: def.doubleSided,
          baseColorPng,
          normalPng,
        };
      })();
      this.materials.set(uid, p);
    }
    return p;
  }

  /** Material inputs for a binding's slots (undefined → default material). */
  slots(uids: bigint[], prefix: string): Promise<(MaterialInput | undefined)[]> {
    return Promise.all(uids.map((u, i) => this.material(u, `${prefix}_m${i}_${u.toString(16)}`)));
  }
}
