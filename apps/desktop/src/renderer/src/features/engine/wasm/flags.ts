/**
 * Unit 122: the switches of the Rust (WASM) kernels and the hooks their TypeScript call sites test. Kept free
 * of imports with side effects, so the kernels' owners (characters/animLoco.ts, engine/lightingClusters.ts)
 * can read it without pulling the kernels in; `./index.ts` installs the hooks.
 *
 * `engine.experiment({ wasmKernels: true | false | { pose?, clusters? } })`. Both are off by default
 * (docs/units/122-rust-kernels.md has the measurements).
 */
import type * as THREE from 'three';
import type { ClipSkeleton, ClipWorldPose } from '../../characters/anim';
import type { ClipSampleRef } from '../../characters/animLoco';
import type { ClusterLight, LightClusters } from '../lightingClusters';

export const WASM_KERNEL_DEFAULTS = { pose: false, clusters: false } as const;

/** `pose`: the locomotion blend + FK (`sampleBlend`); `clusters`: the light-cluster binning and packing. */
export const wasmKernelFlags: { pose: boolean; clusters: boolean } = { ...WASM_KERNEL_DEFAULTS };

/** Ran the blend into `out` (false: not ready or not supported for this input; the caller runs its TS path). */
export type PoseKernel = (
  cs: ClipSkeleton,
  need: Int16Array,
  hips: number,
  samples: readonly ClipSampleRef[],
  ratio: number,
  out: ClipWorldPose,
) => boolean;

/** Built the clusters (false: not ready; the caller runs its TS path). */
export type ClusterKernel = (
  lc: LightClusters,
  lights: readonly ClusterLight[],
  camera: THREE.Camera,
  toView: THREE.Matrix4,
  perCluster: number,
) => boolean;

export const wasmHooks: { pose: PoseKernel | null; clusters: ClusterKernel | null } = {
  pose: null,
  clusters: null,
};
