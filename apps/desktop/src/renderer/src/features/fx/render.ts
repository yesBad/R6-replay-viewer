/**
 * GPU side of the fx system (unit 42):
 *  - `ParticleBatch`: one instanced draw for every particle. Camera-facing (or velocity-stretched) quads
 *    from one sprite atlas (unit 42's procedural 4×4 tiles, or unit 44's 16×16 atlas of the game's own
 *    sprites with the procedural tiles in cells 0–15; flipbook particles blend two cells), premultiplied-alpha blending so alpha-blended smoke and additive fire share
 *    one sorted draw (additive particles write alpha 0). Smoke / dust are lit by the scene's hemisphere +
 *    sun (sampled from the scene lights) and by the fx point lights; fog and floor clipping like the map.
 *    No depth texture exists in the single-pass renderer, so instead of depth-fade soft particles the
 *    puffs fade near the camera and keep their lower edge above the floor.
 *  - `LightPool`: a fixed number of effect-light slots given to the brightest muzzle flashes / blasts / fires
 *    each frame. Unit 63: the slots are the lighting hook's (`lightingUniforms.r6FxLights`, a compile-time
 *    count in every hooked program, so a flash never recompiles anything), not three.js PointLights: each
 *    carries a visibility term from the GI probes (`occlusion.ts`) so a flash stops at walls.
 *  - `ScreenOverlay`: full-screen quad for being inside smoke and the stun white-out.
 */
import * as THREE from 'three';
import { FX_LIGHT_PROBES, FX_LIGHT_SLOTS, FX_LIGHT_STRIDE, lightingUniforms } from '../engine/lightingShader';
import { ATLAS_GRID, ATLAS_PX, AtlasBuilder, mergeProcedural } from './atlas';
import type { Particle, Sink } from './emit';
import type { LightOcclusion } from './occlusion';

export const STRIDE = 20;
export const LIGHTS = FX_LIGHT_SLOTS;

