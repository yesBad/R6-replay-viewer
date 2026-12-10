/**
 * Unit 122: `sampleBlend` (characters/animLoco.ts) on the Rust kernel `blend_pose`. Bit-exact with the TS path
 * (`pose.test.ts`).
 *
 * Copied into linear memory once: per skeleton its parents, bind-local transforms, the bones to sample and an
 * output pose; per clip its rotation and position tracks (times + values, as the decoded Float32Arrays) and a
 * track table; per (skeleton, clip) the binding (track per bone). Per call only the samples go in (t, w, lift
 * and three offsets each) and the pose comes out (7 doubles per bone, copied into the caller's arrays).
 */
import type { AnimClipData } from '@r6/shared';
import { bindingOf, type ClipSkeleton, type ClipWorldPose } from '../../characters/anim';
import type { ClipSampleRef } from '../../characters/animLoco';
import { HEAP_RESET_BYTES, kernelFailed, kernelHeap, type WasmHeap } from './kernels';

/** Samples per call (a locomotion blend has up to about 8: 3 sets × 2–3 clips); more → the TS path. */
export const MAX_POSE_SAMPLES = 32;

interface SkelReg {
  gen: number;
  need: Int16Array;
  n: number;
  parent: number;
  localQ: number;
  localT: number;
  needPtr: number;
  oq: number;
  op: number;
  /** Per clip: rotation and position binding (i32 per bone). */
  binds: Map<AnimClipData, { rot: number; pos: number }>;
}

/** Track table offset, or 0 when a track cannot be sampled like the TS path does (then the TS path runs). */
interface ClipReg {
  gen: number;
  table: number;
}

const skels = new WeakMap<ClipSkeleton, SkelReg>();
const clips = new WeakMap<AnimClipData, ClipReg>();
let scratch: { gen: number; sf: number; si: number } | null = null;

function skelReg(h: WasmHeap, cs: ClipSkeleton, need: Int16Array): SkelReg {
  const cur = skels.get(cs);
  if (cur && cur.gen === h.gen && cur.need === need) return cur;
  const n = cs.n;
  const parent = h.alloc(4 * n);
  const localQ = h.alloc(32 * n);
  const localT = h.alloc(24 * n);
  const needPtr = h.alloc(4 * need.length);
  const oq = h.alloc(32 * n);
  const op = h.alloc(24 * n);
  const v = h.views();
  v.i32.set(cs.parent, parent >> 2);
  v.f64.set(cs.localQ, localQ >> 3);
  v.f64.set(cs.localT, localT >> 3);
  v.i32.set(need, needPtr >> 2);
  const r: SkelReg = { gen: h.gen, need, n, parent, localQ, localT, needPtr, oq, op, binds: new Map() };
  skels.set(cs, r);
  return r;
}

function clipReg(h: WasmHeap, clip: AnimClipData): ClipReg {
  const cur = clips.get(clip);
  if (cur && cur.gen === h.gen) return cur;
  const tracks = clip.tracks;
  // the TS path reads past the keys of an empty or short track (NaN poses): leave those clips to it
  const ok = tracks.every((t) => {
    if (t.kind === 'scalar') return true;
    const w = t.kind === 'rot' ? 4 : 3;
    return t.times.length > 0 && t.values.length >= w * t.times.length;
  });
  let table = 0;
  if (ok) {
    const at: number[] = [];
    for (const t of tracks) {
      if (t.kind === 'scalar') {
        at.push(0, 0);
        continue;
      }
      at.push(h.alloc(4 * t.times.length), h.alloc(4 * t.values.length));
    }
    table = h.alloc(16 * tracks.length);
    const v = h.views();
    for (let k = 0; k < tracks.length; k++) {
      const t = tracks[k];
      const e = (table >> 2) + 4 * k;
      if (t.kind === 'scalar') continue;
      v.f32.set(t.times, at[2 * k] >> 2);
      v.f32.set(t.values, at[2 * k + 1] >> 2);
      v.u32[e] = at[2 * k];
      v.u32[e + 1] = t.times.length;
      v.u32[e + 2] = at[2 * k + 1];
    }
  }
  const r = { gen: h.gen, table };
  clips.set(clip, r);
  return r;
}

