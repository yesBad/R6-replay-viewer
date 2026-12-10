/**
 * Unit 122: `LightClusters.build` (engine/lightingClusters.ts) with its cell transform, binning loop and
 * header / index packing on the Rust kernels (`cell_world`, `bin_lights`, `pack_clusters`). The rest is the TS
 * method line for line: the light records, each light's tile and slice range (8 corners through the view and
 * projection; `clusterSlice` takes a log, which stays in JS so the slices are the same), the upload ranges and
 * the stats. The texture data is bit-identical to the TS path's (`clusters.test.ts`), the unused padding slots
 * after each cell's index list included.
 *
 * Linear memory per LightClusters: the cells (view sphere, replay-frame centre), the per-light inputs, the
 * slots, scores and counts, and a mirror of the texture's header and index ranges (copied into `data`: the
 * headers whole, the index lists up to the slots used; the mirror is re-read from `data` when the TS path or
 * `clear()` wrote it in between, so its padding slots stay what the TS path leaves there).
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

/** The LightClusters members this replica reads and writes (private in TS, plain fields at runtime). */
interface Internals {
  data: Float32Array;
  tex: THREE.DataTexture;
  stats: ClusterStats;
  lastRows: number;
  cellView: Float32Array;
  corner: THREE.Vector3;
  clip: THREE.Vector4;
  updateCells(proj: THREE.Matrix4, ortho: boolean, near: number, far: number): void;
}

interface State {
  gen: number;
  cv: number;
  cw: number;
  tw: number;
  lf: number;
  li: number;
  counts: number;
  slots: number;
  score: number;
  head: number;
  idx: number;
  stats: number;
  /** Projection elements, ortho, near and far of the cells in `cv` (f64: see `buildClustersWasm`). */
  camKey: Float64Array;
  toWorld: THREE.Matrix4;
  /** The stats this replica set last: another object means the TS path or `clear()` wrote `data` since. */
  lastStats: ClusterStats | null;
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
    lf: h.alloc(8 * LIGHT_F * MAX_FRAME_LIGHTS),
    li: h.alloc(4 * LIGHT_I * MAX_FRAME_LIGHTS),
    counts: h.alloc(CLUSTER_COUNT),
    slots: h.alloc(2 * SLOTS * CLUSTER_COUNT),
    score: h.alloc(4 * SLOTS * CLUSTER_COUNT),
    head: h.alloc(4 * HEAD_FLOATS),
    idx: h.alloc(4 * INDEX_CAPACITY),
    stats: h.alloc(16),
    camKey: new Float64Array(19),
    toWorld: new THREE.Matrix4(),
    lastStats: null,
  };
  states.set(lc, st);
  return { st, fresh: true };
}

