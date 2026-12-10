/**
 * Unit 122: `LightClusters.buildFast` (unit 119's build, engine/lightingClusters.ts) with the binning and packing
 * of its `bin` on the Rust kernels (`cell_world`, `bin_lights`, `index_extent`, `pack_clusters`). Everything else
 * is the TS method's, called or copied line for line: `updateCells`, the compared light-record writes,
 * `sameInputs` (a still camera reuses last frame's lists and bins nothing), each light's tile and slice range (8
 * corners through the view and projection; `clusterSlice` takes a log, which stays in JS so the slices are the
 * same), `uploadSpan` and the stats. The texture data, the upload ranges and the stats are those of the TS path
 * (`clusters.test.ts`). With `lightCost` off the TS legacy build runs (this hook declines).
 *
 * Linear memory per LightClusters: the cells (view sphere, replay-frame centre) and 119's cut tables, the
 * per-light inputs, the slots, scores, counts and weakest-slot cache, and the texture's header and index ranges:
 * read from `data` before each packing (the index range up to the slots the lists take), compared and written
 * there as the TS `bin` does, and the changed spans copied back.
 */
import * as THREE from 'three';
import {
  CLUSTER_COUNT,
  CLUSTER_FAR,
  CLUSTER_LAYOUT,
  CLUSTER_NEAR,
  CLUSTER_X,
  CLUSTER_Y,
  CLUSTER_Z,
  type ClusterLight,
  type ClusterStats,
  clusterSlice,
  clusterUniforms,
  type LightClusters,
  MAX_FRAME_LIGHTS,
} from '../lightingClusters';
import { lightCostFlags } from '../lightingCostFlags';
import { HEAP_RESET_BYTES, kernelFailed, kernelHeap, type WasmHeap } from './kernels';

const { width: TEX_W, height: TEX_H, lightBase: LIGHT_BASE, lightTexels: LIGHT_TEXELS } = CLUSTER_LAYOUT;
const HEAD_BASE = CLUSTER_LAYOUT.headBase;
const INDEX_BASE = CLUSTER_LAYOUT.indexBase;
const INDEX_CAPACITY = (TEX_W * TEX_H - INDEX_BASE) * 4;
const HEAD_FLOATS = Math.ceil(CLUSTER_COUNT / 2) * 4;
/** Per light in the kernel's inputs (lib.rs LIGHT_F / LIGHT_I). */
const LIGHT_F = 11;
const LIGHT_I = 8;
const SLOTS = 32;
/** 119's cut tables in the kernel's layout: sliceZ, sliceR (per slice), colX, rowY (per slice and column / row). */
const CUT_SLICE_R = CLUSTER_Z;
const CUT_COL_X = 2 * CLUSTER_Z;
const CUT_ROW_Y = CUT_COL_X + CLUSTER_Z * CLUSTER_X;
const CUT_F64 = CUT_ROW_Y + CLUSTER_Z * CLUSTER_Y;

/** The LightClusters members this replica reads and writes (private in TS, plain fields at runtime). */
interface Internals {
  data: Float32Array;
  stats: ClusterStats;
  lastRows: number;
  cellView: Float32Array;
  sliceZ: Float64Array;
  sliceR: Float64Array;
  colX: Float64Array;
  rowY: Float64Array;
  cutOk: boolean;
  corner: THREE.Vector3;
  clip: THREE.Vector4;
  updateCells(proj: THREE.Matrix4, ortho: boolean, near: number, far: number): void;
  sameInputs(
    lights: readonly ClusterLight[],
    n: number,
    toView: THREE.Matrix4,
    proj: THREE.Matrix4,
    cap: number,
    ortho: boolean,
    near: number,
    far: number,
  ): boolean;
  uploadSpan(lo: number, hi: number): void;
}

