/**
 * Destruction on the GPU (unit 35): per-element state textures and the shader patch that reads them.
 *
 * Breakable geometry is merged into chunks like the rest of the map, but every vertex carries the id of
 * its **element** (one intact visual instance or one pre-fractured piece; attribute `r6Elem`, id + 1,
 * 0 = ordinary geometry). Two float textures hold the state the renderer folds from the replay:
 *
 *  element (4 texels):  [mode, tBreak, object, fadeAt] [pivot.xyz, tLand] [v0.xyz, omega] [axis.xyz, fadeDur]
 *     mode 0 = hidden (degenerate, no fragments), 1 = at rest, 2 = flying debris (debris.ts formula,
 *     evaluated from the `r6DTime` uniform = playback time, so seeking is exact)
 *  object (8 texels):   [tileW, tileH, band, thickness] [origin.xyz, 1/texel] [u.xyz, tileX+1] [v.xyz, tileY+1]
 *                       [blast s, t, radius, scorch] [class, 0, 0, 0] [0] [0]
 *     hole tile of a procedural surface in the RG8 hole atlas (holes.ts); tileW = 0 → no holes. Unit 134: the
 *     surface's blast disc (soot) and material class (./edges.ts); the last two texels are spare (a record
 *     never crosses a texture row).
 *
 * Fragment side: inside a hole → discard, with a ragged splintered edge (anisotropic value noise scaled
 * by the hole size), an exposed rim (plaster / wood) around it, and the wall's thickness: procedural
 * chunks render double-sided, and a back face seen through a hole is shaded as the cavity wall
 * (anywhere else back faces are discarded, so an intact wall looks exactly as before).
 *
 * The patch composes with the map material's own `onBeforeCompile` (unit 37 owns those; we never edit
 * them): `destructionVariant(base)` returns a cached clone whose hook runs the base hook first, then ours.
 * It only needs three's standard chunk includes (`common`, `begin_vertex`, `project_vertex`,
 * `clipping_planes_fragment`, optionally `beginnormal_vertex` / `color_fragment`).
 */
import * as THREE from 'three';
import { MATERIAL_SAMPLER_BUDGET, trimMapSamplers } from '../engine/map/materials';
import type { PieceMotion } from './debris';
import {
  type BlastDisc,
  glslFloat as f,
  glslVec3,
  JAG,
  LAYER_COLORS,
  RIM,
  SCORCH,
  type SurfaceClass,
  WOOD_WARMTH,
} from './edges';
import type { Tile } from './holes';

export const DESTRUCTION_SHADER_VERSION = 'r6d-2';
export const ELEM_TEXELS = 4;
export const OBJ_TEXELS = 8;
const TEX_W = 1024;

export const ELEM_MODE = { hidden: 0, rest: 1, flying: 2 } as const;
/** Material variant of a destruction chunk (`DestructionGpu.variant`); `base` = the map material as is. */
export type VariantMode = 'solid' | 'holes';
export type ElemMode = (typeof ELEM_MODE)[keyof typeof ELEM_MODE];

// ── GLSL ──

