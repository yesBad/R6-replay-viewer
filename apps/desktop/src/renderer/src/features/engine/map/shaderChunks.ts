/**
 * Map material shader patches (applied through `onBeforeCompile` on MeshStandardMaterial so clipping,
 * fog, shadows, instancing and tone mapping keep working).
 *
 * - BC5 normal maps carry XY only: Z is rebuilt as sqrt(1 − x² − y²). The tangent frame comes from screen
 *   derivatives of the UVs (no tangent stream needed).
 * - Simple AO approximation: cavity from the rebuilt normal-map Z plus a
 *   sky-visibility term that darkens down-facing surfaces, applied to indirect light only.
 * - Main-layer UV transform (`r6UvA` = scale.xy, offset.zw) on every main-layer map (always on; identity
 *   by default).
 * - `R6_SPEC_PACK` (unit 37): Siege spec pack — R metalness, G gloss (roughness = 1 − G), B specular
 *   reflectance (F0 = 0.08 · B, so 0.5 is the usual 4 %; 0 on foliage and rock, 1 on metals and plastics).
 *   `R6_SPEC_GLOSS`: legacy reading (G → roughness 0.9…0.45).
 * - `R6_TINT` / `R6_TINT_MASK`: main-layer albedo × mix(tint 1, tint 0, mask R) (no mask: tint 0 everywhere);
 *   layer 2 × tint 2. The masks are single-channel (levels 0 / ½ / 1).
 * - `R6_LAYER2`: second texture layer painted by vertex colour alpha (paint = 1 − a), sharpened by the
 *   layer height maps; blends albedo, normal and spec. Reads the `color` attribute directly (no
 *   `vertexColors`), so meshes without colours use `material.defaultAttributeValues.color` (white).
 * - `R6_DETAIL_NORMAL`: detail normal map tiled over the main-layer UV (UDN blend).
 * - `R6_EMISSIVE_MASK`: emissive × mask R.
 * - Emissive exposure (units 65 / 66, always on): emissive × (1 + `r6EmissiveScene` · gain.x) × gain.y, with
 *   `r6EmissiveGain` shared by every map material. The 1 is the exposure-compensated term (the game's M.x);
 *   `r6EmissiveScene` is the material's scene-referred term relative to it (the game's M.y; 0 on most
 *   materials) and gain.x the exposure per game HDR unit (× `tune.emissiveScene`); gain.y is a research scale.
 * - `R6_DETAIL`: colour detail texture over the albedo, normalised by its own 1×1 mip.
 * - Spec-pack materials without a scene environment reflect the ambient light (metals aren't black).
 * The patch text depends only on the defines, so materials with the same feature set share a program.
 */
import * as THREE from 'three';

/**
 * Units 65 / 66: shared emissive gain of the map materials, set by the lighting rig every frame.
 * - x: the factor on the scene-referred term: the exposure per game HDR unit × `tune.emissiveScene` (1 by
 *   default; 0 turns the scene-referred term off).
 * - y: a research scale (`tune.emissive`).
 */
export const mapEmissiveUniforms = {
  r6EmissiveGain: { value: new THREE.Vector2(0, 1) },
};

export const R6_SHADER_VERSION = 'r6map-9';

/** The feature defines a map material may set (bounded: at most 2^8 combinations, a few dozen in practice). */
export const R6_DEFINES = [
  'R6_SPEC_GLOSS',
  'R6_SPEC_PACK',
  'R6_TINT',
  'R6_TINT_MASK',
  'R6_LAYER2',
  'R6_DETAIL',
  'R6_DETAIL_NORMAL',
  'R6_EMISSIVE_MASK',
  'R6_HEIGHT_A_MAP',
  'R6_HEIGHT_B_MAP',
  'R6_HEIGHT_B_SHARED',
] as const;
export type R6Define = (typeof R6_DEFINES)[number];

/** Vertex helpers (inserted after `#include <common>`). */
export const R6_VERTEX_HEADER = /* glsl */ `
uniform vec4 r6UvA;
varying vec2 vR6Uv;
#ifdef R6_LAYER2
uniform vec4 r6UvB;
varying vec2 vR6UvB;
varying float vR6Alpha;
#if !defined( USE_COLOR ) && !defined( USE_COLOR_ALPHA )
attribute vec4 color;
#endif
#endif
`;