interface State {
  gen: number;
  cv: number;
  cw: number;
  tw: number;
  cut: number;
  lf: number;
  li: number;
  counts: number;
  minSlot: number;
  slots: number;
  score: number;
  head: number;
  idx: number;
  /** u32 × 8: used, max per cluster, sum, head lo / hi, index lo / hi, visited. */
  stats: number;
  /** Projection elements, ortho, near and far of the cells and cut tables copied in (`cutOk` with them). */
  camKey: Float64Array;
  cutOk: boolean;
  toWorld: THREE.Matrix4;
}

const states = new WeakMap<LightClusters, State>();

function stateOf(h: WasmHeap, lc: LightClusters): { st: State; fresh: boolean } {
  const cur = states.get(lc);
  if (cur && cur.gen === h.gen) return { st: cur, fresh: false };
  const st: State = {
    gen: h.gen,
    cv: h.alloc(16 * CLUSTER_COUNT),
    cw: h.alloc(12 * CLUSTER_COUNT),
    tw: h.alloc(128),
    cut: h.alloc(8 * CUT_F64),
    lf: h.alloc(8 * LIGHT_F * MAX_FRAME_LIGHTS),
    li: h.alloc(4 * LIGHT_I * MAX_FRAME_LIGHTS),
    counts: h.alloc(CLUSTER_COUNT),
    minSlot: h.alloc(CLUSTER_COUNT),
    slots: h.alloc(2 * SLOTS * CLUSTER_COUNT),
    score: h.alloc(4 * SLOTS * CLUSTER_COUNT),
    head: h.alloc(4 * HEAD_FLOATS),
    idx: h.alloc(4 * INDEX_CAPACITY),
    stats: h.alloc(32),
    camKey: new Float64Array(19),
    cutOk: false,
    toWorld: new THREE.Matrix4(),
  };
  states.set(lc, st);
  return { st, fresh: true };
}

/** `LightClusters.buildFast` on the kernels (false: not loaded, or `lightCost` off; the TS method runs). */
export function buildClustersWasm(
  lc: LightClusters,
  lights: readonly ClusterLight[],
  camera: THREE.Camera,
  toView: THREE.Matrix4,
  perCluster: number,
): boolean {
  if (!lightCostFlags.on) return false;
  const h = kernelHeap();
  if (!h) return false;
  const L = lc as unknown as Internals;
  const t0 = performance.now();
  const cap = Math.max(1, Math.min(32, perCluster | 0));
  const n = Math.min(lights.length, MAX_FRAME_LIGHTS);
  const proj = (camera as THREE.PerspectiveCamera).projectionMatrix;
  const ortho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
  const cam = camera as THREE.PerspectiveCamera;
  const near = cam.near ?? 0.1;
  const far = cam.far ?? 2000;
  if (h.used > HEAP_RESET_BYTES) h.reset();
  let reg: ReturnType<typeof stateOf>;
  try {
    reg = stateOf(h, lc);
  } catch (e) {
    kernelFailed(e); // the arrays allocate (memory.grow): never break the frame over it
    return false;
  }
  const { st, fresh } = reg;
  const v = h.views();
  const u = clusterUniforms;
  u.r6ClusterProj.value.copy(proj);
  L.updateCells(proj, ortho, near, far);
  // The cells and cut tables are a pure function of (projection, ortho, near, far): copied in when one changed.
  const e = proj.elements;
  const k = st.camKey;
  let same = !fresh && Object.is(k[16], ortho ? 1 : 0) && Object.is(k[17], near) && Object.is(k[18], far);
  for (let i = 0; i < 16 && same; i++) same = Object.is(k[i], e[i]);
  if (!same) {
    for (let i = 0; i < 16; i++) k[i] = e[i];
    k[16] = ortho ? 1 : 0;
    k[17] = near;
    k[18] = far;
    v.f32.set(L.cellView, st.cv >> 2);
    const c = st.cut >> 3;
    v.f64.set(L.sliceZ, c);
    v.f64.set(L.sliceR, c + CUT_SLICE_R);
    v.f64.set(L.colX, c + CUT_COL_X);
    v.f64.set(L.rowY, c + CUT_ROW_Y);
    st.cutOk = L.cutOk;
  }
  const kz = CLUSTER_Z / Math.log(CLUSTER_FAR / CLUSTER_NEAR);
  u.r6ClusterZ.value.set(kz, -Math.log(CLUSTER_NEAR) * kz, ortho ? 1 : 0, 0);
  const d = L.data;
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
  if (hi > 0) L.uploadSpan(lo, hi);
  let uploaded = hi > 0 ? (hi - lo) >> 2 : 0;
  const reused = L.sameInputs(lights, n, toView, proj, cap, ortho, near, far);
  if (!reused) uploaded += bin(h, v, st, L, lights, n, proj, toView, cap, ortho);
  const s = L.stats;
  s.lights = n;
  s.frameDropped = Math.max(0, lights.length - n);
  s.uploadTexels = uploaded;
  s.reused = reused;
  if (reused) s.visited = 0;
  s.ms = Math.round((performance.now() - t0) * 1000) / 1000;
  return true;
}

