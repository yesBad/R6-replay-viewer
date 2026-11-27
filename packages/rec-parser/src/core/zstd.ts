/**
 * zstd decompression: node:zlib (Node ≥ 22.15 / Electron main) → Bun → fzstd (pure JS fallback).
 * Each `.rec` chunk is one standalone zstd frame with known raw length.
 */
import * as zlib from 'node:zlib';
import { decompress as fzstdDecompress } from 'fzstd';

type ZstdFn = (src: Uint8Array, rawLen?: number) => Uint8Array;

function pick(): { name: string; fn: ZstdFn } {
  const z = zlib as unknown as { zstdDecompressSync?: (b: Uint8Array) => Buffer };
  if (typeof z.zstdDecompressSync === 'function') {
    const f = z.zstdDecompressSync;
    return { name: 'node:zlib', fn: (src) => new Uint8Array(f(src)) };
  }
  const bun = (globalThis as { Bun?: { zstdDecompressSync?: (b: Uint8Array) => Uint8Array } }).Bun;
  if (bun?.zstdDecompressSync) {
    const f = bun.zstdDecompressSync;
    return { name: 'bun', fn: (src) => f(src) };
  }
  return {
    name: 'fzstd',
    fn: (src, rawLen) => (rawLen ? fzstdDecompress(src, new Uint8Array(rawLen)) : fzstdDecompress(src)),
  };
}

let impl: { name: string; fn: ZstdFn } | undefined;

export function zstdBackend(): string {
  impl ??= pick();
  return impl.name;
}

export function zstdDecompress(src: Uint8Array, rawLen?: number): Uint8Array {
  impl ??= pick();
  const out = impl.fn(src, rawLen);
  if (rawLen !== undefined && out.length !== rawLen) {
    throw new Error(`zstd: expected ${rawLen} bytes, got ${out.length} (${impl.name})`);
  }
  return out;
}

/** Force the pure-JS path (tests). */
export function zstdDecompressFallback(src: Uint8Array, rawLen?: number): Uint8Array {
  return rawLen ? fzstdDecompress(src, new Uint8Array(rawLen)) : fzstdDecompress(src);
}
