/**
 * Test-only: tiny synthetic `.forge` files (header page + page-aligned TOC/data container pairs) and a fake
 * Oodle, so index building runs without the game or a DLL. Never imported by production code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONTAINER_MAGIC_HI, CONTAINER_MAGIC_LO, PAGE } from './container';
import type { Oodle } from './oodle';

/** One asset: its TOC uids; `compressed` stores the TOC as an "Oodle" chunk (marker byte + raw bytes). */
export interface SyntheticAsset {
  uids: bigint[];
  compressed?: boolean;
}

const MARK = 0xee;

function container(raw: Uint8Array, compressed: boolean): Uint8Array {
  const packed = compressed ? Uint8Array.from([MARK, ...raw]) : raw;
  const out = new Uint8Array(19 + 8 + 4 + packed.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, CONTAINER_MAGIC_LO, true);
  dv.setUint32(4, CONTAINER_MAGIC_HI, true);
  dv.setUint16(8, 3, true);
  dv.setUint16(10, 0x0f, true);
  out[12] = 0;
  dv.setUint16(13, 0x8004, true);
  dv.setUint32(15, 1, true); // one chunk
  dv.setUint32(19, raw.length, true);
  dv.setUint32(23, packed.length, true);
  dv.setUint32(27, 0, true); // checksum
  out.set(packed, 31);
  return out;
}

function tocBytes(uids: bigint[]): Uint8Array {
  const b = new Uint8Array(4 + uids.length * 12);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, uids.length, true);
  uids.forEach((u, i) => {
    dv.setBigUint64(4 + i * 12, u, true);
    dv.setUint32(4 + i * 12 + 8, 16, true);
  });
  return b;
}

/** Bytes of a forge holding `assets` (page 0: `scimitar` header, then one asset per 4 KiB page run). */
export function syntheticForgeBytes(assets: SyntheticAsset[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const head = new Uint8Array(PAGE);
  head.set(new TextEncoder().encode('scimitar'), 0);
  new DataView(head.buffer).setUint32(9, 34, true);
  parts.push(head);
  for (const a of assets) {
    const toc = container(tocBytes(a.uids), !!a.compressed);
    const data = container(new Uint8Array(16 * a.uids.length), false);
    const size = Math.ceil((toc.length + data.length) / PAGE) * PAGE;
    const page = new Uint8Array(size);
    page.set(toc, 0);
    page.set(data, toc.length);
    parts.push(page);
  }
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function writeSyntheticForge(dir: string, name: string, assets: SyntheticAsset[]): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, syntheticForgeBytes(assets));
  return file;
}

/** A fake Oodle for synthetic chunks; `broken` returns 0 like a DLL that cannot decode the stream. */
export function fakeOodle(o: { file?: string; broken?: boolean } = {}): Oodle & { calls: number } {
  const fake = {
    path: o.file ?? 'C:/Games/Other/oo2core_9_win64.dll',
    calls: 0,
    decompressInto(src: Uint8Array, dst: Uint8Array): number {
      fake.calls++;
      if (o.broken || src[0] !== MARK) return 0;
      dst.set(src.subarray(1, 1 + dst.length));
      return dst.length;
    },
    decompress(src: Uint8Array, rawLen: number): Uint8Array {
      const dst = new Uint8Array(rawLen);
      if (fake.decompressInto(src, dst) !== rawLen)
        throw new Error(`Oodle: decompressed 0 of ${rawLen} bytes`);
      return dst;
    },
  };
  return fake;
}
