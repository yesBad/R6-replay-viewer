/**
 * Clustered local lights (unit 65). The game shades its lamps from a clustered list (docs/research/lighting.md
 * § Lamp selection): every material shader projects the fragment to a screen tile and a logarithmic depth
 * slice, reads that cluster's header (a 12-bit count and a 20-bit offset) and loops its light indices into
 * 80-byte light records. Nothing in the shaders caps the lights per frame; a cluster holds up to 4,095.
 * Unit 38's pool instead drew the N strongest lights in view (16 on high), so on the registered Clubhouse
 * frame the stair-wall bulb (two spots ranked 35th / 36th of 76 candidates) was never lit.
 *
 * The viewer does the same on the CPU each frame:
 *  - every realtime light whose influence box (range sphere ∩ clip box) meets the view frustum is listed,
 *    up to `MAX_FRAME_LIGHTS` (strongest first; the cap is reported when it binds);
 *  - each listed light is binned into the clusters its influence box covers (`CLUSTER_X × CLUSTER_Y` screen
 *    tiles × `CLUSTER_Z` log-depth slices of the main camera): a cell takes it when the cell's bounding sphere
 *    meets both the range sphere and the clip box. A cell holds up to `perCluster` lights (the quality
 *    preset's `lights`: 4 / 8 / 16 / 24); when it is full, the light with the least intensity / distance² at
 *    the cell's centre makes way;
 *  - light records, cluster headers and index lists go into one RGBA32F data texture (`r6LightTex`), uploaded
 *    row by row. Its first row also holds the GI volume table (`r6GiVol`), so a hooked material samples no
 *    more textures than with unit 38's pool: the light arrays were uniforms, the volume table is folded in.
 *
 * The uniform arrays of unit 38 were re-uploaded on every material switch (5 × vec4[16] per draw, unit 46);
 * a data texture is bound once per program instead.
 *
 * Texture layout (texel index t → (t mod TEX_W, t div TEX_W)):
 *  - [0, 192): the GI volume table, 6 texels per volume (lightingData.ts);
 *  - [192, 256): per volume its world box (min, max), where its blend weight can be above 0 (`GI_BOUNDS_BASE`);
 *  - [LIGHT_BASE, +5·n): light records: view-space position + range; colour × intensity + source radius;
 *    view-space spot direction + cos(outer) (−2 = point); clip min (replay frame) + cos(inner); clip max;
 *  - [HEAD_BASE, +clusters/2): cluster headers, two per texel: (offset, count) in index units;
 *  - [INDEX_BASE, …): light indices, four per texel, each cluster's list starting on a texel.
 */
import * as THREE from 'three';
import { lightCostFlags } from './lightingCostFlags';
import { wasmHooks, wasmKernelFlags } from './wasm/flags';

/** Screen tiles across / down and log-depth slices of the cluster grid. */
export const CLUSTER_X = 16;
export const CLUSTER_Y = 9;
export const CLUSTER_Z = 24;
export const CLUSTER_COUNT = CLUSTER_X * CLUSTER_Y * CLUSTER_Z;
/** Depth range of the slices (m, view depth): the first slice holds everything nearer, the last everything farther. */
export const CLUSTER_NEAR = 0.25;
export const CLUSTER_FAR = 250;
/** Lights listed per frame at most (texture capacity; the strongest are kept). */
export const MAX_FRAME_LIGHTS = 256;

const TEX_W = 2048;
const TEX_H = 16;
const TEX_SHIFT = 11;
export const VOL_TEXELS = 6;
/** First texel of the GI volumes' world boxes (2 per volume: min, max), after the volume table. */
export const GI_BOUNDS_BASE = 192;
const LIGHT_BASE = 256;
const LIGHT_TEXELS = 5;
const HEAD_BASE = LIGHT_BASE + MAX_FRAME_LIGHTS * LIGHT_TEXELS;
const INDEX_BASE = HEAD_BASE + Math.ceil(CLUSTER_COUNT / 2);
/** Index slots (4 per texel) after the headers. */
const INDEX_CAPACITY = (TEX_W * TEX_H - INDEX_BASE) * 4;
/** Outside the clip box the shader fades a light out over this distance (m): bin its box this much wider. */
export const CLIP_FADE = 0.3;
/** Texel layout of the light texture (tests and research hooks read it back). */
export const CLUSTER_LAYOUT = {
  width: TEX_W,
  height: TEX_H,
  lightBase: LIGHT_BASE,
  lightTexels: LIGHT_TEXELS,
  headBase: HEAD_BASE,
  indexBase: INDEX_BASE,
} as const;

/** A light ready for the cluster list: replay-frame position and influence box, view-space shading data. */
export interface ClusterLight {
  /** View-space position (x, y, z), range. */
  pos: THREE.Vector4;
  /** Colour × intensity (scene units), source radius. */
  color: THREE.Vector4;
  /** View-space spot direction, cos(outer); w = −2 for a point light. */
  dir: THREE.Vector4;
  /** Clip box (replay frame) min + cos(inner), max. */
  min: THREE.Vector4;
  max: THREE.Vector4;
  /** Influence box (replay frame): range sphere ∩ clip box (+ CLIP_FADE). */
  boxMin: THREE.Vector3;
  boxMax: THREE.Vector3;
  /**
   * Unit 119: the light's weight in a full cluster (any common scale of the luminance of `color`: the cap keeps
   * the same lights). Unset: the luminance of `color`. The light pool passes it without the adaptation, so the
   * cluster lists do not change while the exposure moves.
   */
  rank?: number;
}

export interface ClusterStats {
  /** Lights listed this frame. */
  lights: number;
  /** Lights in view beyond `MAX_FRAME_LIGHTS` (not drawn). */
  frameDropped: number;
  /** Clusters with at least one light, the largest list, and the mean over those clusters. */
  clusters: number;
  maxPerCluster: number;
  meanPerCluster: number;
  /** (light, cluster) pairs dropped by the per-cluster cap. */
  clusterDropped: number;
  /** (light, cluster) pairs tested this frame (unit 119; 0 when the lists were reused). */
  visited: number;
  /** Index slots written; texels uploaded this frame. */
  indices: number;
  uploadTexels: number;
  /** CPU time of the binning and packing (ms). */
  ms: number;
  /** Unit 119 (`lightCost`): the lists are last frame's (same camera, projection and light inputs). */
  reused?: boolean;
}

