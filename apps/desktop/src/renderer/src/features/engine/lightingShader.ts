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
 *   - local lights (`RE_Direct`) from the clustered light list (unit 65, lightingClusters.ts) with range
 *     windowing, spot cones and the artists' clip boxes;
 *   - unit 63: the effect lights (`R6_FX` fixed slots written by the fx system, replay frame), each with a
 *     visibility term from the GI probes' distance atlas (the probes next to the light that can see it vote
 *     on whether they see the fragment, Chebyshev as in RTXGI), so a flash does not light what lies behind
 *     a wall. The slot count is a compile-time constant: a flash never changes a program.
 * All uniforms are shared objects (`lightingUniforms`), so one update per frame reaches every material.
 * The Engine applies the hook to every standard material passed to `renderer.compileAsync` (the map
 * system compiles each scene before showing it), so map programs are built once, already hooked.
 * Characters / gadgets can opt in by calling `applyLightingHook` on their materials.
 *
 * DDGI sampling follows RTXGI's `DDGIGetVolumeIrradiance` (trilinear × wrap shading × Chebyshev
 * visibility, irradiance gamma, ×2π). Atlas layout: docs/research/lighting.md / MapGiVolume.
 */
import * as THREE from 'three';
import { CLUSTER_LOOP, CLUSTER_PARS, clusterUniforms, VOL_BOUNDS, VOL_FETCH } from './lightingClusters';
import { GI_GAMMA_SKIP_DEFAULT } from './lightingCostFlags';
import { guarded, uncountedKey } from './programKeyDiag';

/** Max volumes the shader loops over (more are dropped, coarsest last). */
export const MAX_GI_VOLUMES = 32;

export interface LightingShaderConfig {
  /** 0 = no GI, 1 = irradiance only (no visibility), 2 = irradiance + Chebyshev visibility. */
  gi: 0 | 1 | 2;
  /** Lights per cluster (unit 65; unit 38: the size of the local light pool), 0 = none. */
  lights: number;
}

let config: LightingShaderConfig = { gi: 2, lights: 16 };
const hooked = new Set<WeakRef<THREE.Material>>();

/** Per-cluster light cap of the shader loop (lightingClusters.ts holds up to 32 per cluster). */
const MAX_POOL = 32;

/**
 * Unit 63: effect-light slots in every hooked program (the fx system's point lights). Fixed, so the
 * program set never depends on how many effects are lit.
 */
export const FX_LIGHT_SLOTS = 4;
/** GI probes per effect light for its visibility term. */
export const FX_LIGHT_PROBES = 4;
/**
 * vec4s per effect-light slot in `r6FxLights`:
 *  0: position (replay frame), radius (m);
 *  1: colour × intensity (scene units), GI volume index of the probes + 64 × split (−1: no visibility
 *     term; split > 0: two-sided, probes [0, split) and the rest are two sides of a wall, the better wins);
 *  2 … 2 + FX_LIGHT_PROBES − 1: probe position in that volume's local frame, weight (0: unused);
 *  then FX_LIGHT_PROBES / 2 vec4s of atlas tiles (probe 2k in xy, 2k + 1 in zw).
 */
export const FX_LIGHT_STRIDE = 2 + FX_LIGHT_PROBES + FX_LIGHT_PROBES / 2;
/**
 * The distance atlas's ray reach per metre of probe spacing: RTXGI's `probeMaxRayDistance` = 1.5 · √3 ·
 * spacing (2.598 m for the 1 m volumes, docs/research/lighting.md). Texels at the reach are misses.
 */
export const GI_RAY_REACH = 1.5 * Math.sqrt(3);
/**
 * Unit 63: a distance texel at or above this share of the reach is a miss (nothing within the probe's reach
 * that way, so it blocks nothing; the 8² texels blur hits into misses, hence below 1). Tuned on Oregon R03.
 */
export const FX_MISS = 0.9;
/**
 * Unit 63: past a miss texel the light's probe cannot tell, and the fragment's own GI cage decides (the far
 * end), ramped in over this many metres past the texel's distance (no seam at the reach). Tuned on Oregon R03.
 */
