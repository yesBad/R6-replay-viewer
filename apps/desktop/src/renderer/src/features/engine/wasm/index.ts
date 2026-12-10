/**
 * Unit 122: the Rust kernels' switch (`engine.experiment({ wasmKernels })`) and status. Importing this module
 * installs the kernels' hooks; turning a kernel on starts loading the module (the TS path runs until it is ready).
 */
import { buildClustersWasm } from './clusters';
import { WASM_KERNEL_DEFAULTS, wasmHooks, wasmKernelFlags } from './flags';
import { kernelError, kernelHeap, loadKernels } from './kernels';
import { blendPoseWasm } from './pose';

wasmHooks.pose = blendPoseWasm;
wasmHooks.clusters = buildClustersWasm;

export { loadKernels, wasmKernelFlags };

/**
 * `{ wasmKernels: boolean | { pose?, clusters? } }`, `{ reset: true }` restores the defaults. Returns the state.
 */
export function setWasmKernels(o: Record<string, unknown>): WasmKernelState {
  if (o.reset) Object.assign(wasmKernelFlags, WASM_KERNEL_DEFAULTS);
  const v = o.wasmKernels;
  if (typeof v === 'boolean') {
    wasmKernelFlags.pose = v;
    wasmKernelFlags.clusters = v;
  } else if (v && typeof v === 'object') {
    const x = v as { pose?: unknown; clusters?: unknown };
    if (typeof x.pose === 'boolean') wasmKernelFlags.pose = x.pose;
    if (typeof x.clusters === 'boolean') wasmKernelFlags.clusters = x.clusters;
  }
  if (wasmKernelFlags.pose || wasmKernelFlags.clusters) void loadKernels();
  return wasmKernelState();
}

export interface WasmKernelState {
  pose: boolean;
  clusters: boolean;
  /** The module is loaded (the switches take effect). */
  ready: boolean;
  /** Linear-memory bytes registered (skeletons, clips, cluster arrays). */
  heapBytes: number;
  error: string | null;
}

export function wasmKernelState(): WasmKernelState {
  const h = kernelHeap();
  return {
    pose: wasmKernelFlags.pose,
    clusters: wasmKernelFlags.clusters,
    ready: h !== null,
    heapBytes: h?.used ?? 0,
    error: kernelError(),
  };
}