export const VERTEX_HEADER = /* glsl */ `
uniform highp sampler2D r6DElem;
uniform highp sampler2D r6DObj;
uniform float r6DTime;
uniform vec2 r6DAtlasSize;
attribute float r6Elem;
flat varying vec4 vR6DTile;
flat varying vec2 vR6DBand;
flat varying vec4 vR6DBlast;
varying vec2 vR6DUv;
varying vec2 vR6DSurf;
float r6DHidden = 0.0;
mat3 r6DRot = mat3( 1.0 );
vec3 r6DPivot = vec3( 0.0 );
vec3 r6DOff = vec3( 0.0 );
float r6DScale = 1.0;
vec4 r6DFetch( highp sampler2D tex, int i ) {
	int w = textureSize( tex, 0 ).x;
	return texelFetch( tex, ivec2( i % w, i / w ), 0 );
}
mat3 r6DAxisAngle( vec3 a, float t ) {
	float c = cos( t );
	float s = sin( t );
	float k = 1.0 - c;
	return mat3(
		c + a.x * a.x * k, a.y * a.x * k + a.z * s, a.z * a.x * k - a.y * s,
		a.x * a.y * k - a.z * s, c + a.y * a.y * k, a.z * a.y * k + a.x * s,
		a.x * a.z * k + a.y * s, a.y * a.z * k - a.x * s, c + a.z * a.z * k );
}
void r6DSetup() {
	vR6DTile = vec4( -1.0 );
	vR6DBand = vec2( 0.0 );
	vR6DBlast = vec4( 0.0 );
	vR6DUv = vec2( 0.0 );
	vR6DSurf = vec2( 0.0 );
	int e = int( r6Elem + 0.5 ) - 1;
	if ( e < 0 ) return;
	vec4 e0 = r6DFetch( r6DElem, e * 4 );
	if ( e0.x < 0.5 ) { r6DHidden = 1.0; return; }
	if ( e0.x > 1.5 ) {
		vec4 e1 = r6DFetch( r6DElem, e * 4 + 1 );
		vec4 e2 = r6DFetch( r6DElem, e * 4 + 2 );
		vec4 e3 = r6DFetch( r6DElem, e * 4 + 3 );
		float age = max( r6DTime - e0.y, 0.0 );
		float ft = min( age, e1.w );
		r6DPivot = e1.xyz;
		r6DOff = e2.xyz * ft + vec3( 0.0, 0.0, -4.905 * ft * ft );
		r6DRot = r6DAxisAngle( normalize( e3.xyz ), e2.w * ft );
		if ( e0.w >= 0.0 && age > e0.w ) {
			r6DScale = 1.0 - clamp( ( age - e0.w ) / max( e3.w, 1e-3 ), 0.0, 1.0 );
			if ( r6DScale <= 0.0 ) r6DHidden = 1.0;
		}
		return;
	}
	int o = int( e0.z + 0.5 );
	vec4 o0 = r6DFetch( r6DObj, o * 8 );
	if ( o0.x < 0.5 ) return;
	vec4 o1 = r6DFetch( r6DObj, o * 8 + 1 );
	vec4 o2 = r6DFetch( r6DObj, o * 8 + 2 );
	vec4 o3 = r6DFetch( r6DObj, o * 8 + 3 );
	#ifdef USE_INSTANCING
	vec3 r6p = ( instanceMatrix * vec4( position, 1.0 ) ).xyz;
	#else
	vec3 r6p = position;
	#endif
	vec3 r6r = r6p - o1.xyz;
	vec2 s = vec2( dot( r6r, o2.xyz ), dot( r6r, o3.xyz ) );
	vR6DSurf = s;
	vR6DUv = ( s * o1.w + vec2( o2.w, o3.w ) ) / r6DAtlasSize;
	vR6DTile = vec4( o2.w - 0.5, o3.w - 0.5, o2.w + o0.x - 1.5, o3.w + o0.y - 1.5 ) / r6DAtlasSize.xyxy;
	// unit 134: the blast disc and the surface class (the fragment stage never read the thickness)
	vR6DBlast = r6DFetch( r6DObj, o * 8 + 4 );
	vR6DBand = vec2( o0.z, r6DFetch( r6DObj, o * 8 + 5 ).x );
}
`;

export const VERTEX_MAIN = /* glsl */ `
	r6DSetup();`;
export const VERTEX_NORMAL = /* glsl */ `
	objectNormal = r6DRot * objectNormal;`;
export const VERTEX_BEGIN = /* glsl */ `
	transformed = r6DRot * ( transformed - r6DPivot ) * r6DScale + r6DPivot + r6DOff;`;
/** All vertices of a hidden element land on one point: zero-area triangles, no fragments. */
export const VERTEX_PROJECT = /* glsl */ `
	if ( r6DHidden > 0.5 ) gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );`;