function bindReg(h: WasmHeap, cs: ClipSkeleton, sk: SkelReg, clip: AnimClipData) {
  let b = sk.binds.get(clip);
  if (b) return b;
  const bind = bindingOf(cs, clip);
  b = { rot: h.alloc(4 * sk.n), pos: h.alloc(4 * sk.n) };
  const v = h.views();
  v.i32.set(bind.rot, b.rot >> 2);
  v.i32.set(bind.pos, b.pos >> 2);
  sk.binds.set(clip, b);
  return b;
}

/** Registrations and the samples written into the scratch (null: the TS path must run). */
function prepare(
  h: WasmHeap,
  cs: ClipSkeleton,
  need: Int16Array,
  samples: readonly ClipSampleRef[],
): { sk: SkelReg; sf: number; si: number } | null {
  const ns = samples.length;
  if (ns > MAX_POSE_SAMPLES) return null;
  if (h.used > HEAP_RESET_BYTES) h.reset();
  if (!scratch || scratch.gen !== h.gen)
    scratch = { gen: h.gen, sf: h.alloc(24 * MAX_POSE_SAMPLES), si: h.alloc(12 * MAX_POSE_SAMPLES) };
  const sk = skelReg(h, cs, need);
  // registrations first (they may grow the memory), then the views
  for (let k = 0; k < ns; k++) {
    const d = samples[k].data;
    if (clipReg(h, d).table === 0) return null;
    bindReg(h, cs, sk, d);
  }
  const v = h.views();
  const sf = scratch.sf >> 3;
  const si = scratch.si >> 2;
  for (let k = 0; k < ns; k++) {
    const s = samples[k];
    v.f64[sf + 3 * k] = s.t;
    v.f64[sf + 3 * k + 1] = s.w;
    v.f64[sf + 3 * k + 2] = s.lift;
    const b = sk.binds.get(s.data)!;
    v.u32[si + 3 * k] = clips.get(s.data)!.table;
    v.u32[si + 3 * k + 1] = b.rot;
    v.u32[si + 3 * k + 2] = b.pos;
  }
  return { sk, sf: scratch.sf, si: scratch.si };
}

/** `sampleBlend` into `out` on the kernel (false: kernels not loaded, too many samples or an odd clip). */
export function blendPoseWasm(
  cs: ClipSkeleton,
  need: Int16Array,
  hips: number,
  samples: readonly ClipSampleRef[],
  ratio: number,
  out: ClipWorldPose,
): boolean {
  const h = kernelHeap();
  if (!h) return false;
  let call: ReturnType<typeof prepare>;
  try {
    call = prepare(h, cs, need, samples);
  } catch (e) {
    kernelFailed(e); // registrations allocate (memory.grow): never break the frame over it
    return false;
  }
  if (!call) return false;
  const { sk } = call;
  h.x.blend_pose(
    sk.parent,
    sk.localQ,
    sk.localT,
    sk.needPtr,
    need.length,
    hips,
    call.sf,
    call.si,
    samples.length,
    ratio,
    sk.oq,
    sk.op,
  );
  const v = h.views();
  const q = sk.oq >> 3;
  const p = sk.op >> 3;
  out.q.set(v.f64.subarray(q, q + 4 * sk.n));
  out.p.set(v.f64.subarray(p, p + 3 * sk.n));
  return true;
}

/**
 * Benchmarks: the bare kernel call for these inputs (registered and written once here; each call then runs only
 * `blend_pose`, without writing the samples or copying the pose out). Null when the TS path would run.
 */
export function poseKernelOnly(
  cs: ClipSkeleton,
  need: Int16Array,
  hips: number,
  samples: readonly ClipSampleRef[],
  ratio: number,
): (() => void) | null {
  const h = kernelHeap();
  const call = h && prepare(h, cs, need, samples);
  if (!h || !call) return null;
  const { sk, sf, si } = call;
  const ns = samples.length;
  const m = need.length;
  return () =>
    h.x.blend_pose(sk.parent, sk.localQ, sk.localT, sk.needPtr, m, hips, sf, si, ns, ratio, sk.oq, sk.op);
}