/** Shared uniforms of the clustered lights (merged into `lightingUniforms`). */
export const clusterUniforms = {
  r6LightTex: { value: null as THREE.DataTexture | null },
  /** Projection of the main camera: the cluster grid is in its screen space. */
  r6ClusterProj: { value: new THREE.Matrix4() },
  /** x = slices / ln(far / near), y = −ln(near) · x (slice = ln(depth) · x + y), z = 1 for an ortho camera. */
  r6ClusterZ: { value: new THREE.Vector4(1, 0, 0, 0) },
};

/** GLSL: the light texture, its fetch helper and the cluster uniforms (before the GI functions). */
export const CLUSTER_PARS = /* glsl */ `
uniform highp sampler2D r6LightTex;
uniform mat4 r6ClusterProj;
uniform vec4 r6ClusterZ;
vec4 r6LtFetch( int t ) { return texelFetch( r6LightTex, ivec2( t & ${TEX_W - 1}, t >> ${TEX_SHIFT} ), 0 ); }
`;

/** GLSL: the GI volume table row `k` of volume `v`, read from the light texture (`giFunctions` fetch). */
export const VOL_FETCH = `r6LtFetch( ${VOL_TEXELS} * (V) + (K) )`;

/** GLSL: volume `v`'s world box corner (0 = min, 1 = max), read from the light texture. */
export const VOL_BOUNDS = (k: 0 | 1) => `r6LtFetch( ${GI_BOUNDS_BASE} + 2 * v + ${k} )`;

/**
 * World box of every point a GI volume blends into (weight > 0: the grid coordinate within half a probe of
 * the extent, lightingShader.ts `r6SampleVolume`), from its table rows (origin; replay → local rows +
 * spacing; counts) at `o` in `tbl`: writes min (xyz) and max (xyz) to `out` at `oo` and `oo + 4`.
 */
export function giVolumeBox(tbl: ArrayLike<number>, o: number, out: Float32Array, oo: number): void {
  const cnt = [tbl[o + 16], tbl[o + 17], tbl[o + 18]];
  // local half extent: counts / 2 probes (grid coordinate in (−0.5, counts − 0.5) around the centred grid)
  const h = [0, 1, 2].map((k) => (cnt[k] / 2) * tbl[o + 4 + k * 4 + 3]);
  for (let j = 0; j < 3; j++) {
    // replay axis j: |toLocal[k][j]| · h_k (toLocal rows at texels 1..3)
    let e = 0;
    for (let k = 0; k < 3; k++) e += Math.abs(tbl[o + 4 + k * 4 + j]) * h[k];
    e = e * 1.001 + 1e-3;
    out[oo + j] = tbl[o + j] - e;
    out[oo + 4 + j] = tbl[o + j] + e;
  }
  out[oo + 3] = 0;
  out[oo + 7] = 0;
}

/**
 * GLSL (inside unit 38's lighting body, after `r6Pos` is set): the fragment's cluster, then its lights through
 * `RE_Direct` with unit 38's falloff (range window, clip box with a CLIP_FADE fade, spot smoothstep, source-
 * radius clamp). `R6_LIGHTS` is the per-cluster cap.
 */
export const CLUSTER_LOOP = /* glsl */ `
	{
		vec4 r6Cc = r6ClusterProj * vec4( geometryPosition, 1.0 );
		vec2 r6Nd = r6Cc.xy / ( r6ClusterZ.z > 0.5 ? 1.0 : max( r6Cc.w, 1e-5 ) );
		int r6Cx = clamp( int( floor( ( r6Nd.x * 0.5 + 0.5 ) * ${CLUSTER_X}.0 ) ), 0, ${CLUSTER_X - 1} );
		int r6Cy = clamp( int( floor( ( r6Nd.y * 0.5 + 0.5 ) * ${CLUSTER_Y}.0 ) ), 0, ${CLUSTER_Y - 1} );
		float r6Dz = max( -geometryPosition.z, 1e-4 );
		int r6Cz = clamp( int( floor( log( r6Dz ) * r6ClusterZ.x + r6ClusterZ.y ) ), 0, ${CLUSTER_Z - 1} );
		int r6Ci = ( r6Cz * ${CLUSTER_Y} + r6Cy ) * ${CLUSTER_X} + r6Cx;
		vec4 r6Hd = r6LtFetch( ${HEAD_BASE} + ( r6Ci >> 1 ) );
		vec2 r6Oc = ( r6Ci & 1 ) == 0 ? r6Hd.xy : r6Hd.zw;
		int r6Off = int( r6Oc.x );
		int r6Cnt = int( r6Oc.y );
		vec4 r6Iv = vec4( 0.0 );
		for ( int i = 0; i < R6_LIGHTS; i ++ ) {
			if ( i >= r6Cnt ) break;
			int r6J = r6Off + i;
			if ( ( i & 3 ) == 0 ) r6Iv = r6LtFetch( ${INDEX_BASE} + ( r6J >> 2 ) );
			int r6B = ${LIGHT_BASE} + int( r6Iv[ r6J & 3 ] ) * ${LIGHT_TEXELS};
			vec4 lp = r6LtFetch( r6B );
			vec3 lv = lp.xyz - geometryPosition;
			float d2 = dot( lv, lv );
			if ( d2 >= lp.w * lp.w ) continue;
			vec4 lmin = r6LtFetch( r6B + 3 );
			vec4 lmax = r6LtFetch( r6B + 4 );
			vec3 o = max( lmin.xyz - r6Pos, r6Pos - lmax.xyz );
			float clipW = 1.0 - smoothstep( 0.0, ${CLIP_FADE.toFixed(2)}, max( o.x, max( o.y, o.z ) ) );
			if ( clipW <= 0.0 ) continue;
			float d = sqrt( d2 );
			vec3 L = lv / max( d, 1e-4 );
			vec4 lc = r6LtFetch( r6B + 1 );
			float att = 1.0 / max( d2, max( 0.01, lc.w * lc.w ) );
			float win = clamp( 1.0 - pow4( d / lp.w ), 0.0, 1.0 );
			att *= win * win * clipW;
			vec4 ld = r6LtFetch( r6B + 2 );
			if ( ld.w > -1.5 ) att *= smoothstep( ld.w, lmin.w, dot( -L, ld.xyz ) );
			if ( att <= 0.0 ) continue;
			IncidentLight r6Light;
			r6Light.color = lc.rgb * att;
			r6Light.direction = L;
			r6Light.visible = true;
			RE_Direct( r6Light, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
		}
	}
`;