export const FRAGMENT_HEADER = /* glsl */ `
uniform sampler2D r6DAtlas;
uniform float r6DEdges;
flat varying vec4 vR6DTile;
flat varying vec2 vR6DBand;
flat varying vec4 vR6DBlast;
varying vec2 vR6DUv;
varying vec2 vR6DSurf;
float r6DRim = 0.0;
float r6DInside = 0.0;
float r6DCore = 0.0;
float r6DPaper = 0.0;
float r6DHalo = 0.0;
float r6DHash( vec2 p ) {
	p = fract( p * vec2( 123.34, 456.21 ) );
	p += dot( p, p + 45.32 );
	return fract( p.x * p.y );
}
float r6DNoise( vec2 p ) {
	vec2 i = floor( p );
	vec2 f = fract( p );
	vec2 u = f * f * ( 3.0 - 2.0 * f );
	return mix( mix( r6DHash( i ), r6DHash( i + vec2( 1.0, 0.0 ) ), u.x ),
		mix( r6DHash( i + vec2( 0.0, 1.0 ) ), r6DHash( i + vec2( 1.0, 1.0 ) ), u.x ), u.y );
}
// unit 134: value noise with linear steps (faceted: angular chunks rather than blobs)
float r6DNoiseLin( vec2 p ) {
	vec2 i = floor( p );
	vec2 u = fract( p );
	return mix( mix( r6DHash( i ), r6DHash( i + vec2( 1.0, 0.0 ) ), u.x ),
		mix( r6DHash( i + vec2( 0.0, 1.0 ) ), r6DHash( i + vec2( 1.0, 1.0 ) ), u.x ), u.y );
}
// jagged outline offset (metres; > 0 = the wall reaches into the hole), ./edges.ts jagOffset
float r6DJag( vec2 s, float g, float band ) {
	float a = min( max( mix( ${f(JAG.ampMin)}, ${f(JAG.ampMax)}, g ), ${f(JAG.perBand)} * band * g ), ${f(JAG.bandShare)} * band );
	vec2 p = mat2( 0.8, -0.6, 0.6, 0.8 ) * s / max( mix( ${f(JAG.chunkMin)}, ${f(JAG.chunkMax)}, sqrt( g ) ), ${f(JAG.chunkPerAmp)} * a );
	float c = 1.0 - abs( 2.0 * r6DNoiseLin( p ) - 1.0 );
	float m = r6DNoiseLin( p * 2.7 + 17.0 );
	float k = r6DNoise( s * 140.0 );
	float t = c * 0.6 + m * 0.3 + k * 0.1;
	return a * ( t * ${f(1 + JAG.outward)} - ${f(JAG.outward)} );
}
`;

/** Hole test (after clipping planes): discard inside, rim / cavity flags outside. */
export const FRAGMENT_HOLES = /* glsl */ `
	{
		bool r6Back = ! gl_FrontFacing;
		if ( vR6DTile.x >= 0.0 ) {
			vec2 r6m = texture2D( r6DAtlas, clamp( vR6DUv, vR6DTile.xy, vR6DTile.zw ) ).rg;
			float r6sd = ( r6m.r - 0.5 ) * 2.0 * vR6DBand.x;
			float r6amp = mix( 0.004, 0.045, r6m.g );
			float r6edge;
			if ( r6DEdges > 0.5 ) r6edge = r6sd - r6DJag( vR6DSurf, r6m.g, vR6DBand.x );
			else {
				float r6n = r6DNoise( vR6DSurf * vec2( 7.0, 2.5 ) ) * 0.6 + r6DNoise( vR6DSurf * vec2( 29.0, 9.0 ) ) * 0.4;
				r6edge = r6sd + ( r6n - 0.5 ) * 2.0 * r6amp;
			}
			if ( r6edge > 0.0 ) discard;
			#if defined( R6D_FRONT_ONLY ) && ! defined( R6D_DEPTH )
			if ( r6Back ) {
				if ( r6m.r < 0.01 ) discard;
				r6DInside = 1.0;
			}
			#endif
			if ( r6DInside < 0.5 ) {
				if ( r6DEdges > 0.5 ) {
					// exposed layers outside the edge (./edges.ts rimLayers)
					float r6g = r6m.g;
					float r6d = - r6edge;
					float r6wc = mix( ${f(RIM.coreMin)}, ${f(RIM.coreMax)}, r6g ) * ( 0.35 + 1.3 * r6DNoise( vR6DSurf * 55.0 ) );
					float r6wp = r6wc + mix( ${f(RIM.paperMin)}, ${f(RIM.paperMax)}, r6g );
					float r6wh = max( r6wp + 1e-4, min( vR6DBand.x, r6wp + mix( ${f(RIM.haloMin)}, ${f(RIM.haloMax)}, r6g ) ) );
					r6DCore = 1.0 - smoothstep( r6wc * 0.7, r6wc, r6d );
					r6DPaper = ( 1.0 - smoothstep( r6wp * 0.8, r6wp, r6d ) ) * ( 1.0 - r6DCore );
					r6DHalo = 1.0 - smoothstep( r6wp, r6wh, r6d );
					r6DRim = max( r6DCore, max( r6DPaper, r6DHalo ) );
				} else r6DRim = 1.0 - smoothstep( 0.0, 0.015 + 1.2 * r6amp, - r6edge );
			}
		}
		#if defined( R6D_FRONT_ONLY ) && ! defined( R6D_DEPTH )
		else if ( r6Back ) discard;
		#endif
	}
`;

