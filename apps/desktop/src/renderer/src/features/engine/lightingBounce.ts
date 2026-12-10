/**
 * Sun bounce on the baked GI probes (unit 60).
 *
 * The map's GI bake holds the sky (and the sky's bounces) but no sunlight: low probes over sunlit and over
 * shadowed ground see the same ground irradiance (docs/research/lighting.md § Sun bounce). The game's own
 * probe update (DDGIProbeUpdateCS in its shader bank) shades every probe ray's hit with the sun —
 * `diffuse · N·L · sun colour` behind a shadow ray, no 1/π, so sun irradiance = π · colour as the rig uses —
 * plus `min(albedo, 0.9)/π ·` the probes' own irradiance at the hit (multiple bounces), and gives a miss
 * (no hit within the volume's ray length) the sky panorama. This module adds the sun part to the bake the
 * same way, on the GPU, once per map / sun change:
 *
 * 1. RSM: the map from the sun's shadow camera with every hooked material writing diffuse colour · N·L
 *    (`r6RsmMode`), with depth. Only shadow-casting, opaque, hooked map meshes are drawn.
 * 2. Pass A (per probe ray = per distance-atlas texel): hit = probe + direction · mean distance; texels at
 *    the bake's ray length are misses (sky, already in the bake). A hit the RSM sees (depth test) on a face
 *    turned towards the probe (the RSM normal from its depth; the game's shadow ray hits the front face, so
 *    a sunlit roof seen from the room under it gives nothing) gets radiance ρ·N·L · E_sun/π; from the second bounce on, every hit also gets min(ρ, 0.9)/π · the sun-bounce
 *    irradiance there (the relit probes minus the bake, sampled like the materials do, normal towards the
 *    probe; ρ = the RSM's albedo where the sun sees the hit, its sunlit mean elsewhere).
 * 3. Pass B (per irradiance-atlas texel): E = bake + Σ L · max(0, n·ω) · dω over the probe's rays, written to
 *    a float atlas with the bake's layout (R11G11B10F, irradiance gamma 2 in a copy of the volume table),
 *    which replaces the BC6H atlas in `lightingUniforms`.
 * Passes A/B run in slices of tile rows (a bounded scratch target); bounces iterate in place.
 *
 * Room fills (unit 62): the maps' huge "bake-only" lights (mode 1, 137,325 lm and up, one per room, clip box
 * = the room, default cone / range) are not in the bake (unit 47), but the game's probe update shades its
 * probe rays with the clustered lights, and its light loop can compensate a light by the exposure (light
 * flag bit 25: colour × AutoExposureAnalysis[20] = 1 / exposure). Which lights carry the bit is set on the
 * CPU and not in the data; the fills are taken as compensated because uncompensated they would light the
 * enclosed rooms ~150× (Clubhouse) above the open sky. Pass A gives every probe-ray hit inside a fill's box
 * ρ/π · E_fill (`roomFills`); the bounces carry it on like the sun.
 *
 * What the data does not give: the hit's normal (taken facing the probe for the second bounce), the
 * specular part of the game's hit shading (left out: F0 0.04 surfaces), and whether the game runs its
 * probe update in a match (its shader is in the bank; the bake lacks the sun, so something must add it).
 */