/** Appended after `#include <uv_vertex>`: main-layer transform on three's map UVs, layer-2 UV, paint. */
export const R6_UV_VERTEX = /* glsl */ `
	vR6Uv = uv * r6UvA.xy + r6UvA.zw;
	#ifdef USE_MAP
	vMapUv = vMapUv * r6UvA.xy + r6UvA.zw;
	#endif
	#ifdef USE_NORMALMAP
	vNormalMapUv = vNormalMapUv * r6UvA.xy + r6UvA.zw;
	#endif
	#ifdef USE_ROUGHNESSMAP
	vRoughnessMapUv = vRoughnessMapUv * r6UvA.xy + r6UvA.zw;
	#endif
	#ifdef USE_EMISSIVEMAP
	vEmissiveMapUv = vEmissiveMapUv * r6UvA.xy + r6UvA.zw;
	#endif
	#ifdef R6_LAYER2
	vR6UvB = uv * r6UvB.xy + r6UvB.zw;
	#if defined( USE_COLOR ) && !defined( USE_COLOR_ALPHA )
	vR6Alpha = 1.0;
	#else
	vR6Alpha = color.a;
	#endif
	#endif
`;

/** Fragment helpers (inserted after `#include <common>`). */
export const R6_FRAGMENT_HEADER = /* glsl */ `
uniform float r6AoStrength;
uniform float r6EmissiveScene;
uniform vec2 r6EmissiveGain;
float r6Cavity = 1.0;
float r6Metal = 0.0;
float r6Reflect = 0.5;
float r6Paint = 0.0;
varying vec2 vR6Uv;
vec3 r6UnpackNormalRG( vec2 rg ) {
	vec2 xy = rg * 2.0 - 1.0;
	return vec3( xy, sqrt( saturate( 1.0 - dot( xy, xy ) ) ) );
}
#ifdef R6_DETAIL
uniform sampler2D r6DetailMap;
uniform float r6DetailScale;
uniform float r6DetailStrength;
#endif
#ifdef R6_TINT
uniform vec3 r6Tint0;
uniform vec3 r6Tint1;
uniform vec3 r6Tint2;
#ifdef R6_TINT_MASK
uniform sampler2D r6TintMask;
#endif
#endif
#ifdef R6_LAYER2
uniform sampler2D r6AlbedoB;
uniform sampler2D r6NormalB;
uniform sampler2D r6SpecB;
#ifdef R6_HEIGHT_A_MAP
uniform sampler2D r6HeightA;
#endif
#ifdef R6_HEIGHT_B_MAP
uniform sampler2D r6HeightB;
#endif
uniform vec3 r6Blend;
uniform vec2 r6HeightAlpha;
varying vec2 vR6UvB;
varying float vR6Alpha;
#endif
#ifdef R6_DETAIL_NORMAL
uniform sampler2D r6DetailNormal;
uniform float r6DetailNormalScale;
#endif
#ifdef R6_EMISSIVE_MASK
uniform sampler2D r6EmissiveMask;
#endif
`;

/** Line in three's `normal_fragment_maps` chunk that reads the tangent-space normal map. */
export const NORMAL_MAP_ANCHOR = 'vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;';

/** Replacement: BC5 XY → XYZ (+ layer 2, detail normal), and the normal-derived cavity term. */
export const BC5_NORMAL_CHUNK = /* glsl */ `vec3 mapN = r6UnpackNormalRG( texture2D( normalMap, vNormalMapUv ).xy );
	#ifdef R6_LAYER2
	mapN = normalize( mix( mapN, r6UnpackNormalRG( texture2D( r6NormalB, vR6UvB ).xy ), r6Paint ) );
	#endif
	#ifdef R6_DETAIL_NORMAL
	{
		vec3 r6Dn = r6UnpackNormalRG( texture2D( r6DetailNormal, vR6Uv * r6DetailNormalScale ).xy );
		mapN = normalize( vec3( mapN.xy + r6Dn.xy, mapN.z ) );
	}
	#endif
	r6Cavity = mix( 0.55, 1.0, smoothstep( 0.35, 0.95, mapN.z ) );`;

/** Line in `roughnessmap_fragment` that applies the roughness map. */
export const ROUGHNESS_ANCHOR = 'roughnessFactor *= texelRoughness.g;';

export const SPEC_GLOSS_CHUNK = /* glsl */ `#if defined( R6_SPEC_PACK )
	{
		vec3 r6S = texelRoughness.rgb;
		#ifdef R6_LAYER2
		r6S = mix( r6S, texture2D( r6SpecB, vR6UvB ).rgb, r6Paint );
		#endif
		roughnessFactor = clamp( 1.0 - r6S.g, 0.06, 1.0 );
		r6Metal = r6S.r;
		r6Reflect = r6S.b;
	}
	#elif defined( R6_SPEC_GLOSS )
	roughnessFactor = mix( 0.9, 0.45, texelRoughness.g );
	#else
	roughnessFactor *= texelRoughness.g;
	#endif`;