/** Particle vertex shader (exported for the winding test). */
export const PARTICLE_VS = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
#include <clipping_planes_pars_vertex>
attribute vec4 a0; // xyz, rotation
attribute vec4 a1; // width, height, tile, additive
attribute vec4 a2; // rgba
attribute vec4 a3; // streak xyz (replay frame), lit
attribute vec4 a4; // sun visibility, second cell (flipbook), blend towards it
uniform float uGrid;
uniform float uRows;
uniform float uShow;
uniform vec3 uSky;
uniform vec3 uGround;
uniform vec3 uSunCol;
uniform vec3 uSunDir;
uniform vec3 uPLPos[${LIGHTS}];
uniform vec4 uPLCol[${LIGHTS}];
varying vec2 vUv;
varying vec2 vUv2;
varying float vBlend;
varying vec4 vCol;
varying float vAdd;
void main() {
  vec4 mvPosition = modelViewMatrix * vec4( a0.xyz, 1.0 );
  float centerDepth = -mvPosition.z;
  vec2 c = position.xy;
  vec3 sv = ( modelViewMatrix * vec4( a3.xyz, 0.0 ) ).xyz;
  float sl = length( sv.xy );
  vec2 off;
  vec2 nrm;
  if ( sl > 1e-5 ) {
    vec2 ax = sv.xy / sl;
    // (ay, ax) must keep the quad's winding (det +1): the material culls back faces, and the other
    // perpendicular (-ax.y, ax.x) turned every streak into a back face (unit 52: streaks never drew)
    vec2 ay = vec2( ax.y, -ax.x );
    off = ax * c.y * 0.5 * ( a1.y + sl ) + ay * c.x * 0.5 * a1.x;
    nrm = c;
  } else {
    float cs = cos( a0.w );
    float sn = sin( a0.w );
    nrm = vec2( c.x * cs - c.y * sn, c.x * sn + c.y * cs );
    off = nrm * 0.5 * a1.xy;
  }
  mvPosition.xy += off;
  float size = max( a1.x, a1.y );
  vec4 col = a2;
  // no depth texture: fade sprites that reach the camera instead of letting them slice through it
  col.a *= smoothstep( 0.08, 0.15 + size * 0.55, centerDepth );
  if ( a3.w > 0.0 ) {
    vec3 nv = normalize( vec3( nrm * 0.85, 0.75 ) );
    vec3 nw = normalize( ( vec4( nv, 0.0 ) * viewMatrix ).xyz );
    vec3 light = mix( uGround, uSky, nw.y * 0.5 + 0.5 );
    light += uSunCol * max( 0.0, dot( nw, uSunDir ) ) * a4.x;
    vec3 wp = ( modelMatrix * vec4( a0.xyz, 1.0 ) ).xyz;
    for ( int i = 0; i < ${LIGHTS}; i++ ) {
      vec3 L = uPLPos[ i ] - wp;
      float d2 = dot( L, L );
      float r = uPLCol[ i ].w;
      float win = clamp( 1.0 - d2 / max( r * r, 1e-4 ), 0.0, 1.0 );
      float lam = 0.55 + 0.45 * dot( nw, L * inversesqrt( d2 + 1e-4 ) );
      light += uPLCol[ i ].rgb * lam * win * win / ( d2 + 0.6 );
    }
    col.rgb *= mix( vec3( 1.0 ), light * RECIPROCAL_PI, a3.w );
  }
  vCol = col;
  vAdd = a1.w;
  vec2 uv = mix( vec2( 0.012 ), vec2( 0.988 ), c * 0.5 + 0.5 );
  vec2 cells = vec2( uGrid, uRows );
  vUv = ( vec2( mod( a1.z, uGrid ), floor( a1.z / uGrid ) ) + uv ) / cells;
  vUv2 = ( vec2( mod( a4.y, uGrid ), floor( a4.y / uGrid ) ) + uv ) / cells;
  vBlend = a4.z;
  gl_Position = projectionMatrix * mvPosition;
  if ( uShow < 0.5 ) gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 ); // other cameras (minimap): clipped
  #include <clipping_planes_vertex>
  #include <fog_vertex>
}
`;

const FS = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
#include <clipping_planes_pars_fragment>
uniform sampler2D uAtlas;
varying vec2 vUv;
varying vec2 vUv2;
varying float vBlend;
varying vec4 vCol;
varying float vAdd;
void main() {
  #include <clipping_planes_fragment>
  vec4 tex = texture2D( uAtlas, vUv );
  if ( vBlend > 0.004 ) tex = mix( tex, texture2D( uAtlas, vUv2 ), vBlend );
  float a = tex.a * vCol.a;
  if ( a < 0.002 ) discard;
  gl_FragColor = vec4( vCol.rgb * tex.rgb, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
    #else
      float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
    #endif
    gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor * ( 1.0 - vAdd ), fogFactor );
  #endif
  gl_FragColor = vec4( gl_FragColor.rgb * a, a * ( 1.0 - vAdd ) );
}
`;

/** Scene lighting sampled for the particles (three world frame). */
export interface SceneLight {
  sky: THREE.Color;
  ground: THREE.Color;
  sunColor: THREE.Color;
  sunDir: THREE.Vector3;
}