/** Slice of a view depth (m): log-spaced between CLUSTER_NEAR and CLUSTER_FAR, clamped. */
export function clusterSlice(depth: number): number {
  const k = CLUSTER_Z / Math.log(CLUSTER_FAR / CLUSTER_NEAR);
  const s = Math.floor(Math.log(Math.max(1e-4, depth)) * k - Math.log(CLUSTER_NEAR) * k);
  return Math.max(0, Math.min(CLUSTER_Z - 1, s));
}

/**
 * Builds the per-frame cluster lists and the light texture. One instance per renderer (the rig's); the texture
 * is shared through `clusterUniforms`.
 */
export class LightClusters {
  readonly tex: THREE.DataTexture;
  readonly data: Float32Array;
  stats: ClusterStats = emptyStats();
  /** Rows written last frame (cleared rows must be uploaded once more). */
  private lastRows = 0;
  private volSrc: THREE.Texture | null = null;
  private volVersion = -1;
  private readonly slots: Int16Array;
  /** Local score of each slot (the light's luminous intensity / distance² at the cell's centre). */
  private readonly slotScore: Float32Array;
  private readonly counts = new Uint8Array(CLUSTER_COUNT);
  /** Bounding sphere of each cell: view-space centre and radius (per projection), replay-frame centre (per frame). */
  private readonly cellView = new Float32Array(CLUSTER_COUNT * 4);
  private readonly cellWorld = new Float32Array(CLUSTER_COUNT * 3);
  /**
   * The projection the cells were built for. Unit 65 kept it in a Float32Array, so the float64 elements never
   * compared equal and the cells were rebuilt every frame; unit 119 (`lightCost`) keeps it at full precision.
   */
  private readonly cellProj = new Float64Array(19);
  private readonly corner = new THREE.Vector3();
  private readonly clip = new THREE.Vector4();
  private readonly toWorld = new THREE.Matrix4();
  /** `updateCells` scratch (per projection change). */
  private readonly invProj = new THREE.Matrix4();
  private readonly rays = new Float32Array((CLUSTER_X + 1) * (CLUSTER_Y + 1) * 2);
  private readonly cornerXyz = new Float32Array(24);
  /**
   * Unit 119 (`lightCost`): each slice's cell-centre view z (every cell of a slice has the same one, as stored
   * in `cellView`) and its largest cell radius; `sliceOk` = the z is shared (else no slice is skipped).
   */
  private readonly sliceZ = new Float64Array(CLUSTER_Z);
  private readonly sliceR = new Float64Array(CLUSTER_Z);
  /**
   * Unit 119: per slice the cells' centre x per column and y per row (as stored). `cutOk`: every cell of a slice
   * shares its z, of a column (in a slice) its x, of a row its y, and x / y are monotone across the columns /
   * rows (three's cameras: no skew); else every cell of the box's rectangle is tested.
   */
  private readonly colX = new Float64Array(CLUSTER_Z * CLUSTER_X);
  private readonly rowY = new Float64Array(CLUSTER_Z * CLUSTER_Y);
  private cutOk = false;
  /**
   * Unit 119: the weakest slot of each full cluster (`NO_SLOT` = scan again): the legacy scan, rerun only after a
   * slot changed instead of on every drop.
   */
  private readonly minSlot = new Uint8Array(CLUSTER_COUNT);
  /** Unit 119: the last binning's inputs (`KEY_HEAD` + `KEY_LIGHT` per light); valid until `clear` / a legacy build. */
  private readonly key = new Float64Array(KEY_HEAD + MAX_FRAME_LIGHTS * KEY_LIGHT);
  private keyValid = false;

  constructor() {
    this.data = new Float32Array(TEX_W * TEX_H * 4);
    this.tex = new THREE.DataTexture(this.data, TEX_W, TEX_H, THREE.RGBAFormat, THREE.FloatType);
    this.tex.minFilter = this.tex.magFilter = THREE.NearestFilter;
    this.tex.generateMipmaps = false;
    this.tex.name = 'r6-light-clusters';
    this.tex.needsUpdate = true;
    this.slots = new Int16Array(CLUSTER_COUNT * 32);
    this.slotScore = new Float32Array(CLUSTER_COUNT * 32);
    clusterUniforms.r6LightTex.value = this.tex;
  }

