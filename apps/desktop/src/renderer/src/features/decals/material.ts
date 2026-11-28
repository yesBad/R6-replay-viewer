/**
 * Decal materials: MeshStandardMaterial + the map shader patch (unit 37: BC5 normals, AO) + a decal patch:
 *  - per-instance (or per-vertex) atlas cell `aDecalAtlas` (u0, v0, du, dv) remaps the map / normal uvs;
 *  - per-instance opacity `aDecalAlpha` (timed decals fade);
 *  - `R6_DECAL_TINT`: definitions flagged tinted (blood, blood trail, blood pool) have greyscale textures
 *    that the game's shader colours. The colour is not in the data: `BLOOD_TINT` is a guess (dark red).
 *    BC1 blood textures have no alpha: opacity comes from luminance (`R6_DECAL_LUMA_ALPHA`; the splatter
 *    texels are ~127 grey on black, linear ≈ 0.21; thresholded around 0.09).
 * Materials without an albedo use the role-3 texture as their map (alpha = shape, rgb × base colour).
 * Definitions without any colour texture (normal-only decals: the game perturbs the surface normal only)
 * cannot be drawn in a forward renderer and are skipped.
 */
import type { DecalDefInfo, DecalMaterialInfo, MapTexture } from '@r6/shared';
import * as THREE from 'three';
import { patchMapFragment } from '../engine/map/shaderChunks';

/** Guessed blood colour (sRGB). */
export const BLOOD_TINT = '#7a0b0b';

/** Draw after the map and its own decals (map decals use renderOrder 2). */
export const DECAL_RENDER_ORDER = 3;

export const DECAL_VERTEX_HEADER = /* glsl */ `
attribute vec4 aDecalAtlas;
attribute float aDecalAlpha;
varying float vDecalAlpha;
`;

export const DECAL_UV_CHUNK = /* glsl */ `
#ifdef USE_MAP
	vMapUv = aDecalAtlas.xy + vMapUv * aDecalAtlas.zw;
#endif
#ifdef USE_NORMALMAP
	vNormalMapUv = aDecalAtlas.xy + vNormalMapUv * aDecalAtlas.zw;
#endif
	vDecalAlpha = aDecalAlpha;
`;

export const DECAL_FRAGMENT_HEADER = /* glsl */ `
varying float vDecalAlpha;
#ifdef R6_DECAL_TINT
uniform vec3 r6DecalTint;
#endif
`;

/** After `#include <map_fragment>` (`diffuseColor` already holds colour × texture). */
export const DECAL_FRAGMENT_CHUNK = /* glsl */ `
#if defined( R6_DECAL_TINT ) && defined( USE_MAP )
	{
		float r6L = dot( sampledDiffuseColor.rgb, vec3( 0.3333 ) );
	#ifdef R6_DECAL_LUMA_ALPHA
		// contour of the bilinear field: crisp organic edges instead of a ramp over whole texels
		diffuseColor.a = smoothstep( 0.05, 0.13, r6L );
		float r6Shade = 1.0;
	#else
		float r6Shade = mix( 0.75, 1.2, saturate( r6L * 2.0 ) );
	#endif
		diffuseColor.rgb = r6DecalTint * r6Shade;
	}
#endif
	diffuseColor.a *= vDecalAlpha;
`;

export type DecalShading = 'albedo' | 'mask' | 'tint' | 'tint-luma';

export interface DecalMaterialPlan {
  map: number;
  normal?: number;
  shading: DecalShading;
  color: [number, number, number];
  opacity: number;
  alphaTest: number;
  roughness: number;
}

const hasAlpha = (t: MapTexture | undefined) =>
  !!t && t.format !== 'bc1' && t.format !== 'bc4' && t.format !== 'bc5';

/** What to draw for a definition (undefined: nothing visible to draw). Pure. */
export function planDecalMaterial(
  def: Pick<DecalDefInfo, 'tinted'>,
  mat: DecalMaterialInfo | undefined,
  textures: readonly MapTexture[],
): DecalMaterialPlan | undefined {
  if (!mat) return undefined;
  const map = mat.albedo ?? mat.mask;
  if (map === undefined || !textures[map]) return undefined;
  const tex = textures[map];
  const shading: DecalShading = def.tinted
    ? hasAlpha(tex)
      ? 'tint'
      : 'tint-luma'
    : mat.albedo === undefined
      ? 'mask'
      : 'albedo';
  const plan: DecalMaterialPlan = {
    map,
    shading,
    color: [mat.color[0], mat.color[1], mat.color[2]],
    opacity: Number.isFinite(mat.color[3]) ? Math.min(1, Math.max(0, mat.color[3])) : 1,
    alphaTest:
      mat.alphaMode === 'mask' && (mat.alphaCutoff ?? 0) > 0.01 ? (mat.alphaCutoff as number) : 0.004,
    // wet blood is glossy; holes are rough (both guesses: the spec maps are not decoded)
    roughness: def.tinted ? 0.55 : 0.85,
  };
  if (mat.normal !== undefined && textures[mat.normal]) plan.normal = mat.normal;
  return plan;
}

export interface DecalMaterialOptions {
  texture(id: number): THREE.Texture | null;
  aoStrength?: number;
}

/** Build the three material for a plan (textures must be loaded). */
export function buildDecalMaterial(
  plan: DecalMaterialPlan,
  o: DecalMaterialOptions,
): THREE.MeshStandardMaterial {
  const map = o.texture(plan.map);
  const normalMap = plan.normal !== undefined ? o.texture(plan.normal) : null;
  const m = new THREE.MeshStandardMaterial({
    map,
    normalMap,
    color: new THREE.Color().setRGB(plan.color[0], plan.color[1], plan.color[2], THREE.LinearSRGBColorSpace),
    opacity: plan.opacity,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
    alphaTest: plan.alphaTest,
    roughness: plan.roughness,
    metalness: 0,
    side: THREE.FrontSide,
  });
  const tint = plan.shading === 'tint' || plan.shading === 'tint-luma';
  if (tint) {
    m.defines = { ...(m.defines ?? {}), R6_DECAL_TINT: '' };
    if (plan.shading === 'tint-luma') m.defines.R6_DECAL_LUMA_ALPHA = '';
  }
  const tintColor = new THREE.Color(BLOOD_TINT);
  const ao = o.aoStrength ?? 1;
  m.onBeforeCompile = (shader) => {
    patchMapFragment(shader, THREE.ShaderChunk, { aoStrength: ao });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${DECAL_VERTEX_HEADER}`)
      .replace('#include <uv_vertex>', `#include <uv_vertex>\n${DECAL_UV_CHUNK}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${DECAL_FRAGMENT_HEADER}`)
      .replace('#include <map_fragment>', `#include <map_fragment>\n${DECAL_FRAGMENT_CHUNK}`);
    if (tint) shader.uniforms.r6DecalTint = { value: tintColor };
  };
  m.customProgramCacheKey = () => `r6decal-1:${plan.shading}`;
  m.name = `decal:${plan.shading}`;
  return m;
}