/** Appended after `#include <lights_physical_fragment>`: spec B = reflectance (F0 = 0.08 · B; 0.5 → 0.04). */
export const REFLECTANCE_CHUNK = /* glsl */ `
#ifdef R6_SPEC_PACK
	material.specularColor = vec3( 0.08 * r6Reflect );
	material.specularColorBlended = mix( material.specularColor, diffuseColor.rgb, metalnessFactor );
#endif
`;

/**
 * Appended after `#include <lights_fragment_maps>`: without an environment map three gives no indirect
 * specular, so metals (spec R = 1: rafters, foil, fittings) would render black. Reflect the ambient and
 * hemisphere light as a uniform environment instead (radiance = irradiance / π). Switches itself off once the
 * scene has an environment (`USE_ENVMAP`).
 */
export const AMBIENT_SPECULAR_CHUNK = /* glsl */ `
#if defined( R6_SPEC_PACK ) && !defined( USE_ENVMAP ) && defined( RE_IndirectSpecular )
	radiance += irradiance * RECIPROCAL_PI;
#endif
`;

/** Appended after `#include <metalnessmap_fragment>`. */
export const METALNESS_CHUNK = /* glsl */ `
#ifdef R6_SPEC_PACK
	metalnessFactor = r6Metal;
#endif
`;

/**
 * Appended after `#include <map_fragment>`: tints (main layer: tint 1 → tint 0 by the mask; layer 2: tint 2), then
 * layer 2. Paint weight, as the game's compiled layered pixel shaders compute it (DX12 bank, generic layered
 * family, e.g. the forward variant's `w = saturate(...)` right after the two albedo samples; unit 60):
 * w1 = saturate((bias + a + (hA − hB − 1) / 2) · (scale + 1) + a), a = vertex alpha; layer-2 weight = 1 − w1
 * i.e. ½ + (scale + 2)(a − ½) + (scale + 1)(bias + (hA − hB) / 2): half-way at a = ½ for equal heights, a
 * positive bias favours layer 1. The shader names its two inputs Blend_Bias / Blend_Scale
 * (UM_CustomParamVector0.xy); taken here as the blend triple's `bias` / `scale` (the map art rules out
 * `sharpness` as the bias). `sharpness` has no slot in the game's formula.
 * Heights come from the role-5 maps, or from the albedo alpha (`r6HeightAlpha` = 1 per layer).
 */
export const LAYER_CHUNK = /* glsl */ `
#ifdef R6_TINT
	{
		#ifdef R6_TINT_MASK
		float r6M = texture2D( r6TintMask, vR6Uv ).r;
		#else
		float r6M = 1.0;
		#endif
		diffuseColor.rgb *= mix( r6Tint1, r6Tint0, r6M );
	}
#endif
#ifdef R6_LAYER2
	{
		float r6A = saturate( vR6Alpha );
		vec4 r6B = texture2D( r6AlbedoB, vR6UvB );
		#ifdef R6_TINT
		r6B.rgb *= r6Tint2;
		#endif
		// heights: a role-5 map (one sampler when both layers use the same one), else the albedo alpha
		// (r6HeightAlpha = 1), else neutral (no sampler spent)
		#ifdef R6_HEIGHT_A_MAP
		float r6HA = texture2D( r6HeightA, vR6Uv ).r;
		#else
		float r6HA = mix( 0.502, diffuseColor.a, r6HeightAlpha.x );
		#endif
		#ifdef R6_HEIGHT_B_MAP
		float r6HB = texture2D( r6HeightB, vR6UvB ).r;
		#elif defined( R6_HEIGHT_B_SHARED ) && defined( R6_HEIGHT_A_MAP )
		float r6HB = texture2D( r6HeightA, vR6UvB ).r;
		#else
		float r6HB = mix( 0.502, r6B.a, r6HeightAlpha.y );
		#endif
		// the game's layer-1 weight (bias = r6Blend.y, scale = r6Blend.z)
		float r6W1 = saturate( ( r6Blend.y + r6A + 0.5 * ( r6HA - r6HB - 1.0 ) ) * ( r6Blend.z + 1.0 ) + r6A );
		r6Paint = 1.0 - r6W1;
		diffuseColor.rgb = mix( diffuseColor.rgb, r6B.rgb, r6Paint );
	}
#endif
`;

