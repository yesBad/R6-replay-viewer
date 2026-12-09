/**
 * MapMaterial → MeshStandardMaterial with the r6 shader patch (shaderChunks.ts).
 *
 * Alpha modes: opaque; mask (alphaTest = cutoff, alpha-to-coverage under MSAA, alpha-tested shadows);
 * blend (opacity = color[3], sorted, no depth write, no shadow; glass arrives as blend at 0.35).
 * Hints / optional fields (units 11, 12, 37; read defensively — producers may send anything):
 *  - `decal` → polygon offset (-1, -4), no depth write, single-sided, drawn after opaque;
 *  - `polygonOffset: [factor, units]`, `depthWrite` override the defaults;
 *  - `emissive` (texture id) / `emissiveColor` / `emissiveIntensity` / `emissiveMask`; hint `emissive` /
 *    `light` glows even without a map (albedo used as emissive map);
 *  - `spec` + `specPacking: 'r6'` → metalness (R), roughness 1 − G, reflectance (B); without packing, G read
 *    as gloss only (roughness 0.9…0.45);
 *  - `uv` (main-layer transform), `layer2` + `blend` + `height` (vertex-painted second layer), `mask` +
 *    `tints` (colour variation), `detailNormal` + `detailNormalScale`, `detail` (colour detail map).
 * Textures a material needs are listed by `materialTextureIds`; a texture the loader didn't fetch is
 * simply skipped (the feature falls back to neutral).
 */
import type { MapMaterial, MapUvTransform } from '@r6/shared';
import * as THREE from 'three';
import { GAME_EXPO_SCALE_LOG2 } from '../lightingExposure';
import { patchMapFragment, R6_SHADER_VERSION, type R6Define } from './shaderChunks';

/**
 * Unit 65: exposed emissive per unit of stored strength, K. An exposure-compensated material shows
 * K · strength · colour · map after the exposure. The game's map-mesh term (G-buffer PSMain s03401, unit 66)
 * is (M.x / exposure + M.y) × instance terms × colour, so M.x = K · strength.
 * Registered-frame fit, log2(K / (1024 / 24)) = −1.41, the mean of three emitters:
 * - the Clubhouse garage tube (unit 62's pose; mean display): −2.55;
 * - a sconce (clipped area): −0.25;
 * - the Calypso hub pool (unit 53's pose; mean display, 1 / 3 / 6 px dilation): −1.42 ± 0.3.
 * Error: ±1.2 EV, their spread; unit 66's eight emitter materials on the two registered frames spread
 * ±2 EV around it. The game's per-instance terms (instance record +128, GPU-scene record +144.w and the
 * packed colour +160.w) are runtime state, not map data (unit 66), so K stays fitted.
 * docs/research/lighting.md § Units 65 and 66.
 */
export const EMISSIVE_EXPOSED_PER_STRENGTH = (1024 / 24) * 2 ** -1.41;

/**
 * Unit 66: scene-referred emissive per unit of scene strength (MapMaterial.emissiveSceneStrength = strength
 * × weight A0−53 × scene factor A0−45), in game HDR units: the renderer multiplies it by the exposure per
 * game HDR unit, so it is the game's M.y up to this constant. Fitted on the one scene-referred emitter on a
 * registered frame, the Clubhouse garage window card (`mat524`, scene factor 0.05): unit 65's clipped-area
 * fit log2(K_scene / (1024 / 24)) = −1.32 ± 0.09 at weight 1 gives log2(C / (1024 / 24)) = −1.32 +
 * log2(1 / 0.05) = +3.00 ± 0.09. With one emitter its spread is unknown.
 * Unit 69: only the fallback now (no `emissiveSceneBaked`); the GI bake puts the window card +0.82 EV above
 * it and the 15 other nonzero scene-referred materials 1.9 … 12 EV below it (map3d.md § 9.7, unit 69).
 */
