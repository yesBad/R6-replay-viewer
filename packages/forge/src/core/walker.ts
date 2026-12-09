/**
 * Forge walker: hops asset headers (TOC container → data container → next 4 KiB page) without reading
 * asset data, decompressing only TOCs. ~95 s for the whole install, ~1.3 s for a 3.8 GB texture forge.
 */
import fs from 'node:fs';
import {
  decompressContainer,
  findPackageDescriptor,
  isContainerMagic,
  PACKAGE_DESCRIPTOR_HEAD,
  PAGE,
  parseContainerHeader,
  parseToc,
  readAt,
  readContainerHeaderAt,
  type TocEntry,
} from './container';
import type { Oodle } from './oodle';

export interface WalkedAsset {
  /** File offset of the TOC container (page aligned). */
  offset: number;
  toc: TocEntry[];
  /** File offset + on-disk size of the data container. */
  dataOffset: number;
  dataSize: number;
  dataRawSize: number;
}

export interface ForgeFileInfo {
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
  version: number;
  /** Plaintext package name from the trailer descriptor (map forges), e.g. PVP04_ClubHouse_MOD. */
  packageName?: string;
  /** u64 at descriptor+0x5C (== replay worldid for map forges). */
  packageWorldId?: string;
  /**
   * Assets whose TOC could not be decoded when the forge was indexed (Oodle failure, read error, a file being
   * written): their resources are missing from the index. Set only when > 0; such a forge is walked again when
   * the index is refreshed with another Oodle DLL (`staleForges`), or when a job asks for it (`rewalk`).
   */
  skipped?: number;
  /** The first of those errors. */
  skipError?: string;
}

const SCAN_BLOCK = 1 << 20;

function findNextMagic(fd: number, from: number, size: number): number {
  let pos = Math.ceil(from / PAGE) * PAGE;
  while (pos + 8 <= size) {
    const len = Math.min(SCAN_BLOCK, size - pos);
    const b = readAt(fd, pos, len);
    for (let o = 0; o + 8 <= b.length; o += PAGE) if (isContainerMagic(b, o)) return pos + o;
    pos += len;
  }
  return -1;
}

export interface WalkOptions {
  oodle?: Oodle;
  onAsset: (a: WalkedAsset) => void;
  /** Called with bytes walked so far. */
  onProgress?: (pos: number, size: number) => void;
  /** An asset whose TOC could not be decoded (it is left out). */
  onSkip?: (s: { offset: number; error: string }) => void;
  signal?: AbortSignal;
}

/** Walk all assets of one forge file. Returns the number of assets. */
export function walkForge(file: string, opts: WalkOptions): number {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let pos = findNextMagic(fd, 0, size);
    let count = 0;
    let lastReport = 0;
    while (pos >= 0 && pos + 19 <= size) {
      if (opts.signal?.aborted) throw new Error('aborted');
      const tocH = readContainerHeaderAt(fd, pos);
      if (!tocH) {
        pos = findNextMagic(fd, pos + PAGE, size);
        continue;
      }
      const dataOffset = pos + tocH.totalSize;
      const dataH = readContainerHeaderAt(fd, dataOffset);
      if (!dataH) {
        // a lone container (no TOC/data pair) — skip it
        pos = findNextMagic(fd, dataOffset, size);
        continue;
      }
      let toc: TocEntry[] = [];
      try {
        const raw = readAt(fd, pos, tocH.totalSize);
        const h = parseContainerHeader(raw);
        if (h) toc = parseToc(decompressContainer(raw, 0, h, opts.oodle));
      } catch (e) {
        toc = [];
        opts.onSkip?.({ offset: pos, error: e instanceof Error ? e.message : String(e) });
      }
      if (toc.length) {
        opts.onAsset({ offset: pos, toc, dataOffset, dataSize: dataH.totalSize, dataRawSize: dataH.rawSize });
        count++;
      }
      const end = dataOffset + dataH.totalSize;
      const next = Math.ceil(end / PAGE) * PAGE;
      if (next + 8 <= size) {
        const peek = readAt(fd, next, 8);
        pos = isContainerMagic(peek) ? next : findNextMagic(fd, next + PAGE, size);
      } else pos = -1;
      if (opts.onProgress && pos - lastReport > 64 << 20) {
        lastReport = pos;
        opts.onProgress(pos, size);
      }
    }
    opts.onProgress?.(size, size);
    return count;
  } finally {
    fs.closeSync(fd);
  }
}

/** Header + trailer info of a forge file (cheap). */
export function readForgeInfo(file: string): ForgeFileInfo {
  const st = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  try {
    const head = readAt(fd, 0, 16);
    const magic = new TextDecoder().decode(head.subarray(0, 8));
    const version = magic === 'scimitar' ? new DataView(head.buffer).getUint32(9, true) : 0;
    const tailLen = Math.min(st.size, 256 * 1024);
    const tail = readAt(fd, st.size - tailLen, tailLen);
    let packageName: string | undefined;
    let packageWorldId: string | undefined;
    const at = findPackageDescriptor(tail);
    if (at >= 0) {
      const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
      if (at + 0x5c + 8 <= tail.length) packageWorldId = dv.getBigUint64(at + 0x5c, true).toString();
      // plaintext package name: longest printable run after the descriptor
      let s = at + PACKAGE_DESCRIPTOR_HEAD;
      let best = '';
      for (let i = s; i < Math.min(tail.length, s + 256); i++) {
        const c = tail[i];
        if (c >= 0x20 && c < 0x7f) continue;
        const run = new TextDecoder().decode(tail.subarray(s, i));
        if (run.length > best.length && /^[A-Za-z0-9_]+$/.test(run)) best = run;
        s = i + 1;
      }
      packageName = best || undefined;
    }
    const name = file.replace(/\\/g, '/').split('/').pop() ?? file;
    return { name, path: file, size: st.size, mtimeMs: st.mtimeMs, version, packageName, packageWorldId };
  } finally {
    fs.closeSync(fd);
  }
}