export const FX_FAR_RAMP = 0.5;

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
  /**
   * Unit 70: 1 = each volume's own probe biases (its normal and view bias, as the game's GI resolve applies
   * them), 0 = unit 38's fixed 0.25 × spacing split 0.2 normal / 0.8 view.
   */
  r6GiBiasData: { value: 1 },
  /**
   * 1: before testing a volume, the fragment is checked against the volume's world box (the light texture's
   * volume bounds, lightingClusters.ts `GI_BOUNDS_BASE`): 1–2 fetches instead of the 5 rows the blend test
   * reads. The box is meant to hold every point the volume blends into (`engine.experiment({ giBounds })`).
   * Off by default: on two Chalet exterior views (spec 86 `chalet-ext1` / `-int2`) the frame came out
   * brighter with it on, sky included, reproducibly, which the box alone does not explain yet; the GPU
   * saving was within noise (±1 ms). 0: every volume's rows are read, as before.
   */
  r6GiBounds: { value: 0 },
  /**
   * Unit 119 (`engine.experiment({ giGammaSkip })`): 1 = a volume stored at irradiance gamma 2 (the sun-bounce
   * atlas, `BOUNCE_GAMMA`) skips the per-probe `pow( rgb, gamma / 2 )`, which is then `pow( rgb, 1 )`. A uniform,
   * not a define: switching it compiles nothing. Unset (0, other GI shaders): `pow` as before.
   */
  r6GiGammaSkip: { value: GI_GAMMA_SKIP_DEFAULT ? 1 : 0 },
  /**
   * Unit 70: surfaces rougher than this read the probes along the normal instead of the reflection vector
   * (unit 38: 0.6, half the fetches). The game reflects along R at every roughness; above 1 every surface does.
   */
  r6SpecRough: { value: 0.6 },
  /** Lower bound on indirect irradiance (tactical readability), scene units. */
  r6AmbientFloor: { value: new THREE.Color(0, 0, 0) },
  /**
   * 1 while the sun-bounce relight (unit 60, lightingBounce.ts) renders the map from the sun: every hooked
   * material then writes its diffuse colour × N·L (rgb) and N·L (a) instead of shading.
   */
  r6RsmMode: { value: 0 },
  /** Lights listed this frame (the records live in `r6LightTex`). */
  r6LightCount: { value: 0 },
  /** Unit 65: the light texture (records, cluster headers, index lists, GI volume table) and the grid. */
  ...clusterUniforms,
  /**
   * Unit 63: effect lights drawn this render (0 for every camera but the main one: the fx system sets it
   * per render, since the slots are in the replay frame and `r6ViewToReplay` is the main camera's).
   */
  r6FxCount: { value: 0 },
  /** Unit 63: effect-light slots, `FX_LIGHT_STRIDE` vec4s each (a flat array: three uploads it as is). */
  r6FxLights: { value: new Float32Array(FX_LIGHT_SLOTS * FX_LIGHT_STRIDE * 4) },
  /** Unit 63: offset (m) of the visibility test point towards the light and along the normal. */
  r6FxBias: { value: 0.1 },
  /**
   * Look switch `diffuseEnergy` (lightingLook.ts): 1 = three's diffuse energy loss (direct 1 − F, indirect
   * 1 − single − multi scattering), 0 = none (the game's world resolve: diffuse colour albedo · (1 − metal)).
   */
  r6DiffuseLoss: { value: 1 },
  /**
   * Unit 132, look switch `gameSpecular`: 1 = direct specular (sun, lamps, effect lights) as the game's normalised
   * Blinn-Phong without Fresnel or visibility (post/grade.ts `gameSpecular`), 0 = three's GGX · Smith · Schlick.
   */
  r6GameSpec: { value: 0 },
};

/** Unit 132: the line of three's `RE_Direct_Physical` that forms the direct specular BRDF. */
export const DIRECT_SPECULAR =
  'vec3 specularBRDF = BRDF_GGX( directLight.direction, geometryViewDir, geometryNormal, material );';

/** Unit 132: the game's direct specular lobe (`gameSpecular` in post/grade.ts), in three's units (/ π). */
const GAME_SPECULAR = /* glsl */ `
uniform float r6GameSpec;
vec3 r6BlinnPhong( const in vec3 lightDir, const in vec3 viewDir, const in vec3 normal, const in PhysicalMaterial material ) {
	float a = max( material.roughness, 0.045 );
	float a2 = a * a;
	float n = max( 2.0 / ( a2 * a2 ) - 2.0, 0.0 );
	// no NaN where the light is straight behind the view (L + V = 0), and pow( x, n ) with x > 0 (pow( 0, 0 ) is
	// undefined in GLSL: a fully rough surface turned away from the half vector would bloom white)
	vec3 h = lightDir + viewDir;
	float hh = dot( h, h );
	float dotNH = hh > 1e-12 ? saturate( dot( normal, h ) * inversesqrt( hh ) ) : 0.0;
	return material.specularColorBlended * ( ( n + 2.0 ) / ( 8.0 * PI ) * pow( max( dotNH, 1e-6 ), n ) );
}
`;

/** The two lines of three's `lights_physical_pars_fragment` that carry the diffuse energy loss. */
export const DIFFUSE_LOSS_DIRECT = 'reflectedLight.directDiffuse += irradiance * diffuseBRDF * ( 1.0 - F );';
export const DIFFUSE_LOSS_INDIRECT =
  'vec3 diffuse = material.diffuseContribution * ( 1.0 - totalScatteringDielectric );';

/**
 * Look switch `diffuseEnergy`: three's physical lighting functions with the diffuse energy loss behind
 * `r6DiffuseLoss` (1 = three's terms, 0 = none). Built from three's own chunk; null when a three update
 * changed either line (the materials then keep three's chunk, and the unit test fails).
 */
