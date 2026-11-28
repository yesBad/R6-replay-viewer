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
 *     glTF R = AO, G = roughness (the engine's `saturate(0.9 − gloss / 1.15)`), B = metal
 * Materials whose shader code is in the data (shaderSource.ts, unit 48) follow it:
 *   - layered gear (0x1397A32F38): the colour mask selects three layers whose tints and camo textures are
 *     baked into the base colour and whose tiling detail normals into the normal map (layers.ts
 *     `bakeLayered`, `bakeDetailNormals`);
 *   - eye (0x557005948D): base colour, roughness and cavity from the mask atlas (eye.ts), the matcap as
 *     the emissive texture with `extras.r6.shader = 'eye'` for the renderer;
 *   - eye film (0x2B188360D9): a transparent metal film in the material colour, fresnel opacity in the
 *     renderer and the depth fade baked per vertex (eyeFilm.ts).
 * Legacy class-15 materials keep unit 39's tint bake. Without a definition a slot gets a default colour.
 */
import { PNG } from 'pngjs';
import type { DecodedMesh, MaterialDef, TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { encodePng } from '../core/png';
import { decodeTextureRgba, type TexturePayload } from '../core/texture';
import { bakeEye, glossToRoughness, maskEyeNormal } from './eye';
import type { MaterialInput } from './glb';
import {
  bakeDetailNormals,
  bakeLayered,
  bakeLegacyTint,
  type CamoSource,
  type LayerImage,
  type MaterialLayer,
  type MaterialLayers,
} from './layers';
import { type CustomShader, eyeFilmParams, eyeParams } from './shaderSource';

export interface CharacterDeps {
  decodeMesh: (forge: Forge, uid: bigint) => Promise<DecodedMesh | undefined>;
  readMaterial: (forge: Forge, uid: bigint) => Promise<MaterialDef | undefined>;
  readTextureMap: (forge: Forge, uid: bigint, tierCap: number) => Promise<TextureData | undefined>;
  /** Layer blocks of a layered material (unit 39; default: parsed from the material payload). */
  readLayers?: (forge: Forge, uid: bigint) => Promise<MaterialLayers | undefined>;
  /** TextureMapSpec uid → TextureMap uid (layer albedos are spec refs). */
  resolveSpec?: (forge: Forge, spec: bigint) => Promise<bigint | undefined>;
  /** Custom shader of a material: kind + named values (unit 48; default: shaderSource.ts). */
  readShader?: (forge: Forge, uid: bigint) => Promise<CustomShader | undefined>;
}

/** Largest PNG edge embedded in a GLB (keeps per-character GLBs in the tens of MB). */
export const MAX_TEXTURE_EDGE = 2048;

/** Neutral fallback for untextured character materials whose header colour is an ID colour. */
export const NEUTRAL_CHARACTER_COLOR: [number, number, number] = [0.3, 0.31, 0.3];

/** Eye maps: the iris (radius 0.19 of the atlas height) is ≈ 200 px across at 1024. */
const EYE_MAX_EDGE = 1024;
/** Matcap ("SecondaryEnv"): 256² with 6 mips per the shader's comment. */
const MATCAP_MAX_EDGE = 256;
/** Camo textures (tiled 4× and more on every material measured). */
const CAMO_MAX_EDGE = 512;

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

/** Gloss byte → roughness byte (the engine's curve, `GetUserRoughnessFromSpecularGlossUser`). */
const ROUGHNESS_LUT = Uint8Array.from({ length: 256 }, (_, g) => Math.round(glossToRoughness(g / 255) * 255));

/**
 * Spec map (R metal, G gloss, B cavity) → glTF ORM (R occlusion, G roughness, B metal), in place.
 * Roughness = `saturate(0.9 − gloss / 1.15)` (EKSpecularCommon.hlsl, quoted in the eye shaders' code);
 * the engine squares it for its Beckmann α as three does for GGX.
 */
export function specToOrm(rgba: Uint8Array): Uint8Array {
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const metal = rgba[i];
    const gloss = rgba[i + 1];
    const ao = rgba[i + 2];
    rgba[i] = ao;
    rgba[i + 1] = ROUGHNESS_LUT[gloss];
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
  /** Eye / eye-film materials baked from their shaders (unit 48). */
  eyes: number;
  films: number;
  /** Layered materials with baked detail normals, and the sum of their mean normal change (degrees). */
  detailNormals: number;
  detailAngle: number;
}

/** Flat tangent-space normal map (128, 128, 255). */
function flatNormalMap(width: number, height: number): LayerImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 128;
    rgba[i + 1] = 128;
    rgba[i + 2] = 255;
    rgba[i + 3] = 255;
  }
  return { rgba, width, height };
}