/** Sum the scene's hemisphere / ambient / directional lights (not the fx pool). */
export function sampleSceneLight(
  scene: THREE.Object3D,
  exclude: Set<THREE.Object3D>,
  out: SceneLight,
): SceneLight {
  out.sky.setRGB(0, 0, 0);
  out.ground.setRGB(0, 0, 0);
  out.sunColor.setRGB(0, 0, 0);
  let best = 0;
  const p = new THREE.Vector3();
  const q = new THREE.Vector3();
  // skip whole subtrees (the replay world holds the map: thousands of nodes, no scene lights)
  const visit = (o: THREE.Object3D): void => {
    if (!o.visible || exclude.has(o)) return;
    for (const c of o.children) visit(c);
    const l = o as THREE.Light;
    if (!l.isLight) return;
    if ((l as THREE.HemisphereLight).isHemisphereLight) {
      const h = l as THREE.HemisphereLight;
      out.sky.add(h.color.clone().multiplyScalar(h.intensity));
      out.ground.add(h.groundColor.clone().multiplyScalar(h.intensity));
    } else if ((l as THREE.AmbientLight).isAmbientLight) {
      const c = l.color.clone().multiplyScalar(l.intensity);
      out.sky.add(c);
      out.ground.add(c);
    } else if ((l as THREE.DirectionalLight).isDirectionalLight) {
      const d = l as THREE.DirectionalLight;
      out.sunColor.add(d.color.clone().multiplyScalar(d.intensity));
      if (d.intensity > best) {
        best = d.intensity;
        d.getWorldPosition(p);
        d.target.getWorldPosition(q);
        out.sunDir.copy(p.sub(q)).normalize();
      }
    }
  };
  visit(scene);
  if (out.sky.r + out.sky.g + out.sky.b === 0) {
    out.sky.setRGB(1.2, 1.25, 1.35);
    out.ground.setRGB(0.8, 0.75, 0.7);
  }
  return out;
}

export interface PointLightReq {
  /** Replay-frame position. */
  pos: [number, number, number];
  color: readonly [number, number, number];
  intensity: number;
  radius: number;
  /** Selection weight (brightness as seen from the camera). */
  weight: number;
  /** Unit 59: the game's candela this frame, when the light is on the map's lamp scale (test hook). */
  cd?: number;
  /** Unit 63 (test hook): the effect's kind and id, or `muzzle`. */
  kind?: string;
  id?: number;
}

/** Unit 63: an effect light in a slot this frame, with its visibility probes (null: no term). */
export interface FxLightSlot {
  req: PointLightReq;
  occ: LightOcclusion | null;
}

export class ParticleBatch implements Sink {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly buf: THREE.InstancedInterleavedBuffer;
  private readonly staging: Float32Array;
  private readonly depth: Float32Array;
  private order: Uint32Array;
  private readonly atlas: AtlasBuilder;
  private tex: THREE.DataTexture;
  /** Game sprite atlas waiting for the procedural tiles (cells 0–15) before it replaces the texture. */
  private pending: { data: Uint8Array; px: number; grid: number; rows: number } | null = null;
  /** Cells per atlas side of the texture in use (4 procedural, 16 with the game sprites). */
  grid = ATLAS_GRID;
  count = 0;
  dropped = 0;
  /** Camera position and forward in the replay frame (for back-to-front sorting). */
  readonly camPos = new THREE.Vector3();
  readonly camFwd = new THREE.Vector3(0, 1, 0);
  /** Only this camera draws the particles (the tactical minimap renders the same scene from above). */
  mainCamera: THREE.Camera | null = null;

