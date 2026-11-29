/**
 * Map lighting shader hook (unit 38): baked DDGI irradiance and a pool of local lights, injected into
 * MeshStandard/MeshPhysical programs right after three's `#include <lights_fragment_maps>`.
 *
 * GLOBAL HOOK (documented for other units): `applyLightingHook(material)` wraps the material's existing
 * `onBeforeCompile` / `customProgramCacheKey` (it composes with unit 37's map patch) and adds:
 *   - indirect diffuse ← DDGI irradiance where a probe volume covers the fragment (it replaces three's
 *     ambient / hemisphere light and the sky env map's diffuse there, blended at volume edges);
 *   - `radiance` (indirect specular input) ← DDGI irradiance along the reflection vector / π inside
 *     volumes (the sky env map, `scene.environment`, outside);
 *   - an ambient floor (`r6AmbientFloor`) for the overhead / tactical views;
 *   - local lights (`RE_Direct`) from the nearest-N pool with range windowing, spot cones and the
 *     artists' clip boxes.
 * All uniforms are shared objects (`lightingUniforms`), so one update per frame reaches every material.
 * The Engine applies the hook to every standard material passed to `renderer.compileAsync` (the map
 * system compiles each scene before showing it), so map programs are built once, already hooked.
 * Characters / gadgets can opt in by calling `applyLightingHook` on their materials.
 *
 * DDGI sampling follows RTXGI's `DDGIGetVolumeIrradiance` (trilinear × wrap shading × Chebyshev
 * visibility, irradiance gamma, ×2π). Atlas layout: docs/research/lighting.md / MapGiVolume.
 */
import * as THREE from 'three';

/** Max volumes the shader loops over (more are dropped, coarsest last). */
export const MAX_GI_VOLUMES = 32;

export interface LightingShaderConfig {
  /** 0 = no GI, 1 = irradiance only (no visibility), 2 = irradiance + Chebyshev visibility. */
  gi: 0 | 1 | 2;
  /** Size of the local light pool (0 = none). */
  lights: number;
}

let config: LightingShaderConfig = { gi: 2, lights: 16 };
const hooked = new Set<WeakRef<THREE.Material>>();

const v4s = (n: number) => Array.from({ length: n }, () => new THREE.Vector4());
const MAX_POOL = 32;

/** Shared uniform objects (values updated by the lighting rig every frame). */
export const lightingUniforms = {
  r6ViewToReplay: { value: new THREE.Matrix4() },
  r6GiIrr: { value: null as THREE.Texture | null },
  r6GiDist: { value: null as THREE.Texture | null },
  r6GiProbe: { value: null as THREE.Texture | null },
  r6GiVol: { value: null as THREE.Texture | null },
  r6GiCount: { value: 0 },
  /** irradiance atlas size (w, h), distance atlas size (w, h) in texels. */
  r6GiAtlas: { value: new THREE.Vector4(1, 1, 1, 1) },
  /** irradiance / distance probe texels (incl. border). */
  r6GiTexels: { value: new THREE.Vector2(8, 16) },
  /** GI units → scene units (exposure is applied later). */
  r6GiScale: { value: 1 },
  /** Lower bound on indirect irradiance (tactical readability), scene units. */
  r6AmbientFloor: { value: new THREE.Color(0, 0, 0) },
  /**
   * 1 while the sun-bounce relight (unit 60, lightingBounce.ts) renders the map from the sun: every hooked
   * material then writes its diffuse colour × N·L (rgb) and N·L (a) instead of shading.
   */
  r6RsmMode: { value: 0 },
  r6LightCount: { value: 0 },
  /** view-space position, range */
  r6LightPos: { value: v4s(MAX_POOL) },
  /** rgb × intensity, source radius */
  r6LightColor: { value: v4s(MAX_POOL) },
  /** view-space spot direction, cos(outer) (−2 = point light) */
  r6LightDir: { value: v4s(MAX_POOL) },
  /** clip box min (replay frame), cos(inner) */
  r6LightMin: { value: v4s(MAX_POOL) },
  /** clip box max (replay frame), unused */
  r6LightMax: { value: v4s(MAX_POOL) },
};

