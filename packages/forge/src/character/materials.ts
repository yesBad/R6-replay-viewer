/**
 * Binding material slots → glTF PBR material inputs (units 13 + 39).
 *
 * A slot's material is first resolved to the material that carries the look (layers.ts): through the
 * part's container remap table (ID colour material → real layered material), else, for weapons, the
 * default skin's material. The real material's textures (unit 11 `readMaterial` / `readTextureMap`,
 * capped at the job tier and 2048 px) are baked into ordinary glTF inputs:
 *   - base colour: albedo (alpha kept only for mask / blend materials)
 *   - normal: BC5 XY with Z rebuilt
 *   - occlusion + metallic-roughness (one ORM image): spec map R = metal, G = gloss, B = cavity/AO →
 *     glTF R = AO, G = 1 − gloss, B = metal
 * Layered (class 16) materials: the role-7 mask selects three layers whose tints (and tiling layer
 * albedos) are baked into the base colour (layers.ts `bakeLayerTints`); their tiling detail normals are
 * not baked. Without a definition a slot gets a default colour.
 */
import { PNG } from 'pngjs';
import type { DecodedMesh, MaterialDef, TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { encodePng } from '../core/png';
import { decodeTextureRgba, type TexturePayload } from '../core/texture';
import type { MaterialInput } from './glb';
import { bakeLayerTints, bakeLegacyTint, type LayerImage, type MaterialLayers, NEUTRAL_TINT } from './layers';

export interface CharacterDeps {
  decodeMesh: (forge: Forge, uid: bigint) => Promise<DecodedMesh | undefined>;
  readMaterial: (forge: Forge, uid: bigint) => Promise<MaterialDef | undefined>;
  readTextureMap: (forge: Forge, uid: bigint, tierCap: number) => Promise<TextureData | undefined>;
  /** Layer blocks of a layered material (unit 39; default: parsed from the material payload). */
  readLayers?: (forge: Forge, uid: bigint) => Promise<MaterialLayers | undefined>;
  /** TextureMapSpec uid → TextureMap uid (layer albedos are spec refs). */
  resolveSpec?: (forge: Forge, spec: bigint) => Promise<bigint | undefined>;
}

/** Largest PNG edge embedded in a GLB (keeps per-character GLBs in the tens of MB). */
export const MAX_TEXTURE_EDGE = 2048;

/** Neutral fallback for untextured character materials whose header colour is an ID colour. */
export const NEUTRAL_CHARACTER_COLOR: [number, number, number] = [0.3, 0.31, 0.3];

/** Largest edge of a texture that can be a flat placeholder (layered character materials bind 8×8 ones). */
const PLACEHOLDER_MAX_EDGE = 64;

/**
 * A flat placeholder: a tiny single-colour texture (8×8 mid-grey albedo / flat normal). ID materials and
 * the detail layers of real materials bind these; they carry no look and are never embedded.
 */
export function isPlaceholderTexture(rgba: Uint8Array, width: number, height: number): boolean {
  if (Math.max(width, height) > PLACEHOLDER_MAX_EDGE) return false;
  for (let i = 4; i + 3 < rgba.length; i += 4)
    if (rgba[i] !== rgba[0] || rgba[i + 1] !== rgba[1] || rgba[i + 2] !== rgba[2]) return false;
  return true;
}

/**
 * glTF base-colour factor for a character material. ID materials keep an ID colour in the header
 * (magenta, pure green, blue…: editor slot colours, not appearance); glTF multiplies the albedo by the
 * factor. Textured materials therefore get white (real materials have a white header anyway); untextured
 * ones keep their colour only when it is a muted, near-grey flat paint, else a neutral grey. Alpha is kept.
 */
export function characterColor(
  c: [number, number, number, number],
  textured: boolean,
): [number, number, number, number] {
  const sat = Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);
  // real materials carry white or a near-white grey (skin 0.87); ID colours are saturated
  if (textured) return sat < 0.05 && Math.min(c[0], c[1], c[2]) > 0.5 ? c : [1, 1, 1, c[3]];
  return sat < 0.25 && Math.max(c[0], c[1], c[2]) < 0.7 ? c : [...NEUTRAL_CHARACTER_COLOR, c[3]];
}

/** How a texture is baked into the GLB. */
export type TextureBake = 'color' | 'colorAlpha' | 'normal' | 'orm';

/**
 * Largest edge per baked role: colour keeps the tier's full size; normal and ORM maps are capped
 * (GPU memory: ten 3P characters + one first-person set are on screen at once).
 */