export function physicalParsChunk(): string | null {
  const c = THREE.ShaderChunk.lights_physical_pars_fragment;
  if (!c.includes(DIFFUSE_LOSS_DIRECT) || !c.includes(DIFFUSE_LOSS_INDIRECT)) return null;
  const direct =
    'reflectedLight.directDiffuse += irradiance * diffuseBRDF * mix( vec3( 1.0 ), 1.0 - F, r6DiffuseLoss );';
  const indirect =
    'vec3 diffuse = material.diffuseContribution * mix( vec3( 1.0 ), 1.0 - totalScatteringDielectric, r6DiffuseLoss );';
  const out = `uniform float r6DiffuseLoss;\n${c.replace(DIFFUSE_LOSS_DIRECT, direct).replace(DIFFUSE_LOSS_INDIRECT, indirect)}`;
  // unit 132 (`gameSpecular`): only where three's line is found; else three's specular stays
  // the lobe goes in before three's BRDF_GGX (after the PhysicalMaterial struct it reads)
  const at = out.indexOf('vec3 BRDF_GGX(');
  if (!out.includes(DIRECT_SPECULAR) || at < 0) return out;
  const spec =
    'vec3 specularBRDF = r6GameSpec > 0.5 ? r6BlinnPhong( directLight.direction, geometryViewDir, geometryNormal, material ) : BRDF_GGX( directLight.direction, geometryViewDir, geometryNormal, material );';
  return `${out.slice(0, at)}${GAME_SPECULAR}${out.slice(at).replace(DIRECT_SPECULAR, spec)}`;
}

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

/**
 * Unit 46 (`engine.experiment({ giLoop })`): the GI volume loop, 0 = per volume (probe loop inside the volume
 * loop), 1 = find-then-sample (`R6_GI_LOOP`: the next volume that blends here is found from its header rows
 * alone, then sampled, at most twice plus retries). Same volumes, same weights, same sums; in a warp whose lanes
 * blend different volumes (sub-pixel triangles from all over a prop group) the probe loop runs as often as one
 * lane needs, not once per distinct volume.
 */
export const GI_LOOP_DEFAULT = 0;
export const giShaderFlags = { loop: GI_LOOP_DEFAULT };

/** Switch the GI loop form; hooked materials recompile once. */
export function setGiLoop(loop: number): void {
  const next = loop ? 1 : 0;
  if (next === giShaderFlags.loop) return;
  giShaderFlags.loop = next;
  for (const ref of [...hooked]) {
    const m = ref.deref();
    if (!m) hooked.delete(ref);
    else m.needsUpdate = true;
  }
}

const cacheKey = () =>
  `r6lit-5|${config.gi}|${config.lights}|${FX_LIGHT_SLOTS}${giShaderFlags.loop ? '|gl1' : ''}`;

/** Program cache-key derivations of every material (three's getProgram; `engine.profile`): ./programKeyDiag.ts. */
export { programKeyCalls } from './programKeyDiag';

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
uniform float r6GiBiasData;
uniform float r6GiBounds;
uniform float r6GiGammaSkip;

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
	vec4 t0 = __VOLROW_0__; // origin.xyz, gamma
	vec4 t1 = __VOLROW_1__; // replay→local row 0, spacing.x
	vec4 t2 = __VOLROW_2__; // row 1, spacing.y
	vec4 t3 = __VOLROW_3__; // row 2, spacing.z
	vec4 t4 = __VOLROW_4__; // counts.xyz, normal bias
	vec4 t5 = __VOLROW_5__; // tile origin.xy, ray reach, view bias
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
	// unit 70: the volume's own biases (the game: N · normal bias − camera forward · view bias); r6GiBiasData 0 =
	// unit 38's fixed split. A mix, not a branch: the lit programs keep their control flow (D3D compile time)
	vec3 biased = local + mix( ( nL * 0.2 + vL * 0.8 ) * ( 0.25 * min( spacing.x, min( spacing.y, spacing.z ) ) ),
		nL * t4.w + vL * t5.w, r6GiBiasData );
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
	float gh = t0.w * 0.5;
	// unit 119: gamma 2 (the relit atlas) needs no pow
	bool r6Pow = gh != 1.0 || r6GiGammaSkip < 0.5;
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
		vec3 r6In = textureLod( __IRR__, r6ProbeUV( tile, octN, r6GiTexels.x, r6GiAtlas.xy ), 0.0 ).rgb;
		if ( r6Pow ) r6In = pow( r6In, vec3( gh ) );
		sumN += weight * r6In;
		if ( wantR ) {
			vec3 r6Ir = textureLod( __IRR__, r6ProbeUV( tile, octR, r6GiTexels.x, r6GiAtlas.xy ), 0.0 ).rgb;
			if ( r6Pow ) r6Ir = pow( r6Ir, vec3( gh ) );
			sumR += weight * r6Ir;
		}
		wsum += weight;
	}
	if ( wsum <= 0.0 ) { blend = 0.0; return; }
	irrN = sumN / wsum;
	irrR = wantR ? sumR / wsum : irrN; // rough surfaces: the reflection lobe is about as wide as the normal's
	irrN = irrN * irrN * 6.283185307;
	irrR = irrR * irrR * 6.283185307;
}