export const EMISSIVE_SCENE_PER_STRENGTH = (1024 / 24) * 2 ** 3.0;

/**
 * Unit 69: the scene-referred term of a material, relative to its exposure-compensated term K · strength
 * (the shader multiplies it by gain.x, the exposure per game HDR unit).
 * - From the GI bake when the MapScene measured it (`emissiveSceneBaked`, GI units per unit colour ×
 *   texture): × 2^GAME_EXPO_SCALE_LOG2 turns it into game HDR units, so it is drawn exactly like the baked
 *   GI it lit (× the exposure per GI unit). 0 = the bake shows no emission: no scene term.
 * - Otherwise unit 66's estimate, scene strength × C_scene (`EMISSIVE_SCENE_PER_STRENGTH`, one emitter).
 * docs/research/map3d.md § 9.7, unit 69.
 */
export function emissiveSceneRelative(x: MapMaterialExtras): number {
  const s = x.emissiveStrength;
  if (!s || !x.emissiveSceneStrength) return 0;
  const scene =
    x.emissiveSceneBaked !== undefined
      ? x.emissiveSceneBaked * 2 ** GAME_EXPO_SCALE_LOG2
      : x.emissiveSceneStrength * EMISSIVE_SCENE_PER_STRENGTH;
  return scene / (s * EMISSIVE_EXPOSED_PER_STRENGTH);
}

/** Optional fields a MapScene material may carry beyond the frozen contract (readers ignore unknowns). */
export interface MapMaterialExtras {
  emissive?: number;
  emissiveColor?: [number, number, number];
  emissiveIntensity?: number;
  /** Unit 65: strength as stored and the header weight (MapMaterial). */
  emissiveStrength?: number;
  emissiveScene?: number;
  /** Unit 66: scene-referred strength (strength × weight × A0−45; MapMaterial). */
  emissiveSceneStrength?: number;
  /** Unit 69: the scene-referred term measured in the GI bake (GI units per unit colour × texture). */
  emissiveSceneBaked?: number;
  detail?: number;
  depthWrite?: boolean;
  polygonOffset?: [number, number];
  roughness?: number;
  metalness?: number;
  // unit 37
  specPacking?: 'r6';
  uv?: MapUvTransform;
  height?: number;
  heightInAlpha?: boolean;
  layer2?: {
    albedo?: number;
    normal?: number;
    spec?: number;
    height?: number;
    heightInAlpha?: boolean;
    uv?: MapUvTransform;
  };
  blend?: { sharpness: number; bias: number; scale: number };
  tints?: [number, number, number][];
  emissiveMask?: number;
  detailNormal?: number;
  detailNormalScale?: number;
}

export type MapMaterialExt = MapMaterial & MapMaterialExtras;

export interface MaterialBuildOptions {
  texture(id: number | undefined): THREE.Texture | null;
  /** MSAA is on (enables alpha-to-coverage for cut-outs). */
  msaa: boolean;
  aoStrength?: number;
}

export interface MapMaterialInfo {
  castShadow: boolean;
  /** Render order (decals after their surfaces). */
  renderOrder: number;
  blend: boolean;
}

const hintHas = (m: MapMaterial, ...words: string[]) => {
  const h = (m.hint ?? '').toLowerCase();
  return words.some((w) => h.includes(w));
};

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function vec3(v: unknown): [number, number, number] | undefined {
  return Array.isArray(v) &&
    v.length >= 3 &&
    v.slice(0, 3).every((c) => typeof c === 'number' && Number.isFinite(c))
    ? [v[0], v[1], v[2]]
    : undefined;
}

function pair(v: unknown): [number, number] | undefined {
  return Array.isArray(v) && v.length >= 2 && num(v[0]) !== undefined && num(v[1]) !== undefined
    ? [v[0] as number, v[1] as number]
    : undefined;
}