export const BAKE_MAX_EDGE: Record<TextureBake, number> = {
  color: MAX_TEXTURE_EDGE,
  colorAlpha: MAX_TEXTURE_EDGE,
  normal: 1024,
  orm: 512,
};

/**
 * PNG without the alpha channel (smaller; opaque materials ignore it). Alpha is forced to 255 first:
 * pngjs composites RGBA input over a white background when it writes RGB, which would wash out every
 * albedo whose alpha holds a mask (class-15 uniforms keep a mask there, mean alpha ≈ 0.3).
 */
export function encodePngRgb(rgba: Uint8Array, width: number, height: number): Uint8Array {
  for (let i = 3; i < width * height * 4; i += 4) rgba[i] = 255;
  const png = new PNG({ width, height, colorType: 2, inputColorType: 6, inputHasAlpha: true });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, width * height * 4);
  return new Uint8Array(PNG.sync.write(png, { colorType: 2, inputColorType: 6, inputHasAlpha: true }));
}

/**
 * Spec map (R metal, G gloss, B cavity) → glTF ORM (R occlusion, G roughness, B metal), in place.
 * Roughness = 1 − gloss (the usual gloss→roughness conversion; the exact curve of the game shader is
 * not known).
 */
export function specToOrm(rgba: Uint8Array): Uint8Array {
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const metal = rgba[i];
    const gloss = rgba[i + 1];
    const ao = rgba[i + 2];
    rgba[i] = ao;
    rgba[i + 1] = 255 - gloss;
    rgba[i + 2] = metal;
    rgba[i + 3] = 255;
  }
  return rgba;
}

async function decodeMipRgba(
  td: TextureData,
  maxEdge: number,
): Promise<{ rgba: Uint8Array; width: number; height: number } | undefined> {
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
    if (rgba.length !== m.width * m.height * 4) return undefined;
    return { rgba: rgba.slice(), width: m.width, height: m.height };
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
  return decodeTextureRgba(payload, mip);
}

/** Decode a texture to a PNG for the GLB (undefined for flat placeholders or undecodable data). */
export async function textureToPng(
  td: TextureData,
  maxEdge = MAX_TEXTURE_EDGE,
  bake: TextureBake = 'colorAlpha',
): Promise<Uint8Array | undefined> {
  const img = await decodeMipRgba(td, maxEdge);
  if (!img || isPlaceholderTexture(img.rgba, img.width, img.height)) return undefined;
  if (bake === 'orm') return encodePngRgb(specToOrm(img.rgba), img.width, img.height);
  if (bake === 'color' || bake === 'normal') return encodePngRgb(img.rgba, img.width, img.height);
  return encodePng(img.rgba, img.width, img.height);
}

/** Per-part material context (layers.ts). */
export interface MaterialContext {
  /** ID material → real material (model-container remap table of the part). */
  remap?: ReadonlyMap<bigint, bigint>;
  /** Weapon default-skin materials: stand in for untextured ID materials. */
  skin?: readonly bigint[];
}

/** How a slot's look was found. */
export type MaterialSource = 'direct' | 'remap' | 'skin' | 'none';

export interface MaterialStats {
  /** Distinct slot materials requested. */
  materials: number;
  /** Slot materials with a definition. */
  defined: number;
  /** Embedded textures (any role). */
  textures: number;
  textureErrors: number;
  /** Slots resolved through a remap table / a default weapon skin. */
  remapped: number;
  skinned: number;
  /** Slots whose final material has a real (non-placeholder) albedo. */
  real: number;
  /** Real materials with a non-white header colour (near-grey ones are applied as the factor). */
  tinted: number;
  /**
   * Materials whose layer / legacy tints were baked, and the sum of the fractions of texels each changed
   * (÷ `layered` = mean).
   */
  layered: number;
  layeredChanged: number;
}

interface Resolved {
  def: MaterialDef;
  source: MaterialSource;
}

export class MaterialLoader {
  private defs = new Map<bigint, Promise<MaterialDef | undefined>>();
  private inputs = new Map<string, Promise<MaterialInput | undefined>>();
  private textures = new Map<string, Promise<Uint8Array | undefined>>();
  private flat = new Map<bigint, Promise<boolean>>();
  private requested = new Set<string>();
  /** Source of each resolved slot material (by `<uid>` of the slot material). */
  readonly sources = new Map<bigint, MaterialSource>();
  stats: MaterialStats = {
    materials: 0,
    defined: 0,
    textures: 0,
    textureErrors: 0,
    remapped: 0,
    skinned: 0,
    real: 0,
    tinted: 0,
    layered: 0,
    layeredChanged: 0,
  };