#if defined( R6_GI_LOOP )
// Volume v's blend weight at pos from its header rows alone (r6SampleVolume's own test, before the probes).
float r6VolumeBlend__S__( int v, vec3 pos ) {
	vec4 t0 = __VOLROW_0__;
	vec4 t1 = __VOLROW_1__;
	vec4 t2 = __VOLROW_2__;
	vec4 t3 = __VOLROW_3__;
	vec4 t4 = __VOLROW_4__;
	mat3 toLocal = mat3( t1.x, t2.x, t3.x, t1.y, t2.y, t3.y, t1.z, t2.z, t3.z );
	vec3 spacing = vec3( t1.w, t2.w, t3.w );
	vec3 counts = t4.xyz;
	vec3 g = ( toLocal * ( pos - t0.xyz ) ) / spacing + 0.5 * ( counts - 1.0 );
	vec3 edge = min( g + 0.5, counts - 0.5 - g );
	return clamp( 2.0 * min( edge.x, min( edge.y, edge.z ) ), 0.0, 1.0 );
}
#endif

// All volumes (finest first): at most two are sampled per fragment.
float r6SampleGI__S__( vec3 pos, vec3 n, vec3 r, vec3 V, bool wantR, out vec3 irrN, out vec3 irrR ) {
	irrN = vec3( 0.0 );
	irrR = vec3( 0.0 );
	float remaining = 1.0;
	int sampled = 0;
#if defined( R6_GI_LOOP )
	// find, then sample: the probe loop runs once per volume this lane samples, whichever volumes its warp's
	// other lanes need (the per-volume form runs it for every volume any lane of the warp samples)
	int v = 0;
	for ( int k = 0; k < ${MAX_GI_VOLUMES}; k ++ ) {
		if ( remaining < 0.01 || sampled >= 2 ) break;
		for ( ; v < ${MAX_GI_VOLUMES}; v ++ ) {
			if ( v >= r6GiCount ) break;
			__VOLSKIP__
			if ( r6VolumeBlend__S__( v, pos ) > 0.0 ) break;
		}
		if ( v >= r6GiCount || v >= ${MAX_GI_VOLUMES} ) break;
		vec3 en; vec3 er; float b;
		r6SampleVolume__S__( v, pos, n, r, V, wantR, en, er, b );
		v ++;
		if ( b <= 0.0 ) continue;
		sampled ++;
		irrN += remaining * b * en;
		irrR += remaining * b * er;
		remaining *= 1.0 - b;
	}
#else
	for ( int v = 0; v < ${MAX_GI_VOLUMES}; v ++ ) {
		if ( v >= r6GiCount || remaining < 0.01 || sampled >= 2 ) break;
		__VOLSKIP__
		vec3 en; vec3 er; float b;
		r6SampleVolume__S__( v, pos, n, r, V, wantR, en, er, b );
		if ( b <= 0.0 ) continue;
		sampled ++;
		irrN += remaining * b * en;
		irrR += remaining * b * er;
		remaining *= 1.0 - b;
	}
#endif
	float w = 1.0 - remaining;
	if ( w > 0.0 ) { irrN /= w; irrR /= w; }
	return w;
}
`;

/**
 * The DDGI sampler functions (`r6SampleVolume` / `r6SampleGI` + suffix `s`) over irradiance atlas `irr` and
 * volume table `vol`; the other GI uniforms are shared (`GI_COMMON`). Unit 60 compiles a second copy over the
 * sun-bounce atlas (lightingBounce.ts). `volFetch` (unit 65) reads row K of volume V some other way (GLSL with
 * the tokens K and V): the materials read the table from the light texture (`VOL_FETCH`).
 */
export function giFunctions(
  irr: string,
  vol: string,
  s: string,
  volFetch?: string,
  volBounds?: (k: 0 | 1) => string,
): string {
  const row = (k: number) =>
    volFetch
      ? volFetch.replaceAll('(K)', `(${k})`).replaceAll('(V)', '(v)')
      : `texelFetch( ${vol}, ivec2( ${k}, v ), 0 )`;
  // the light texture also holds each volume's world box: skip volumes the fragment is outside of
  const skip = volBounds
    ? `if ( r6GiBounds > 0.5 ) { vec4 bl = ${volBounds(0)}; if ( any( lessThan( pos, bl.xyz ) ) ) continue; vec4 bh = ${volBounds(1)}; if ( any( greaterThan( pos, bh.xyz ) ) ) continue; }`
    : '';
  return GI_FUNCS.replace(/__VOLROW_([0-5])__/g, (_, k: string) => row(Number(k)))
    .replaceAll('__VOLSKIP__', skip)
    .replaceAll('__IRR__', irr)
    .replaceAll('__S__', s);
}

/**
 * Unit 63: effect-light uniforms and their visibility term. The probes (picked on the CPU per light,
 * `features/fx/occlusion.ts`) are the GI probes next to the light that can see it; each one's distance
 * texel towards the fragment says whether the fragment is nearer than the first surface the probe sees in
 * that direction (RTXGI's Chebyshev test on the stored mean and mean² distance, as the GI uses it for
 * itself). The test point moves `r6FxBias` towards the light and off the surface, so the lit face of a
 * wall does not shadow itself. A texel at the probes' ray reach is a miss: when the fragment lies beyond it,
 * the probe cannot tell, and the fragment's own GI cage looks back at the light instead (the far end).
 */
/** Unit 63 on unit 65: row k of GI volume v from the light texture (the materials sample no r6GiVol). */
const fxVol = (k: number) => VOL_FETCH.replaceAll('(K)', `(${k})`).replaceAll('(V)', '(v)');

const FX_PARS = /* glsl */ `
#if R6_FX > 0
uniform int r6FxCount;
uniform float r6FxBias;
uniform vec4 r6FxLights[ R6_FX * ${FX_LIGHT_STRIDE} ];
#if R6_GI > 1
// Chebyshev visibility of the local point x from a probe (RTXGI's test, c³); texels at or above 'miss' m
// are misses (pass a huge value for the plain test)
float r6FxSees( ivec2 tile, vec3 probe, vec3 x, float miss ) {
	vec3 bv = x - probe;
	float bd = length( bv );
	vec2 duv = r6ProbeUV( tile, r6OctEncode( bv / max( bd, 1e-4 ) ), r6GiTexels.y, r6GiAtlas.zw );
	vec2 fd = 2.0 * textureLod( r6GiDist, duv, 0.0 ).rg;
	if ( bd <= fd.x || fd.x >= miss ) return 1.0;
	float variance = abs( fd.x * fd.x - fd.y );
	float vd = bd - fd.x;
	float c = variance / ( variance + vd * vd );
	return c * c * c;
}