import type { MapLight, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import type { GiGpu } from './lightingData';
import { GI_COMMON, giFunctions, lightingUniforms, MAX_GI_VOLUMES } from './lightingShader';
import { tagTexture } from './memoryStats';

/** Irradiance encoding of the relit atlas (stored = (E / 2π)^(1/γ)); the materials read γ per volume. */
export const BOUNCE_GAMMA = 2;
/** RSM size (texels per side). */
export const RSM_SIZE = 2048;
/** Scratch radiance target budget (texels). */
const SCRATCH_TEXELS = 4 * 1024 * 1024;
/** RSM depth tolerance (m): base + per metre of ray (the mean distance blurs the hit point). */
const TOL_BASE = 0.15;
const TOL_PER_M = 0.1;
/** Probe irradiance texels per tile (the bake's 6×6 + border). */
const IT = 8;
/** Mean sunlit albedo when the RSM sees no sunlit surface. */
const MEAN_ALBEDO_FALLBACK: [number, number, number] = [0.3, 0.3, 0.3];

/**
 * Unit 113 (`engine.experiment({ bounceGpuAlbedo })`): Pass A takes the mean sunlit albedo from the RSM's
 * 1×1 mip on the GPU instead of a synchronous `readPixels` in the middle of the relight (which waited for
 * the whole RSM and everything queued before it).
 */
export const BOUNCE_GPU_ALBEDO_DEFAULT = true;
export const bounceFlags = { gpuAlbedo: BOUNCE_GPU_ALBEDO_DEFAULT as boolean };

/** A room fill for Pass A: box (replay frame) and the irradiance it gives the surfaces in it (GI units). */
export interface BounceFill {
  min: Vec3;
  max: Vec3;
  e: [number, number, number];
}

/** Fill rows the Pass A data texture holds (Clubhouse has 80 fills, Outback 69). */
export const MAX_FILLS = 512;

/** A map light as `roomFills` reads it (the forge's MapLight). */
export type FillLight = Pick<MapLight, 'lumens' | 'color' | 'clip' | 'bakeOnly'>;

/**
 * Room fills (unit 62) from the map's bake-only lights with a clip box. A fill of power Φ in a box of
 * surface area A gives the surfaces in it the enclosure's direct irradiance Φ / A (lux; the stored colour
 * scales the power as for the lamps, unit 47), × `giPerLux` (LAMP_GI_PER_LUX) on GI units. The game
 * compensates it by its exposure: colour × 2^scaleLog2 / E (game units, E on GI units), taken at the map's
 * exposure at its minimum EV (`log2EMin`, where the enclosed interiors sit: the registered Clubhouse garage
 * meters 0.95 EV below Clubhouse's EV 1). `gain` = 1 is that prediction (`FILL_GAIN`); the registered
 * frame does not pin a gain (docs/units/62-interior-match.md).
 */
export function roomFills(
  lights: readonly FillLight[],
  giPerLux: number,
  log2EMin: number,
  scaleLog2: number,
  gain: number,
): BounceFill[] {
  if (!(gain > 0) || !Number.isFinite(log2EMin)) return [];
  const k = gain * giPerLux * 2 ** (scaleLog2 - log2EMin);
  const out: BounceFill[] = [];
  for (const l of lights) {
    if (!l.bakeOnly || !l.clip || !(l.lumens > 0)) continue;
    const [x0, y0, z0] = l.clip.min;
    const [x1, y1, z1] = l.clip.max;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;
    const area = 2 * (dx * dy + dx * dz + dy * dz);
    if (!(dx > 0 && dy > 0 && dz > 0 && area > 0)) continue;
    const ePerColour = (k * l.lumens) / area;
    out.push({
      min: [x0, y0, z0],
      max: [x1, y1, z1],
      e: [l.color[0] * ePerColour, l.color[1] * ePerColour, l.color[2] * ePerColour],
    });
    if (out.length >= MAX_FILLS) break;
  }
  return out;
}

/** Fill rows as an RGBA32F texture, 3 texels per fill: (min, e.r), (max, e.g), (e.b, 0, 0, 0). */
export function fillTable(fills: readonly BounceFill[]): Float32Array {
  const t = new Float32Array(3 * 4 * Math.max(1, fills.length));
  fills.forEach((f, i) => {
    t.set(
      [f.min[0], f.min[1], f.min[2], f.e[0], f.max[0], f.max[1], f.max[2], f.e[1], f.e[2], 0, 0, 0],
      i * 12,
    );
  });
  return t;
}

export interface SunBounceInput {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  /** The loaded map (replay frame); its shadow-casting, opaque, hooked meshes are the sun's view. */
  mapRoot: THREE.Object3D;
  /** The replay-frame group (matrixWorld: replay → three world). */
  world: THREE.Object3D;
  /** The sun with its fitted shadow camera. */
  sun: THREE.DirectionalLight;
  gpu: GiGpu;
  /** Sun irradiance at normal incidence (GI units, rgb). */
  sunE: [number, number, number];
  /** 1 = sun → surface → probe; n = n − 1 more bounces through the relit probes. */
  bounces: number;
  /** Room fills (unit 62, `roomFills`); none = the sun alone. */
  fills?: readonly BounceFill[];
}

export interface SunBounceStats {
  /** Wall time of the submission (ms; the GPU work completes later). */
  ms: number;
  bounces: number;
  slices: number;
  draws: number;
  /** Map meshes drawn into the RSM and the RSM texel size (m). */
  rsmMeshes: number;
  rsmTexelM: number;
  /** Relit atlas size and format. */
  size: [number, number];
  format: string;
  sunE: [number, number, number];
  /** Room fills lit into the probes. */
  fills: number;
  /** Unit 113: this relight's number (1, 2, …) and whether Pass A took the mean albedo on the GPU. */
  run?: number;
  gpuAlbedo?: boolean;
}

interface Rect {
  vol: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

const VS = /* glsl */ `
void main() {
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const OCT = /* glsl */ `
vec3 r6OctDecode( vec2 o ) {
	vec3 d = vec3( o, 1.0 - abs( o.x ) - abs( o.y ) );
	if ( d.z < 0.0 ) d.xy = ( 1.0 - abs( d.yx ) ) * vec2( d.x >= 0.0 ? 1.0 : -1.0, d.y >= 0.0 ? 1.0 : -1.0 );
	return d; // on the octahedron (|d|₁ = 1); normalize for a direction
}
`;

/** Pass A: radiance arriving at each probe along each of its distance-atlas directions. */
const RADIANCE_FS = /* glsl */ `
precision highp float;
precision highp int;
#define R6_GI 2
${GI_COMMON}
${giFunctions('r6GiIrr', 'r6GiVol', '')}
uniform sampler2D r6GiIrrB;
uniform highp sampler2D r6GiVolB;
${giFunctions('r6GiIrrB', 'r6GiVolB', 'B')}
${OCT}
uniform sampler2D uRsm;
uniform highp sampler2D uRsmDepth;
uniform mat4 uRsmFromReplay;
uniform mat4 uReplayFromRsm;
uniform vec3 uToSun;
uniform vec3 uRsmTol;
uniform vec3 uSunE;
uniform vec3 uMeanAlbedo;
uniform float uMeanLevel;
uniform float uMulti;
uniform highp sampler2D uFills;
uniform int uFillCount;
uniform int uVol;
uniform int uRow0;
uniform int uR;
out vec4 fragColor;

// replay position of an RSM texel's surface
vec3 r6RsmPos( ivec2 q, vec2 size ) {
	vec2 xy = ( vec2( q ) + 0.5 ) / size * 2.0 - 1.0;
	vec4 w = uReplayFromRsm * vec4( xy, texelFetch( uRsmDepth, q, 0 ).r * 2.0 - 1.0, 1.0 );
	return w.xyz / w.w;
}

// true when the RSM surface at q faces a ray along dir (its normal from the depth: per axis the smaller
// one-sided step, so a depth edge does not bend it)
bool r6RsmFront( ivec2 q, ivec2 size, vec3 dir ) {
	vec2 sz = vec2( size );
	ivec2 c = clamp( q, ivec2( 1 ), size - 2 );
	vec3 p = r6RsmPos( c, sz );
	vec3 x0 = r6RsmPos( c + ivec2( 1, 0 ), sz ) - p;
	vec3 x1 = p - r6RsmPos( c - ivec2( 1, 0 ), sz );
	vec3 y0 = r6RsmPos( c + ivec2( 0, 1 ), sz ) - p;
	vec3 y1 = p - r6RsmPos( c - ivec2( 0, 1 ), sz );
	vec3 ex = abs( dot( x0, uToSun ) ) < abs( dot( x1, uToSun ) ) ? x0 : x1;
	vec3 ey = abs( dot( y0, uToSun ) ) < abs( dot( y1, uToSun ) ) ? y0 : y1;
	vec3 n = cross( ex, ey );
	float len = length( n );
	if ( len < 1e-8 ) return true;
	n *= ( dot( n, uToSun ) < 0.0 ? -1.0 : 1.0 ) / len;
	return dot( n, dir ) < 0.05;
}

// irradiance of the room fills whose box holds h (unit 62)
vec3 r6Fill( vec3 h ) {
	vec3 e = vec3( 0.0 );
	for ( int i = 0; i < uFillCount; i ++ ) {
		vec4 a = texelFetch( uFills, ivec2( 0, i ), 0 );
		vec4 b = texelFetch( uFills, ivec2( 1, i ), 0 );
		if ( all( greaterThanEqual( h, a.xyz ) ) && all( lessThanEqual( h, b.xyz ) ) )
			e += vec3( a.w, b.w, texelFetch( uFills, ivec2( 2, i ), 0 ).x );
	}
	return e;
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	ivec2 tl = px / uR;
	ivec2 tx = px - tl * uR;
	ivec2 tile = tl + ivec2( 0, uRow0 );
	fragColor = vec4( 0.0 );
	if ( tx.x == 0 || tx.y == 0 || tx.x == uR - 1 || tx.y == uR - 1 ) return;
	vec4 pd = texelFetch( r6GiProbe, tile, 0 );
	if ( pd.w > 0.5 ) return;
	vec4 t0 = texelFetch( r6GiVol, ivec2( 0, uVol ), 0 );
	vec4 t1 = texelFetch( r6GiVol, ivec2( 1, uVol ), 0 );
	vec4 t2 = texelFetch( r6GiVol, ivec2( 2, uVol ), 0 );
	vec4 t3 = texelFetch( r6GiVol, ivec2( 3, uVol ), 0 );
	vec4 t4 = texelFetch( r6GiVol, ivec2( 4, uVol ), 0 );
	vec4 t5 = texelFetch( r6GiVol, ivec2( 5, uVol ), 0 );
	// local → replay = transpose of the table's replay → local rows
	mat3 toReplay = mat3( t1.xyz, t2.xyz, t3.xyz );
	vec3 spacing = vec3( t1.w, t2.w, t3.w );
	ivec2 rel = tile - ivec2( t5.xy );
	int ny = int( t4.y );
	vec3 g = vec3( float( rel.x ), float( rel.y % ny ), float( rel.y / ny ) );
	vec3 p = t0.xyz + toReplay * ( ( g - 0.5 * ( t4.xyz - 1.0 ) + pd.xyz ) * spacing );
	vec2 oct = ( 2.0 * vec2( tx ) + 1.0 - float( uR ) ) / float( uR - 2 );
	vec3 dir = toReplay * normalize( r6OctDecode( oct ) );
	float t = 2.0 * texelFetch( r6GiDist, px + ivec2( 0, uRow0 * uR ), 0 ).r;
	if ( t >= 0.98 * t5.z ) return; // a miss: the sky, which the bake holds
	vec3 h = p + dir * t;
	vec3 L = vec3( 0.0 );
	vec3 rho = uMeanAlbedo;
	if ( uMeanLevel >= 0.0 ) {
		// unit 113: the mean sunlit albedo from the RSM's 1×1 mip (meanAlbedo() without the read-back)
		vec4 m = textureLod( uRsm, vec2( 0.5 ), uMeanLevel );
		rho = m.a > 1e-4 ? clamp( m.rgb / m.a, 0.0, 0.9 ) : vec3( ${MEAN_ALBEDO_FALLBACK.map((x) => x.toFixed(2)).join(', ')} );
	}
	vec4 c = uRsmFromReplay * vec4( h, 1.0 );
	vec3 ndc = c.xyz / c.w;
	ivec2 size = textureSize( uRsm, 0 );
	vec2 f = ( ndc.xy * 0.5 + 0.5 ) * vec2( size ) - 0.5;
	if ( all( lessThan( abs( ndc.xy ), vec2( 1.0 ) ) ) && r6RsmFront( ivec2( floor( f + 0.5 ) ), size, dir ) ) {
		ivec2 b = ivec2( floor( f ) );
		vec2 a = f - vec2( b );
		float depth = ndc.z * 0.5 + 0.5;
		float tol = uRsmTol.x * ( uRsmTol.y + uRsmTol.z * t );
		vec4 acc = vec4( 0.0 );
		float lit = 0.0;
		for ( int i = 0; i < 4; i ++ ) {
			ivec2 o = ivec2( i & 1, i >> 1 );
			ivec2 q = clamp( b + o, ivec2( 0 ), size - 1 );
			float w = ( o.x == 1 ? a.x : 1.0 - a.x ) * ( o.y == 1 ? a.y : 1.0 - a.y );
			if ( depth <= texelFetch( uRsmDepth, q, 0 ).r + tol ) {
				acc += w * texelFetch( uRsm, q, 0 );
				lit += w;
			}
		}
		L = acc.rgb * uSunE * 0.318309886;
		if ( lit > 0.25 && acc.a > 0.02 * lit ) rho = acc.rgb / acc.a;
	}
	if ( uFillCount > 0 ) L += rho * 0.318309886 * r6Fill( h );
	if ( uMulti > 0.5 ) {
		vec3 n = -dir;
		vec3 eB; vec3 eBr; vec3 eS; vec3 eSr;
		float wB = r6SampleGIB( h, n, n, n, false, eB, eBr );
		r6SampleGI( h, n, n, n, false, eS, eSr );
		L += min( rho, vec3( 0.9 ) ) * 0.318309886 * max( vec3( 0.0 ), eB - eS ) * wB;
	}
	fragColor = vec4( L, 1.0 );
}
`;

/** Pass B: bake + the gathered sun bounce per irradiance texel, re-encoded at BOUNCE_GAMMA. */
const IRRADIANCE_FS = /* glsl */ `
precision highp float;
precision highp int;
${OCT}
uniform sampler2D r6GiIrr;
uniform sampler2D r6GiProbe;
uniform highp sampler2D r6GiVol;
uniform sampler2D uRad;
uniform int uVol;
uniform int uRow0;
uniform int uR;
out vec4 fragColor;

// the interior texel an RTXGI border texel copies
ivec2 r6Interior( ivec2 t, int n ) {
	int l = n - 1;
	bool bx = t.x == 0 || t.x == l;
	bool by = t.y == 0 || t.y == l;
	if ( bx && by ) return ivec2( t.x == 0 ? n - 2 : 1, t.y == 0 ? n - 2 : 1 );
	if ( by ) return ivec2( l - t.x, t.y == 0 ? 1 : n - 2 );
	if ( bx ) return ivec2( t.x == 0 ? 1 : n - 2, l - t.y );
	return t;
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	ivec2 tile = px / ${IT};
	ivec2 tx = px - tile * ${IT};
	float gamma = texelFetch( r6GiVol, ivec2( 0, uVol ), 0 ).w;
	vec3 e = 6.283185307 * pow( max( texelFetch( r6GiIrr, px, 0 ).rgb, vec3( 0.0 ) ), vec3( gamma ) );
	vec4 pd = texelFetch( r6GiProbe, tile, 0 );
	if ( pd.w < 0.5 ) {
		ivec2 ci = r6Interior( tx, ${IT} );
		vec3 n = normalize( r6OctDecode( ( 2.0 * vec2( ci ) + 1.0 - ${IT}.0 ) / ${IT - 2}.0 ) );
		ivec2 base = ( tile - ivec2( 0, uRow0 ) ) * uR;
		float r2 = float( uR - 2 );
		float dA = 4.0 / ( r2 * r2 );
		vec3 add = vec3( 0.0 );
		float sum = 0.0;
		for ( int y = 1; y < uR - 1; y ++ ) {
			for ( int x = 1; x < uR - 1; x ++ ) {
				vec3 q = r6OctDecode( ( 2.0 * vec2( x, y ) + 1.0 - float( uR ) ) / r2 );
				float lq = length( q );
				float dw = dA / ( lq * lq * lq ); // solid angle of the octahedral texel
				sum += dw;
				add += texelFetch( uRad, base + ivec2( x, y ), 0 ).rgb * ( max( 0.0, dot( n, q ) ) / lq * dw );
			}
		}
		e += add * ( 12.566370614 / sum );
	}
	fragColor = vec4( pow( e / 6.283185307, vec3( ${(1 / BOUNCE_GAMMA).toFixed(6)} ) ), 1.0 );
}
`;

/** Volume rectangles in tile units, from the GPU volume table (rows 4 = counts, 5 = tile origin). */
export function volumeRects(table: Float32Array, count: number): Rect[] {
  const out: Rect[] = [];
  for (let v = 0; v < count; v++) {
    const r = v * 6 * 4;
    const [nx, ny, nz] = [table[r + 16], table[r + 17], table[r + 18]];
    out.push({ vol: v, x: table[r + 20], y: table[r + 21], w: nx, h: ny * nz });
  }
  return out;
}

/** Tile-row slices [y0, y1) and the rectangles (clipped) each holds. */
export function sliceRects(
  rects: Rect[],
  heightTiles: number,
  rows: number,
): { y0: number; y1: number; rects: Rect[] }[] {
  const out: { y0: number; y1: number; rects: Rect[] }[] = [];
  for (let y0 = 0; y0 < heightTiles; y0 += rows) {
    const y1 = Math.min(heightTiles, y0 + rows);
    const rs: Rect[] = [];
    for (const r of rects) {
      const a = Math.max(y0, r.y);
      const b = Math.min(y1, r.y + r.h);
      if (b > a) rs.push({ ...r, y: a, h: b - a });
    }
    if (rs.length) out.push({ y0, y1, rects: rs });
  }
  return out;
}

/** The volume table with every volume's irradiance gamma set to `gamma` (the relit atlas's encoding). */
export function tableWithGamma(table: Float32Array, count: number, gamma: number): Float32Array {
  const t = table.slice();
  for (let v = 0; v < count; v++) t[v * 6 * 4 + 3] = gamma;
  return t;
}

const FAR_PLANE = new THREE.Plane(new THREE.Vector3(0, 1, 0), 1e9);

export class SunBounce {
  private out: THREE.WebGLRenderTarget | null = null;
  private volB: THREE.DataTexture | null = null;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: THREE.Mesh;
  private readonly matA: THREE.ShaderMaterial;
  private readonly matB: THREE.ShaderMaterial;
  stats: SunBounceStats | null = null;
  /** Relights run (unit 113). */
  private runs = 0;

  constructor() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const base = {
      vertexShader: VS,
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    } as const;
    this.matA = new THREE.ShaderMaterial({
      ...base,
      fragmentShader: RADIANCE_FS,
      uniforms: {
        r6GiIrr: { value: null },
        r6GiDist: { value: null },
        r6GiProbe: { value: null },
        r6GiVol: { value: null },
        r6GiIrrB: { value: null },
        r6GiVolB: { value: null },
        r6GiCount: { value: 0 },
        r6GiAtlas: { value: new THREE.Vector4() },
        r6GiTexels: { value: new THREE.Vector2() },
        r6GiScale: { value: 1 },
        // unit 70: the same probe-bias mode as the materials
        r6GiBiasData: lightingUniforms.r6GiBiasData,
        uRsm: { value: null },
        uRsmDepth: { value: null },
        uRsmFromReplay: { value: new THREE.Matrix4() },
        uReplayFromRsm: { value: new THREE.Matrix4() },
        uToSun: { value: new THREE.Vector3(0, 0, 1) },
        uRsmTol: { value: new THREE.Vector3() },
        uSunE: { value: new THREE.Vector3() },
        uMeanAlbedo: { value: new THREE.Vector3(0.3, 0.3, 0.3) },
        uMulti: { value: 0 },
        uMeanLevel: { value: -1 },
        uFills: { value: null },
        uFillCount: { value: 0 },
        uVol: { value: 0 },
        uRow0: { value: 0 },
        uR: { value: 8 },
      },
    });
    this.matB = new THREE.ShaderMaterial({
      ...base,
      fragmentShader: IRRADIANCE_FS,
      uniforms: {
        r6GiIrr: { value: null },
        r6GiProbe: { value: null },
        r6GiVol: { value: null },
        uRad: { value: null },
        uVol: { value: 0 },
        uRow0: { value: 0 },
        uR: { value: 8 },
      },
    });
    this.quad = new THREE.Mesh(geo, this.matA);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
  }

  /** The relit irradiance atlas and its volume table (null before a run). */
  get irr(): THREE.Texture | null {
    return this.out?.texture ?? null;
  }
  get vol(): THREE.DataTexture | null {
    return this.volB;
  }

  /** Relight `gpu` under the sun; false (nothing changed) when the inputs cannot be relit. */
  run(i: SunBounceInput): boolean {
    const t0 = performance.now();
    const { renderer, gpu } = i;
    if (!gpu.dist || gpu.distTexels < 4 || !renderer.extensions.has('EXT_color_buffer_float')) return false;
    const table = (gpu.vol.image as { data: Float32Array }).data;
    const R = gpu.distTexels;
    const [irrW, irrH] = gpu.irrSize;
    const wTiles = irrW / IT;
    const hTiles = irrH / IT;
    const rects = volumeRects(table, Math.min(gpu.count, MAX_GI_VOLUMES));
    const rows = Math.max(1, Math.min(hTiles, Math.floor(SCRATCH_TEXELS / (wTiles * R * R))));
    const slices = sliceRects(rects, hTiles, rows);
    // targets
    if (!this.out || this.out.width !== irrW || this.out.height !== irrH) {
      this.out?.dispose();
      this.out = new THREE.WebGLRenderTarget(irrW, irrH, {
        format: THREE.RGBFormat,
        type: THREE.UnsignedInt101111Type,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false,
        generateMipmaps: false,
      });
      this.out.texture.colorSpace = THREE.NoColorSpace;
      tagTexture(this.out.texture, 'gi:relit');
    }
    this.volB?.dispose();
    const tb = tableWithGamma(table, gpu.count, BOUNCE_GAMMA);
    this.volB = new THREE.DataTexture(tb, 6, MAX_GI_VOLUMES, THREE.RGBAFormat, THREE.FloatType);
    this.volB.minFilter = this.volB.magFilter = THREE.NearestFilter;
    this.volB.needsUpdate = true;
    const scratch = new THREE.WebGLRenderTarget(wTiles * R, rows * R, {
      type: THREE.HalfFloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      generateMipmaps: false,
    });
    const rsm = new THREE.WebGLRenderTarget(RSM_SIZE, RSM_SIZE, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: true,
      depthBuffer: true,
      depthTexture: new THREE.DepthTexture(RSM_SIZE, RSM_SIZE, THREE.FloatType),
    });
    const prev = {
      rt: renderer.getRenderTarget(),
      autoClear: renderer.autoClear,
      clear: renderer.getClearColor(new THREE.Color()),
      alpha: renderer.getClearAlpha(),
      clip: renderer.clippingPlanes,
    };
    let draws = 0;
    let rsmMeshes = 0;
    let fillTex: THREE.DataTexture | null = null;
    try {
      rsmMeshes = this.renderRsm(i, rsm);
      // mean sunlit albedo: the RSM's last mip holds mean(ρ·N·L) and mean(N·L); unit 113 (`bounceGpuAlbedo`):
      // Pass A reads that mip itself instead of a synchronous read-back that waited for the whole RSM
      const gpuMean = bounceFlags.gpuAlbedo;
      const meanAlbedo: [number, number, number] = gpuMean
        ? MEAN_ALBEDO_FALLBACK
        : this.meanAlbedo(renderer, rsm);
      this.matA.uniforms.uMeanLevel.value = gpuMean ? Math.round(Math.log2(RSM_SIZE)) : -1;
      const cam = i.sun.shadow.camera;
      const uA = this.matA.uniforms;
      uA.r6GiIrr.value = gpu.irr;
      uA.r6GiDist.value = gpu.dist;
      uA.r6GiProbe.value = gpu.probe;
      uA.r6GiVol.value = gpu.vol;
      uA.r6GiIrrB.value = this.out.texture;
      uA.r6GiVolB.value = this.volB;
      uA.r6GiCount.value = gpu.count;
      (uA.r6GiAtlas.value as THREE.Vector4).set(irrW, irrH, gpu.distSize[0], gpu.distSize[1]);
      (uA.r6GiTexels.value as THREE.Vector2).set(IT, R);
      uA.uRsm.value = rsm.texture;
      uA.uRsmDepth.value = rsm.depthTexture;
      i.world.updateWorldMatrix(true, false);
      (uA.uRsmFromReplay.value as THREE.Matrix4)
        .multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)
        .multiply(i.world.matrixWorld);
      (uA.uReplayFromRsm.value as THREE.Matrix4).copy(uA.uRsmFromReplay.value as THREE.Matrix4).invert();
      // the shadow camera looks down its −z: +z points at the sun (three world → replay)
      (uA.uToSun.value as THREE.Vector3)
        .setFromMatrixColumn(cam.matrixWorld, 2)
        .transformDirection(new THREE.Matrix4().copy(i.world.matrixWorld).invert());
      (uA.uRsmTol.value as THREE.Vector3).set(1 / Math.max(1e-3, cam.far - cam.near), TOL_BASE, TOL_PER_M);
      (uA.uSunE.value as THREE.Vector3).set(...i.sunE);
      (uA.uMeanAlbedo.value as THREE.Vector3).set(...meanAlbedo);
      const fills = (i.fills ?? []).slice(0, MAX_FILLS);
      fillTex = new THREE.DataTexture(
        fillTable(fills),
        3,
        Math.max(1, fills.length),
        THREE.RGBAFormat,
        THREE.FloatType,
      );
      fillTex.minFilter = fillTex.magFilter = THREE.NearestFilter;
      fillTex.needsUpdate = true;
      uA.uFills.value = fillTex;
      uA.uFillCount.value = fills.length;
      uA.uR.value = R;
      const uB = this.matB.uniforms;
      uB.r6GiIrr.value = gpu.irr;
      uB.r6GiProbe.value = gpu.probe;
      uB.r6GiVol.value = gpu.vol;
      uB.uRad.value = scratch.texture;
      uB.uR.value = R;
      renderer.autoClear = false;
      if (prev.clip.length) renderer.clippingPlanes = prev.clip.map(() => FAR_PLANE);
      // a render target's own viewport / scissor apply when it is bound (renderer.setScissor is the canvas's)
      const draw = (rt: THREE.WebGLRenderTarget, x: number, y: number, w: number, h: number) => {
        rt.scissor.set(x, y, w, h);
        rt.scissorTest = true;
        renderer.setRenderTarget(rt);
        renderer.render(this.quadScene, this.quadCam);
        draws++;
      };
      const bounces = Math.max(1, Math.min(4, Math.round(i.bounces)));
      for (let k = 0; k < bounces; k++) {
        uA.uMulti.value = k > 0 ? 1 : 0;
        for (const s of slices) {
          // A: radiance of this slice's probes
          this.quad.material = this.matA;
          uA.uRow0.value = s.y0;
          for (const r of s.rects) {
            uA.uVol.value = r.vol;
            draw(scratch, r.x * R, (r.y - s.y0) * R, r.w * R, r.h * R);
          }
          // B: their irradiance texels
          this.quad.material = this.matB;
          uB.uRow0.value = s.y0;
          for (const r of s.rects) {
            uB.uVol.value = r.vol;
            draw(this.out, r.x * IT, r.y * IT, r.w * IT, r.h * IT);
          }
        }
      }
      this.out.scissorTest = false;
      const texel = (cam.right - cam.left) / RSM_SIZE;
      this.stats = {
        ms: Math.round((performance.now() - t0) * 10) / 10,
        bounces,
        slices: slices.length,
        draws,
        rsmMeshes,
        rsmTexelM: Math.round(texel * 1000) / 1000,
        size: [irrW, irrH],
        format: 'R11F_G11F_B10F',
        sunE: i.sunE.map((x) => Math.round(x * 1e4) / 1e4) as [number, number, number],
        fills: uA.uFillCount.value as number,
        run: ++this.runs,
        gpuAlbedo: gpuMean,
      };
      return true;
    } finally {
      lightingUniforms.r6RsmMode.value = 0;
      renderer.clippingPlanes = prev.clip;
      renderer.setRenderTarget(prev.rt);
      renderer.setClearColor(prev.clear, prev.alpha);
      renderer.autoClear = prev.autoClear;
      scratch.dispose();
      fillTex?.dispose();
      this.matA.uniforms.uFills.value = null;
      rsm.depthTexture?.dispose();
      rsm.dispose();
      this.quad.material = this.matA;
    }
  }

  /**
   * The map from the sun (RSM): only shadow-casting, opaque, hooked map meshes; everything else in the scene
   * is hidden by material (lights stay in the scene, so no program changes). Returns the meshes drawn.
   */
  private renderRsm(i: SunBounceInput, rsm: THREE.WebGLRenderTarget): number {
    const { renderer, scene, mapRoot, sun } = i;
    sun.shadow.updateMatrices(sun);
    const cam = sun.shadow.camera;
    const hiddenObj: THREE.Object3D[] = [];
    const hiddenMat = new Set<THREE.Material>();
    const mats = (o: THREE.Object3D) => {
      const m = (o as THREE.Mesh).material;
      return m ? (Array.isArray(m) ? m : [m]) : [];
    };
    let drawn = 0;
    const visit = (o: THREE.Object3D) => {
      if (o === mapRoot) {
        o.traverse((c) => {
          const ms = mats(c);
          if (!ms.length || !c.visible) return;
          const ok =
            c.castShadow && ms.every((m) => m.userData.r6Lighting === true && !m.transparent && m.visible);
          if (ok) drawn++;
          else {
            c.visible = false;
            hiddenObj.push(c);
          }
        });
        return;
      }
      for (const m of mats(o)) if (m.visible) hiddenMat.add(m);
      for (const c of o.children) visit(c);
    };
    visit(scene);
    for (const m of hiddenMat) m.visible = false;
    const bg = scene.background;
    const needs = renderer.shadowMap.needsUpdate;
    scene.background = null;
    renderer.shadowMap.needsUpdate = false;
    lightingUniforms.r6RsmMode.value = 1;
    try {
      if (renderer.clippingPlanes.length)
        renderer.clippingPlanes = renderer.clippingPlanes.map(() => FAR_PLANE);
      renderer.setRenderTarget(rsm);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, false);
      renderer.autoClear = false;
      renderer.render(scene, cam);
    } finally {
      lightingUniforms.r6RsmMode.value = 0;
      renderer.shadowMap.needsUpdate = needs;
      scene.background = bg;
      for (const m of hiddenMat) m.visible = true;
      for (const o of hiddenObj) o.visible = true;
    }
    return drawn;
  }

  /** Mean albedo of the sunlit surfaces (rgb): mean(ρ·N·L) / mean(N·L) from the RSM's 1×1 mip. */
  private meanAlbedo(renderer: THREE.WebGLRenderer, rsm: THREE.WebGLRenderTarget): [number, number, number] {
    const fallback = MEAN_ALBEDO_FALLBACK;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const props = renderer.properties.get(rsm.texture) as { __webglTexture?: WebGLTexture };
    const tex = props.__webglTexture;
    if (!tex) return fallback;
    const level = Math.round(Math.log2(RSM_SIZE));
    const fb = gl.createFramebuffer();
    const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, level);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return fallback;
      const px = new Float32Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, px);
      const a = px[3];
      if (!(a > 1e-4)) return fallback;
      return [px[0] / a, px[1] / a, px[2] / a].map((x) => Math.min(0.9, Math.max(0, x))) as [
        number,
        number,
        number,
      ];
    } catch {
      return fallback;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
      gl.deleteFramebuffer(fb);
    }
  }

  /**
   * e2e (unit 60): irradiance E (rgb, GI units) of probe (i, j, k) of volume `vol` in the relit atlas: the
   * tile's 8 × 8 texels, rows bottom-up as stored (null before a run).
   */
  readProbe(renderer: THREE.WebGLRenderer, vol: number, i: number, j: number, k: number): number[] | null {
    const out = this.out;
    const tb = this.volB ? (this.volB.image as { data: Float32Array }).data : null;
    if (!out || !tb) return null;
    const r = vol * 6 * 4;
    const x = (tb[r + 20] + i) * IT;
    const y = (tb[r + 21] + j + k * tb[r + 17]) * IT;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const tex = (renderer.properties.get(out.texture) as { __webglTexture?: WebGLTexture }).__webglTexture;
    if (!tex) return null;
    const fb = gl.createFramebuffer();
    const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
      const px = new Float32Array(IT * IT * 4);
      gl.readPixels(x, y, IT, IT, gl.RGBA, gl.FLOAT, px);
      const e: number[] = [];
      for (let n = 0; n < IT * IT; n++)
        for (let c = 0; c < 3; c++) e.push(2 * Math.PI * px[n * 4 + c] ** BOUNCE_GAMMA);
      return e;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
      gl.deleteFramebuffer(fb);
    }
  }

  /** Drop the relit atlas (the programs stay for the next map). */
  release(): void {
    this.out?.dispose();
    this.out = null;
    this.volB?.dispose();
    this.volB = null;
    this.stats = null;
  }

  dispose(): void {
    this.release();
    this.matA.dispose();
    this.matB.dispose();
    this.quad.geometry.dispose();
  }
}
