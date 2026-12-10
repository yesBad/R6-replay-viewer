/**
 * Unit 122: the Rust kernels (native/kernels, built to wasm32 with SIMD128) and their linear memory.
 *
 * The module is the committed base64 artifact (`kernelsWasm.gen.ts`, written by native/kernels/build.mjs), so
 * nothing at runtime or in CI needs a Rust toolchain. It is compiled asynchronously on first use; until it is
 * ready the callers keep their TypeScript path.
 *
 * Memory: the kernels allocate nothing. `WasmHeap` hands out 16-byte aligned ranges after `__heap_base` (a bump
 * allocator; registrations live until `reset`) and keeps typed-array views over the memory, re-made after a
 * `memory.grow` detaches the old buffer. Callers allocate first and take `views()` after their last `alloc`.
 */
import { WASM_BASE64 } from './kernelsWasm.gen';

/** ABI version the TS side was written against (`kernels_abi()` in lib.rs). */
export const KERNELS_ABI = 2;

/**
 * Registrations past which they are dropped and rebuilt (clip libraries reloaded, renderers re-made). A wasm
 * memory never shrinks, so this also caps what the kernels keep: a round registers about 1.3 MB per
 * LightClusters plus the clips it plays (see docs/units/122-rust-kernels.md).
 */
export const HEAP_RESET_BYTES = 64 * 1024 * 1024;

export interface KernelExports {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global;
  kernels_abi(): number;
  blend_pose(
    parent: number,
    localQ: number,
    localT: number,
    need: number,
    m: number,
    hips: number,
    sf: number,
    si: number,
    ns: number,
    ratio: number,
    oq: number,
    op: number,
  ): void;
  cell_world(cv: number, cw: number, tw: number, count: number): void;
  bin_lights(
    n: number,
    lf: number,
    li: number,
    cv: number,
    cw: number,
    cut: number,
    cutOk: number,
    clusterX: number,
    clusterY: number,
    clusters: number,
    cap: number,
    counts: number,
    minSlot: number,
    slots: number,
    score: number,
    visited: number,
  ): number;
  index_extent(clusters: number, counts: number, capacity: number): number;
  pack_clusters(
    clusters: number,
    counts: number,
    slots: number,
    head: number,
    idx: number,
    capacity: number,
    stats: number,
  ): number;
}

export class WasmHeap {
  /** Bumped by `reset`: registrations of an older generation are stale. */
  gen = 0;
  private readonly base: number;
  private top: number;
  private buf: ArrayBuffer | null = null;
  f64 = new Float64Array(0);
  f32 = new Float32Array(0);
  i32 = new Int32Array(0);
  u32 = new Uint32Array(0);
  i16 = new Int16Array(0);
  u8 = new Uint8Array(0);

  constructor(readonly x: KernelExports) {
    this.base = align16(Number(x.__heap_base.value));
    this.top = this.base;
  }

  /** Bytes handed out so far. */
  get used(): number {
    return this.top - this.base;
  }

  /** A fresh, zeroed, 16-byte aligned range of `bytes`; may grow the memory (take `views()` afterwards). */
  alloc(bytes: number): number {
    const at = this.top;
    const end = align16(at + Math.max(0, bytes));
    const have = this.x.memory.buffer.byteLength;
    if (end > have) this.x.memory.grow(Math.ceil((end - have) / 65536));
    this.top = end;
    return at;
  }

  /** Drop every registration (the next `alloc`s reuse the memory; callers re-register on `gen` change). */
  reset(): void {
    this.gen++;
    this.top = this.base;
    new Uint8Array(this.x.memory.buffer, this.base).fill(0);
  }

  /** Typed views over the current memory buffer. */
  views(): this {
    const b = this.x.memory.buffer;
    if (b !== this.buf) {
      this.buf = b;
      this.f64 = new Float64Array(b);
      this.f32 = new Float32Array(b);
      this.i32 = new Int32Array(b);
      this.u32 = new Uint32Array(b);
      this.i16 = new Int16Array(b);
      this.u8 = new Uint8Array(b);
    }
    return this;
  }
}

function align16(n: number): number {
  return (n + 15) & ~15;
}

let heap: WasmHeap | null = null;
let loading: Promise<WasmHeap | null> | null = null;
let failed: string | null = null;

/** The kernels once loaded (null before, when WebAssembly or SIMD128 is unavailable, or after `kernelFailed`). */
export function kernelHeap(): WasmHeap | null {
  return heap;
}

/**
 * A kernel call failed (in practice: the memory could not grow). The kernels are dropped for the session and
 * every caller keeps its TS path from now on.
 */
export function kernelFailed(e: unknown): void {
  failed = e instanceof Error ? e.message : String(e);
  heap = null;
  console.warn('[wasm] kernels dropped, keeping the TypeScript paths:', failed);
}

/** Why the kernels did not load (null: loaded or not tried). */
export function kernelError(): string | null {
  return failed;
}

/** Bytes of the committed module. */
export function kernelBytes(): Uint8Array<ArrayBuffer> {
  const s = atob(WASM_BASE64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Compile and instantiate the kernels once (async: Chromium limits synchronous compiles on the main thread). */
export function loadKernels(): Promise<WasmHeap | null> {
  if (heap) return Promise.resolve(heap);
  if (!loading)
    loading = (async () => {
      try {
        if (typeof WebAssembly !== 'object') throw new Error('no WebAssembly');
        const { instance } = await WebAssembly.instantiate(kernelBytes(), {});
        const x = instance.exports as unknown as KernelExports;
        const abi = x.kernels_abi();
        if (abi !== KERNELS_ABI) throw new Error(`kernels ABI ${abi}, expected ${KERNELS_ABI}`);
        heap = new WasmHeap(x);
        return heap;
      } catch (e) {
        failed = e instanceof Error ? e.message : String(e);
        console.warn('[wasm] kernels unavailable, keeping the TypeScript paths:', failed);
        return null;
      }
    })();
  return loading;
}