  constructor(readonly capacity: number) {
    this.staging = new Float32Array(capacity * STRIDE);
    this.depth = new Float32Array(capacity);
    this.order = new Uint32Array(capacity);
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3),
    );
    this.geo.setIndex([0, 1, 2, 0, 2, 3]);
    this.buf = new THREE.InstancedInterleavedBuffer(new Float32Array(capacity * STRIDE), STRIDE, 1);
    this.buf.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < 5; i++)
      this.geo.setAttribute(`a${i}`, new THREE.InterleavedBufferAttribute(this.buf, 4, i * 4));
    this.geo.instanceCount = 0;
    this.atlas = new AtlasBuilder();
    this.tex = new THREE.DataTexture(this.atlas.data, ATLAS_PX, ATLAS_PX, THREE.RGBAFormat);
    this.tex.generateMipmaps = true;
    this.tex.minFilter = THREE.LinearMipmapLinearFilter;
    this.tex.magFilter = THREE.LinearFilter;
    this.tex.colorSpace = THREE.NoColorSpace;
    this.material = new THREE.ShaderMaterial({
      name: 'fx-particles',
      vertexShader: PARTICLE_VS,
      fragmentShader: FS,
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        {
          uAtlas: { value: null },
          uGrid: { value: ATLAS_GRID },
          uRows: { value: ATLAS_GRID },
          uShow: { value: 1 },
          uSky: { value: new THREE.Color(1.2, 1.25, 1.35) },
          uGround: { value: new THREE.Color(0.8, 0.75, 0.7) },
          uSunCol: { value: new THREE.Color(0, 0, 0) },
          uSunDir: { value: new THREE.Vector3(0, 1, 0) },
          uPLPos: { value: Array.from({ length: LIGHTS }, () => new THREE.Vector3()) },
          uPLCol: { value: Array.from({ length: LIGHTS }, () => new THREE.Vector4()) },
        },
      ]),
      transparent: true,
      depthWrite: false,
      depthTest: true,
      fog: true,
      clipping: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.material.uniforms.uAtlas.value = this.tex;
    this.mesh = new THREE.Mesh(this.geo, this.material);
    this.mesh.name = 'fx-particles';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 20;
    this.mesh.raycast = () => {};
    this.mesh.onBeforeRender = (_r, _s, cam) => {
      this.material.uniforms.uShow.value = !this.mainCamera || cam === this.mainCamera ? 1 : 0;
      this.material.uniformsNeedUpdate = true;
    };
  }

  /**
   * Paint more procedural tiles (a few ms per frame until done). Returns true on the frame the game sprite
   * atlas (`queueLibraryAtlas`) replaced the texture: the caller switches the sprite table at the same time.
   */
  buildAtlas(budgetMs = 6): boolean {
    if (this.atlas.step(budgetMs)) this.tex.needsUpdate = true;
    if (!this.pending || !this.atlas.done) return false;
    const { data, px, grid, rows } = this.pending;
    this.pending = null;
    mergeProcedural(this.atlas.data, data, grid);
    // unit 52: the library atlas may be taller than wide (grid columns × rows cells)
    const tex = new THREE.DataTexture(data, px, (px / grid) * rows, THREE.RGBAFormat);
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    this.tex.dispose();
    this.tex = tex;
    this.grid = grid;
    this.material.uniforms.uAtlas.value = tex;
    this.material.uniforms.uGrid.value = grid;
    this.material.uniforms.uRows.value = rows;
    return true;
  }

  /** Queue the game sprite atlas (RGBA8, rows bottom-up, `grid` columns × `rows` cells; cells 0–15 free). */
  queueLibraryAtlas(data: Uint8Array, px: number, grid: number, rows = grid): void {
    this.pending = { data, px, grid, rows };
  }

  /** A library atlas is queued but not in use yet. */
  get libraryPending(): boolean {
    return this.pending !== null;
  }

  get atlasMs(): number {
    return this.atlas.ms;
  }

  get atlasDone(): boolean {
    return this.atlas.done;
  }

  /** FNV-1a over this frame's particles in emission order (e2e seek-exactness checks; not per frame). */
  checksum(): string {
    const bytes = new Uint8Array(this.staging.buffer, 0, this.count * STRIDE * 4);
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
    return `${this.count}:${h.toString(16)}`;
  }

  /** Test (unit 52): copies of the staged particle records of this frame (STRIDE floats each). */
  records(): number[][] {
    const out: number[][] = [];
    for (let i = 0; i < this.count; i++) out.push([...this.staging.subarray(i * STRIDE, (i + 1) * STRIDE)]);
    return out;
  }

  begin(): void {
    this.count = 0;
    this.dropped = 0;
  }

  push(p: Particle): boolean {
    if (this.count >= this.capacity) {
      this.dropped++;
      return false;
    }
    const o = this.count * STRIDE;
    const s = this.staging;
    s[o] = p.x;
    s[o + 1] = p.y;
    s[o + 2] = p.z;
    s[o + 3] = p.rot;
    s[o + 4] = p.w;
    s[o + 5] = p.h;
    s[o + 6] = p.tile;
    s[o + 7] = p.add;
    s[o + 8] = p.r;
    s[o + 9] = p.g;
    s[o + 10] = p.b;
    s[o + 11] = p.a;
    s[o + 12] = p.sx;
    s[o + 13] = p.sy;
    s[o + 14] = p.sz;
    s[o + 15] = p.lit;
    s[o + 16] = p.sun;
    s[o + 17] = p.tile2;
    s[o + 18] = p.blend;
    s[o + 19] = 0;
    const cp = this.camPos;
    const cf = this.camFwd;
    this.depth[this.count] = (p.x - cp.x) * cf.x + (p.y - cp.y) * cf.y + (p.z - cp.z) * cf.z;
    this.count++;
    return true;
  }

  /** Sort back to front and upload. */
  end(): void {
    const n = this.count;
    const ord = this.order;
    for (let i = 0; i < n; i++) ord[i] = i;
    const d = this.depth;
    const view = ord.subarray(0, n);
    view.sort((a, b) => d[b] - d[a]);
    const dst = this.buf.array as Float32Array;
    for (let i = 0; i < n; i++) {
      const src = view[i] * STRIDE;
      dst.set(this.staging.subarray(src, src + STRIDE), i * STRIDE);
    }
    this.buf.clearUpdateRanges();
    if (n) this.buf.addUpdateRange(0, n * STRIDE);
    this.buf.needsUpdate = n > 0;
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
  }

  setSceneLight(l: SceneLight): void {
    const u = this.material.uniforms;
    (u.uSky.value as THREE.Color).copy(l.sky);
    (u.uGround.value as THREE.Color).copy(l.ground);
    (u.uSunCol.value as THREE.Color).copy(l.sunColor);
    (u.uSunDir.value as THREE.Vector3).copy(l.sunDir);
  }

  /**
   * The effect lights for particle shading. `toWorld` maps a replay-frame position to three's world frame
   * (the particle shader lights in world space).
   */
  setPointLights(slots: readonly FxLightSlot[], toWorld: (v: THREE.Vector3) => THREE.Vector3): void {
    const pos = this.material.uniforms.uPLPos.value as THREE.Vector3[];
    const col = this.material.uniforms.uPLCol.value as THREE.Vector4[];
    for (let i = 0; i < LIGHTS; i++) {
      const r = slots[i]?.req;
      if (!r || r.intensity <= 0) {
        col[i].set(0, 0, 0, 1);
        continue;
      }
      toWorld(pos[i].set(r.pos[0], r.pos[1], r.pos[2]));
      col[i].set(
        r.color[0] * r.intensity,
        r.color[1] * r.intensity,
        r.color[2] * r.intensity,
        r.radius || 20,
      );
    }
  }

  dispose(): void {
    this.geo.dispose();
    this.material.dispose();
    this.tex.dispose();
  }
}