/** Bilinear resample of an RGBA byte image (clamped edges). */
export function resizeRgba(img: LayerImage, width: number, height: number): LayerImage {
  if (img.width === width && img.height === height) return img;
  const out = new Uint8Array(width * height * 4);
  const at = (x: number, y: number, c: number) => img.rgba[(y * img.width + x) * 4 + c];
  for (let y = 0; y < height; y++) {
    const sy = Math.min(img.height - 1, Math.max(0, ((y + 0.5) * img.height) / height - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(img.height - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(img.width - 1, Math.max(0, ((x + 0.5) * img.width) / width - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(img.width - 1, x0 + 1);
      const fx = sx - x0;
      for (let c = 0; c < 4; c++) {
        const top = at(x0, y0, c) + (at(x1, y0, c) - at(x0, y0, c)) * fx;
        const bot = at(x0, y1, c) + (at(x1, y1, c) - at(x0, y1, c)) * fx;
        out[(y * width + x) * 4 + c] = Math.round(top + (bot - top) * fy);
      }
    }
  }
  return { rgba: out, width, height };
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
    eyes: 0,
    films: 0,
    detailNormals: 0,
    detailAngle: 0,
  };

  constructor(
    private readonly forge: Forge,
    private readonly tierCap: number,
    private readonly deps: Pick<
      CharacterDeps,
      'readMaterial' | 'readTextureMap' | 'readLayers' | 'resolveSpec' | 'readShader'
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

  private texture(
    uid: bigint | undefined,
    bake: TextureBake,
    maxEdge = BAKE_MAX_EDGE[bake],
  ): Promise<Uint8Array | undefined> {
    if (!uid) return Promise.resolve(undefined);
    const key = `${uid}:${bake}:${maxEdge}`;
    let p = this.textures.get(key);
    if (!p) {
      p = (async () => {
        try {
          const td = await this.deps.readTextureMap(this.forge, uid, this.tierCap);
          const png = td ? await textureToPng(td, maxEdge, bake) : undefined;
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

  /** A layer's camo texture: decoded (≤ 512 px), a 1×1 colour for flat placeholders, the base albedo itself. */
  private async camoSource(
    def: MaterialDef,
    spec: bigint | undefined,
    base: LayerImage,
  ): Promise<CamoSource> {
    const map = spec && (await this.deps.resolveSpec?.(this.forge, spec));
    if (!map) return undefined;
    if (map === def.albedo) return { rgba: base.rgba.slice(), width: base.width, height: base.height };
    const img = await this.decodeMap(map, CAMO_MAX_EDGE);
    if (!img) return undefined;
    return isPlaceholderTexture(img.rgba, img.width, img.height)
      ? { rgba: img.rgba.slice(0, 4), width: 1, height: 1 }
      : img;
  }

  /**
   * Layered material maps (layers.ts): base colour with tints + camo, and — when a layer binds a real
   * detail normal — the normal map with the details blended in. Undefined entries → plain textures.
   */
  private async layeredMaps(
    def: MaterialDef,
    alpha: boolean,
  ): Promise<{ color?: Uint8Array; normal?: Uint8Array } | undefined> {
    if (!def.albedo || !this.deps.readLayers) return undefined;
    const layers = await this.deps.readLayers(this.forge, def.uid).catch(() => undefined);
    if (layers?.legacy && !layers.layers.length) {
      const color = await this.legacyAlbedo(def, layers.legacy, alpha);
      return color && { color };
    }
    if (!layers?.layers.length) return undefined;
    const maskMap = layers.masked ? def.textures?.find((t) => t.role === 7)?.map : undefined;
    // HasColorMask without a mask texture: every weight is 0 and the shader leaves the albedo as is
    if (layers.masked && !maskMap) return undefined;
    const [base, mask] = await Promise.all([
      this.decodeMap(def.albedo, MAX_TEXTURE_EDGE),
      maskMap ? this.decodeMap(maskMap, MAX_TEXTURE_EDGE) : Promise.resolve(undefined),
    ]);
    if (!base || (maskMap && !mask) || isPlaceholderTexture(base.rgba, base.width, base.height))
      return undefined;
    const used = layers.layers.slice(0, 3);
    const camo = await Promise.all(used.map((l) => this.camoSource(def, l.albedo, base)));
    const changed = bakeLayered(base, mask, layers.masked, used, camo);
    this.stats.layered++;
    this.stats.layeredChanged += changed;
    this.stats.textures++;
    // before the colour PNG: without a colour mask the albedo alpha selects the detail layers
    const normal = await this.detailNormals(def, used, layers.masked, mask, base);
    const color = alpha
      ? encodePng(base.rgba, base.width, base.height)
      : encodePngRgb(base.rgba, base.width, base.height);
    return { color, normal };
  }

  /**
   * Normal map with the layers' detail normals (layers.ts `bakeDetailNormals`), at the albedo's size up to
   * the normal cap. Each detail is read at the mip that matches its tiling (edge ≈ output / tiling), as
   * the GPU would filter it. Undefined when no layer binds a real (non-flat) detail map.
   */
  private async detailNormals(
    def: MaterialDef,
    used: readonly MaterialLayer[],
    hasColorMask: boolean,
    mask: LayerImage | undefined,
    albedo: LayerImage,
  ): Promise<Uint8Array | undefined> {
    const scale = Math.min(1, BAKE_MAX_EDGE.normal / Math.max(albedo.width, albedo.height));
    const w = Math.max(1, Math.round(albedo.width * scale));
    const h = Math.max(1, Math.round(albedo.height * scale));
    const details = await Promise.all(
      used.map(async (l) => {
        const map = l.normal && (await this.deps.resolveSpec?.(this.forge, l.normal));
        if (!map) return undefined;
        const tiles = Math.max(1, l.normalTile ?? 1);
        const img = await this.decodeMap(map, Math.max(4, Math.ceil(Math.max(w, h) / tiles)));
        return img && !isPlaceholderTexture(img.rgba, img.width, img.height) ? img : undefined;
      }),
    );
    if (!details.some(Boolean)) return undefined;
    let normal = await this.decodeMap(def.normal, BAKE_MAX_EDGE.normal);
    if (normal && isPlaceholderTexture(normal.rgba, normal.width, normal.height)) normal = undefined;
    const base = normal ? resizeRgba(normal, w, h) : flatNormalMap(w, h);
    const angle = bakeDetailNormals(base, mask, hasColorMask, albedo, used, details);
    this.stats.detailNormals++;
    this.stats.detailAngle += angle;
    this.stats.textures++;
    return encodePngRgb(base.rgba, w, h);
  }

  /** The matcap of an eye shader ("SecondaryEnv" TextureMapSpec) as an sRGB PNG. */
  private async matcap(spec: bigint | undefined): Promise<Uint8Array | undefined> {
    const map = spec && (await this.deps.resolveSpec?.(this.forge, spec));
    return map ? this.texture(map, 'color', MATCAP_MAX_EDGE) : undefined;
  }

  /** Eye (shader 0x557005948D): eye.ts bakes; undefined when the atlas is missing (plain path). */
  private async eyeMaterial(
    def: MaterialDef,
    name: string,
    shader: CustomShader,
  ): Promise<MaterialInput | undefined> {
    const p = eyeParams(shader.params);
    const atlas = await this.decodeMap(def.albedo, EYE_MAX_EDGE);
    if (!atlas || isPlaceholderTexture(atlas.rgba, atlas.width, atlas.height)) return undefined;
    const eye = bakeEye(atlas, p);
    const normal = await this.decodeMap(def.normal, EYE_MAX_EDGE);
    const flatNormal = !normal || isPlaceholderTexture(normal.rgba, normal.width, normal.height);
    const emissivePng = await this.matcap(p.secondaryEnv);
    this.stats.eyes++;
    this.stats.textures += flatNormal ? 2 : 3;
    const rgb = (v: number[]) => v.map((x) => x.toFixed(2)).join(',');
    this.log(
      `eye ${def.uid.toString(16)}: iris ${rgb(eye.irisMean)} sclera ${rgb(eye.scleraMean)}${emissivePng ? ' + matcap' : ''}`,
    );
    return {
      name: `${name}_${def.uid.toString(16)}`,
      color: [1, 1, 1, 1],
      alphaMode: 'opaque',
      doubleSided: def.doubleSided,
      baseColorPng: encodePngRgb(eye.albedo.rgba, eye.albedo.width, eye.albedo.height),
      normalPng:
        normal && !flatNormal
          ? encodePngRgb(maskEyeNormal(normal, p.irisUvRadius).rgba, normal.width, normal.height)
          : undefined,
      ormPng: encodePngRgb(eye.orm.rgba, eye.orm.width, eye.orm.height),
      emissivePng,
      extras: { r6: { shader: 'eye' } },
    };
  }

  /**
   * Eye film (shader 0x2B188360D9): base colour = the material colour (alpha = its opacity), metalness
   * and gloss 1 (`UM_DecodeSpecularMap(1, 1, 1, 1)`), the matcap as emissive; the renderer adds the
   * fresnel opacity, the GLB writer the baked depth fade.
   */
  private async eyeFilm(def: MaterialDef, name: string, shader: CustomShader): Promise<MaterialInput> {
    const p = eyeFilmParams(shader.params);
    this.stats.films++;
    const c = def.color;
    return {
      name: `${name}_${def.uid.toString(16)}`,
      color: [c[0], c[1], c[2], c[3]],
      alphaMode: 'blend',
      doubleSided: def.doubleSided,
      metallic: 1,
      roughness: glossToRoughness(1),
      emissivePng: await this.matcap(p.secondaryEnv),
      depthFade: p.depthScale > 0 ? p.depthScale : undefined,
      extras: { r6: { shader: 'eyeFilm', fresnelExponent: p.fresnelExponent, depthScale: p.depthScale } },
    };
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
    const shader = await this.deps.readShader?.(this.forge, def.uid).catch(() => undefined);
    if (shader?.kind === 'eye') {
      const eye = await this.eyeMaterial(def, name, shader);
      if (eye) return eye;
    }
    if (shader?.kind === 'eyeFilm') return this.eyeFilm(def, name, shader);
    // an alpha test with reference 0 discards nothing (weapon skins: albedo alpha is a metal mask)
    const alphaMode = def.alphaMode === 'mask' && !def.alphaCutoff ? 'opaque' : def.alphaMode;
    const alpha = alphaMode === 'mask' || alphaMode === 'blend';
    const layered = await this.layeredMaps(def, alpha);
    const [baseColorPng, normalPng, ormPng] = await Promise.all([
      layered?.color ?? this.texture(def.albedo, alpha ? 'colorAlpha' : 'color'),
      layered?.normal ?? this.texture(def.normal, 'normal'),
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
