/**
 * Unit 122: the committed kernels module is the build of the committed sources (CI has no Rust toolchain, so
 * this is the check that nobody edited native/kernels without rebuilding), and it loads with the ABI the TS
 * side expects. `node native/kernels/build.mjs --check` (with Rust) also rebuilds it and compares the bytes.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { wasmHooks } from './flags';
import { KERNELS_ABI, kernelBytes, kernelError, kernelHeap, loadKernels, type WasmHeap } from './kernels';
import { poseFixture, rng, sampleSet } from './testWorkloads';
import './index';
import { SOURCE_SHA256, WASM_SHA256 } from './kernelsWasm.gen';

const crate = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../../../native/kernels');
/** native/kernels/build.mjs `SOURCES` */
const SOURCES = ['Cargo.toml', '.cargo/config.toml', 'src/lib.rs'];

describe('unit 122: kernels module', () => {
  it('was built from the committed crate sources', () => {
    const h = createHash('sha256');
    for (const f of SOURCES) {
      h.update(`${f}\n`);
      h.update(readFileSync(resolve(crate, f), 'utf8').replace(/\r\n/g, '\n'));
    }
    expect(h.digest('hex'), 'native/kernels changed: run `node native/kernels/build.mjs`').toBe(
      SOURCE_SHA256,
    );
    expect(createHash('sha256').update(kernelBytes()).digest('hex')).toBe(WASM_SHA256);
  });

  it('loads, reports its ABI and grows its memory for allocations', async () => {
    const heap = await loadKernels();
    expect(heap).not.toBeNull();
    const h = heap as WasmHeap;
    expect(h.x.kernels_abi()).toBe(KERNELS_ABI);
    const before = h.x.memory.buffer.byteLength;
    const used = h.used;
    const at = h.alloc(3 * 65536 + 5);
    expect(at % 16).toBe(0);
    expect(h.used).toBeGreaterThanOrEqual(used + 3 * 65536 + 5);
    expect(h.x.memory.buffer.byteLength).toBeGreaterThan(before);
    expect(h.views().f64.buffer).toBe(h.x.memory.buffer);
  });

  // last: it drops the kernels for the rest of this file
  it('drops the kernels instead of breaking the frame when the memory cannot grow', async () => {
    const h = (await loadKernels()) as WasmHeap;
    // fill the memory to its end, so the next registration must grow it
    h.alloc(h.x.memory.buffer.byteLength - h.alloc(0));
    Object.defineProperty(h.x.memory, 'grow', {
      value: () => {
        throw new RangeError('WebAssembly.Memory.grow(): Maximum memory size exceeded');
      },
    });
    const fx = poseFixture(rng(2), 2, 8);
    const out = { q: new Float64Array(4 * fx.cs.n), p: new Float64Array(3 * fx.cs.n) };
    const need = Int16Array.from({ length: fx.cs.n }, (_, i) => i);
    expect(wasmHooks.pose?.(fx.cs, need, 0, sampleSet(rng(1), fx.clips, 2), 1, out)).toBe(false);
    expect(kernelHeap()).toBeNull();
    expect(kernelError()).toMatch(/grow/);
  });
});
