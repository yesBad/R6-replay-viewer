/**
 * Map material shader patches (applied through `onBeforeCompile` on MeshStandardMaterial so clipping,
 * fog, shadows, instancing and tone mapping keep working).
 *
 * - BC5 normal maps carry XY only: Z is rebuilt as sqrt(1 − x² − y²). The tangent frame comes from screen
 *   derivatives of the UVs (no tangent stream needed).
 * - Simple AO approximation: cavity from the rebuilt normal-map Z plus a sky-visibility term that darkens
 *   down-facing surfaces, applied to indirect light only (direct sun stays crisp).
 * - `R6_DETAIL`: detail texture tiled over the albedo, normalised by its own 1×1 mip so it modulates
 *   around 1.0 whatever its average brightness.
 * - `R6_SPEC_GLOSS`: spec/gloss pack (channel meaning unknown; G read as gloss) → roughness 0.9…0.45.
 */
import type * as THREE from 'three';

export const R6_SHADER_VERSION = 'r6map-2';

/** Fragment helpers (inserted after `#include <common>`). */
export const R6_FRAGMENT_HEADER = /* glsl */ `
uniform float r6AoStrength;
float r6Cavity = 1.0;
vec3 r6UnpackNormalRG( vec2 rg ) {
	vec2 xy = rg * 2.0 - 1.0;
	return vec3( xy, sqrt( saturate( 1.0 - dot( xy, xy ) ) ) );
}
#ifdef R6_DETAIL
uniform sampler2D r6DetailMap;
uniform float r6DetailScale;
uniform float r6DetailStrength;
#endif
`;

/** Line in three's `normal_fragment_maps` chunk that reads the tangent-space normal map. */
export const NORMAL_MAP_ANCHOR = 'vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;';

/** Replacement: BC5 XY → XYZ, and remember the cavity term for AO. */
export const BC5_NORMAL_CHUNK = /* glsl */ `vec3 mapN = r6UnpackNormalRG( texture2D( normalMap, vNormalMapUv ).xy );
	r6Cavity = mix( 0.55, 1.0, smoothstep( 0.35, 0.95, mapN.z ) );`;

/** Line in `roughnessmap_fragment` that applies the roughness map. */
export const ROUGHNESS_ANCHOR = 'roughnessFactor *= texelRoughness.g;';

export const SPEC_GLOSS_CHUNK = /* glsl */ `#ifdef R6_SPEC_GLOSS
	roughnessFactor = mix( 0.9, 0.45, texelRoughness.g );
	#else
	roughnessFactor *= texelRoughness.g;
	#endif`;

/** Appended after `#include <map_fragment>`. */
export const DETAIL_CHUNK = /* glsl */ `
#if defined( R6_DETAIL ) && defined( USE_MAP )
	{
		vec3 r6D = texture2D( r6DetailMap, vMapUv * r6DetailScale ).rgb;
		vec3 r6Avg = max( textureLod( r6DetailMap, vec2( 0.5 ), 16.0 ).rgb, vec3( 0.04 ) );
		diffuseColor.rgb *= mix( vec3( 1.0 ), clamp( r6D / r6Avg, 0.5, 1.5 ), r6DetailStrength );
	}
#endif
`;

/** Appended after `#include <aomap_fragment>`: attenuate indirect light only. */
export const AO_CHUNK = /* glsl */ `
	{
		vec3 r6WorldN = inverseTransformDirection( normal, viewMatrix );
		float r6Sky = mix( 0.62, 1.0, smoothstep( -0.9, 0.6, r6WorldN.y ) );
		float r6Ao = mix( 1.0, r6Cavity * r6Sky, r6AoStrength );
		reflectedLight.indirectDiffuse *= r6Ao;
		reflectedLight.indirectSpecular *= r6Ao;
	}
`;

export interface PatchableShader {
  fragmentShader: string;
  uniforms: Record<string, THREE.IUniform>;
}

export interface PatchUniforms {
  aoStrength: number;
  detailMap?: THREE.Texture | null;
  detailScale?: number;
  detailStrength?: number;
}

/** Resolve `#include <name>` against three's ShaderChunk (recursively). */
export function resolveIncludes(src: string, chunks: Record<string, string>): string {
  return src.replace(/^[ \t]*#include +<([\w\d./]+)>/gm, (_m, name: string) => {
    const c = chunks[name];
    if (c === undefined) throw new Error(`unknown shader chunk ${name}`);
    return resolveIncludes(c, chunks);
  });
}

function inlineChunk(fs: string, name: string, chunks: Record<string, string>, anchor: string, repl: string) {
  return fs.replace(`#include <${name}>`, () => {
    const body = chunks[name] ?? '';
    return body.includes(anchor) ? body.replace(anchor, repl) : body;
  });
}

/**
 * Patch a MeshStandardMaterial fragment shader (before three resolves includes). Returns false when the
 * shader lacks the expected structure (left untouched).
 */
export function patchMapFragment(
  shader: PatchableShader,
  chunks: Record<string, string>,
  u: PatchUniforms,
): boolean {
  let fs = shader.fragmentShader;
  if (!fs.includes('#include <common>') || !fs.includes('#include <aomap_fragment>')) return false;
  fs = fs.replace('#include <common>', `#include <common>\n${R6_FRAGMENT_HEADER}`);
  fs = inlineChunk(fs, 'normal_fragment_maps', chunks, NORMAL_MAP_ANCHOR, BC5_NORMAL_CHUNK);
  fs = inlineChunk(fs, 'roughnessmap_fragment', chunks, ROUGHNESS_ANCHOR, SPEC_GLOSS_CHUNK);
  fs = fs.replace('#include <map_fragment>', `#include <map_fragment>\n${DETAIL_CHUNK}`);
  fs = fs.replace('#include <aomap_fragment>', `#include <aomap_fragment>\n${AO_CHUNK}`);
  shader.fragmentShader = fs;
  shader.uniforms.r6AoStrength = { value: u.aoStrength };
  if (u.detailMap) {
    shader.uniforms.r6DetailMap = { value: u.detailMap };
    shader.uniforms.r6DetailScale = { value: u.detailScale ?? 6 };
    shader.uniforms.r6DetailStrength = { value: u.detailStrength ?? 0.6 };
  }
  return true;
}