/** Appended after `#include <map_fragment>` (after LAYER_CHUNK). */
export const DETAIL_CHUNK = /* glsl */ `
#if defined( R6_DETAIL ) && defined( USE_MAP )
	{
		vec3 r6D = texture2D( r6DetailMap, vMapUv * r6DetailScale ).rgb;
		vec3 r6Avg = max( textureLod( r6DetailMap, vec2( 0.5 ), 16.0 ).rgb, vec3( 0.04 ) );
		diffuseColor.rgb *= mix( vec3( 1.0 ), clamp( r6D / r6Avg, 0.5, 1.5 ), r6DetailStrength );
	}
#endif
`;

/** Appended after `#include <emissivemap_fragment>`. */
export const EMISSIVE_MASK_CHUNK = /* glsl */ `
#ifdef R6_EMISSIVE_MASK
	totalEmissiveRadiance *= texture2D( r6EmissiveMask, vR6Uv ).r;
#endif
	totalEmissiveRadiance *= ( 1.0 + r6EmissiveScene * r6EmissiveGain.x ) * r6EmissiveGain.y;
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
  /** Patched too when present (UV transform, layer-2 varyings). */
  vertexShader?: string;
  uniforms: Record<string, THREE.IUniform>;
}

export interface PatchUniforms {
  aoStrength: number;
  detailMap?: THREE.Texture | null;
  detailScale?: number;
  detailStrength?: number;
  /** Extra uniforms (r6UvA, tints, layer-2 maps …), installed as given. */
  extra?: Record<string, THREE.IUniform>;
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

const after = (src: string, inc: string, add: string) =>
  src.replace(`#include <${inc}>`, `#include <${inc}>\n${add}`);

/** Patch the vertex shader (UV transform + layer-2 varyings). False when the structure is unexpected. */
export function patchMapVertex(shader: { vertexShader: string }): boolean {
  let vs = shader.vertexShader;
  if (!vs.includes('#include <common>') || !vs.includes('#include <uv_vertex>')) return false;
  vs = after(vs, 'common', R6_VERTEX_HEADER);
  vs = after(vs, 'uv_vertex', R6_UV_VERTEX);
  shader.vertexShader = vs;
  return true;
}

/**
 * Patch a MeshStandardMaterial fragment shader (before three resolves includes), and its vertex shader
 * when given. Returns false when the shader lacks the expected structure (left untouched).
 */
export function patchMapFragment(
  shader: PatchableShader,
  chunks: Record<string, string>,
  u: PatchUniforms,
): boolean {
  let fs = shader.fragmentShader;
  if (!fs.includes('#include <common>') || !fs.includes('#include <aomap_fragment>')) return false;
  if (shader.vertexShader !== undefined) {
    const v = { vertexShader: shader.vertexShader };
    if (!patchMapVertex(v)) return false;
    shader.vertexShader = v.vertexShader;
  }
  fs = after(fs, 'common', R6_FRAGMENT_HEADER);
  fs = inlineChunk(fs, 'normal_fragment_maps', chunks, NORMAL_MAP_ANCHOR, BC5_NORMAL_CHUNK);
  fs = inlineChunk(fs, 'roughnessmap_fragment', chunks, ROUGHNESS_ANCHOR, SPEC_GLOSS_CHUNK);
  fs = after(fs, 'metalnessmap_fragment', METALNESS_CHUNK);
  fs = after(fs, 'map_fragment', `${LAYER_CHUNK}\n${DETAIL_CHUNK}`);
  fs = after(fs, 'emissivemap_fragment', EMISSIVE_MASK_CHUNK);
  fs = after(fs, 'lights_physical_fragment', REFLECTANCE_CHUNK);
  fs = after(fs, 'lights_fragment_maps', AMBIENT_SPECULAR_CHUNK);
  fs = after(fs, 'aomap_fragment', AO_CHUNK);
  shader.fragmentShader = fs;
  shader.uniforms.r6AoStrength = { value: u.aoStrength };
  shader.uniforms.r6UvA ??= { value: [1, 1, 0, 0] };
  shader.uniforms.r6EmissiveScene ??= { value: 0 };
  shader.uniforms.r6EmissiveGain = mapEmissiveUniforms.r6EmissiveGain;
  if (u.detailMap) {
    shader.uniforms.r6DetailMap = { value: u.detailMap };
    shader.uniforms.r6DetailScale = { value: u.detailScale ?? 6 };
    shader.uniforms.r6DetailStrength = { value: u.detailStrength ?? 0.6 };
  }
  if (u.extra) Object.assign(shader.uniforms, u.extra);
  return true;
}