/**
 * The effect-light slots (unit 63). `assign` gives them to the highest-weight requests and writes
 * `lightingUniforms.r6FxLights` (layout: `FX_LIGHT_STRIDE` in engine/lightingShader.ts); the fx system sets
 * `r6FxCount` per render (the main camera only). `data` is the uniform's array by default; tests pass their
 * own.
 */
export class LightPool {
  /** This frame's slots, in slot order. */
  readonly slots: FxLightSlot[] = [];
  active = 0;

  constructor(
    readonly n = LIGHTS,
    private readonly data: Float32Array = lightingUniforms.r6FxLights.value,
  ) {}

  /**
   * Give the slots to the highest-weight requests. `occlusion` (unit 63) picks a light's visibility probes
   * (null or absent: the light has no visibility term).
   */
  assign(reqs: PointLightReq[], occlusion?: (r: PointLightReq) => LightOcclusion | null): void {
    reqs.sort((a, b) => b.weight - a.weight);
    const a = this.data;
    a.fill(0);
    this.slots.length = 0;
    this.active = 0;
    const n = Math.min(this.n, FX_LIGHT_SLOTS);
    for (let i = 0; i < n; i++) {
      const r = reqs[i];
      if (!r) break;
      const occ = occlusion?.(r) ?? null;
      const o = i * FX_LIGHT_STRIDE * 4;
      a[o] = r.pos[0];
      a[o + 1] = r.pos[1];
      a[o + 2] = r.pos[2];
      a[o + 3] = r.radius;
      a[o + 4] = r.color[0] * r.intensity;
      a[o + 5] = r.color[1] * r.intensity;
      a[o + 6] = r.color[2] * r.intensity;
      a[o + 7] = occ ? occ.vol + 64 * (occ.split ?? 0) : -1;
      for (let k = 0; k < FX_LIGHT_PROBES; k++) {
        const p = occ?.probes[k];
        if (!p) continue;
        const q = o + (2 + k) * 4;
        a[q] = p.local[0];
        a[q + 1] = p.local[1];
        a[q + 2] = p.local[2];
        a[q + 3] = p.w;
        const t = o + (2 + FX_LIGHT_PROBES + (k >> 1)) * 4 + (k & 1) * 2;
        a[t] = p.tile[0];
        a[t + 1] = p.tile[1];
      }
      this.slots.push({ req: r, occ });
      this.active++;
    }
  }