/** `LightClusters.bin` with its cell transform, binning and packing on the kernels; returns the texels uploaded. */
function bin(
  h: WasmHeap,
  v: WasmHeap,
  st: State,
  L: Internals,
  lights: readonly ClusterLight[],
  n: number,
  proj: THREE.Matrix4,
  toView: THREE.Matrix4,
  cap: number,
  ortho: boolean,
): number {
  const d = L.data;
  // cell centres in the replay frame (the clip boxes are there)
  v.f64.set(st.toWorld.copy(toView).invert().elements, st.tw >> 3);
  h.x.cell_world(st.cv, st.cw, st.tw, CLUSTER_COUNT);
  const lf = st.lf >> 3;
  const li = st.li >> 2;
  const F = v.f64;
  const I = v.i32;
  for (let i = 0; i < n; i++) {
    const l = lights[i];
    const ii = li + LIGHT_I * i;
    I[ii + 6] = 1; // skipped unless it reaches the cells
    // cluster range of the influence box (as buildLegacy)
    let x0 = Number.POSITIVE_INFINITY;
    let x1 = Number.NEGATIVE_INFINITY;
    let y0 = Number.POSITIVE_INFINITY;
    let y1 = Number.NEGATIVE_INFINITY;
    let z0 = Number.POSITIVE_INFINITY;
    let z1 = Number.NEGATIVE_INFINITY;
    let behind = false;
    for (let c = 0; c < 8; c++) {
      const p = L.corner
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
      const q = L.clip.set(p.x, p.y, p.z, 1).applyMatrix4(proj);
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
    // a NaN bound (a NaN box) makes the TS loops run zero times: leave the light out as they do
    if (!allInt(tx0, tx1, ty0, ty1, s0, s1)) continue;
    I[ii] = tx0;
    I[ii + 1] = tx1;
    I[ii + 2] = ty0;
    I[ii + 3] = ty1;
    I[ii + 4] = s0;
    I[ii + 5] = s1;
    I[ii + 6] = 0;
    const fi = lf + LIGHT_F * i;
    F[fi] = l.pos.x;
    F[fi + 1] = l.pos.y;
    F[fi + 2] = l.pos.z;
    F[fi + 3] = l.pos.w;
    F[fi + 4] = l.rank ?? 0.2126 * l.color.x + 0.7152 * l.color.y + 0.0722 * l.color.z; // rankOf
    F[fi + 5] = l.boxMin.x;
    F[fi + 6] = l.boxMin.y;
    F[fi + 7] = l.boxMin.z;
    F[fi + 8] = l.boxMax.x;
    F[fi + 9] = l.boxMax.y;
    F[fi + 10] = l.boxMax.z;
  }
  const sp = st.stats >> 2;
  const clusterDropped = binKernel(h, st, n, cap);
  // headers and compact, texel-aligned index lists, compared as written: the kernel gets the ranges as they stand
  const hb = HEAD_BASE * 4;
  const ib = INDEX_BASE * 4;
  const hm = st.head >> 2;
  const im = st.idx >> 2;
  const extent = h.x.index_extent(CLUSTER_COUNT, st.counts, INDEX_CAPACITY);
  v.f32.set(d.subarray(hb, hb + HEAD_FLOATS), hm);
  v.f32.set(d.subarray(ib, ib + extent), im);
  const off = h.x.pack_clusters(
    CLUSTER_COUNT,
    st.counts,
    st.slots,
    st.head,
    st.idx,
    INDEX_CAPACITY,
    st.stats,
  );
  const U = v.u32;
  const used = U[sp];
  const maxPer = U[sp + 1];
  const sum = U[sp + 2];
  let lo = Number.POSITIVE_INFINITY;
  let hi = -1;
  if (U[sp + 4] > 0) {
    d.set(v.f32.subarray(hm + U[sp + 3], hm + U[sp + 4]), hb + U[sp + 3]);
    lo = hb + U[sp + 3];
    hi = hb + U[sp + 4];
  }
  if (U[sp + 6] > 0) {
    d.set(v.f32.subarray(im + U[sp + 5], im + U[sp + 6]), ib + U[sp + 5]);
    lo = Math.min(lo, ib + U[sp + 5]);
    hi = Math.max(hi, ib + U[sp + 6]);
  }
  if (hi > 0) L.uploadSpan(lo, hi);
  L.lastRows = Math.min(TEX_H, Math.ceil((INDEX_BASE + (off >> 2)) / TEX_W));
  const s = L.stats;
  s.clusters = used;
  s.maxPerCluster = maxPer;
  s.meanPerCluster = used ? Math.round((sum / used) * 100) / 100 : 0;
  s.clusterDropped = clusterDropped;
  s.visited = U[sp + 7];
  s.indices = off;
  return hi > 0 ? ((hi + 3) >> 2) - (lo >> 2) : 0;
}

/** `bin_lights` on `st`'s arrays (the visited count to stats[7]); returns the pairs dropped by the cap. */
function binKernel(h: WasmHeap, st: State, n: number, cap: number): number {
  return h.x.bin_lights(
    n,
    st.lf,
    st.li,
    st.cv,
    st.cw,
    st.cut,
    st.cutOk ? 1 : 0,
    CLUSTER_X,
    CLUSTER_Y,
    CLUSTER_COUNT,
    cap,
    st.counts,
    st.minSlot,
    st.slots,
    st.score,
    st.stats + 28,
  );
}

function allInt(a: number, b: number, c: number, d: number, e: number, f: number): boolean {
  return a === (a | 0) && b === (b | 0) && c === (c | 0) && d === (d | 0) && e === (e | 0) && f === (f | 0);
}

function tile(ndc: number, n: number): number {
  return Math.max(0, Math.min(n - 1, Math.floor((ndc * 0.5 + 0.5) * n)));
}

/** lightingClusters.ts `put4`: write `v` at `o` if it differs (as float32); 1 = changed. */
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

/**
 * Benchmarks: the bare kernel calls (cell transform, binning, extent, packing) on the inputs of `lc`'s last WASM
 * binning, without the TS around them. Null before a WASM build.
 */
export function clusterKernelOnly(lc: LightClusters, n: number, perCluster: number): (() => void) | null {
  const h = kernelHeap();
  const st = h ? states.get(lc) : undefined;
  if (!h || !st || st.gen !== h.gen) return null;
  const cap = Math.max(1, Math.min(32, perCluster | 0));
  const m = Math.min(n, MAX_FRAME_LIGHTS);
  return () => {
    h.x.cell_world(st.cv, st.cw, st.tw, CLUSTER_COUNT);
    binKernel(h, st, m, cap);
    h.x.index_extent(CLUSTER_COUNT, st.counts, INDEX_CAPACITY);
    h.x.pack_clusters(CLUSTER_COUNT, st.counts, st.slots, st.head, st.idx, INDEX_CAPACITY, st.stats);
  };
}