  /**
   * Bounding spheres of the cells (view space) for this projection: each cell is a screen tile between two slice
   * depths (the first slice from the camera's near plane, the last to its far plane).
   */
  private updateCells(proj: THREE.Matrix4, ortho: boolean, near: number, far: number): void {
    const key = this.cellProj;
    const e = proj.elements;
    // `lightCost` off: rebuilt every frame, as unit 65's float32 key did
    let same = lightCostFlags.on && key[16] === (ortho ? 1 : 0) && key[17] === near && key[18] === far;
    for (let i = 0; i < 16 && same; i++) same = key[i] === e[i];
    if (same) return;
    for (let i = 0; i < 16; i++) key[i] = e[i];
    key[16] = ortho ? 1 : 0;
    key[17] = near;
    key[18] = far;
    this.keyValid = false;
    const inv = this.invProj.copy(proj).invert();
    const v = this.corner;
    // view-space ray (z = −1) or ortho offset through each tile corner
    const rays = this.rays;
    for (let y = 0; y <= CLUSTER_Y; y++)
      for (let x = 0; x <= CLUSTER_X; x++) {
        v.set((x / CLUSTER_X) * 2 - 1, (y / CLUSTER_Y) * 2 - 1, 0).applyMatrix4(inv);
        const k = (y * (CLUSTER_X + 1) + x) * 2;
        const s = ortho ? 1 : 1 / Math.max(1e-6, -v.z);
        rays[k] = v.x * s;
        rays[k + 1] = v.y * s;
      }
    const ln = Math.log(CLUSTER_NEAR);
    const step = Math.log(CLUSTER_FAR / CLUSTER_NEAR) / CLUSTER_Z;
    const cx = this.cornerXyz.subarray(0, 8);
    const cy = this.cornerXyz.subarray(8, 16);
    const cz = this.cornerXyz.subarray(16, 24);
    for (let z = 0; z < CLUSTER_Z; z++) {
      const dn = z === 0 ? Math.max(1e-3, near) : Math.exp(ln + z * step);
      const df = z === CLUSTER_Z - 1 ? Math.max(CLUSTER_FAR, far) : Math.exp(ln + (z + 1) * step);
      for (let y = 0; y < CLUSTER_Y; y++)
        for (let x = 0; x < CLUSTER_X; x++) {
          let mx = 0;
          let my = 0;
          let mz = 0;
          for (let c = 0; c < 8; c++) {
            const k = ((y + ((c >> 1) & 1)) * (CLUSTER_X + 1) + x + (c & 1)) * 2;
            const dd = c & 4 ? df : dn;
            const s = ortho ? 1 : dd;
            cx[c] = rays[k] * s;
            cy[c] = rays[k + 1] * s;
            cz[c] = -dd;
            mx += cx[c];
            my += cy[c];
            mz += cz[c];
          }
          mx /= 8;
          my /= 8;
          mz /= 8;
          let r2 = 0;
          for (let c = 0; c < 8; c++)
            r2 = Math.max(r2, (cx[c] - mx) ** 2 + (cy[c] - my) ** 2 + (cz[c] - mz) ** 2);
          const o = ((z * CLUSTER_Y + y) * CLUSTER_X + x) * 4;
          this.cellView[o] = mx;
          this.cellView[o + 1] = my;
          this.cellView[o + 2] = mz;
          this.cellView[o + 3] = Math.sqrt(r2);
        }
    }
    // unit 119: per slice the cells' common z, column x and row y, and the largest radius (as stored, float32)
    const cv = this.cellView;
    let ok = true;
    for (let z = 0; z < CLUSTER_Z; z++) {
      const c0 = z * CLUSTER_Y * CLUSTER_X;
      const sz = cv[c0 * 4 + 2];
      for (let x = 0; x < CLUSTER_X; x++) this.colX[z * CLUSTER_X + x] = cv[(c0 + x) * 4];
      for (let y = 0; y < CLUSTER_Y; y++) this.rowY[z * CLUSTER_Y + y] = cv[(c0 + y * CLUSTER_X) * 4 + 1];
      let r = 0;
      for (let y = 0; y < CLUSTER_Y; y++)
        for (let x = 0; x < CLUSTER_X; x++) {
          const c = c0 + y * CLUSTER_X + x;
          if (cv[c * 4 + 2] !== sz) ok = false;
          if (cv[c * 4] !== this.colX[z * CLUSTER_X + x]) ok = false;
          if (cv[c * 4 + 1] !== this.rowY[z * CLUSTER_Y + y]) ok = false;
          r = Math.max(r, cv[c * 4 + 3]);
        }
      ok =
        ok && monotone(this.colX, z * CLUSTER_X, CLUSTER_X) && monotone(this.rowY, z * CLUSTER_Y, CLUSTER_Y);
      this.sliceZ[z] = sz;
      this.sliceR[z] = r;
    }
    this.cutOk = ok;
  }

  /** Keep the GI volume table (`r6GiVol`, swapped by the sun-bounce relight) in the texture's first row. */
  syncVolumes(vol: THREE.Texture | null): void {
    const v = vol as THREE.DataTexture | null;
    const version = v?.version ?? -1;
    if (v === this.volSrc && version === this.volVersion) return;
    this.volSrc = v;
    this.volVersion = version;
    const src = (v?.image as { data?: ArrayLike<number> } | undefined)?.data;
    const n = Math.min(GI_BOUNDS_BASE * 4, src?.length ?? 0);
    this.data.fill(0, 0, LIGHT_BASE * 4);
    if (src) for (let i = 0; i < n; i++) this.data[i] = src[i];
    // each volume's world box after the table (unused volumes: an empty box)
    for (let v = 0; v < (LIGHT_BASE - GI_BOUNDS_BASE) / 2; v++) {
      const o = (GI_BOUNDS_BASE + 2 * v) * 4;
      if ((v + 1) * VOL_TEXELS * 4 <= n && this.data[v * VOL_TEXELS * 4 + 16] > 0)
        giVolumeBox(this.data, v * VOL_TEXELS * 4, this.data, o);
      else {
        this.data.fill(Number.POSITIVE_INFINITY, o, o + 4);
        this.data.fill(Number.NEGATIVE_INFINITY, o + 4, o + 8);
      }
    }
    this.tex.addUpdateRange(0, LIGHT_BASE * 4);
    this.tex.needsUpdate = true;
  }

  /**
   * List `lights` (strongest first) for `camera` and upload. `toView` maps the replay frame to the camera's view
   * space; `perCluster` is the per-cluster cap (≤ 32).
   */
  build(
    lights: readonly ClusterLight[],
    camera: THREE.Camera,
    toView: THREE.Matrix4,
    perCluster: number,
  ): void {
    // unit 122: the binning and packing on the Rust kernels (`engine.experiment({ wasmKernels })`)
    if (wasmKernelFlags.clusters && wasmHooks.clusters?.(this, lights, camera, toView, perCluster)) return;
    if (lightCostFlags.on) this.buildFast(lights, camera, toView, perCluster);
    else this.buildLegacy(lights, camera, toView, perCluster);
  }