export function lightingShaderConfig(): LightingShaderConfig {
  return config;
}

/** Change the compile-time configuration; hooked materials recompile once. */
export function setLightingShaderConfig(c: LightingShaderConfig): void {
  const next = { gi: c.gi, lights: Math.max(0, Math.min(MAX_POOL, Math.round(c.lights))) };
  if (next.gi === config.gi && next.lights === config.lights) return;
  config = next;
  for (const ref of [...hooked]) {
    const m = ref.deref();
    if (!m) hooked.delete(ref);
    else m.needsUpdate = true;
  }
}

const cacheKey = () => `r6lit-2|${config.gi}|${config.lights}`;

/** Program cache-key derivations of hooked materials (three's getProgram; `engine.profile`). */
export const programKeyCalls = { n: 0, names: null as Map<string, number> | null };

/** GI uniforms and helpers (`r6OctEncode`, `r6ProbeUV`) for shaders that sample the probe volumes. */
export const GI_COMMON = /* glsl */ `
uniform sampler2D r6GiIrr;
uniform sampler2D r6GiProbe;
uniform highp sampler2D r6GiVol;
#if R6_GI > 1
uniform sampler2D r6GiDist;
#endif
uniform int r6GiCount;
uniform vec4 r6GiAtlas;
uniform vec2 r6GiTexels;
uniform float r6GiScale;

vec2 r6OctEncode( vec3 d ) {
	d /= ( abs( d.x ) + abs( d.y ) + abs( d.z ) );
	vec2 uv = d.xy;
	if ( d.z < 0.0 ) uv = ( 1.0 - abs( d.yx ) ) * vec2( d.x >= 0.0 ? 1.0 : -1.0, d.y >= 0.0 ? 1.0 : -1.0 );
	return uv;
}

// texel → uv of probe tile 'tile' (tile units), octahedral coords 'oct', 'texels' per tile incl. border
vec2 r6ProbeUV( ivec2 tile, vec2 oct, float texels, vec2 atlasSize ) {
	vec2 t = vec2( tile ) * texels + 0.5 * texels + oct * ( 0.5 * ( texels - 2.0 ) );
	return t / atlasSize;
}

`;