function uvTransform(v: unknown): MapUvTransform | undefined {
  if (!isObj(v)) return undefined;
  const scale = pair(v.scale) ?? [1, 1];
  const offset = pair(v.offset) ?? [0, 0];
  if (scale[0] === 1 && scale[1] === 1 && offset[0] === 0 && offset[1] === 0) return undefined;
  return { scale, offset };
}

/** Defensive read of the optional extras (unknown producers may send anything). */
export function materialExtras(m: MapMaterial): MapMaterialExtras {
  const x = m as MapMaterial & Record<string, unknown>;
  const po = x.polygonOffset;
  const out: MapMaterialExtras = {
    emissive: num(x.emissive),
    emissiveColor: vec3(x.emissiveColor),
    emissiveIntensity: num(x.emissiveIntensity),
    detail: num(x.detail),
    depthWrite: typeof x.depthWrite === 'boolean' ? x.depthWrite : undefined,
    polygonOffset:
      Array.isArray(po) && po.length >= 2 && num(po[0]) !== undefined && num(po[1]) !== undefined
        ? [po[0] as number, po[1] as number]
        : undefined,
    roughness: num(x.roughness),
    metalness: num(x.metalness),
  };
  // unit 37 fields: only set when present, so older materials keep their exact key
  if (x.specPacking === 'r6') out.specPacking = 'r6';
  const uv = uvTransform(x.uv);
  if (uv) out.uv = uv;
  if (num(x.height) !== undefined) out.height = num(x.height);
  if (isObj(x.layer2)) {
    const l = x.layer2;
    const layer: NonNullable<MapMaterialExtras['layer2']> = {};
    for (const k of ['albedo', 'normal', 'spec', 'height'] as const)
      if (num(l[k]) !== undefined) layer[k] = num(l[k]);
    const luv = uvTransform(l.uv);
    if (luv) layer.uv = luv;
    if (l.heightInAlpha === true) layer.heightInAlpha = true;
    if (layer.albedo !== undefined || layer.normal !== undefined || layer.spec !== undefined) {
      out.layer2 = layer;
      if (x.heightInAlpha === true) out.heightInAlpha = true;
      const b: Record<string, unknown> = isObj(x.blend) ? x.blend : {};
      out.blend = { sharpness: num(b.sharpness) ?? 1, bias: num(b.bias) ?? 0, scale: num(b.scale) ?? 1 };
    }
  }
  if (Array.isArray(x.tints)) {
    const t = x.tints.slice(0, 3).map(vec3);
    if (t.length && t.every((c) => c !== undefined)) out.tints = t as [number, number, number][];
  }
  if (num(x.emissiveMask) !== undefined) out.emissiveMask = num(x.emissiveMask);
  // unit 65: only set when present, so older materials keep their exact key
  const es = num(x.emissiveStrength);
  if (es !== undefined && es >= 0) {
    out.emissiveStrength = es;
    out.emissiveScene = Math.min(1, Math.max(0, num(x.emissiveScene) ?? 0));
    // unit 66: only set when present (scene-referred materials), so the others keep their exact key
    const ss = num(x.emissiveSceneStrength);
    if (ss !== undefined && ss > 0) {
      out.emissiveSceneStrength = ss;
      // unit 69: only with a scene strength, and only when the bake measured it
      const sb = num(x.emissiveSceneBaked);
      if (sb !== undefined && sb >= 0) out.emissiveSceneBaked = sb;
    }
  }
  if (num(x.detailNormal) !== undefined) {
    out.detailNormal = num(x.detailNormal);
    out.detailNormalScale = num(x.detailNormalScale) ?? 1;
  }
  return out;
}

/** Every texture id a material may sample (the loader fetches these). */
export function materialTextureIds(m: MapMaterial): number[] {
  const x = materialExtras(m);
  const ids = [
    m.albedo,
    m.normal,
    m.spec,
    m.mask,
    x.emissive,
    x.detail,
    x.height,
    x.emissiveMask,
    x.detailNormal,
    x.layer2?.albedo,
    x.layer2?.normal,
    x.layer2?.spec,
    x.layer2?.height,
  ];
  return [...new Set(ids.filter((t): t is number => t !== undefined))];
}