  /** Unit 65's build: every list re-binned and every used row uploaded each frame (`lightCost: false`). */
  private buildLegacy(
    lights: readonly ClusterLight[],
    camera: THREE.Camera,
    toView: THREE.Matrix4,
    perCluster: number,
  ): void {
    const t0 = performance.now();
    this.keyValid = false;
    const cap = Math.max(1, Math.min(32, perCluster | 0));
    const n = Math.min(lights.length, MAX_FRAME_LIGHTS);
    const proj = (camera as THREE.PerspectiveCamera).projectionMatrix;
    const ortho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
    const u = clusterUniforms;
    u.r6ClusterProj.value.copy(proj);
    const cam = camera as THREE.PerspectiveCamera;
    this.updateCells(proj, ortho, cam.near ?? 0.1, cam.far ?? 2000);
    // cell centres in the replay frame (the clip boxes are there)
    const tw = this.toWorld.copy(toView).invert().elements;
    const cv = this.cellView;
    const cw = this.cellWorld;
    for (let c = 0; c < CLUSTER_COUNT; c++) {
      const x = cv[c * 4];
      const y = cv[c * 4 + 1];
      const z = cv[c * 4 + 2];
      cw[c * 3] = tw[0] * x + tw[4] * y + tw[8] * z + tw[12];
      cw[c * 3 + 1] = tw[1] * x + tw[5] * y + tw[9] * z + tw[13];
      cw[c * 3 + 2] = tw[2] * x + tw[6] * y + tw[10] * z + tw[14];
    }
    const score = this.slotScore;
    const kz = CLUSTER_Z / Math.log(CLUSTER_FAR / CLUSTER_NEAR);
    u.r6ClusterZ.value.set(kz, -Math.log(CLUSTER_NEAR) * kz, ortho ? 1 : 0, 0);
    const d = this.data;
    const counts = this.counts;
    counts.fill(0);
    const slots = this.slots;
    let clusterDropped = 0;
    let visited = 0;
    for (let i = 0; i < n; i++) {
      const l = lights[i];
      const o = (LIGHT_BASE + i * LIGHT_TEXELS) * 4;
      writeV4(d, o, l.pos);
      writeV4(d, o + 4, l.color);
      writeV4(d, o + 8, l.dir);
      writeV4(d, o + 12, l.min);
      writeV4(d, o + 16, l.max);
      // cluster range of the influence box
      let x0 = Infinity;
      let x1 = -Infinity;
      let y0 = Infinity;
      let y1 = -Infinity;
      let z0 = Infinity;
      let z1 = -Infinity;
      let behind = false;
      for (let c = 0; c < 8; c++) {
        const p = this.corner
          .set(
            c & 1 ? l.boxMax.x : l.boxMin.x,
            c & 2 ? l.boxMax.y : l.boxMin.y,
            c & 4 ? l.boxMax.z : l.boxMin.z,
          )
          .applyMatrix4(toView);
        const depth = -p.z;
        z0 = Math.min(z0, depth);
        z1 = Math.max(z1, depth);
        if (!ortho && depth <= 1e-3) {
          behind = true;
          continue;
        }
        const q = this.clip.set(p.x, p.y, p.z, 1).applyMatrix4(proj);
        const w = ortho ? 1 : q.w;
        x0 = Math.min(x0, q.x / w);
        x1 = Math.max(x1, q.x / w);
        y0 = Math.min(y0, q.y / w);
        y1 = Math.max(y1, q.y / w);
      }
      if (z1 <= 0 && !ortho) continue; // wholly behind the camera
      const tx0 = behind ? 0 : tile(x0, CLUSTER_X);
      const tx1 = behind ? CLUSTER_X - 1 : tile(x1, CLUSTER_X);
      const ty0 = behind ? 0 : tile(y0, CLUSTER_Y);
      const ty1 = behind ? CLUSTER_Y - 1 : tile(y1, CLUSTER_Y);
      if (tx1 < tx0 || ty1 < ty0) continue;
      const s0 = clusterSlice(Math.max(1e-4, z0));
      const s1 = clusterSlice(Math.max(1e-4, z1));
      const px = l.pos.x;
      const py = l.pos.y;
      const pz = l.pos.z;
      const range = l.pos.w;
      const lum = rankOf(l);
      const bmin = l.boxMin;
      const bmax = l.boxMax;
      for (let z = s0; z <= s1; z++)
        for (let y = ty0; y <= ty1; y++) {
          const row = (z * CLUSTER_Y + y) * CLUSTER_X;
          for (let x = tx0; x <= tx1; x++) {
            const c = row + x;
            visited++;
            // the cell's bounding sphere against the range sphere (view space) and the influence box (replay frame)
            const r = cv[c * 4 + 3];
            const dx = cv[c * 4] - px;
            const dy = cv[c * 4 + 1] - py;
            const dz = cv[c * 4 + 2] - pz;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 >= (range + r) * (range + r)) continue;
            const wx = cw[c * 3];
            const wy = cw[c * 3 + 1];
            const wz = cw[c * 3 + 2];
            const ox = Math.max(0, bmin.x - wx, wx - bmax.x);
            const oy = Math.max(0, bmin.y - wy, wy - bmax.y);
            const oz = Math.max(0, bmin.z - wz, wz - bmax.z);
            if (ox * ox + oy * oy + oz * oz >= r * r) continue;
            const sc = lum / Math.max(d2, 0.09);
            const k = counts[c];
            const b = c * 32;
            if (k < cap) {
              slots[b + k] = i;
              score[b + k] = sc;
              counts[c] = k + 1;
              continue;
            }
            // full: the weakest light here makes way for a stronger one
            clusterDropped++;
            let m = 0;
            for (let j = 1; j < k; j++) if (score[b + j] < score[b + m]) m = j;
            if (sc > score[b + m]) {
              slots[b + m] = i;
              score[b + m] = sc;
            }
          }
        }
    }
    // headers and compact, texel-aligned index lists
    let off = 0;
    let used = 0;
    let maxPer = 0;
    let sum = 0;
    const hb = HEAD_BASE * 4;
    const ib = INDEX_BASE * 4;
    for (let c = 0; c < CLUSTER_COUNT; c++) {
      const k = counts[c];
      const h = hb + (c >> 1) * 4 + (c & 1) * 2;
      if (!k || off + k > INDEX_CAPACITY) {
        d[h] = 0;
        d[h + 1] = 0;
        continue;
      }
      d[h] = off;
      d[h + 1] = k;
      for (let j = 0; j < k; j++) d[ib + off + j] = slots[c * 32 + j];
      off += (k + 3) & ~3;
      used++;
      sum += k;
      if (k > maxPer) maxPer = k;
    }
    const end = INDEX_BASE + (off >> 2);
    const rows = Math.min(TEX_H, Math.ceil(end / TEX_W));
    const upto = Math.max(rows, this.lastRows);
    // row 0 also holds the volume table (unchanged here): upload from the light records on
    for (let r = 0; r < upto; r++) {
      const start = r === 0 ? LIGHT_BASE * 4 : r * TEX_W * 4;
      this.tex.addUpdateRange(start, (r + 1) * TEX_W * 4 - start);
    }
    if (rows < this.lastRows) d.fill(0, rows * TEX_W * 4, this.lastRows * TEX_W * 4);
    this.lastRows = rows;
    this.tex.needsUpdate = true;
    this.stats = {
      lights: n,
      frameDropped: Math.max(0, lights.length - n),
      clusters: used,
      maxPerCluster: maxPer,
      meanPerCluster: used ? Math.round((sum / used) * 100) / 100 : 0,
      clusterDropped,
      visited,
      indices: off,
      uploadTexels: upto * TEX_W - LIGHT_BASE,
      ms: Math.round((performance.now() - t0) * 1000) / 1000,
    };
  }

  /**
   * Unit 119 (`lightCost`): the same records, headers and index lists as `buildLegacy`, for less CPU and upload:
   *  - the lists are re-binned only when an input changed (projection, near / far, `toView`, the cap, each
   *    listed light's view position, range, influence box and rank): a paused or still camera reuses them;
   *  - per depth slice, cells are visited only inside the screen rectangle of the range sphere's cross-section
   *    (grown by the slice's largest cell radius, plus a tile each side), and slices the grown sphere misses are
   *    skipped: every skipped cell fails the sphere test, so the same cells take the light;
   *  - a full cell keeps the index of its weakest slot (the same scan, rerun only when a slot is replaced);
   *  - every texel is compared as it is written, and only the span of changed texels is uploaded (nothing when
   *    nothing changed). Texels past the last index list are left as they were: the headers never point there.
   */
  private buildFast(
    lights: readonly ClusterLight[],
    camera: THREE.Camera,
    toView: THREE.Matrix4,
    perCluster: number,
  ): void {
    const t0 = performance.now();
    const cap = Math.max(1, Math.min(32, perCluster | 0));
    const n = Math.min(lights.length, MAX_FRAME_LIGHTS);
    const proj = (camera as THREE.PerspectiveCamera).projectionMatrix;
    const ortho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
    const u = clusterUniforms;
    u.r6ClusterProj.value.copy(proj);
    const cam = camera as THREE.PerspectiveCamera;
    const near = cam.near ?? 0.1;
    const far = cam.far ?? 2000;
    this.updateCells(proj, ortho, near, far);
    const kz = CLUSTER_Z / Math.log(CLUSTER_FAR / CLUSTER_NEAR);
    u.r6ClusterZ.value.set(kz, -Math.log(CLUSTER_NEAR) * kz, ortho ? 1 : 0, 0);
    const d = this.data;
    // light records (view-space parts and colours change with the camera and the exposure)
    let lo = Number.POSITIVE_INFINITY;
    let hi = -1;
    for (let i = 0; i < n; i++) {
      const l = lights[i];
      const o = (LIGHT_BASE + i * LIGHT_TEXELS) * 4;
      if (
        put4(d, o, l.pos) +
        put4(d, o + 4, l.color) +
        put4(d, o + 8, l.dir) +
        put4(d, o + 12, l.min) +
        put4(d, o + 16, l.max)
      ) {
        if (o < lo) lo = o;
        hi = o + LIGHT_TEXELS * 4;
      }
    }
    if (hi > 0) this.uploadSpan(lo, hi);
    let uploaded = hi > 0 ? (hi - lo) >> 2 : 0;
    const reused = this.sameInputs(lights, n, toView, proj, cap, ortho, near, far);
    if (!reused) uploaded += this.bin(lights, n, camera, toView, cap, ortho);
    const st = this.stats;
    st.lights = n;
    st.frameDropped = Math.max(0, lights.length - n);
    st.uploadTexels = uploaded;
    st.reused = reused;
    // reused lists: the list stats stand (they describe the lists drawn), but no cell was tested
    if (reused) st.visited = 0;
    st.ms = Math.round((performance.now() - t0) * 1000) / 1000;
  }

  /** Compare the binning inputs with the last build's and store them; true = the same. */
  private sameInputs(
    lights: readonly ClusterLight[],
    n: number,
    toView: THREE.Matrix4,
    proj: THREE.Matrix4,
    cap: number,
    ortho: boolean,
    near: number,
    far: number,
  ): boolean {
    const k = this.key;
    let diff = this.keyValid ? 0 : 1;
    diff |= kset(k, 0, cap) | kset(k, 1, n) | kset(k, 2, ortho ? 1 : 0) | kset(k, 3, near) | kset(k, 4, far);
    const pe = proj.elements;
    const te = toView.elements;
    for (let i = 0; i < 16; i++) diff |= kset(k, 5 + i, pe[i]) | kset(k, 21 + i, te[i]);
    for (let i = 0; i < n; i++) {
      const l = lights[i];
      const o = KEY_HEAD + i * KEY_LIGHT;
      diff |=
        kset(k, o, l.pos.x) |
        kset(k, o + 1, l.pos.y) |
        kset(k, o + 2, l.pos.z) |
        kset(k, o + 3, l.pos.w) |
        kset(k, o + 4, l.boxMin.x) |
        kset(k, o + 5, l.boxMin.y) |
        kset(k, o + 6, l.boxMin.z) |
        kset(k, o + 7, l.boxMax.x) |
        kset(k, o + 8, l.boxMax.y) |
        kset(k, o + 9, l.boxMax.z) |
        kset(k, o + 10, rankOf(l));
    }
    this.keyValid = true;
    return diff === 0;
  }

  /** Bin the first `n` lights and write the headers and index lists; returns the texels uploaded. */
  private bin(
    lights: readonly ClusterLight[],
    n: number,
    camera: THREE.Camera,
    toView: THREE.Matrix4,
    cap: number,
    ortho: boolean,
  ): number {
    const proj = (camera as THREE.PerspectiveCamera).projectionMatrix;
    const d = this.data;
    // cell centres in the replay frame (the clip boxes are there)
    const tw = this.toWorld.copy(toView).invert().elements;
    const cv = this.cellView;
    const cw = this.cellWorld;
    for (let c = 0; c < CLUSTER_COUNT; c++) {
      const x = cv[c * 4];
      const y = cv[c * 4 + 1];
      const z = cv[c * 4 + 2];
      cw[c * 3] = tw[0] * x + tw[4] * y + tw[8] * z + tw[12];
      cw[c * 3 + 1] = tw[1] * x + tw[5] * y + tw[9] * z + tw[13];
      cw[c * 3 + 2] = tw[2] * x + tw[6] * y + tw[10] * z + tw[14];
    }
    const score = this.slotScore;
    const counts = this.counts;
    counts.fill(0);
    const slots = this.slots;
    const minSlot = this.minSlot;
    minSlot.fill(NO_SLOT);
    const cut = this.cutOk;
    const X = this.colX;
    const Y = this.rowY;
    let clusterDropped = 0;
    let visited = 0;
    for (let i = 0; i < n; i++) {
      const l = lights[i];
      // cluster range of the influence box (as buildLegacy)
      let x0 = Number.POSITIVE_INFINITY;
      let x1 = Number.NEGATIVE_INFINITY;
      let y0 = Number.POSITIVE_INFINITY;
      let y1 = Number.NEGATIVE_INFINITY;
      let z0 = Number.POSITIVE_INFINITY;
      let z1 = Number.NEGATIVE_INFINITY;
      let behind = false;
      for (let c = 0; c < 8; c++) {
        const p = this.corner
          .set(
            c & 1 ? l.boxMax.x : l.boxMin.x,
            c & 2 ? l.boxMax.y : l.boxMin.y,
            c & 4 ? l.boxMax.z : l.boxMin.z,
          )
          .applyMatrix4(toView);
        const depth = -p.z;
        z0 = Math.min(z0, depth);
        z1 = Math.max(z1, depth);
        if (!ortho && depth <= 1e-3) {
          behind = true;
          continue;
        }
        const q = this.clip.set(p.x, p.y, p.z, 1).applyMatrix4(proj);
        const w = ortho ? 1 : q.w;
        x0 = Math.min(x0, q.x / w);
        x1 = Math.max(x1, q.x / w);
        y0 = Math.min(y0, q.y / w);
        y1 = Math.max(y1, q.y / w);
      }
      if (z1 <= 0 && !ortho) continue; // wholly behind the camera
      const tx0 = behind ? 0 : tile(x0, CLUSTER_X);
      const tx1 = behind ? CLUSTER_X - 1 : tile(x1, CLUSTER_X);
      const ty0 = behind ? 0 : tile(y0, CLUSTER_Y);
      const ty1 = behind ? CLUSTER_Y - 1 : tile(y1, CLUSTER_Y);
      if (tx1 < tx0 || ty1 < ty0) continue;
      const s0 = clusterSlice(Math.max(1e-4, z0));
      const s1 = clusterSlice(Math.max(1e-4, z1));
      const px = l.pos.x;
      const py = l.pos.y;
      const pz = l.pos.z;
      const range = l.pos.w;
      const lum = rankOf(l);
      const bx0 = l.boxMin.x;
      const by0 = l.boxMin.y;
      const bz0 = l.boxMin.z;
      const bx1 = l.boxMax.x;
      const by1 = l.boxMax.y;
      const bz1 = l.boxMax.z;
      for (let z = s0; z <= s1; z++) {
        // the cut (see buildFast): a cell is tested only where its centre's squared distance to the light, summed
        // as the cell test sums it, is under (range + the slice's largest radius)²; the sum grows away from the
        // column and the row nearest the light, so the cells that pass are one run of rows, one run per row
        let rr = 0;
        let zz = 0;
        let xm = tx0;
        let ya = ty0;
        let yb = ty1;
        const xo = z * CLUSTER_X;
        const yo = z * CLUSTER_Y;
        if (cut) {
          const sdz = this.sliceZ[z] - pz;
          const R = range + this.sliceR[z];
          rr = R * R;
          zz = sdz * sdz;
          if (zz >= rr) continue;
          const ym = nearest(Y, yo, ty0, ty1, py);
          if (!reach(Y, yo, ym, py, zz, 0, rr)) continue;
          ya = runStart(Y, yo, ty0, ym, py, zz, 0, rr);
          yb = runEnd(Y, yo, ym, ty1, py, zz, 0, rr);
          xm = nearest(X, xo, tx0, tx1, px);
        }
        for (let y = ya; y <= yb; y++) {
          let ax0 = tx0;
          let ax1 = tx1;
          if (cut) {
            const sdy = Y[yo + y] - py;
            const yy = sdy * sdy;
            if (!reach(X, xo, xm, px, yy, zz, rr)) continue;
            ax0 = runStart(X, xo, tx0, xm, px, yy, zz, rr);
            ax1 = runEnd(X, xo, xm, tx1, px, yy, zz, rr);
          }
          const row = (z * CLUSTER_Y + y) * CLUSTER_X;
          for (let x = ax0; x <= ax1; x++) {
            const c = row + x;
            visited++;
            // the cell's bounding sphere against the range sphere (view space) and the influence box (replay frame)
            const r = cv[c * 4 + 3];
            const dx = cv[c * 4] - px;
            const dy = cv[c * 4 + 1] - py;
            const dz = cv[c * 4 + 2] - pz;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 >= (range + r) * (range + r)) continue;
            const wx = cw[c * 3];
            const wy = cw[c * 3 + 1];
            const wz = cw[c * 3 + 2];
            const ox = Math.max(0, bx0 - wx, wx - bx1);
            const oy = Math.max(0, by0 - wy, wy - by1);
            const oz = Math.max(0, bz0 - wz, wz - bz1);
            if (ox * ox + oy * oy + oz * oz >= r * r) continue;
            const sc = lum / Math.max(d2, 0.09);
            const k = counts[c];
            const b = c * 32;
            if (k < cap) {
              slots[b + k] = i;
              score[b + k] = sc;
              counts[c] = k + 1;
              continue;
            }
            // full: the weakest light here makes way for a stronger one
            clusterDropped++;
            let m = minSlot[c];
            if (m === NO_SLOT) m = minSlot[c] = weakest(score, b, k);
            if (sc > score[b + m]) {
              slots[b + m] = i;
              score[b + m] = sc;
              minSlot[c] = NO_SLOT;
            }
          }
        }
      }
    }
    // headers and compact, texel-aligned index lists, compared as written
    let off = 0;
    let used = 0;
    let maxPer = 0;
    let sum = 0;
    let lo = Number.POSITIVE_INFINITY;
    let hi = -1;
    const hb = HEAD_BASE * 4;
    const ib = INDEX_BASE * 4;
    for (let c = 0; c < CLUSTER_COUNT; c++) {
      const k = counts[c];
      const h = hb + (c >> 1) * 4 + (c & 1) * 2;
      const none = !k || off + k > INDEX_CAPACITY;
      if (put2(d, h, none ? 0 : off, none ? 0 : k)) {
        if (h < lo) lo = h;
        if (h + 2 > hi) hi = h + 2;
      }
      if (none) continue;
      let changed = false;
      for (let j = 0; j < k; j++) {
        const v = slots[c * 32 + j];
        if (d[ib + off + j] !== v) {
          d[ib + off + j] = v;
          changed = true;
        }
      }
      if (changed) {
        if (ib + off < lo) lo = ib + off;
        if (ib + off + k > hi) hi = ib + off + k;
      }
      off += (k + 3) & ~3;
      used++;
      sum += k;
      if (k > maxPer) maxPer = k;
    }
    if (hi > 0) this.uploadSpan(lo, hi);
    this.lastRows = Math.min(TEX_H, Math.ceil((INDEX_BASE + (off >> 2)) / TEX_W));
    const st = this.stats;
    st.clusters = used;
    st.maxPerCluster = maxPer;
    st.meanPerCluster = used ? Math.round((sum / used) * 100) / 100 : 0;
    st.clusterDropped = clusterDropped;
    st.visited = visited;
    st.indices = off;
    return hi > 0 ? ((hi + 3) >> 2) - (lo >> 2) : 0;
  }

  /** Upload floats [lo, hi) of the data: whole texels, one range per texture row. */
  private uploadSpan(lo: number, hi: number): void {
    let t = lo >> 2;
    const end = (hi + 3) >> 2;
    while (t < end) {
      const e = Math.min(end, ((t >> TEX_SHIFT) + 1) << TEX_SHIFT);
      this.tex.addUpdateRange(t * 4, (e - t) * 4);
      t = e;
    }
    this.tex.needsUpdate = true;
  }

  /** No lights this frame (headers zeroed once). */
  clear(): void {
    this.keyValid = false;
    if (this.stats.clusters === 0 && this.lastRows === 0) return;
    this.counts.fill(0);
    this.data.fill(0, LIGHT_BASE * 4, Math.max(1, this.lastRows) * TEX_W * 4);
    for (let r = 0; r < Math.max(1, this.lastRows); r++) {
      const start = r === 0 ? LIGHT_BASE * 4 : r * TEX_W * 4;
      this.tex.addUpdateRange(start, (r + 1) * TEX_W * 4 - start);
    }
    this.lastRows = 0;
    this.tex.needsUpdate = true;
    this.stats = emptyStats();
  }

  dispose(): void {
    if (clusterUniforms.r6LightTex.value === this.tex) clusterUniforms.r6LightTex.value = null;
    this.tex.dispose();
  }
}