  constructor(
    private readonly forge: Forge,
    private readonly tierCap: number,
    private readonly deps: Pick<
      CharacterDeps,
      'readMaterial' | 'readTextureMap' | 'readLayers' | 'resolveSpec'
    >,
    private readonly log: (msg: string) => void = () => {},
  ) {}

  private def(uid: bigint): Promise<MaterialDef | undefined> {
    let p = this.defs.get(uid);
    if (!p) {
      p = this.deps.readMaterial(this.forge, uid).catch((e) => {
        this.log(`material ${uid}: ${(e as Error).message}`);
        return undefined;
      });
      this.defs.set(uid, p);
    }
    return p;
  }

  private texture(uid: bigint | undefined, bake: TextureBake): Promise<Uint8Array | undefined> {
    if (!uid) return Promise.resolve(undefined);
    const key = `${uid}:${bake}`;
    let p = this.textures.get(key);
    if (!p) {
      p = (async () => {
        try {
          const td = await this.deps.readTextureMap(this.forge, uid, this.tierCap);
          const png = td ? await textureToPng(td, BAKE_MAX_EDGE[bake], bake) : undefined;
          if (png) this.stats.textures++;
          return png;
        } catch (e) {
          this.stats.textureErrors++;
          this.log(`texture ${uid}: ${(e as Error).message}`);
          return undefined;
        }
      })();
      this.textures.set(key, p);
    }
    return p;
  }

  /** The material that carries the slot's look. */
  private async resolve(uid: bigint, ctx: MaterialContext): Promise<Resolved | undefined> {
    const own = await this.def(uid);
    const mapped = ctx.remap?.get(uid);
    if (mapped !== undefined) {
      const def = await this.def(mapped);
      if (def) return { def, source: 'remap' };
    }
    if (own?.albedo && !(await this.isFlat(own.albedo))) return { def: own, source: 'direct' };
    if (ctx.skin?.length) {
      for (const s of ctx.skin) {
        const def = await this.def(s);
        if (def?.albedo) return { def, source: 'skin' };
      }
    }
    return own ? { def: own, source: own.albedo ? 'direct' : 'none' } : undefined;
  }

  /** True when a texture is a flat placeholder (or unreadable); large maps are never placeholders. */
  private isFlat(uid: bigint): Promise<boolean> {
    let p = this.flat.get(uid);
    if (!p) {
      p = (async () => {
        try {
          const td = await this.deps.readTextureMap(this.forge, uid, this.tierCap);
          if (!td) return true;
          if (Math.max(td.width, td.height) > PLACEHOLDER_MAX_EDGE) return false;
          const img = await decodeMipRgba(td, PLACEHOLDER_MAX_EDGE);
          return !img || isPlaceholderTexture(img.rgba, img.width, img.height);
        } catch {
          return true;
        }
      })();
      this.flat.set(uid, p);
    }
    return p;
  }

  material(uid: bigint, name: string, ctx: MaterialContext = {}): Promise<MaterialInput | undefined> {
    const key = `${uid}`;
    const fresh = !this.requested.has(key);
    this.requested.add(key);
    if (fresh) this.stats.materials++;
    return (async () => {
      const r = await this.resolve(uid, ctx);
      if (fresh) {
        this.sources.set(uid, r?.source ?? 'none');
        if (r) this.stats.defined++;
        if (r?.source === 'remap') this.stats.remapped++;
        if (r?.source === 'skin') this.stats.skinned++;
      }
      if (!r) return undefined;
      const inputKey = `${r.def.uid}`;
      let p = this.inputs.get(inputKey);
      if (!p) {
        p = this.bake(r.def, name);
        this.inputs.set(inputKey, p);
      }
      const input = await p;
      if (fresh && input?.baseColorPng) this.stats.real++;
      return input;
    })();
  }

  private async decodeMap(uid: bigint | undefined, maxEdge: number) {
    if (!uid) return undefined;
    try {
      const td = await this.deps.readTextureMap(this.forge, uid, this.tierCap);
      return td ? await decodeMipRgba(td, maxEdge) : undefined;
    } catch (e) {
      this.stats.textureErrors++;
      this.log(`texture ${uid}: ${(e as Error).message}`);
      return undefined;
    }
  }