/** Stable key for de-duplicating identical materials (they then share chunks and draw calls). */
export function materialKey(m: MapMaterial): string {
  const x = materialExtras(m);
  return JSON.stringify([
    m.albedo,
    m.normal,
    m.spec,
    (m.color ?? [1, 1, 1, 1]).map((c) => Math.round(c * 1000)),
    m.alphaMode,
    m.alphaMode === 'mask' ? (m.alphaCutoff ?? 0.5) : 0,
    !!m.doubleSided,
    (m.hint ?? '').toLowerCase(),
    x,
    m.mask,
  ]);
}

export function materialInfo(m: MapMaterial): MapMaterialInfo {
  const decal = hintHas(m, 'decal');
  const blend = m.alphaMode === 'blend' || decal;
  return { castShadow: !blend, renderOrder: decal ? 2 : 0, blend };
}

// ── neutral 1×1 stand-ins for layer-2 maps a material doesn't have ──
type Neutral = 'white' | 'normal' | 'height' | 'spec';
const NEUTRAL_RGBA: Record<Neutral, number[]> = {
  white: [255, 255, 255, 255],
  normal: [128, 128, 255, 255],
  height: [128, 128, 128, 255],
  spec: [0, 77, 128, 255], // metal 0, gloss 0.3, reflectance 0.5 (F0 4 %)
};
const neutralCache = new Map<Neutral, THREE.DataTexture>();
/** Shared 1×1 texture (never disposed with a material; lives for the session). */
export function neutralTexture(kind: Neutral): THREE.DataTexture {
  let t = neutralCache.get(kind);
  if (!t) {
    t = new THREE.DataTexture(new Uint8Array(NEUTRAL_RGBA[kind]), 1, 1);
    t.needsUpdate = true;
    t.name = `r6-neutral-${kind}`;
    neutralCache.set(kind, t);
  }
  return t;
}

const uvVec = (t: MapUvTransform | undefined) =>
  t ? new THREE.Vector4(t.scale[0], t.scale[1], t.offset[0], t.offset[1]) : new THREE.Vector4(1, 1, 0, 0);

/**
 * Fragment texture units a map material may use itself. WebGL2 guarantees 16 per fragment shader (and this
 * is what ANGLE / D3D11 gives); the rest is kept for what other systems add to every map material: the sky
 * environment map, the sun shadow map and the DFG lookup table every standard material samples (three
 * r18x), and the GI irradiance / probe / volume / distance textures (unit 38's lighting hook). The hole
 * variant of a breakable surface (unit 35) needs one more for its hole atlas: `trimMapSamplers`.
 */
export const MATERIAL_SAMPLER_BUDGET = 16 - 7;

/** Optional sampler features in the order they are given up (least visible first), with their defines. */
const SAMPLER_DROP_ORDER = [
  ['detail', ['R6_DETAIL']],
  ['detailNormal', ['R6_DETAIL_NORMAL']],
  ['emissiveMask', ['R6_EMISSIVE_MASK']],
  ['heightB', ['R6_HEIGHT_B_MAP']],
  ['heightA', ['R6_HEIGHT_A_MAP', 'R6_HEIGHT_B_SHARED']],
] as const;

/** What a built map material samples itself (`material.userData.r6Samplers`). */
export interface MapSamplerUse {
  units: number;
  keep: Record<(typeof SAMPLER_DROP_ORDER)[number][0], boolean>;
  sharedHeight: boolean;
}

/**
 * Fit a map material (or a clone of one: pass the clone's own `defines` object) into `maxUnits` samplers by
 * removing optional features' defines in SAMPLER_DROP_ORDER. Their uniforms stay but are no longer read.
 * Returns the features given up. A material without `userData.r6Samplers` is left as it is.
 */