/** Key layout of `LightClusters.sameInputs`: cap, n, ortho, near, far, projection (16), toView (16); per light
 * view position + range, influence box min, max, rank. */
const KEY_HEAD = 37;
const KEY_LIGHT = 11;
/** `LightClusters.minSlot`: not known. */
const NO_SLOT = 255;

function kset(k: Float64Array, j: number, v: number): number {
  if (k[j] === v) return 0;
  k[j] = v;
  return 1;
}

/** A light's weight in a full cluster (`ClusterLight.rank`, else the luminance of its colour). */
function rankOf(l: ClusterLight): number {
  return l.rank ?? 0.2126 * l.color.x + 0.7152 * l.color.y + 0.0722 * l.color.z;
}

/** `V[o .. o + n)` is monotone (either way). */
function monotone(V: Float64Array, o: number, n: number): boolean {
  let up = true;
  let down = true;
  for (let i = 1; i < n; i++) {
    if (V[o + i] < V[o + i - 1]) up = false;
    if (V[o + i] > V[o + i - 1]) down = false;
  }
  return up || down;
}

/** In monotone `V[o + lo .. o + hi]`, the index nearest `p`. */
function nearest(V: Float64Array, o: number, lo: number, hi: number, p: number): number {
  const inc = V[o + hi] >= V[o + lo];
  let a = lo;
  let b = hi;
  while (a < b) {
    const m = (a + b) >> 1;
    if (V[o + m] < p === inc) a = m + 1;
    else b = m;
  }
  return a > lo && Math.abs(V[o + a - 1] - p) <= Math.abs(V[o + a] - p) ? a - 1 : a;
}