// Texels at or above FX_MISS of the probes' ray reach are misses: the bake's own reach (volume row 5.z,
// unit 60's maxRayDistance), else RTXGI's 1.5 sqrt(3) spacing
float r6FxMissOf( int v, vec3 spacing ) {
	float reach = ${fxVol(5)}.z;
	return ${FX_MISS.toFixed(3)} * ( reach > 0.0 ? reach : ${GI_RAY_REACH.toFixed(5)} * max( spacing.x, max( spacing.y, spacing.z ) ) );
}

// The far end: how well the fragment's GI cage at xb sees the light at lp (replay frame). The cage is the
// 8 probes around xb in the finest volume holding it, weighted by trilinear × how well each sees xb; 1 when
// no volume holds xb or no probe sees it. Set up again for each light that hands it a vote: kept in arrays
// for the next light, it made every lit program's D3D compile 5× slower (map loads of 112 s).
float r6FxFarEnd( vec3 xb, vec3 lp ) {
	for ( int v = 0; v < ${MAX_GI_VOLUMES}; v ++ ) {
		if ( v >= r6GiCount ) break;
		vec4 t0 = ${fxVol(0)};
		vec4 t1 = ${fxVol(1)};
		vec4 t2 = ${fxVol(2)};
		vec4 t3 = ${fxVol(3)};
		vec4 t4 = ${fxVol(4)};
		vec3 spacing = vec3( t1.w, t2.w, t3.w );
		vec3 counts = t4.xyz;
		mat3 tl = mat3( t1.x, t2.x, t3.x, t1.y, t2.y, t3.y, t1.z, t2.z, t3.z );
		vec3 local = tl * ( xb - t0.xyz );
		vec3 g = local / spacing + 0.5 * ( counts - 1.0 );
		vec3 edge = min( g + 0.5, counts - 0.5 - g );
		if ( min( edge.x, min( edge.y, edge.z ) ) <= 0.0 ) continue;
		float miss = r6FxMissOf( v, spacing );
		vec3 ll = tl * ( lp - t0.xyz );
		ivec2 tile0 = ivec2( ${fxVol(5)}.xy );
		ivec3 ic = ivec3( counts ) - 1;
		ivec3 base = clamp( ivec3( floor( g ) ), ivec3( 0 ), ic );
		vec3 alpha = clamp( g - vec3( base ), 0.0, 1.0 );
		int ny = int( counts.y );
		float wsum = 0.0;
		float vis = 0.0;
		for ( int i = 0; i < 8; i ++ ) {
			ivec3 off = ivec3( i, i >> 1, i >> 2 ) & 1;
			ivec3 pc = clamp( base + off, ivec3( 0 ), ic );
			ivec2 t = tile0 + ivec2( pc.x, pc.z * ny + pc.y );
			vec4 pd = texelFetch( r6GiProbe, t, 0 );
			if ( pd.w > 0.5 ) continue;
			vec3 p = ( vec3( pc ) - 0.5 * ( counts - 1.0 ) + pd.xyz ) * spacing;
			vec3 tri = mix( 1.0 - alpha, alpha, vec3( off ) );
			float w = max( 0.001, tri.x * tri.y * tri.z ) * r6FxSees( t, p, local, 1e9 );
			if ( w <= 0.0 ) continue;
			wsum += w;
			vis += w * r6FxSees( t, p, ll, miss );
		}
		return wsum < 1e-3 ? 1.0 : vis / wsum;
	}
	return 1.0;
}