  /** Base colour with the layer tints baked in (undefined → plain albedo). */
  private async layeredAlbedo(def: MaterialDef, alpha: boolean): Promise<Uint8Array | undefined> {
    const maskMap = def.textures?.find((t) => t.role === 7)?.map;
    if (!def.albedo || !this.deps.readLayers) return undefined;
    const layers = await this.deps.readLayers(this.forge, def.uid).catch(() => undefined);
    if (layers?.legacy && !layers.layers.length) return this.legacyAlbedo(def, layers.legacy, alpha);
    if (!layers?.layers.length || (layers.masked && !maskMap)) return undefined;
    const used = layers.masked ? layers.layers : layers.layers.slice(0, 1);
    const layerAlbedo: (LayerImage | number | undefined)[] = await Promise.all(
      used.map(async (l) => {
        const map = l.albedo && (await this.deps.resolveSpec?.(this.forge, l.albedo));
        if (!map || map === def.albedo) return NEUTRAL_TINT; // reuses the base albedo: tint only
        const img = await this.decodeMap(map, 512);
        if (!img) return undefined;
        // flat placeholder → its constant value (mid grey = neutral)
        return isPlaceholderTexture(img.rgba, img.width, img.height) ? img.rgba[0] / 255 : img;
      }),
    );
    const neutral = (v: number | undefined) => v === undefined || Math.abs(v - NEUTRAL_TINT) < 0.004;
    if (
      used.every(
        (l, i) =>
          l.tint.every(neutral) &&
          typeof layerAlbedo[i] !== 'object' &&
          neutral(layerAlbedo[i] as number | undefined),
      )
    )
      return undefined;
    const [base, mask] = await Promise.all([
      this.decodeMap(def.albedo, MAX_TEXTURE_EDGE),
      layers.masked ? this.decodeMap(maskMap, MAX_TEXTURE_EDGE) : Promise.resolve(undefined),
    ]);
    if (!base || (layers.masked && !mask) || isPlaceholderTexture(base.rgba, base.width, base.height))
      return undefined;
    const changed = bakeLayerTints(base, mask, used, layerAlbedo);
    this.stats.layered++;
    this.stats.layeredChanged += changed;
    this.stats.textures++;
    return alpha
      ? encodePng(base.rgba, base.width, base.height)
      : encodePngRgb(base.rgba, base.width, base.height);
  }

  /** Legacy (class 15) albedo × lerp(A, B, albedo alpha); alpha-tested ones keep alpha as coverage. */
  private async legacyAlbedo(
    def: MaterialDef,
    tint: NonNullable<MaterialLayers['legacy']>,
    alpha: boolean,
  ): Promise<Uint8Array | undefined> {
    const one = (v: number[]) => v.every((x) => Math.abs(x - 1) < 0.004);
    if (alpha || (one(tint.a) && one(tint.b))) return undefined;
    const base = await this.decodeMap(def.albedo, MAX_TEXTURE_EDGE);
    if (!base || isPlaceholderTexture(base.rgba, base.width, base.height)) return undefined;
    const changed = bakeLegacyTint(base, tint);
    this.stats.layered++;
    this.stats.layeredChanged += changed;
    this.stats.textures++;
    return encodePngRgb(base.rgba, base.width, base.height);
  }

  private async bake(def: MaterialDef, name: string): Promise<MaterialInput> {
    // an alpha test with reference 0 discards nothing (weapon skins: albedo alpha is a metal mask)
    const alphaMode = def.alphaMode === 'mask' && !def.alphaCutoff ? 'opaque' : def.alphaMode;
    const alpha = alphaMode === 'mask' || alphaMode === 'blend';
    const [baseColorPng, normalPng, ormPng] = await Promise.all([
      this.layeredAlbedo(def, alpha).then(
        (png) => png ?? this.texture(def.albedo, alpha ? 'colorAlpha' : 'color'),
      ),
      this.texture(def.normal, 'normal'),
      this.texture(def.spec, 'orm'),
    ]);
    const c = def.color;
    if (baseColorPng && (c[0] < 0.99 || c[1] < 0.99 || c[2] < 0.99)) this.stats.tinted++;
    return {
      name: `${name}_${def.uid.toString(16)}`,
      color: characterColor(def.color, !!baseColorPng),
      alphaMode,
      alphaCutoff: alphaMode === 'mask' ? def.alphaCutoff : undefined,
      doubleSided: def.doubleSided,
      baseColorPng,
      normalPng,
      ormPng,
    };
  }

  /** Material inputs for a binding's slots (undefined → default material). */
  slots(uids: bigint[], prefix: string, ctx: MaterialContext = {}): Promise<(MaterialInput | undefined)[]> {
    return Promise.all(uids.map((u, i) => this.material(u, `${prefix}_m${i}`, ctx)));
  }
}