/**
 * Unit 134 (`r6DEdges`): the exposed layers (core, torn face, halo), the cavity in the core's colour, and soot
 * around the surface's blast hole. Colours are linear (./edges.ts LAYER_COLORS).
 */
const FRAGMENT_EDGES = /* glsl */ `
	{
		vec3 r6face = diffuseColor.rgb;
		float r6cls = vR6DBand.y;
		// walls: wood-coloured faces (planks, panelling) splinter, anything else shows gypsum
		float r6wood = r6cls > 1.5 ? 0.0 : r6cls > 0.5 ? 1.0
			: smoothstep( ${f(WOOD_WARMTH.from)}, ${f(WOOD_WARMTH.to)}, ( r6face.r - r6face.b ) / max( r6face.r, 1e-3 ) ) * step( r6face.b, r6face.g );
		float r6grain = r6DNoise( vR6DSurf * 160.0 );
		float r6fibre = r6DNoise( vR6DSurf * vec2( 90.0, 9.0 ) );
		vec3 r6gyp = ${glslVec3(LAYER_COLORS.gypsum)} * mix( 0.82, 1.05, r6grain );
		vec3 r6wd = mix( ${glslVec3(LAYER_COLORS.woodLight)}, ${glslVec3(LAYER_COLORS.woodDark)}, smoothstep( 0.35, 0.85, r6fibre ) );
		vec3 r6core = mix( r6gyp, r6wd, r6wood );
		if ( r6DInside > 0.0 ) diffuseColor.rgb = r6core * ${f(RIM.cavity)};
		else if ( r6DRim > 0.0 ) {
			vec3 r6paper = mix( r6face, ${glslVec3(LAYER_COLORS.paper)}, 0.35 ) * 1.08;
			vec3 r6c = r6face * ( 1.0 - ${f(RIM.haloDark)} * r6DHalo * ( 0.5 + r6grain ) );
			r6c = mix( r6c, r6paper, r6DPaper * ( 1.0 - r6wood * 0.6 ) );
			diffuseColor.rgb = mix( r6c, r6core, r6DCore );
		}
		if ( vR6DBlast.w > 0.0 ) {
			vec2 r6bd = vR6DSurf - vR6DBlast.xy;
			float r6dist = length( r6bd );
			// streaks by direction (no seam: noise over the unit direction), blotches by position
			float r6sn = r6DNoise( r6bd / max( r6dist, 1e-4 ) * 3.0 + r6dist * 2.5 ) * 0.65 + r6DNoise( vR6DSurf * 9.0 ) * 0.35;
			float r6reach = ( ${f(SCORCH.reach)} + ${f(SCORCH.perRadius)} * min( vR6DBlast.z, ${f(SCORCH.maxRadius)} ) ) * ( 0.55 + 0.9 * r6sn );
			float r6soot = vR6DBlast.w * ( 1.0 - smoothstep( 0.0, r6reach, r6dist - vR6DBlast.z ) );
			diffuseColor.rgb = mix( diffuseColor.rgb, ${glslVec3(LAYER_COLORS.soot)}, ${f(SCORCH.dark)} * r6soot );
		}
	}
`;

/** Exposed material at the rim and inside the cavity (after `color_fragment`). Colours are linear. */
export const FRAGMENT_COLOR = /* glsl */ `
	if ( r6DEdges > 0.5 ) {
${FRAGMENT_EDGES}
	} else if ( r6DRim > 0.0 || r6DInside > 0.0 ) {
		float r6g = r6DNoise( vR6DSurf * vec2( 45.0, 7.0 ) );
		vec3 r6exposed = mix( vec3( 0.58, 0.54, 0.47 ), vec3( 0.30, 0.19, 0.09 ), smoothstep( 0.4, 0.8, r6g ) ) * mix( 0.8, 1.1, r6g );
		r6exposed = mix( r6exposed, diffuseColor.rgb * 0.7, 0.25 );
		diffuseColor.rgb = mix( diffuseColor.rgb, r6exposed, max( r6DRim, r6DInside ) * 0.9 );
		diffuseColor.rgb *= 1.0 - 0.45 * r6DInside;
	}
`;