// The light end: how well the light's probes see the fragment, per side (two-sided lights: probes [0, split)
// see one side of their wall, the rest the other). x, z: the weighted mean of the probes' own tests; y, w:
// the weight share whose texel ends at the reach short of the fragment (a miss: the probe cannot tell),
// ramped in over FX_FAR_RAMP m past the texel, which the far end decides. z < 0: one side only.
vec4 r6FxVisibility( int s, vec3 pos, vec3 n, vec3 toL ) {
	// volume + 64 × split
	int code = int( r6FxLights[ s * ${FX_LIGHT_STRIDE} + 1 ].w );
	if ( code < 0 ) return vec4( 1.0, 0.0, -1.0, 0.0 );
	int v = code & 63;
	int split = code >> 6;
	if ( v >= r6GiCount ) return vec4( 1.0, 0.0, -1.0, 0.0 );
	vec4 t0 = ${fxVol(0)};
	vec4 t1 = ${fxVol(1)};
	vec4 t2 = ${fxVol(2)};
	vec4 t3 = ${fxVol(3)};
	mat3 toLocal = mat3( t1.x, t2.x, t3.x, t1.y, t2.y, t3.y, t1.z, t2.z, t3.z );
	vec3 x = toLocal * ( pos + ( n * 0.3 + toL * 0.7 ) * r6FxBias - t0.xyz );
	float miss = r6FxMissOf( v, vec3( t1.w, t2.w, t3.w ) );
	vec3 side1 = vec3( 0.0 ); // weighted visibility, weighted hand-over, weight
	vec3 side2 = vec3( 0.0 );
	for ( int k = 0; k < ${FX_LIGHT_PROBES}; k ++ ) {
		vec4 pk = r6FxLights[ s * ${FX_LIGHT_STRIDE} + 2 + k ];
		if ( pk.w <= 0.0 ) continue;
		vec4 tt = r6FxLights[ s * ${FX_LIGHT_STRIDE} + ${2 + FX_LIGHT_PROBES} + ( k >> 1 ) ];
		ivec2 tile = ivec2( ( k & 1 ) == 0 ? tt.xy : tt.zw );
		vec3 bv = x - pk.xyz;
		float bd = length( bv );
		vec2 duv = r6ProbeUV( tile, r6OctEncode( bv / max( bd, 1e-4 ) ), r6GiTexels.y, r6GiAtlas.zw );
		vec2 fd = 2.0 * textureLod( r6GiDist, duv, 0.0 ).rg;
		float c = 1.0;
		float h = 0.0;
		if ( bd > fd.x ) {
			if ( fd.x >= miss ) {
				h = min( 1.0, ( bd - fd.x ) * ${(1 / FX_FAR_RAMP).toFixed(3)} );
			} else {
				float variance = abs( fd.x * fd.x - fd.y );
				float vd = bd - fd.x;
				c = variance / ( variance + vd * vd );
				c = c * c * c;
			}
		}
		vec3 e = vec3( c, h, 1.0 ) * pk.w;
		if ( split > 0 && k >= split ) side2 += e;
		else side1 += e;
	}
	vec2 a = side1.z > 0.0 ? side1.xy / side1.z : vec2( 1.0, 0.0 );
	vec2 b = side2.z > 0.0 ? side2.xy / side2.z : vec2( -1.0, 0.0 );
	return vec4( a, b );
}
#endif
#endif
`;

/**
 * Unit 63: the effect lights, after the lamps. Same falloff as three's point light (decay 2, 0.1 m near
 * clamp, range window), so with the visibility term off they shade exactly as the PointLights they replace.
 */
const FX_BODY = /* glsl */ `
	#if R6_FX > 0
	#if R6_GI > 1
	// the surface's own normal (before normal maps), for the offsets off the surface
	vec3 r6FxN = normalize( mat3( r6ViewToReplay ) * nonPerturbedNormal );
	#endif
	for ( int i = 0; i < R6_FX; i ++ ) {
		if ( i >= r6FxCount ) break;
		vec4 fp = r6FxLights[ i * ${FX_LIGHT_STRIDE} ];
		vec3 lr = fp.xyz - r6Pos;
		float d2 = dot( lr, lr );
		if ( d2 >= fp.w * fp.w ) continue;
		float d = sqrt( d2 );
		vec3 toL = lr / max( d, 1e-4 );
		// replay → view: the transpose of r6ViewToReplay's rotation
		vec3 L = normalize( ( vec4( toL, 0.0 ) * r6ViewToReplay ).xyz );
		// the shading normal faces the light, and so does the surface itself: a light behind a surface's plane
		// lights none of its normal-mapped bumps or decals (a wall's far side through its near face)
		if ( dot( geometryNormal, L ) <= 0.0 || dot( nonPerturbedNormal, L ) <= 0.0 ) continue;
		float win = clamp( 1.0 - pow4( d / fp.w ), 0.0, 1.0 );
		float att = win * win / max( d2, 0.01 );
		#if R6_GI > 1
			// the light's probes see the fragment; where their texels end short of it, the fragment's cage
			// looks back at the light (lights without a term: x = 1, y = 0, drawn as before)
			vec4 r6Vt = r6FxVisibility( i, r6Pos, r6FxN, toL );
			float r6Far = 1.0;
			if ( max( r6Vt.y, r6Vt.w ) > 0.0 ) r6Far = r6FxFarEnd( r6Pos + r6FxN * r6FxBias, fp.xyz );
			float r6Vis = r6Vt.x - ( 1.0 - r6Far ) * r6Vt.y;
			if ( r6Vt.z >= 0.0 ) r6Vis = max( r6Vis, r6Vt.z - ( 1.0 - r6Far ) * r6Vt.w );
			att *= r6Vis;
		#endif
		if ( att <= 0.0 ) continue;
		IncidentLight r6FxL;
		r6FxL.color = r6FxLights[ i * ${FX_LIGHT_STRIDE} + 1 ].rgb * att;
		r6FxL.direction = L;
		r6FxL.visible = true;
		RE_Direct( r6FxL, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	}
	#endif
`;

const PARS = /* glsl */ `
#ifndef R6_LIGHTING_PARS
#define R6_LIGHTING_PARS
uniform mat4 r6ViewToReplay;
uniform vec3 r6AmbientFloor;
uniform float r6RsmMode;
uniform float r6SpecRough;
#if R6_GI > 0 || R6_LIGHTS > 0
${CLUSTER_PARS}
#endif
#if R6_GI > 0
${GI_COMMON}
${giFunctions('r6GiIrr', 'r6GiVol', '', VOL_FETCH, VOL_BOUNDS)}
#endif
${FX_PARS}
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
			bool r6WantR = material.roughness < r6SpecRough; // unit 70: r6SpecRough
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
${CLUSTER_LOOP}
	#endif
${FX_BODY}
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
  const defines = `#define R6_LIGHTING\n#define R6_GI ${config.gi}\n#define R6_LIGHTS ${config.lights}\n#define R6_FX ${FX_LIGHT_SLOTS}\n${giShaderFlags.loop ? '#define R6_GI_LOOP\n' : ''}`;
  let out = fs
    .replace('void main() {', `${defines}${PARS}\nvoid main() {`)
    .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>\n${BODY}`)
    .replace('#include <lights_fragment_begin>', `${RSM}\n#include <lights_fragment_begin>`);
  const phys = physicalParsChunk();
  if (phys) out = out.replace('#include <lights_physical_pars_fragment>', phys);
  shader.fragmentShader = out;
  Object.assign(shader.uniforms, lightingUniforms);
  return true;
}

