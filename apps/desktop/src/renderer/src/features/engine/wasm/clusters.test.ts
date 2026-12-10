/**
 * Unit 122: `LightClusters.build` on the Rust kernels against its TS path (unit 119's `buildFast`): the texture
 * data to the last bit, the same upload ranges and the same stats, frame after frame.
 */
import type * as THREE from 'three';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type ClusterStats, LightClusters } from '../lightingClusters';
import { LIGHT_COST_DEFAULT, lightCostFlags } from '../lightingCostFlags';
import './index';
import { wasmHooks, wasmKernelFlags } from './flags';
import { loadKernels } from './kernels';
import { type ClusterFixture, clusterFixture, rng, turnedFixture } from './testWorkloads';

function bits(a: Float32Array): Uint32Array {
  return new Uint32Array(a.buffer, a.byteOffset, a.length);
}

const noMs = (s: ClusterStats) => ({ ...s, ms: 0 });

/** Build `fx` on both, the second on the kernels; expect the same data, upload ranges and stats. */
function same(
  ts: LightClusters,
  wasm: LightClusters,
  fx: ClusterFixture,
  cap: number,
  what: string,
): boolean {
  wasmKernelFlags.clusters = false;
  ts.build(fx.lights, fx.camera, fx.toView, cap);
  const tsRanges = ts.tex.updateRanges.map((x) => ({ ...x }));
  ts.tex.clearUpdateRanges();
  let ran = false;
  const hook = wasmHooks.clusters!;
  wasmHooks.clusters = (...a) => {
    ran = hook(...a);
    return ran;
  };
  wasmKernelFlags.clusters = true;
  try {
    wasm.build(fx.lights, fx.camera, fx.toView, cap);
  } finally {
    wasmKernelFlags.clusters = false;
    wasmHooks.clusters = hook;
  }
  const wasmRanges = wasm.tex.updateRanges.map((x) => ({ ...x }));
  wasm.tex.clearUpdateRanges();
  expect(noMs(wasm.stats), what).toEqual(noMs(ts.stats));
  expect(wasmRanges, what).toEqual(tsRanges);
  const a = bits(ts.data);
  const b = bits(wasm.data);
  let diff = -1;
  for (let i = 0; i < a.length && diff < 0; i++) if (a[i] !== b[i]) diff = i;
  expect(diff, `first differing float: ${what}`).toBe(-1);
  return ran;
}

describe('unit 122: light-cluster kernels', () => {
  beforeAll(async () => {
    expect(await loadKernels()).not.toBeNull();
  });
  afterEach(() => {
    lightCostFlags.on = LIGHT_COST_DEFAULT;
    wasmKernelFlags.clusters = false;
  });

  it('builds the same texture data, upload ranges and stats as the TS path, frame after frame', () => {
    const ts = new LightClusters();
    const wasm = new LightClusters();
    const r = rng(65);
    let ran = 0;
    let reused = 0;
    // perspective and ortho views, few and many lights, small and large per-cell caps (drops), a light-free
    // frame; each frame then repeated (the lists reused) and seen from a turned camera (binned again)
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
      for (const [f, what] of [
        [fx, 'new'],
        [fx, 'repeat'],
        [turnedFixture(fx, 2), 'turned'],
      ] as const) {
        if (same(ts, wasm, f, cap, `${n} lights, ortho ${ortho}, cap ${cap}: ${what}`)) ran++;
        if (ts.stats.reused) reused++;
      }
    }
    expect(ran).toBe(frames.length * 3);
    expect(reused).toBe(frames.length);
  });

  it('matches without the cut (a skewed projection: cells of a column do not share x)', () => {
    const ts = new LightClusters();
    const wasm = new LightClusters();
    const fx = clusterFixture(rng(3), 200);
    const cam = fx.camera.clone() as THREE.PerspectiveCamera;
    cam.projectionMatrix.copy(fx.camera.projectionMatrix);
    cam.projectionMatrix.elements[4] = 0.25;
    const skew = { ...fx, camera: cam };
    expect(same(ts, wasm, skew, 16, 'skewed')).toBe(true);
    expect((ts as unknown as { cutOk: boolean }).cutOk).toBe(false);
    expect(same(ts, wasm, fx, 16, 'straight')).toBe(true);
    expect((ts as unknown as { cutOk: boolean }).cutOk).toBe(true);
  });

  it('stays identical across clear(), switching paths mid-run and lightCost off', () => {
    const r = rng(11);
    const ts = new LightClusters();
    const mixed = new LightClusters();
    // per frame: lights, and whether `mixed` builds on the kernels (false: its TS path), or clears; `legacy`
    // turns lightCost off for both (the kernels decline, the TS legacy build runs)
    const plan: [number, boolean | 'clear' | 'legacy'][] = [
      [250, true],
      [30, true],
      [0, 'clear'],
      [200, true],
      [220, false],
      [220, true],
      [20, 'legacy'],
      [256, true],
      [256, false],
      [40, true],
    ];
    let declined = 0;
    const hook = wasmHooks.clusters!;
    for (const [n, path] of plan) {
      const fx = clusterFixture(r, n);
      if (path === 'clear') {
        ts.clear();
        mixed.clear();
      } else {
        lightCostFlags.on = path !== 'legacy';
        ts.build(fx.lights, fx.camera, fx.toView, 16);
        wasmKernelFlags.clusters = path !== false;
        wasmHooks.clusters = (...a) => {
          const ok = hook(...a);
          if (!ok) declined++;
          return ok;
        };
        mixed.build(fx.lights, fx.camera, fx.toView, 16);
        wasmHooks.clusters = hook;
        wasmKernelFlags.clusters = false;
        lightCostFlags.on = LIGHT_COST_DEFAULT;
      }
      expect(noMs(mixed.stats)).toEqual(noMs(ts.stats));
      const a = bits(ts.data);
      const b = bits(mixed.data);
      let diff = -1;
      for (let i = 0; i < a.length && diff < 0; i++) if (a[i] !== b[i]) diff = i;
      expect(diff, `first differing float after ${n} lights (${path})`).toBe(-1);
    }
    expect(declined).toBe(1);
  });

  it('leaves out a light with a NaN box, as the TS loops do', () => {
    const fx = clusterFixture(rng(5), 40);
    fx.lights[3].boxMin.x = Number.NaN;
    fx.lights[7].boxMax.z = Number.NaN;
    expect(same(new LightClusters(), new LightClusters(), fx, 16, 'NaN box')).toBe(true);
  });

  it('drops (light, cell) pairs under a small cap like the TS path', () => {
    const fx = clusterFixture(rng(9), 256);
    const ts = new LightClusters();
    expect(same(ts, new LightClusters(), fx, 2, 'cap 2')).toBe(true);
    expect(ts.stats.clusterDropped).toBeGreaterThan(0);
  });

  it('ranks by `rank` when a light has one', () => {
    const r = rng(21);
    const fx = clusterFixture(r, 220);
    for (const l of fx.lights) l.rank = r() * 50;
    const ts = new LightClusters();
    expect(same(ts, new LightClusters(), fx, 4, 'rank')).toBe(true);
    expect(ts.stats.clusterDropped).toBeGreaterThan(0);
  });
});