  dispose(): void {
    this.data.fill(0);
    this.slots.length = 0;
    this.active = 0;
  }
}

const OVERLAY_VS = /* glsl */ `
void main() {
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const OVERLAY_FS = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
void main() {
  gl_FragColor = vec4( uColor, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4( gl_FragColor.rgb * uAlpha, uAlpha );
}
`;

/**
 * Unit 114: a stand-in drawing `src`'s geometry with its material, for compiling its programs ahead (never drawn,
 * never added to the scene). The real meshes are hidden until their first effect, and the overlay is a scene
 * child the scene sweep never visits, so their programs were built in the frame of the first smoke or stun.
 */
export function programProxy(src: THREE.Mesh): THREE.Mesh {
  const m = new THREE.Mesh(src.geometry, src.material);
  m.name = `${src.name}:warm`;
  m.frustumCulled = false;
  m.renderOrder = src.renderOrder;
  return m;
}

export class ScreenOverlay {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;
  smoke = 0;
  blind = 0;
  /** Only this camera draws the overlay (not the minimap's render of the same scene). */
  mainCamera: THREE.Camera | null = null;
  private alpha = 0;

  constructor() {
    this.mat = new THREE.ShaderMaterial({
      name: 'fx-overlay',
      vertexShader: OVERLAY_VS,
      fragmentShader: OVERLAY_FS,
      uniforms: { uColor: { value: new THREE.Color() }, uAlpha: { value: 0 } },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    this.mesh.name = 'fx-overlay';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 100_000;
    this.mesh.visible = false;
    this.mesh.raycast = () => {};
    this.mesh.onBeforeRender = (_r, _s, cam) => {
      this.mat.uniforms.uAlpha.value = !this.mainCamera || cam === this.mainCamera ? this.alpha : 0;
      this.mat.uniformsNeedUpdate = true;
    };
  }

  /** Inside-smoke veil (lit smoke colour, 0..1) and stun white-out (0..1). */
  set(smoke: number, smokeColor: THREE.Color, blind: number): void {
    this.smoke = smoke;
    this.blind = blind;
    const a = 1 - (1 - smoke) * (1 - blind);
    this.mesh.visible = a > 0.003;
    if (!this.mesh.visible) return;
    const c = this.mat.uniforms.uColor.value as THREE.Color;
    // white-out is HDR white (tone-mapped to pure white); the veil keeps the smoke's lit colour
    const w = blind / Math.max(1e-4, a);
    c.copy(smokeColor)
      .multiplyScalar(1 - w)
      .add(new THREE.Color(9, 9, 9).multiplyScalar(w));
    this.alpha = a;
    this.mat.uniforms.uAlpha.value = a;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