const isLit = (m: THREE.Material) =>
  (m as THREE.MeshStandardMaterial).isMeshStandardMaterial === true ||
  (m as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial === true;

/**
 * Unit 151 (`engine.experiment({ litClones })`): a clone of a hooked material gets the hook too. three's
 * `Material.copy` copies `userData` (so `r6Lighting`) but not the hook's own `onBeforeCompile` /
 * `customProgramCacheKey`, so with the flag alone a plain `clone()` looked hooked and kept three's lighting for
 * good: the barricades' break planks (destruction/realBarricades.ts) and the third-person holders' copies of a
 * held gadget (characters/character.ts, `cloneForCharacter`). On: the hook is known per instance (`hookedSet`),
 * and a flagged material outside it is hooked unless its key already carries the lit part (a clone that copied
 * the hook itself: `holedClone`, destruction `composePatch`). Off: the flag decides, as before.
 */
export const LIT_CLONES_DEFAULT = true;
export const litCloneFlags = { on: LIT_CLONES_DEFAULT };

/** Every material the hook wrapped or found carrying it (the per-instance mark; `userData` is copied by clones). */
const hookedSet = new WeakSet<THREE.Material>();
/** Prefix of the hook's program-key part (`cacheKey`). */
const LIT_KEY = 'r6lit-';

interface CloneHook {
  /** The material's own `onBeforeCompile` / `customProgramCacheKey` before the hook (undefined: the prototype's). */
  obc: THREE.Material['onBeforeCompile'] | undefined;
  key: THREE.Material['customProgramCacheKey'] | undefined;
  /** Its entry in `hooked` (dropped again when the hook is taken off). */
  ref: WeakRef<THREE.Material>;
}
/** Flagged copies hooked because of `litClones`, with what they had before (switching it off restores them). */
const cloneHooks = new Set<WeakRef<THREE.Material>>();
const cloneHookPrev = new WeakMap<THREE.Material, CloneHook>();
/** Flagged copies the hook passed over while `litClones` was off (switching it on hooks them). */
const cloneSkipped = new Set<WeakRef<THREE.Material>>();
const skippedSeen = new WeakSet<THREE.Material>();

/** Drop collected entries once a set has doubled since the last sweep (no stats call needed in play). */
const sweepAt = new WeakMap<Set<WeakRef<THREE.Material>>, number>();
function addRef(set: Set<WeakRef<THREE.Material>>, ref: WeakRef<THREE.Material>): void {
  set.add(ref);
  if (set.size < (sweepAt.get(set) ?? 256)) return;
  for (const r of [...set]) if (!r.deref()) set.delete(r);
  sweepAt.set(set, Math.max(256, set.size * 2));
}

/** A material flagged `r6Lighting` whose own key already carries the hook's part (it copied the hook itself). */
function carriesHook(m: THREE.Material): boolean {
  if (!Object.hasOwn(m, 'customProgramCacheKey')) return false;
  try {
    return uncountedKey(m).includes(LIT_KEY);
  } catch {
    return false;
  }
}

/** The global hook: idempotent; returns false for materials it does not handle. */
export function applyLightingHook(material: THREE.Material): boolean {
  if (!isLit(material)) return false;
  if (hookedSet.has(material)) return true;
  let clone = false;
  if (material.userData.r6Lighting) {
    if (carriesHook(material)) {
      hookedSet.add(material); // asked once per material
      return true;
    }
    // a plain clone of a hooked material: flagged, never hooked (unit 151)
    if (!litCloneFlags.on) {
      if (!skippedSeen.has(material)) {
        skippedSeen.add(material);
        addRef(cloneSkipped, new WeakRef(material));
      }
      return true;
    }
    clone = true;
  }
  const own = {
    obc: Object.hasOwn(material, 'onBeforeCompile') ? material.onBeforeCompile : undefined,
    key: Object.hasOwn(material, 'customProgramCacheKey') ? material.customProgramCacheKey : undefined,
  };
  const prev = material.onBeforeCompile;
  const prevKey = material.customProgramCacheKey;
  material.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
    prev.call(this, shader, renderer);
    patchLightingShader(shader);
  };
  // counted once per derivation, with the override it wraps (./programKeyDiag.ts)
  material.customProgramCacheKey = guarded(function (this: THREE.Material) {
    return `${prevKey.call(this)}|${cacheKey()}`;
  });
  material.userData.r6Lighting = true;
  material.needsUpdate = true; // a material compiled before the hook gets its hooked program
  const ref = new WeakRef(material);
  hooked.add(ref);
  hookedSet.add(material);
  if (clone) {
    skippedSeen.delete(material);
    cloneHookPrev.set(material, { ...own, ref });
    addRef(cloneHooks, new WeakRef(material));
  }
  return true;
}

