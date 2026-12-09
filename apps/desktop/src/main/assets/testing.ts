/** Test-only helpers for the asset service tests (never imported by production code). */
import fs from 'node:fs';
import path from 'node:path';
import { ForgeIndex, serializeIndex } from '@r6/forge';
import { listForgeStats } from './cache';

/** A real (tiny) R6FI index written by the forge serializer, matching the forges currently in gameDir. */
export function writeTestIndex(file: string, gameDir: string, entries = 3): void {
  const forges = listForgeStats(gameDir).map((f) => ({
    ...f,
    path: path.join(gameDir, f.name),
    version: 34,
  }));
  const idx = new ForgeIndex({
    gameDir,
    builtAt: '2026-11-01T00:00:00.000Z',
    forges,
    assetForge: new Uint16Array(1),
    assetPage: new Uint32Array(1),
    entryUid: new BigUint64Array(entries).map((_, i) => BigInt(i + 1)),
    entryAsset: new Uint32Array(entries),
    entrySub: new Uint32Array(entries),
    entrySize: new Uint32Array(entries),
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serializeIndex(idx));
}

/** An index holding exactly `uids`, listing `forges` (unit 108: World pre-check, lossy indexes). */
export function writeUidIndex(
  file: string,
  o: {
    uids: bigint[];
    forges?: {
      name: string;
      size?: number;
      mtimeMs?: number;
      packageWorldId?: string;
      skipped?: number;
      skipError?: string;
    }[];
    oodle?: string;
  },
): void {
  const uids = [...o.uids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = uids.length;
  const idx = new ForgeIndex({
    gameDir: 'C:/Games/R6',
    builtAt: '2026-11-01T00:00:00.000Z',
    forges: (o.forges ?? [{ name: 'datapc64.forge' }]).map((f) => ({
      size: 1,
      mtimeMs: 1,
      version: 34,
      path: `C:/Games/R6/${f.name}`,
      ...f,
    })),
    ...(o.oodle ? { oodle: o.oodle } : {}),
    assetForge: new Uint16Array(1),
    assetPage: new Uint32Array(1),
    entryUid: BigUint64Array.from(uids),
    entryAsset: new Uint32Array(n),
    entrySub: new Uint32Array(n),
    entrySize: new Uint32Array(n),
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serializeIndex(idx));
}

/** A fake install dir with two tiny `.forge` files. */
export function makeGameDir(root: string): string {
  const g = path.join(root, 'game');
  fs.mkdirSync(g, { recursive: true });
  fs.writeFileSync(path.join(g, 'datapc64.forge'), 'a');
  fs.writeFileSync(path.join(g, 'datapc64_merged_bnk_mesh.forge'), 'bb');
  fs.writeFileSync(path.join(g, 'readme.txt'), 'not a forge');
  return g;
}

/** Minimal PE32+ DLL image (x64) whose export table names the given functions. */
export function makePe(exportsNames: string[], machine = 0x8664): Uint8Array {
  const buf = new Uint8Array(0x400);
  const dv = new DataView(buf.buffer);
  buf[0] = 0x4d; // MZ
  buf[1] = 0x5a;
  dv.setUint32(0x3c, 0x40, true);
  dv.setUint32(0x40, 0x00004550, true); // PE\0\0
  dv.setUint16(0x44, machine, true);
  dv.setUint16(0x46, 1, true); // sections
  dv.setUint16(0x54, 240, true); // SizeOfOptionalHeader (PE32+)
  const opt = 0x58;
  dv.setUint16(opt, 0x20b, true);
  dv.setUint32(opt + 112, 0x1000, true); // export dir RVA
  dv.setUint32(opt + 116, 0x100, true);
  const sec = opt + 240;
  dv.setUint32(sec + 8, 0x200, true); // VirtualSize
  dv.setUint32(sec + 12, 0x1000, true); // VirtualAddress
  dv.setUint32(sec + 16, 0x200, true); // SizeOfRawData
  dv.setUint32(sec + 20, 0x200, true); // PointerToRawData
  const ed = 0x200;
  dv.setUint32(ed + 24, exportsNames.length, true);
  dv.setUint32(ed + 32, 0x1028, true); // AddressOfNames (RVA)
  let nameRva = 0x1040;
  exportsNames.forEach((n, i) => {
    dv.setUint32(0x228 + i * 4, nameRva, true);
    const off = nameRva - 0x1000 + 0x200;
    buf.set(new TextEncoder().encode(n), off);
    buf[off + n.length] = 0;
    nameRva += n.length + 1;
  });
  return buf;
}