/** (V[o + i] − p)² + a + b < rr, summed in that order (the cell test's order for x, y, z). */
function reach(V: Float64Array, o: number, i: number, p: number, a: number, b: number, rr: number): boolean {
  const d = V[o + i] - p;
  return d * d + a + b < rr;
}

/** First index of `[lo, m]` within reach (`reach` holds at `m` and grows towards it). */
function runStart(
  V: Float64Array,
  o: number,
  lo: number,
  m: number,
  p: number,
  a: number,
  b: number,
  rr: number,
): number {
  let hi = m;
  while (lo < hi) {
    const k = (lo + hi) >> 1;
    if (reach(V, o, k, p, a, b, rr)) hi = k;
    else lo = k + 1;
  }
  return lo;
}

/** Last index of `[m, hi]` within reach. */
function runEnd(
  V: Float64Array,
  o: number,
  m: number,
  hi: number,
  p: number,
  a: number,
  b: number,
  rr: number,
): number {
  let lo = m;
  while (lo < hi) {
    const k = (lo + hi + 1) >> 1;
    if (reach(V, o, k, p, a, b, rr)) lo = k;
    else hi = k - 1;
  }
  return lo;
}

/** The weakest of a full cluster's `k` slots from `b` (the first of equal ones, as the legacy scan). */
function weakest(score: Float32Array, b: number, k: number): number {
  let m = 0;
  for (let j = 1; j < k; j++) if (score[b + j] < score[b + m]) m = j;
  return m;
}