const GI_FUNCS = /* glsl */ `
// One volume: irradiance towards n (and r, the reflection vector), RTXGI-style.
void r6SampleVolume__S__( int v, vec3 pos, vec3 n, vec3 r, vec3 V, bool wantR, out vec3 irrN, out vec3 irrR, out float blend ) {
	vec4 t0 = texelFetch( __VOL__, ivec2( 0, v ), 0 ); // origin.xyz, gamma
	vec4 t1 = texelFetch( __VOL__, ivec2( 1, v ), 0 ); // replay→local row 0, spacing.x
	vec4 t2 = texelFetch( __VOL__, ivec2( 2, v ), 0 ); // row 1, spacing.y
	vec4 t3 = texelFetch( __VOL__, ivec2( 3, v ), 0 ); // row 2, spacing.z
	vec4 t4 = texelFetch( __VOL__, ivec2( 4, v ), 0 ); // counts.xyz, bias
	vec4 t5 = texelFetch( __VOL__, ivec2( 5, v ), 0 ); // tile origin.xy
	mat3 toLocal = mat3( t1.x, t2.x, t3.x, t1.y, t2.y, t3.y, t1.z, t2.z, t3.z ); // rows t1..t3
	vec3 spacing = vec3( t1.w, t2.w, t3.w );
	vec3 counts = t4.xyz;
	vec3 local = toLocal * ( pos - t0.xyz );
	vec3 g = local / spacing + 0.5 * ( counts - 1.0 );
	// blend weight: 1 inside, fading to 0 over the outer half probe of the extent
	vec3 edge = min( g + 0.5, counts - 0.5 - g );
	blend = clamp( 2.0 * min( edge.x, min( edge.y, edge.z ) ), 0.0, 1.0 );
	irrN = vec3( 0.0 );
	irrR = vec3( 0.0 );
	if ( blend <= 0.0 ) return;
	vec3 nL = toLocal * n;
	vec3 rL = toLocal * r;
	vec3 vL = toLocal * V;
	vec3 biased = local + ( nL * 0.2 + vL * 0.8 ) * t4.w;
	vec3 gb = biased / spacing + 0.5 * ( counts - 1.0 );
	ivec3 ic = ivec3( counts ) - 1;
	ivec3 base = clamp( ivec3( floor( gb ) ), ivec3( 0 ), ic );
	vec3 alpha = clamp( gb - vec3( base ), 0.0, 1.0 );
	ivec2 tile0 = ivec2( t5.xy );
	int ny = int( counts.y );
	vec2 octN = r6OctEncode( nL );
	vec2 octR = r6OctEncode( rL );
	vec3 sumN = vec3( 0.0 );
	vec3 sumR = vec3( 0.0 );
	float wsum = 0.0;
	for ( int i = 0; i < 8; i ++ ) {
		ivec3 off = ivec3( i, i >> 1, i >> 2 ) & 1;
		ivec3 pc = clamp( base + off, ivec3( 0 ), ic );
		ivec2 tile = tile0 + ivec2( pc.x, pc.z * ny + pc.y );
		vec4 pd = texelFetch( r6GiProbe, tile, 0 );
		if ( pd.w > 0.5 ) continue; // inactive probe
		vec3 probe = ( vec3( pc ) - 0.5 * ( counts - 1.0 ) + pd.xyz ) * spacing;
		vec3 toProbe = normalize( probe - local );
		vec3 bv = probe - biased;
		float bd = length( bv );
		vec3 tri = mix( 1.0 - alpha, alpha, vec3( off ) );
		float weight = ( dot( toProbe, nL ) + 1.0 ) * 0.5;
		weight = weight * weight + 0.2;
		#if R6_GI > 1
			vec2 duv = r6ProbeUV( tile, r6OctEncode( -bv / max( bd, 1e-4 ) ), r6GiTexels.y, r6GiAtlas.zw );
			vec2 fd = 2.0 * textureLod( r6GiDist, duv, 0.0 ).rg;
			float variance = abs( fd.x * fd.x - fd.y );
			float cheb = 1.0;
			if ( bd > fd.x ) {
				float vd = bd - fd.x;
				cheb = variance / ( variance + vd * vd );
				cheb = cheb * cheb * cheb;
			}
			weight *= max( 0.05, cheb );
		#endif
		weight = max( 1e-6, weight );
		if ( weight < 0.2 ) weight *= weight * weight * 25.0;
		weight *= max( 0.001, tri.x * tri.y * tri.z );
		float gh = t0.w * 0.5;
		sumN += weight * pow( textureLod( __IRR__, r6ProbeUV( tile, octN, r6GiTexels.x, r6GiAtlas.xy ), 0.0 ).rgb, vec3( gh ) );
		if ( wantR ) sumR += weight * pow( textureLod( __IRR__, r6ProbeUV( tile, octR, r6GiTexels.x, r6GiAtlas.xy ), 0.0 ).rgb, vec3( gh ) );
		wsum += weight;
	}
	if ( wsum <= 0.0 ) { blend = 0.0; return; }
	irrN = sumN / wsum;
	irrR = wantR ? sumR / wsum : irrN; // rough surfaces: the reflection lobe is about as wide as the normal's
	irrN = irrN * irrN * 6.283185307;
	irrR = irrR * irrR * 6.283185307;
}

// All volumes (finest first): at most two are sampled per fragment.
float r6SampleGI__S__( vec3 pos, vec3 n, vec3 r, vec3 V, bool wantR, out vec3 irrN, out vec3 irrR ) {
	irrN = vec3( 0.0 );
	irrR = vec3( 0.0 );
	float remaining = 1.0;
	int sampled = 0;
	for ( int v = 0; v < ${MAX_GI_VOLUMES}; v ++ ) {
		if ( v >= r6GiCount || remaining < 0.01 || sampled >= 2 ) break;
		vec3 en; vec3 er; float b;
		r6SampleVolume__S__( v, pos, n, r, V, wantR, en, er, b );
		if ( b <= 0.0 ) continue;
		sampled ++;
		irrN += remaining * b * en;
		irrR += remaining * b * er;
		remaining *= 1.0 - b;
	}
	float w = 1.0 - remaining;
	if ( w > 0.0 ) { irrN /= w; irrR /= w; }
	return w;
}
`;