/**
 * Stand-ins for compiling chunk materials before their first draw (`renderer.compileAsync`, which links in
 * parallel; a first draw compiles each program on its own and blocks): one mesh per distinct material and
 * program-relevant mesh shape (instancing, instance colours, shadow receiving, attributes), sharing the
 * chunk's geometry. Nothing is uploaded by a compile.
 */
export function compileProxies(meshes: readonly THREE.Mesh[]): THREE.Group {
  const group = new THREE.Group();
  const seen = new Set<string>();
  for (const m of meshes) {
    const inst = (m as THREE.InstancedMesh).isInstancedMesh === true;
    const colors = inst ? (m as THREE.InstancedMesh).instanceColor : null;
    const attrs = Object.keys(m.geometry.attributes).sort().join(',');
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
      const key = `${mat.uuid}|${inst}|${!!colors}|${m.receiveShadow}|${attrs}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const p = inst ? new THREE.InstancedMesh(m.geometry, mat, 1) : new THREE.Mesh(m.geometry, mat);
      if (colors) (p as THREE.InstancedMesh).instanceColor = colors;
      p.receiveShadow = m.receiveShadow;
      group.add(p);
    }
  }
  return group;
}

export interface PatchShader {
  vertexShader: string;
  fragmentShader: string;
  uniforms: Record<string, THREE.IUniform>;
  defines?: Record<string, unknown>;
}

export interface PatchResult {
  vertex: boolean;
  fragment: boolean;
}

const MAIN_RE = /void\s+main\s*\(\s*\)\s*\{/;

function after(src: string, anchor: string, add: string): string {
  return src.includes(anchor) ? src.replace(anchor, `${anchor}\n${add}`) : src;
}

/**
 * Patch a three.js material shader (vertex: element hide / debris motion / hole coordinates; fragment:
 * holes, and the rim colour when `color_fragment` is present). Returns which stages were patched; a stage
 * whose anchors are missing is left untouched.
 */
export function patchDestructionShader(shader: PatchShader, uniforms: DestructionUniforms): PatchResult {
  let vs = shader.vertexShader;
  let fs = shader.fragmentShader;
  const res: PatchResult = { vertex: false, fragment: false };
  if (
    vs.includes('#include <common>') &&
    MAIN_RE.test(vs) &&
    vs.includes('#include <begin_vertex>') &&
    vs.includes('#include <project_vertex>')
  ) {
    vs = vs.replace('#include <common>', `#include <common>\n${VERTEX_HEADER}`);
    vs = vs.replace(MAIN_RE, (m) => `${m}\n${VERTEX_MAIN}`);
    vs = after(vs, '#include <beginnormal_vertex>', VERTEX_NORMAL);
    vs = after(vs, '#include <begin_vertex>', VERTEX_BEGIN);
    vs = after(vs, '#include <project_vertex>', VERTEX_PROJECT);
    res.vertex = true;
  }
  if (res.vertex && fs.includes('#include <common>') && fs.includes('#include <clipping_planes_fragment>')) {
    fs = fs.replace('#include <common>', `#include <common>\n${FRAGMENT_HEADER}`);
    // `R6D_NO_HOLES` (solid variant): no hole test, so no `discard` and early depth testing stays on
    fs = after(fs, '#include <clipping_planes_fragment>', `#ifndef R6D_NO_HOLES\n${FRAGMENT_HOLES}\n#endif`);
    fs = after(
      fs,
      '#include <color_fragment>',
      `#if ! defined( R6D_DEPTH ) && ! defined( R6D_NO_HOLES )\n${FRAGMENT_COLOR}\n#endif`,
    );
    res.fragment = true;
  }
  shader.vertexShader = vs;
  shader.fragmentShader = fs;
  Object.assign(shader.uniforms, uniforms);
  return res;
}

export interface DestructionUniforms {
  [k: string]: THREE.IUniform;
  r6DElem: THREE.IUniform<THREE.Texture>;
  r6DObj: THREE.IUniform<THREE.Texture>;
  r6DAtlas: THREE.IUniform<THREE.Texture>;
  r6DAtlasSize: THREE.IUniform<THREE.Vector2>;
  r6DTime: THREE.IUniform<number>;
  /** Unit 134 switch `holeEdges`: 1 = jagged edges, exposed layers and soot; 0 = the unit 35 rim. */
  r6DEdges: THREE.IUniform<number>;
}

// ── GPU state ──