/**
 * Switch `litClones`. On: hooks the flagged copies the hook passed over while it was off (the lighting rig's
 * scan visits an object once; copies not seen yet are hooked when they are). Off: the copies it hooked get back
 * what they had (and recompile once). Returns how many changed.
 */
export function setLitClones(on: boolean): number {
  if (on === litCloneFlags.on) return 0;
  litCloneFlags.on = on;
  let n = 0;
  if (on) {
    for (const ref of [...cloneSkipped]) {
      cloneSkipped.delete(ref);
      const m = ref.deref();
      if (m && !hookedSet.has(m) && applyLightingHook(m)) n++;
    }
    return n;
  }
  for (const ref of [...cloneHooks]) {
    cloneHooks.delete(ref);
    const m = ref.deref();
    const was = m && cloneHookPrev.get(m);
    if (!m || !was) continue;
    if (was.obc) m.onBeforeCompile = was.obc;
    else delete (m as Partial<THREE.Material>).onBeforeCompile;
    if (was.key) m.customProgramCacheKey = was.key;
    else delete (m as Partial<THREE.Material>).customProgramCacheKey;
    hooked.delete(was.ref);
    cloneHookPrev.delete(m);
    hookedSet.delete(m);
    skippedSeen.add(m);
    addRef(cloneSkipped, new WeakRef(m));
    m.needsUpdate = true;
    n++;
  }
  return n;
}

/** Live copies hooked because of `litClones` (stats, tests). */
export function litCloneCount(): number {
  let n = 0;
  for (const r of [...cloneHooks]) {
    if (r.deref()) n++;
    else cloneHooks.delete(r);
  }
  return n;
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