/** `LightClusters.build` on the kernels (false: not loaded; the TS method runs). */
export function buildClustersWasm(
  lc: LightClusters,
  lights: readonly ClusterLight[],
  camera: THREE.Camera,
  toView: THREE.Matrix4,
  perCluster: number,
): boolean {
  const h = kernelHeap();
  if (!h) return false;
  const L = lc as unknown as Internals;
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
  // The cells are a pure function of (projection, ortho, near, far): rebuilt here only when one of them changed,
  // or when the TS path or clear() ran in between. (The TS method keys them in a Float32Array, which never
  // equals a value that is not a float32, such as near = 0.05, so it rebuilds them on every call: 0.27 ms per
  // frame on the test VM, measured in kernels.bench.test.ts.)
  const e = proj.elements;
  const k = st.camKey;
  let same = !fresh && L.stats === st.lastStats;
  same &&= Object.is(k[16], ortho ? 1 : 0) && Object.is(k[17], near) && Object.is(k[18], far);
  for (let i = 0; i < 16 && same; i++) same = Object.is(k[i], e[i]);
  if (!same) {
    L.updateCells(proj, ortho, near, far);
    for (let i = 0; i < 16; i++) k[i] = e[i];
    k[16] = ortho ? 1 : 0;
    k[17] = near;
    k[18] = far;
    v.f32.set(L.cellView, st.cv >> 2);
  }
  // cell centres in the replay frame (the clip boxes are there)
  v.f64.set(st.toWorld.copy(toView).invert().elements, st.tw >> 3);
  h.x.cell_world(st.cv, st.cw, st.tw, CLUSTER_COUNT);
  const kz = CLUSTER_Z / Math.log(CLUSTER_FAR / CLUSTER_NEAR);
  u.r6ClusterZ.value.set(kz, -Math.log(CLUSTER_NEAR) * kz, ortho ? 1 : 0, 0);
  const d = L.data;
  const ib = INDEX_BASE * 4;
  // the index mirror holds what `data` holds (padding slots included), so the copy below leaves `data` as the
  // TS path would: re-read it when something else wrote `data` since this replica's last build
  if (L.stats !== st.lastStats) v.f32.set(d.subarray(ib, ib + INDEX_CAPACITY), st.idx >> 2);
  const lf = st.lf >> 3;
  const li = st.li >> 2;
  const F = v.f64;
  const I = v.i32;
  for (let i = 0; i < n; i++) {
    const l = lights[i];
    const o = (LIGHT_BASE + i * LIGHT_TEXELS) * 4;
    writeV4(d, o, l.pos);
    writeV4(d, o + 4, l.color);
    writeV4(d, o + 8, l.dir);
    writeV4(d, o + 12, l.min);
    writeV4(d, o + 16, l.max);
    const ii = li + LIGHT_I * i;
    I[ii + 6] = 1; // skipped unless it reaches the cells
    // cluster range of the influence box
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    let z0 = Infinity;
    let z1 = -Infinity;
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
    F[fi + 4] = 0.2126 * l.color.x + 0.7152 * l.color.y + 0.0722 * l.color.z;
    F[fi + 5] = l.boxMin.x;
    F[fi + 6] = l.boxMin.y;
    F[fi + 7] = l.boxMin.z;
    F[fi + 8] = l.boxMax.x;
    F[fi + 9] = l.boxMax.y;
    F[fi + 10] = l.boxMax.z;
  }
  const clusterDropped = h.x.bin_lights(
    n,
    st.lf,
    st.li,
    st.cv,
    st.cw,
    CLUSTER_X,
    CLUSTER_Y,
    CLUSTER_COUNT,
    cap,
    st.counts,
    st.slots,
    st.score,
  );
  // headers and compact, texel-aligned index lists, then into the texture data
  const off = h.x.pack_clusters(
    CLUSTER_COUNT,
    st.counts,
    st.slots,
    st.head,
    st.idx,
    INDEX_CAPACITY,
    st.stats,
  );
  const hb = HEAD_BASE * 4;
  d.set(v.f32.subarray(st.head >> 2, (st.head >> 2) + HEAD_FLOATS), hb);
  d.set(v.f32.subarray(st.idx >> 2, (st.idx >> 2) + off), ib);
  const used = v.u32[st.stats >> 2];
  const maxPer = v.u32[(st.stats >> 2) + 1];
  const sum = v.u32[(st.stats >> 2) + 2];
  const end = INDEX_BASE + (off >> 2);
  const rows = Math.min(TEX_H, Math.ceil(end / TEX_W));
  const upto = Math.max(rows, L.lastRows);
  // row 0 also holds the volume table (unchanged here): upload from the light records on
  for (let r = 0; r < upto; r++) {
    const start = r === 0 ? LIGHT_BASE * 4 : r * TEX_W * 4;
    L.tex.addUpdateRange(start, (r + 1) * TEX_W * 4 - start);
  }
  if (rows < L.lastRows) {
    d.fill(0, rows * TEX_W * 4, L.lastRows * TEX_W * 4);
    const m = st.idx >> 2;
    v.f32.fill(0, m + Math.max(0, rows * TEX_W * 4 - ib), m + Math.max(0, L.lastRows * TEX_W * 4 - ib));
  }
  L.lastRows = rows;
  L.tex.needsUpdate = true;
  L.stats = {
    lights: n,
    frameDropped: Math.max(0, lights.length - n),
    clusters: used,
    maxPerCluster: maxPer,
    meanPerCluster: used ? Math.round((sum / used) * 100) / 100 : 0,
    clusterDropped,
    indices: off,
    uploadTexels: upto * TEX_W - LIGHT_BASE,
    ms: Math.round((performance.now() - t0) * 1000) / 1000,
  };
  st.lastStats = L.stats;
  return true;
}

function allInt(a: number, b: number, c: number, d: number, e: number, f: number): boolean {
  return a === (a | 0) && b === (b | 0) && c === (c | 0) && d === (d | 0) && e === (e | 0) && f === (f | 0);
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

/**
 * Benchmarks: the bare kernel calls (cell transform, binning, packing) on the inputs of `lc`'s last WASM build,
 * without the TS around them. Null before a WASM build.
 */
export function clusterKernelOnly(lc: LightClusters, n: number, perCluster: number): (() => void) | null {
  const h = kernelHeap();
  const st = h ? states.get(lc) : undefined;
  if (!h || !st || st.gen !== h.gen) return null;
  const cap = Math.max(1, Math.min(32, perCluster | 0));
  const m = Math.min(n, MAX_FRAME_LIGHTS);
  return () => {
    h.x.cell_world(st.cv, st.cw, st.tw, CLUSTER_COUNT);
    h.x.bin_lights(
      m,
      st.lf,
      st.li,
      st.cv,
      st.cw,
      CLUSTER_X,
      CLUSTER_Y,
      CLUSTER_COUNT,
      cap,
      st.counts,
      st.slots,
      st.score,
    );
    h.x.pack_clusters(CLUSTER_COUNT, st.counts, st.slots, st.head, st.idx, INDEX_CAPACITY, st.stats);
  };
}
