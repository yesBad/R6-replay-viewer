/**
 * Unit 122: `LightClusters.build` on the Rust kernels against its TS path: the texture data to the last bit and
 * the same stats, frame after frame.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { type ClusterStats, LightClusters } from '../lightingClusters';
import './index';
import { wasmHooks, wasmKernelFlags } from './flags';
import { loadKernels } from './kernels';
import { clusterFixture, rng } from './testWorkloads';

function bits(a: Float32Array): Uint32Array {
  return new Uint32Array(a.buffer, a.byteOffset, a.length);
}

const noMs = (s: ClusterStats) => ({ ...s, ms: 0 });

describe('unit 122: light-cluster kernels', () => {
  beforeAll(async () => {
    expect(await loadKernels()).not.toBeNull();
  });

  it('builds the same texture data and stats as the TS path, frame after frame', () => {
    const ts = new LightClusters();
    const wasm = new LightClusters();
    let ran = 0;
    const hook = wasmHooks.clusters!;
    const r = rng(65);
    // perspective and ortho views, few and many lights, small and large per-cell caps (drops), a light-free frame
    const frames: [number, boolean, number][] = [
      [62, false, 16],
      [256, false, 16],
      [300, false, 4],
      [40, true, 8],
      [0, false, 16],
      [180, false, 24],
      [120, true, 16],
      [62, false, 32],
    ];
    for (const [n, ortho, cap] of frames) {
      const fx = clusterFixture(r, n, ortho);
      wasmKernelFlags.clusters = false;
      ts.build(fx.lights, fx.camera, fx.toView, cap);
      const tsProj = ts.tex.updateRanges.map((x) => ({ ...x }));
      ts.tex.clearUpdateRanges();
      wasmHooks.clusters = (...a) => {
        const ok = hook(...a);
        if (ok) ran++;
        return ok;
      };
      wasmKernelFlags.clusters = true;
      wasm.build(fx.lights, fx.camera, fx.toView, cap);
      wasmKernelFlags.clusters = false;
      wasmHooks.clusters = hook;
      const wasmProj = wasm.tex.updateRanges.map((x) => ({ ...x }));
      wasm.tex.clearUpdateRanges();
      expect(noMs(wasm.stats)).toEqual(noMs(ts.stats));
      expect(wasmProj).toEqual(tsProj);
      const a = bits(ts.data);
      const b = bits(wasm.data);
      let diff = -1;
      for (let i = 0; i < a.length && diff < 0; i++) if (a[i] !== b[i]) diff = i;
      expect(diff, `first differing float of ${n} lights`).toBe(-1);
    }
    expect(ran).toBe(frames.length);
    expect(ts.stats.clusterDropped).toBeGreaterThanOrEqual(0);
  });

  it('stays identical across clear() and switching paths mid-run', () => {
    const r = rng(11);
    const ts = new LightClusters();
    const mixed = new LightClusters();
    // per frame: lights, and whether `mixed` builds on the kernels (false: its TS path), or clears
    const plan: [number, boolean | 'clear'][] = [
      [250, true],
      [30, true],
      [0, 'clear'],
      [200, true],
      [220, false],
      [20, true],
      [256, true],
    ];
    for (const [n, path] of plan) {
      if (path === 'clear') {
        ts.clear();
        mixed.clear();
      } else {
        const fx = clusterFixture(r, n);
        ts.build(fx.lights, fx.camera, fx.toView, 16);
        wasmKernelFlags.clusters = path;
        mixed.build(fx.lights, fx.camera, fx.toView, 16);
        wasmKernelFlags.clusters = false;
      }
      expect(noMs(mixed.stats)).toEqual(noMs(ts.stats));
      const a = bits(ts.data);
      const b = bits(mixed.data);
      let diff = -1;
      for (let i = 0; i < a.length && diff < 0; i++) if (a[i] !== b[i]) diff = i;
      expect(diff, `first differing float after ${n} lights (${path})`).toBe(-1);
    }
  });

  it('leaves out a light with a NaN box, as the TS loops do', () => {
    const fx = clusterFixture(rng(5), 40);
    fx.lights[3].boxMin.x = Number.NaN;
    fx.lights[7].boxMax.z = Number.NaN;
    const ts = new LightClusters();
    const wasm = new LightClusters();
    ts.build(fx.lights, fx.camera, fx.toView, 16);
    wasmKernelFlags.clusters = true;
    wasm.build(fx.lights, fx.camera, fx.toView, 16);
    wasmKernelFlags.clusters = false;
    expect(noMs(wasm.stats)).toEqual(noMs(ts.stats));
    expect(Array.from(bits(wasm.data))).toEqual(Array.from(bits(ts.data)));
  });

  it('drops (light, cell) pairs under a small cap like the TS path', () => {
    const r = rng(9);
    const fx = clusterFixture(r, 256);
    const ts = new LightClusters();
    const wasm = new LightClusters();
    ts.build(fx.lights, fx.camera, fx.toView, 2);
    wasmKernelFlags.clusters = true;
    wasm.build(fx.lights, fx.camera, fx.toView, 2);
    wasmKernelFlags.clusters = false;
    expect(ts.stats.clusterDropped).toBeGreaterThan(0);
    expect(noMs(wasm.stats)).toEqual(noMs(ts.stats));
    expect(Array.from(bits(wasm.data))).toEqual(Array.from(bits(ts.data)));
  });
});