export function trimMapSamplers(
  mat: THREE.Material & { defines?: Record<string, unknown> },
  maxUnits: number,
): string[] {
  const use = mat.userData.r6Samplers as MapSamplerUse | undefined;
  if (!use || use.units <= maxUnits || !mat.defines) return [];
  const keep = { ...use.keep };
  let units = use.units;
  const out: string[] = [];
  for (const [k, defs] of SAMPLER_DROP_ORDER) {
    if (units <= maxUnits) break;
    // a shared layer-B height costs no unit of its own
    if (!keep[k] || (k === 'heightB' && use.sharedHeight)) continue;
    for (const d of defs) delete mat.defines[d];
    keep[k] = false;
    units--;
    out.push(k);
  }
  mat.userData.r6Samplers = {
    units,
    keep,
    sharedHeight: use.sharedHeight && keep.heightA,
  } satisfies MapSamplerUse;
  return out;
}

/**
 * Optional texture features a material keeps within MATERIAL_SAMPLER_BUDGET. The required ones (albedo,
 * normal, spec, emissive, tint mask, the layer-2 albedo / normal / spec) always stay; over budget, the least
 * visible extras go first: colour detail, detail normal, emissive mask, then the layer height maps (the
 * blend falls back to the albedo alpha or a neutral height). Both layers on the same height map share one.
 */
export function materialSamplerPlan(m: MapMaterial, opts: Pick<MaterialBuildOptions, 'texture'>) {
  const x = materialExtras(m);
  const glass = hintHas(m, 'glass');
  const glow = hintHas(m, 'emissive', 'light') || x.emissive !== undefined || !!x.emissiveColor;
  const map = opts.texture(m.albedo);
  const normalMap = opts.texture(m.normal);
  const emap = glow ? (opts.texture(x.emissive) ?? (hintHas(m, 'emissive', 'light') ? map : null)) : null;
  const l2 = x.layer2;
  const layered = !!(l2 && map && opts.texture(l2.albedo) && x.blend);
  let units =
    Number(!!map) +
    Number(!!normalMap) +
    Number(!!opts.texture(m.spec) && !glass) +
    Number(!!emap) +
    Number(!!(x.tints?.length && map && opts.texture(m.mask))) +
    (layered ? 3 : 0);
  const want = {
    heightA: layered && !!opts.texture(x.height),
    heightB: layered && !!opts.texture(l2?.height),
    emissiveMask: !!emap && !!opts.texture(x.emissiveMask),
    detailNormal: !!normalMap && !!opts.texture(x.detailNormal),
    detail: !!map && !!opts.texture(x.detail),
  };
  // both layers blending on the same height texture read it through one sampler
  const sharedHeight = want.heightA && want.heightB && x.height === l2?.height;
  const keep = { heightA: false, heightB: false, emissiveMask: false, detailNormal: false, detail: false };
  for (const k of ['heightA', 'heightB', 'emissiveMask', 'detailNormal', 'detail'] as const) {
    if (!want[k]) continue;
    if (k === 'heightB' && sharedHeight) {
      keep.heightB = keep.heightA;
      continue;
    }
    if (units >= MATERIAL_SAMPLER_BUDGET) continue;
    keep[k] = true;
    units++;
  }
  return {
    keep,
    sharedHeight: sharedHeight && keep.heightB,
    units,
    dropped: (Object.keys(want) as (keyof typeof want)[]).filter((k) => want[k] && !keep[k]),
  };
}