/**
 * The DDGI sampler functions (`r6SampleVolume` / `r6SampleGI` + suffix `s`) over irradiance atlas `irr` and
 * volume table `vol`; the other GI uniforms are shared (`GI_COMMON`). Unit 60 compiles a second copy over the
 * sun-bounce atlas (lightingBounce.ts).
 */
export function giFunctions(irr: string, vol: string, s: string): string {
  return GI_FUNCS.replaceAll('__IRR__', irr).replaceAll('__VOL__', vol).replaceAll('__S__', s);
}

const PARS = /* glsl */ `
#ifndef R6_LIGHTING_PARS
#define R6_LIGHTING_PARS
uniform mat4 r6ViewToReplay;
uniform vec3 r6AmbientFloor;
uniform float r6RsmMode;
#if R6_GI > 0
${GI_COMMON}
${giFunctions('r6GiIrr', 'r6GiVol', '')}
#endif

#if R6_LIGHTS > 0
uniform int r6LightCount;
uniform vec4 r6LightPos[ R6_LIGHTS ];
uniform vec4 r6LightColor[ R6_LIGHTS ];
uniform vec4 r6LightDir[ R6_LIGHTS ];
uniform vec4 r6LightMin[ R6_LIGHTS ];
uniform vec4 r6LightMax[ R6_LIGHTS ];
#endif
#endif
`;

/**
 * Unit 60: the sun's view of the map for the sun-bounce relight (a reflective shadow map). The relight
 * renders from the sun's shadow camera, which looks down the sun direction, so the sun is +Z in view
 * space. Runs before the lights (and the GI fetches) of the fragment.
 */
const RSM = /* glsl */ `
#ifdef R6_LIGHTING
if ( r6RsmMode > 0.5 ) {
	float r6NdotL = clamp( normal.z, 0.0, 1.0 );
	gl_FragColor = vec4( material.diffuseColor * r6NdotL, r6NdotL );
	return;
}
#endif
`;

const BODY = /* glsl */ `
#ifdef R6_LIGHTING
{
	vec3 r6Pos = ( r6ViewToReplay * vec4( geometryPosition, 1.0 ) ).xyz;
	#if R6_GI > 0
	if ( r6GiCount > 0 ) {
		mat3 r6Rot = mat3( r6ViewToReplay );
		vec3 r6N = normalize( r6Rot * geometryNormal );
		vec3 r6V = normalize( r6Rot * geometryViewDir );
		vec3 r6R = reflect( -r6V, r6N );
		vec3 r6En; vec3 r6Er;
		#if defined( RE_IndirectSpecular )
			bool r6WantR = material.roughness < 0.6; // half the probe fetches on rough surfaces
		#else
			bool r6WantR = false;
		#endif
		float r6W = r6SampleGI( r6Pos, r6N, r6R, r6V, r6WantR, r6En, r6Er );
		#if defined( RE_IndirectDiffuse ) && defined( RE_IndirectSpecular )
			// GI replaces three's ambient / hemisphere and the sky env map's diffuse inside volumes; it
			// goes through the IBL path so diffuse and specular share one energy-conserving split
			// (RE_IndirectSpecular_Physical)
			irradiance *= 1.0 - r6W;
			iblIrradiance = iblIrradiance * ( 1.0 - r6W ) + r6En * ( r6GiScale * r6W );
		#elif defined( RE_IndirectDiffuse )
			irradiance = mix( irradiance, r6En * r6GiScale, r6W );
		#endif
		#if defined( RE_IndirectSpecular )
			// reflections: the probes' irradiance along the reflection vector / pi stands in for the
			// radiance there (the sky env map is only right in the open)
			radiance = mix( radiance, r6Er * ( r6GiScale * RECIPROCAL_PI ), r6W );
		#endif
	}
	#endif
	#if defined( RE_IndirectDiffuse )
		irradiance = max( irradiance, r6AmbientFloor );
	#endif
	#if defined( RE_IndirectSpecular )
		radiance = max( radiance, r6AmbientFloor * RECIPROCAL_PI );
	#endif
	#if R6_LIGHTS > 0
	for ( int i = 0; i < R6_LIGHTS; i ++ ) {
		if ( i >= r6LightCount ) break;
		vec4 lp = r6LightPos[ i ];
		vec3 lv = lp.xyz - geometryPosition;
		float d2 = dot( lv, lv );
		if ( d2 >= lp.w * lp.w ) continue;
		vec4 lmin = r6LightMin[ i ];
		vec4 lmax = r6LightMax[ i ];
		vec3 o = max( lmin.xyz - r6Pos, r6Pos - lmax.xyz );
		float clipW = 1.0 - smoothstep( 0.0, 0.3, max( o.x, max( o.y, o.z ) ) );
		if ( clipW <= 0.0 ) continue;
		float d = sqrt( d2 );
		vec3 L = lv / max( d, 1e-4 );
		vec4 lc = r6LightColor[ i ];
		float att = 1.0 / max( d2, max( 0.01, lc.w * lc.w ) );
		float win = clamp( 1.0 - pow4( d / lp.w ), 0.0, 1.0 );
		att *= win * win * clipW;
		vec4 ld = r6LightDir[ i ];
		if ( ld.w > -1.5 ) att *= smoothstep( ld.w, lmin.w, dot( -L, ld.xyz ) );
		if ( att <= 0.0 ) continue;
		IncidentLight r6Light;
		r6Light.color = lc.rgb * att;
		r6Light.direction = L;
		r6Light.visible = true;
		RE_Direct( r6Light, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	}
	#endif
}
#endif
`;