function floatTexture(texels: number): { tex: THREE.DataTexture; data: Float32Array } {
  const h = Math.max(1, Math.ceil(Math.max(1, texels) / TEX_W));
  const data = new Float32Array(TEX_W * h * 4);
  const tex = new THREE.DataTexture(data, TEX_W, h, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return { tex, data };
}

/** Full uploads beyond this many dirty records (cheaper than many sub-uploads). */
const RANGE_LIMIT = 1024;

class DirtyTexture {
  readonly tex: THREE.DataTexture;
  readonly data: Float32Array;
  private uploaded = false;
  private dirty = new Set<number>();
  private full = false;

  constructor(
    texels: number,
    private readonly stride: number,
  ) {
    const t = floatTexture(texels);
    this.tex = t.tex;
    this.data = t.data;
    this.tex.onUpdate = () => {
      this.uploaded = true;
    };
  }

  mark(record: number): void {
    if (this.full) return;
    this.dirty.add(record);
    if (this.dirty.size > RANGE_LIMIT) this.full = true;
  }

  /** Queue the upload of everything marked since the last flush. Returns whether anything was queued. */
  flush(): boolean {
    if (!this.full && !this.dirty.size) return false;
    const t = this.tex;
    t.clearUpdateRanges();
    if (this.uploaded && !this.full) {
      // ranges are in array components; a record (stride texels) never crosses a row (TEX_W % stride = 0)
      for (const r of this.dirty) t.addUpdateRange(r * this.stride * 4, this.stride * 4);
    }
    t.needsUpdate = true;
    this.dirty.clear();
    this.full = false;
    return true;
  }
}

export interface ElemFlight {
  tBreak: number;
  pivot: [number, number, number];
  motion: PieceMotion;
}

/**
 * State textures + uniforms shared by every destruction material of one loaded map. The loader creates it
 * (intact elements at rest, pieces hidden), the destruction system writes it.
 */
export class DestructionGpu {
  readonly uniforms: DestructionUniforms;
  private elems: DirtyTexture;
  private objs: DirtyTexture;
  /** Atlas texture (RG8), created with the first hole tile. */
  private atlas: THREE.DataTexture | null = null;
  private atlasStaging: THREE.DataTexture | null = null;
  private atlasUploaded = false;
  private readonly placeholder: THREE.DataTexture;
  /** Per base material: variants by key (see `variant`). */
  private variants = new Map<THREE.Material, Map<string, THREE.Material>>();
  private depth = new Map<VariantMode, THREE.MeshDepthMaterial>();
  /** Shadow-pass compile stand-ins (`depthStandIn`). */
  private standIns: THREE.MeshDepthMaterial[] = [];
  /** Patch outcome of the first compiled variant (diagnostics). */
  patchResult: PatchResult | null = null;

  constructor(
    readonly elemCount: number,
    readonly objCount: number,
  ) {
    this.elems = new DirtyTexture(elemCount * ELEM_TEXELS, ELEM_TEXELS);
    this.objs = new DirtyTexture(objCount * OBJ_TEXELS, OBJ_TEXELS);
    this.placeholder = new THREE.DataTexture(
      new Uint8Array(4 * 2),
      2,
      2,
      THREE.RGFormat,
      THREE.UnsignedByteType,
    );
    this.placeholder.needsUpdate = true;
    this.uniforms = {
      r6DElem: { value: this.elems.tex },
      r6DObj: { value: this.objs.tex },
      r6DAtlas: { value: this.placeholder },
      r6DAtlasSize: { value: new THREE.Vector2(2, 2) },
      r6DTime: { value: 0 },
      r6DEdges: { value: 1 },
    };
  }

  /** Raw element record (16 floats). */
  elemRecord(e: number): Float32Array {
    return this.elems.data.subarray(e * 16, e * 16 + 16);
  }

  setElem(e: number, mode: ElemMode, object: number, flight?: ElemFlight): void {
    if (e < 0 || e >= this.elemCount) return;
    const d = this.elems.data;
    const o = e * 16;
    d[o] = mode;
    d[o + 2] = object;
    if (mode === ELEM_MODE.flying && flight) {
      const m = flight.motion;
      d[o + 1] = flight.tBreak;
      d[o + 3] = m.fadeAt;
      d[o + 4] = flight.pivot[0];
      d[o + 5] = flight.pivot[1];
      d[o + 6] = flight.pivot[2];
      d[o + 7] = m.tLand;
      d[o + 8] = m.v0[0];
      d[o + 9] = m.v0[1];
      d[o + 10] = m.v0[2];
      d[o + 11] = m.omega;
      d[o + 12] = m.axis[0];
      d[o + 13] = m.axis[1];
      d[o + 14] = m.axis[2];
      d[o + 15] = m.fadeDur;
    } else {
      d[o + 1] = 0;
      d[o + 3] = -1;
      d.fill(0, o + 4, o + 16);
      d[o + 14] = 1; // valid axis
    }
    this.elems.mark(e);
  }

  /**
   * Point an object at its hole tile (null = no holes). `edges` (unit 134): the surface's blast disc in its
   * own coordinates (soot) and its material class (./edges.ts).
   */
  setObjTile(obj: number, tile: Tile | null, edges?: { blast: BlastDisc | null; cls: SurfaceClass }): void {
    if (obj < 0 || obj >= this.objCount) return;
    const d = this.objs.data;
    const o = obj * OBJ_TEXELS * 4;
    d.fill(0, o, o + OBJ_TEXELS * 4);
    if (tile) {
      const fr = tile.frame;
      d.set([tile.w, tile.h, tile.band, fr.thickness], o);
      d.set([fr.origin[0], fr.origin[1], fr.origin[2], 1 / tile.texel], o + 4);
      d.set([fr.u[0], fr.u[1], fr.u[2], tile.x + 1], o + 8);
      d.set([fr.v[0], fr.v[1], fr.v[2], tile.y + 1], o + 12);
      if (edges?.blast) d.set(edges.blast, o + 16);
      d[o + 20] = edges?.cls ?? 0;
    }
    this.objs.mark(obj);
  }

  /** Raw object record (OBJ_TEXELS × 4 floats). */
  objRecord(obj: number): Float32Array {
    const o = obj * OBJ_TEXELS * 4;
    return this.objs.data.subarray(o, o + OBJ_TEXELS * 4);
  }

  /** Unit 134 switch: jagged edges, exposed layers and soot (a uniform: no program changes). */
  setEdges(on: boolean): void {
    this.uniforms.r6DEdges.value = on ? 1 : 0;
  }

  /** Bind (or create) the atlas texture over `data` (size × size RG8). */
  bindAtlas(data: Uint8Array, size: number): void {
    if (this.atlas && this.atlas.image.data === data) return;
    this.atlas?.dispose();
    const tex = new THREE.DataTexture(data, size, size, THREE.RGFormat, THREE.UnsignedByteType);
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.unpackAlignment = 1;
    tex.needsUpdate = true;
    this.atlasUploaded = false;
    tex.onUpdate = () => {
      this.atlasUploaded = true;
    };
    this.atlas = tex;
    // staging texture over the same bytes: only ever used as a copyTextureToTexture source (never
    // uploaded itself), so three reads its CPU data with a sub-rectangle
    this.atlasStaging = new THREE.DataTexture(data, size, size, THREE.RGFormat, THREE.UnsignedByteType);
    this.atlasStaging.unpackAlignment = 1;
    this.uniforms.r6DAtlas.value = tex;
    this.uniforms.r6DAtlasSize.value.set(size, size);
  }

  /** Upload changed atlas rectangles (sub-uploads once the atlas is on the GPU). */
  updateAtlas(rects: [number, number, number, number][], renderer?: THREE.WebGLRenderer): void {
    const tex = this.atlas;
    if (!tex || !rects.length) return;
    const canCopy =
      this.atlasUploaded &&
      !!renderer &&
      typeof renderer.copyTextureToTexture === 'function' &&
      !!this.atlasStaging &&
      rects.length <= 64;
    if (!canCopy) {
      tex.needsUpdate = true;
      return;
    }
    const box = new THREE.Box2();
    const at = new THREE.Vector2();
    for (const [x, y, w, h] of rects) {
      box.min.set(x, y);
      box.max.set(x + w, y + h);
      at.set(x, y);
      renderer.copyTextureToTexture(this.atlasStaging as THREE.DataTexture, tex, box, at);
    }
  }

  /** Queue texture uploads for everything changed. */
  flush(): void {
    this.elems.flush();
    this.objs.flush();
  }

  setTime(t: number): void {
    this.uniforms.r6DTime.value = t;
  }

  /**
   * Destruction variant of a map material (cached).
   *  - `solid`: element visibility and debris motion only (vertex stage). No hole test, so no `discard`:
   *    early depth testing and the base side stay as they are.
   *  - `holes`: plus the hole test; procedural surfaces become double-sided with back-face cavity shading.
   */
  variant(base: THREE.Material, mode: VariantMode, procedural = false): THREE.Material {
    let v = this.variants.get(base);
    if (!v) {
      v = new Map();
      this.variants.set(base, v);
    }
    const frontOnly = mode === 'holes' && procedural && base.side === THREE.FrontSide;
    const key = `${mode === 'holes' ? 'H' : 'S'}${frontOnly ? 'F' : ''}`;
    const have = v.get(key);
    if (have) return have;
    const mat = base.clone();
    const b = base as THREE.Material & { defines?: Record<string, unknown> };
    const defines: Record<string, unknown> = { ...(b.defines ?? {}) };
    (mat as THREE.Material & { defines?: Record<string, unknown> }).defines = defines;
    mat.userData = { ...base.userData, destruction: mode };
    mat.name = `${base.name}+destr${key}`;
    if (mode === 'solid') defines.R6D_NO_HOLES = '';
    // the hole atlas is one more fragment sampler: a map material already at its budget gives up an extra
    else trimMapSamplers(mat, MATERIAL_SAMPLER_BUDGET - 1);
    if (frontOnly) {
      mat.side = THREE.DoubleSide;
      mat.shadowSide = base.shadowSide ?? THREE.BackSide;
      defines.R6D_FRONT_ONLY = '';
    }
    composePatch(mat, base, this, `${DESTRUCTION_SHADER_VERSION}${key}`);
    v.set(key, mat);
    return mat;
  }

  /** Shadow-pass material for destruction chunks (hidden elements, debris motion; holes in `holes` mode). */
  depthMaterial(mode: VariantMode = 'holes'): THREE.MeshDepthMaterial {
    const have = this.depth.get(mode);
    if (have) return have;
    const m = this.makeDepth(mode);
    this.depth.set(mode, m);
    return m;
  }

  private makeDepth(mode: VariantMode): THREE.MeshDepthMaterial {
    const m = new THREE.MeshDepthMaterial();
    m.defines = { ...(m.defines ?? {}), R6D_DEPTH: '', ...(mode === 'solid' ? { R6D_NO_HOLES: '' } : {}) };
    m.name = `destruction-depth-${mode}`;
    composePatch(m, null, this, `${DESTRUCTION_SHADER_VERSION}-depth${mode === 'holes' ? 'H' : 'S'}`);
    return m;
  }

  /**
   * Unit 110: a new depth material whose programs are those of `depthMaterial(mode)` (`null`: three's own
   * shadow-pass depth material), for compiling a shadow-pass program ahead (./depthWarm.ts). three shares
   * programs by cache key, so the stand-in's program is the one the shadow pass later finds. Kept (and its
   * programs with it) until the map is disposed.
   */
  depthStandIn(mode: VariantMode | null): THREE.MeshDepthMaterial {
    const m = mode ? this.makeDepth(mode) : new THREE.MeshDepthMaterial();
    m.userData.r6ShadowDepth = true;
    this.standIns.push(m);
    return m;
  }

  dispose(): void {
    this.elems.tex.dispose();
    this.objs.tex.dispose();
    this.atlas?.dispose();
    this.placeholder.dispose();
    for (const v of this.variants.values()) for (const m of v.values()) m.dispose();
    this.variants.clear();
    for (const m of this.depth.values()) m.dispose();
    this.depth.clear();
    for (const m of this.standIns) m.dispose();
    this.standIns = [];
  }
}

/** Run `base`'s onBeforeCompile (if any) then the destruction patch; extend its program cache key. */
export function composePatch(
  mat: THREE.Material,
  base: THREE.Material | null,
  gpu: DestructionGpu,
  key: string,
): void {
  const prev = base?.onBeforeCompile;
  const prevKey = base?.customProgramCacheKey;
  const hasPrev = !!prev && prev !== THREE.Material.prototype.onBeforeCompile;
  mat.onBeforeCompile = function (shader, renderer) {
    if (hasPrev) prev?.call(this, shader, renderer);
    const r = patchDestructionShader(shader as unknown as PatchShader, gpu.uniforms);
    if (!gpu.patchResult || !r.vertex) gpu.patchResult = r;
    if (!r.vertex) console.warn(`[destruction] ${mat.name}: shader anchors missing, breakables cannot hide`);
  };
  mat.customProgramCacheKey = function () {
    const k = hasPrev && prevKey ? prevKey.call(this) : '';
    return `${k}|${key}`;
  };
}