/** Write `v` at `o` if it differs (as float32); 1 = changed. */
function put4(d: Float32Array, o: number, v: THREE.Vector4): number {
  const x = Math.fround(v.x);
  const y = Math.fround(v.y);
  const z = Math.fround(v.z);
  const w = Math.fround(v.w);
  if (d[o] === x && d[o + 1] === y && d[o + 2] === z && d[o + 3] === w) return 0;
  d[o] = x;
  d[o + 1] = y;
  d[o + 2] = z;
  d[o + 3] = w;
  return 1;
}

function put2(d: Float32Array, o: number, a: number, b: number): boolean {
  if (d[o] === a && d[o + 1] === b) return false;
  d[o] = a;
  d[o + 1] = b;
  return true;
}

function tile(ndc: number, n: number): number {
  return Math.max(0, Math.min(n - 1, Math.floor((ndc * 0.5 + 0.5) * n)));
}

function writeV4(d: Float32Array, o: number, v: THREE.Vector4) {
  d[o] = v.x;
  d[o + 1] = v.y;
  d[o + 2] = v.z;
  d[o + 3] = v.w;
}

function emptyStats(): ClusterStats {
  return {
    lights: 0,
    frameDropped: 0,
    clusters: 0,
    maxPerCluster: 0,
    meanPerCluster: 0,
    clusterDropped: 0,
    visited: 0,
    indices: 0,
    uploadTexels: 0,
    ms: 0,
  };
}
