/**
 * Unit 122: the Rust `blend_pose` kernel against `sampleBlend`'s TS path, to the last bit.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ClipWorldPose } from '../../characters/anim';
import { type ClipSampleRef, sampleBlend } from '../../characters/animLoco';
import { setWasmKernels, wasmKernelState } from '.';
import { wasmHooks, wasmKernelFlags } from './flags';
import { loadKernels } from './kernels';
import { MAX_POSE_SAMPLES } from './pose';
import { poseFixture, rng, sampleSet } from './testWorkloads';

function snapshot(o: ClipWorldPose) {
  return { q: Float64Array.from(o.q), p: Float64Array.from(o.p) };
}

/** Bit patterns, so −0 / +0 and NaN payloads count. */
function bits(a: Float64Array): string[] {
  const u = new BigUint64Array(a.buffer, a.byteOffset, a.length);
  return Array.from(u, (x) => x.toString(16));
}

/** Blends the kernel ran (not handed back to the TS path). */
let ran = 0;

function both(fx: ReturnType<typeof poseFixture>, samples: ClipSampleRef[], ratio: number) {
  wasmKernelFlags.pose = false;
  const ts = snapshot(sampleBlend(fx.cs, samples, ratio));
  const hook = wasmHooks.pose!;
  wasmHooks.pose = (...a) => {
    const ok = hook(...a);
    if (ok) ran++;
    return ok;
  };
  wasmKernelFlags.pose = true;
  const wasm = snapshot(sampleBlend(fx.cs, samples, ratio));
  wasmKernelFlags.pose = false;
  wasmHooks.pose = hook;
  return { ts, wasm };
}

describe('unit 122: pose kernel', () => {
  beforeAll(async () => {
    expect(await loadKernels()).not.toBeNull();
  });

  it('the switch reaches the flags and the hook is installed', () => {
    const s = setWasmKernels({ wasmKernels: { pose: true } });
    expect(s).toMatchObject({ pose: true, clusters: false, ready: true });
    expect(wasmHooks.pose).not.toBeNull();
    expect(setWasmKernels({ reset: true })).toMatchObject({ pose: false, clusters: false });
    expect(setWasmKernels({ wasmKernels: true })).toMatchObject({ pose: true, clusters: true });
    setWasmKernels({ wasmKernels: false });
    expect(wasmKernelState().pose).toBe(false);
  });

  it('matches the TS blend bit for bit over random blends', () => {
    const r = rng(122);
    ran = 0;
    for (let f = 0; f < 4; f++) {
      const fx = poseFixture(r, 8, f === 0 ? 1 : 10 + 20 * f);
      for (let i = 0; i < 150; i++) {
        const samples = sampleSet(r, fx.clips, 1 + Math.floor(r() * 6));
        const ratio = 0.7 + r() * 0.7;
        const { ts, wasm } = both(fx, samples, ratio);
        expect(bits(wasm.q)).toEqual(bits(ts.q));
        expect(bits(wasm.p)).toEqual(bits(ts.p));
      }
    }
    expect(ran).toBe(600);
  });

  it('matches on the edge cases: zero weights, no samples, NaN time, one key', () => {
    const r = rng(7);
    const fx = poseFixture(r, 4, 12);
    const cases: ClipSampleRef[][] = [
      [],
      fx.clips.slice(0, 2).map((data) => ({ data, t: 0.3, w: 0, lift: 0.1 })),
      [{ data: fx.clips[0], t: Number.NaN, w: 1, lift: 0 }],
      [{ data: fx.clips[1], t: Number.POSITIVE_INFINITY, w: 0.5, lift: 0 }],
      [{ data: poseFixture(r, 1, 1).clips[0], t: 0.4, w: 1, lift: 0 }],
    ];
    for (const samples of cases) {
      const { ts, wasm } = both(fx, samples, 1.1);
      expect(bits(wasm.q)).toEqual(bits(ts.q));
      expect(bits(wasm.p)).toEqual(bits(ts.p));
    }
  });

  it('leaves unsupported inputs to the TS path', () => {
    const r = rng(3);
    const fx = poseFixture(r, 2, 8);
    const many: ClipSampleRef[] = Array.from({ length: MAX_POSE_SAMPLES + 1 }, (_, i) => ({
      data: fx.clips[i % 2],
      t: 0.1,
      w: 1,
      lift: 0,
    }));
    const out = { q: new Float64Array(4 * fx.cs.n), p: new Float64Array(3 * fx.cs.n) };
    const need = Int16Array.from({ length: fx.cs.n }, (_, i) => i);
    expect(wasmHooks.pose?.(fx.cs, need, 0, many, 1, out)).toBe(false);
    // an empty track: the TS path reads past its keys, the kernel declines
    const bad = { duration: 1, tracks: [{ ...fx.clips[0].tracks[0], times: new Float32Array(0) }] };
    expect(wasmHooks.pose?.(fx.cs, need, 0, [{ data: bad, t: 0.5, w: 1, lift: 0 }], 1, out)).toBe(false);
    // and the switch still gives the TS result for them
    const { ts, wasm } = both(fx, many, 1);
    expect(bits(wasm.q)).toEqual(bits(ts.q));
  });
});
