/**
 * Unit 122: TS against WASM on the two kernels, opt-in (`R6_122_BENCH=1`). Prints per-call times (µs, p10 / p50 /
 * p90 over interleaved rounds, after warm-up) for:
 *  - the locomotion blend (`sampleBlend`): the TS path; the WASM path as the app calls it (hook, sample writes,
 *    pose copied out); the bare kernel; and the whole `locoPose` with the switch off / on;
 *  - the light clusters (`LightClusters.build`): with a moving camera, the TS build (unit 119), the WASM build,
 *    unit 65's legacy TS build and the bare kernels; with a still camera (lists reused), the TS and WASM builds.
 * Workloads: synthetic (testWorkloads.ts) and, with R6_REAL=1 and R6_SHOTS_CACHE (or R6_122_CACHE) pointing at
 * an asset cache, the real animation library on a real operator skeleton. Prints numbers only (no names).
 * R6_122_OUT=<file> also writes the JSON. `R6_122_ROUNDS` (default 40) sets the recorded rounds.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AnimLibrary, BoneInfo } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { AnimLibraryStore, type ClipSkeleton, clipSkeleton } from '../../characters/anim';
import { type ClipSampleRef, locoPose, locoSamples, sampleBlend, sizeRatio } from '../../characters/animLoco';
import { defaultRigInput, type RigInput } from '../../characters/rig';
import { B, type RigSkeleton, resolveSkeleton } from '../../characters/skeleton';
import { LightClusters } from '../lightingClusters';
import { LIGHT_COST_DEFAULT, lightCostFlags } from '../lightingCostFlags';
import './index';
import { clusterKernelOnly } from './clusters';
import { wasmKernelFlags } from './flags';
import { loadKernels } from './kernels';
import { poseKernelOnly } from './pose';
import { clusterFixture, poseFixture, rng, sampleSet, turnedFixture } from './testWorkloads';

const BENCH = process.env.R6_122_BENCH === '1';
const ROUNDS = Number(process.env.R6_122_ROUNDS ?? 40);
const WARM = 4;

interface Row {
  p10: number;
  p50: number;
  p90: number;
}

function pct(xs: number[]): Row {
  const s = [...xs].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
  const r = (x: number) => Math.round(x * 100) / 100;
  return { p10: r(at(0.1)), p50: r(at(0.5)), p90: r(at(0.9)) };
}

/**
 * Interleaved rounds: every round times each variant once (µs per call: `calls` calls of `fn`), in an order that
 * alternates (A B C, C B A, …) so drift hits all alike. `WARM` unrecorded rounds first.
 */
function bench(variants: Record<string, { calls: number; fn: () => void }>): Record<string, Row> {
  const names = Object.keys(variants);
  const out: Record<string, number[]> = Object.fromEntries(names.map((n) => [n, []]));
  for (let round = 0; round < WARM + ROUNDS; round++) {
    const order = round % 2 ? [...names].reverse() : names;
    for (const n of order) {
      const v = variants[n];
      const t0 = performance.now();
      v.fn();
      const us = ((performance.now() - t0) * 1000) / v.calls;
      if (round >= WARM) out[n].push(us);
    }
  }
  return Object.fromEntries(names.map((n) => [n, pct(out[n])]));
}

interface PoseWork {
  name: string;
  sk: RigSkeleton;
  cs: ClipSkeleton;
  blends: { samples: ClipSampleRef[]; ratio: number }[];
  /** For `locoPose`: the store and the rig inputs (real data only). */
  store?: AnimLibraryStore;
  inputs?: RigInput[];
}

function syntheticPose(): PoseWork {
  const r = rng(122);
  const fx = poseFixture(r, 12, 40);
  const blends = Array.from({ length: 64 }, () => ({
    samples: sampleSet(r, fx.clips, 2 + Math.floor(r() * 3)),
    ratio: 0.9 + r() * 0.2,
  }));
  return {
    name: 'synthetic: mock skeleton (23 bones), 12 clips × 40 keys, 2–4 clips per blend',
    ...fx,
    blends,
  };
}

/** The real animation library on a real operator's body skeleton (the first character in the cache). */
function realPose(cache: string): PoseWork | null {
  const lib = JSON.parse(readFileSync(join(cache, 'anims/library.json'), 'utf8')) as AnimLibrary;
  const bin = new Uint8Array(readFileSync(join(cache, 'anims', lib.bin)));
  const store = AnimLibraryStore.from(lib, bin);
  const chars = join(cache, 'characters');
  let bones: BoneInfo[] | undefined;
  for (const d of readdirSync(chars)) {
    const m = join(chars, d, 'manifest.json');
    if (!existsSync(m)) continue;
    const man = JSON.parse(readFileSync(m, 'utf8')) as { skeleton?: { bones?: BoneInfo[] } };
    if (man.skeleton?.bones?.length) {
      bones = man.skeleton.bones;
      break;
    }
  }
  if (!bones) return null;
  const sk = resolveSkeleton(bones);
  const cs = clipSkeleton(sk);
  if (!cs) return null;
  const ratio = sizeRatio(sk, lib);
  const inputs: RigInput[] = [];
  const blends: PoseWork['blends'] = [];
  for (const speed of [0, 1.2, 2.5, 4, 5.8])
    for (const dir of [0, 40, 90, 150, -120])
      for (const crouch of [0, 0.4, 1]) {
        const a = (dir * Math.PI) / 180;
        const inp: RigInput = { ...defaultRigInput(), speed, crouch, moveDir: [Math.sin(a), Math.cos(a)] };
        inputs.push(inp);
        const samples = locoSamples(lib, inp, ratio, (speed * 0.37 + dir / 360 + 1) % 1, 10 + speed, store);
        if (samples.length) blends.push({ samples, ratio });
      }
  if (!blends.length) return null;
  const n = blends.map((b) => b.samples.length);
  return {
    name: `real: ${cs.n}-bone body skeleton, game locomotion clips (${Math.min(...n)}–${Math.max(...n)} clips per blend, mean ${(n.reduce((a, b) => a + b, 0) / n.length).toFixed(1)})`,
    sk,
    cs,
    blends,
    store,
    inputs,
  };
}