export function buildMapMaterial(m: MapMaterial, opts: MaterialBuildOptions): THREE.MeshStandardMaterial {
  const x = materialExtras(m);
  const decal = hintHas(m, 'decal');
  const glass = hintHas(m, 'glass');
  const glow = hintHas(m, 'emissive', 'light') || x.emissive !== undefined || !!x.emissiveColor;
  const cutout = m.alphaMode === 'mask';
  const blend = m.alphaMode === 'blend' || decal;
  const map = opts.texture(m.albedo);
  const normalMap = opts.texture(m.normal);
  const specMap = opts.texture(m.spec);
  const samplers = materialSamplerPlan(m, opts);
  const plan = samplers.keep;
  const detailMap = map && plan.detail ? opts.texture(x.detail) : null;
  const [r, g, b, a] = m.color ?? [1, 1, 1, 1];
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace),
    map,
    normalMap,
    roughness: x.roughness ?? (glass ? 0.08 : 0.82),
    metalness: x.metalness ?? 0,
    side: decal ? THREE.FrontSide : m.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
  });
  const defines: Partial<Record<R6Define, string>> = {};
  const extra: Record<string, THREE.IUniform> = { r6UvA: { value: uvVec(x.uv) } };
  if (normalMap) mat.normalMapType = THREE.TangentSpaceNormalMap;
  if (specMap && !glass) {
    mat.roughnessMap = specMap;
    mat.roughness = 1;
    if (x.specPacking === 'r6') defines.R6_SPEC_PACK = '';
    else defines.R6_SPEC_GLOSS = '';
  }
  if (detailMap) defines.R6_DETAIL = '';
  // colour variation
  if (x.tints?.length && map) {
    defines.R6_TINT = '';
    const t = (k: number) => new THREE.Vector3(...(x.tints?.[k] ?? x.tints?.[0] ?? [1, 1, 1]));
    extra.r6Tint0 = { value: t(0) };
    extra.r6Tint1 = { value: x.tints.length > 1 ? t(1) : new THREE.Vector3(1, 1, 1) };
    extra.r6Tint2 = { value: x.tints.length > 2 ? t(2) : new THREE.Vector3(1, 1, 1) };
    const mask = opts.texture(m.mask);
    if (mask) {
      defines.R6_TINT_MASK = '';
      extra.r6TintMask = { value: mask };
    }
  }
  // vertex-painted second layer
  const l2 = x.layer2;
  const albedoB = l2 && map ? opts.texture(l2.albedo) : null;
  if (l2 && albedoB && x.blend) {
    defines.R6_LAYER2 = '';
    extra.r6UvB = { value: uvVec(l2.uv) };
    extra.r6AlbedoB = { value: albedoB };
    extra.r6NormalB = { value: opts.texture(l2.normal) ?? neutralTexture('normal') };
    extra.r6SpecB = { value: opts.texture(l2.spec) ?? specMap ?? neutralTexture('spec') };
    // a height map only when it has one (and the sampler budget allows); else no sampler at all
    const heightA = plan.heightA ? opts.texture(x.height) : null;
    const heightB = plan.heightB ? opts.texture(l2.height) : null;
    if (heightA) {
      defines.R6_HEIGHT_A_MAP = '';
      extra.r6HeightA = { value: heightA };
    }
    if (heightB && heightA && samplers.sharedHeight) defines.R6_HEIGHT_B_SHARED = '';
    else if (heightB) {
      defines.R6_HEIGHT_B_MAP = '';
      extra.r6HeightB = { value: heightB };
    }
    extra.r6Blend = { value: new THREE.Vector3(x.blend.sharpness, x.blend.bias, x.blend.scale) };
    extra.r6HeightAlpha = {
      value: new THREE.Vector2(x.heightInAlpha && !heightA ? 1 : 0, l2.heightInAlpha && !heightB ? 1 : 0),
    };
    // meshes without a colour stream read the default: alpha 1 = unpainted (layer 1 only)
    (mat as THREE.Material & { defaultAttributeValues?: Record<string, number[]> }).defaultAttributeValues = {
      color: [1, 1, 1, 1],
    };
  }
  const detailNormal = normalMap && plan.detailNormal ? opts.texture(x.detailNormal) : null;
  if (detailNormal) {
    defines.R6_DETAIL_NORMAL = '';
    extra.r6DetailNormal = { value: detailNormal };
    extra.r6DetailNormalScale = { value: x.detailNormalScale ?? 1 };
  }
  if (Object.keys(defines).length) mat.defines = { ...mat.defines, ...defines };
  if (cutout) {
    mat.alphaTest = THREE.MathUtils.clamp(m.alphaCutoff ?? 0.5, 0.01, 0.99);
    mat.alphaToCoverage = opts.msaa;
  }
  if (blend) {
    mat.transparent = true;
    mat.depthWrite = false;
    mat.opacity = THREE.MathUtils.clamp(glass && a >= 0.999 ? 0.35 : a, 0, 1);
    // one pass for both faces: three draws a transparent double-sided material back faces first, then front
    // faces, flagging `needsUpdate` around each pass, which re-derives its program twice per draw (glass:
    // ~80 program look-ups a frame on real maps). Panes are flat, no depth write, and two layers of the
    // same colour blend the same in either order.
    mat.forceSinglePass = true;
  }
  if (decal) {
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -1;
    mat.polygonOffsetUnits = -4;
  }
  if (x.polygonOffset) {
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = x.polygonOffset[0];
    mat.polygonOffsetUnits = x.polygonOffset[1];
  }
  if (x.depthWrite !== undefined) mat.depthWrite = x.depthWrite;
  if (glow) {
    const emap = opts.texture(x.emissive) ?? (hintHas(m, 'emissive', 'light') ? map : null);
    mat.emissiveMap = emap;
    const ec = x.emissiveColor ?? (emap ? [1, 1, 1] : [r, g, b]);
    mat.emissive.setRGB(ec[0], ec[1], ec[2], THREE.LinearSRGBColorSpace);
    mat.emissiveIntensity =
      x.emissiveStrength !== undefined
        ? x.emissiveStrength * EMISSIVE_EXPOSED_PER_STRENGTH
        : (x.emissiveIntensity ?? (hintHas(m, 'light') ? 2.0 : 1.0));
    // units 66 / 69: the scene-referred term relative to the compensated one (the shader adds it × the
    // exposure per game HDR unit): baked radiance, or C_scene · scene strength, over K · strength
    const scene = emissiveSceneRelative(x);
    if (scene > 0) extra.r6EmissiveScene = { value: scene };
    const emask = emap && plan.emissiveMask ? opts.texture(x.emissiveMask) : null;
    if (emask) {
      mat.defines = { ...mat.defines, R6_EMISSIVE_MASK: '' };
      extra.r6EmissiveMask = { value: emask };
    }
  }
  mat.name = `mat${m.id}${m.hint ? `:${m.hint}` : ''}`;
  mat.userData.mapMaterialId = m.id;
  // the main-layer UV transform, for the cut-out depth pre-pass (./foliagePrepass.ts)
  mat.userData.r6UvA = extra.r6UvA;
  mat.userData.r6Samplers = {
    units: samplers.units,
    keep: { ...plan },
    sharedHeight: samplers.sharedHeight,
  } satisfies MapSamplerUse;
  applyMapShaderPatch(mat, opts.aoStrength ?? 1, detailMap, extra);
  return mat;
}

/** Install the r6 shader patch. The patch text depends only on defines, so programs are shared. */
export function applyMapShaderPatch(
  mat: THREE.Material,
  aoStrength = 1,
  detailMap?: THREE.Texture | null,
  extra?: Record<string, THREE.IUniform>,
): void {
  mat.onBeforeCompile = (shader) => {
    patchMapFragment(shader, THREE.ShaderChunk as unknown as Record<string, string>, {
      aoStrength,
      detailMap,
      extra,
    });
  };
  mat.customProgramCacheKey = () => R6_SHADER_VERSION;
}

/** Neutral material for submeshes whose material id is missing. */
export function fallbackMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0x8a8f99, roughness: 0.9, metalness: 0 });
  mat.name = 'mat-fallback';
  applyMapShaderPatch(mat);
  return mat;
}
