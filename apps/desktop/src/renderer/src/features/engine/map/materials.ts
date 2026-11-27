/**
 * MapMaterial → MeshStandardMaterial with the r6 shader patch (BC5 normals, AO approximation, detail,
 * spec/gloss).
 *
 * Alpha modes: opaque; mask (alphaTest = cutoff, alpha-to-coverage under MSAA, alpha-tested shadows);
 * blend (opacity = color[3], sorted, no depth write, no shadow; glass arrives as blend at 0.35).
 * Hints / optional fields (units 11 + 12, read defensively — not all are in the frozen contract):
 *  - `decal` → polygon offset (-1, -4), no depth write, single-sided, drawn after opaque;
 *  - `polygonOffset: [factor, units]`, `depthWrite` override the defaults;
 *  - `emissive` (texture id) / `emissiveColor` / `emissiveIntensity`; hint `emissive` / `light` glows even
 *    without a map (albedo used as emissive map);
 *  - `detail` (texture id) tiles a detail map over the albedo;
 *  - `spec` → roughness from its G channel, else constant roughness.
 */
import type { MapMaterial } from '@r6/shared';
import * as THREE from 'three';
import { patchMapFragment, R6_SHADER_VERSION } from './shaderChunks';

/** Optional fields a MapScene material may carry beyond the frozen contract (readers ignore unknowns). */
export interface MapMaterialExtras {
  emissive?: number;
  emissiveColor?: [number, number, number];
  emissiveIntensity?: number;
  detail?: number;
  depthWrite?: boolean;
  polygonOffset?: [number, number];
  roughness?: number;
  metalness?: number;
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

/** Defensive read of the optional extras (unknown producers may send anything). */
export function materialExtras(m: MapMaterial): MapMaterialExtras {
  const x = m as MapMaterial & Record<string, unknown>;
  const vec3 = (v: unknown) =>
    Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((c) => typeof c === 'number')
      ? ([v[0], v[1], v[2]] as [number, number, number])
      : undefined;
  const po = x.polygonOffset;
  return {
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
  ]);
}

export function materialInfo(m: MapMaterial): MapMaterialInfo {
  const decal = hintHas(m, 'decal');
  const blend = m.alphaMode === 'blend' || decal;
  return { castShadow: !blend, renderOrder: decal ? 2 : 0, blend };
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
  const detailMap = map ? opts.texture(x.detail) : null;
  const [r, g, b, a] = m.color ?? [1, 1, 1, 1];
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace),
    map,
    normalMap,
    roughness: x.roughness ?? (glass ? 0.08 : 0.82),
    metalness: x.metalness ?? 0,
    side: decal ? THREE.FrontSide : m.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
  });
  if (normalMap) mat.normalMapType = THREE.TangentSpaceNormalMap;
  if (specMap && !glass) {
    mat.roughnessMap = specMap;
    mat.roughness = 1;
    mat.defines = { ...mat.defines, R6_SPEC_GLOSS: '' };
  }
  if (detailMap) mat.defines = { ...mat.defines, R6_DETAIL: '' };
  if (cutout) {
    mat.alphaTest = THREE.MathUtils.clamp(m.alphaCutoff ?? 0.5, 0.01, 0.99);
    mat.alphaToCoverage = opts.msaa;
  }
  if (blend) {
    mat.transparent = true;
    mat.depthWrite = false;
    mat.opacity = THREE.MathUtils.clamp(glass && a >= 0.999 ? 0.35 : a, 0, 1);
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
    mat.emissiveIntensity = x.emissiveIntensity ?? (hintHas(m, 'light') ? 2.0 : 1.0);
  }
  mat.name = `mat${m.id}${m.hint ? `:${m.hint}` : ''}`;
  mat.userData.mapMaterialId = m.id;
  applyMapShaderPatch(mat, opts.aoStrength ?? 1, detailMap);
  return mat;
}

/** Install the r6 fragment patch. The patch text depends only on defines, so programs are shared. */
export function applyMapShaderPatch(
  mat: THREE.Material,
  aoStrength = 1,
  detailMap?: THREE.Texture | null,
): void {
  mat.onBeforeCompile = (shader) => {
    patchMapFragment(shader, THREE.ShaderChunk as unknown as Record<string, string>, {
      aoStrength,
      detailMap,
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