function poseBench(w: PoseWork) {
  const kernels = w.blends.map((b) => {
    // need / hips as locoRig has them (canonical bones and their ancestors)
    const mark = new Uint8Array(w.cs.n);
    for (const c of w.cs.canonBone) for (let i = c; i >= 0 && !mark[i]; i = w.cs.parent[i]) mark[i] = 1;
    const need = Int16Array.from([...mark.keys()].filter((i) => mark[i]));
    return poseKernelOnly(w.cs, need, w.cs.canonBone[B.Hips], b.samples, b.ratio);
  });
  expect(kernels.every((k) => k !== null)).toBe(true);
  const run = (on: boolean) => () => {
    wasmKernelFlags.pose = on;
    for (const b of w.blends) sampleBlend(w.cs, b.samples, b.ratio);
    wasmKernelFlags.pose = false;
  };
  const calls = w.blends.length;
  const variants: Record<string, { calls: number; fn: () => void }> = {
    ts: { calls, fn: run(false) },
    wasm: { calls, fn: run(true) },
    kernelOnly: {
      calls,
      fn: () => {
        for (const k of kernels) k?.();
      },
    },
  };
  if (w.store && w.inputs) {
    const store = w.store;
    const inputs = w.inputs;
    const pose = (on: boolean) => () => {
      wasmKernelFlags.pose = on;
      for (let i = 0; i < inputs.length; i++) locoPose(w.sk, inputs[i], { store, time: 10 + i * 0.01 });
      wasmKernelFlags.pose = false;
    };
    variants.locoPoseTs = { calls: inputs.length, fn: pose(false) };
    variants.locoPoseWasm = { calls: inputs.length, fn: pose(true) };
  }
  // JIT warm-up
  for (let i = 0; i < 30; i++) for (const v of Object.values(variants)) v.fn();
  return bench(variants);
}

/**
 * One cluster workload: a moving camera (each call alternates between two views 1° apart, so every build bins
 * again) on the TS build (unit 119's `buildFast`), the WASM build, unit 65's legacy TS build (`lightCost` off)
 * and the bare kernels; and a still camera (the same inputs: 119 reuses the lists) on TS and WASM.
 */
function clusterBench(n: number, cap: number) {
  const fx = clusterFixture(rng(n), n);
  const views = [fx, turnedFixture(fx, 1)];
  const moving = (on: boolean, legacy = false) => {
    const lc = new LightClusters();
    let f = 0;
    return () => {
      const v = views[f];
      f ^= 1;
      wasmKernelFlags.clusters = on;
      lightCostFlags.on = !legacy;
      lc.build(v.lights, v.camera, v.toView, cap);
      lightCostFlags.on = LIGHT_COST_DEFAULT;
      wasmKernelFlags.clusters = false;
    };
  };
  const still = (on: boolean) => {
    const lc = new LightClusters();
    return () => {
      wasmKernelFlags.clusters = on;
      lc.build(fx.lights, fx.camera, fx.toView, cap);
      wasmKernelFlags.clusters = false;
    };
  };
  const probe = new LightClusters();
  wasmKernelFlags.clusters = true;
  probe.build(fx.lights, fx.camera, fx.toView, cap);
  wasmKernelFlags.clusters = false;
  const { ms: _ms, reused: _r, ...stats } = probe.stats;
  const kernel = clusterKernelOnly(probe, n, cap);
  expect(kernel).not.toBeNull();
  const variants = {
    tsMoving: { calls: 1, fn: moving(false) },
    wasmMoving: { calls: 1, fn: moving(true) },
    tsLegacyMoving: { calls: 1, fn: moving(false, true) },
    kernelOnly: { calls: 1, fn: () => kernel?.() },
    tsStill: { calls: 1, fn: still(false) },
    wasmStill: { calls: 1, fn: still(true) },
  };
  for (let i = 0; i < 30; i++) for (const v of Object.values(variants)) v.fn();
  const rows = bench(variants);
  return { lights: n, perCluster: cap, stats, us: rows };
}

describe('unit 122: TS vs WASM kernels (bench)', () => {
  it.skipIf(!BENCH)(
    'times the kernels',
    async () => {
      expect(await loadKernels()).not.toBeNull();
      const report: Record<string, unknown> = { rounds: ROUNDS, warm: WARM };
      const works = [syntheticPose()];
      const cache = process.env.R6_122_CACHE ?? process.env.R6_SHOTS_CACHE;
      if (process.env.R6_REAL === '1' && cache && existsSync(join(cache, 'anims/library.json'))) {
        const real = realPose(cache);
        if (real) works.push(real);
      }
      report.pose = works.map((w) => ({ workload: w.name, blends: w.blends.length, us: poseBench(w) }));
      report.clusters = [
        clusterBench(62, 16),
        clusterBench(160, 16),
        clusterBench(256, 16),
        clusterBench(256, 8),
      ];
      console.log(`[122] bench\n${JSON.stringify(report, null, 1)}`);
      if (process.env.R6_122_OUT) writeFileSync(process.env.R6_122_OUT, JSON.stringify(report, null, 1));
    },
    600_000,
  );
});