/** Patch a compiled-shader object (standard / physical materials only). */
export function patchLightingShader(shader: {
  fragmentShader: string;
  uniforms: Record<string, THREE.IUniform>;
}): boolean {
  const fs = shader.fragmentShader;
  if (!fs.includes('#include <lights_fragment_maps>') || !fs.includes('void main()')) return false;
  if (fs.includes('R6_LIGHTING_PARS')) return true;
  const defines = `#define R6_LIGHTING\n#define R6_GI ${config.gi}\n#define R6_LIGHTS ${config.lights}\n`;
  shader.fragmentShader = fs
    .replace('void main() {', `${defines}${PARS}\nvoid main() {`)
    .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>\n${BODY}`)
    .replace('#include <lights_fragment_begin>', `${RSM}\n#include <lights_fragment_begin>`);
  Object.assign(shader.uniforms, lightingUniforms);
  return true;
}

const isLit = (m: THREE.Material) =>
  (m as THREE.MeshStandardMaterial).isMeshStandardMaterial === true ||
  (m as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial === true;

/** The global hook: idempotent; returns false for materials it does not handle. */
export function applyLightingHook(material: THREE.Material): boolean {
  if (!isLit(material)) return false;
  if (material.userData.r6Lighting) return true;
  const prev = material.onBeforeCompile;
  const prevKey = material.customProgramCacheKey;
  material.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
    prev.call(this, shader, renderer);
    patchLightingShader(shader);
  };
  material.customProgramCacheKey = function (this: THREE.Material) {
    programKeyCalls.n++;
    const names = programKeyCalls.names;
    if (names) {
      const k = `${this.name}|${this.id}|${(Object.getPrototypeOf(this) as THREE.Material | null)?.isMaterial ? 'variant' : ''}`;
      names.set(k, (names.get(k) ?? 0) + 1);
    }
    return `${prevKey.call(this)}|${cacheKey()}`;
  };
  material.userData.r6Lighting = true;
  material.needsUpdate = true; // a material compiled before the hook gets its hooked program
  hooked.add(new WeakRef(material));
  return true;
}

/** Hook every lit material under `root` (meshes' material arrays included). Returns how many. */
export function hookTree(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (!m) return;
    for (const x of Array.isArray(m) ? m : [m]) if (applyLightingHook(x)) n++;
  });
  return n;
}

/** Number of live hooked materials (stats). */
export function hookedCount(): number {
  let n = 0;
  for (const r of [...hooked]) {
    if (r.deref()) n++;
    else hooked.delete(r);
  }
  return n;
}
