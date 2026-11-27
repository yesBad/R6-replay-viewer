/**
 * Node-side readers for the media index:
 *  - `readAssetHead`: decompress only the first data chunks of a forge asset (enough for the sub-file
 *    header + WEM/PLUG header) — media assets are read whole only when served.
 *  - `scanSoundMedia`: hop the 4 KiB-aligned raw RIFFs of a `*_soundmedia*.forge` (sound.md §1.1: no
 *    containers, no ids, only zero padding between files).
 */
import fs from 'node:fs';
import {
  CONTAINER_HEAD,
  decompressContainer,
  PAGE,
  parseToc,
  readAt,
  readContainerHeaderAt,
  type TocEntry,
} from '../../core/container';
import type { Oodle } from '../../core/oodle';
import { mediaMagic, parseMediaHeader, type WemInfo } from './riff';

export interface AssetHead {
  toc: TocEntry[];
  /** Decompressed prefix of the data container (the whole container when `complete`). */
  data: Uint8Array;
  complete: boolean;
}

/**
 * Read the asset at `offset` (TOC container + data container) and decompress data chunks until at
 * least `want` bytes are available (Infinity = everything). Chunks are independent (stored or Oodle).
 */
export function readAssetHead(
  fd: number,
  offset: number,
  oodle: Oodle | undefined,
  want: number,
): AssetHead | undefined {
  const tocH = readContainerHeaderAt(fd, offset);
  if (!tocH) return undefined;
  const tocRaw = readAt(fd, offset, tocH.totalSize);
  const toc = parseToc(decompressContainer(tocRaw, 0, tocH, oodle));
  const dataAt = offset + tocH.totalSize;
  const h = readContainerHeaderAt(fd, dataAt);
  if (!h) return undefined;
  let n = 0;
  let raw = 0;
  let packedBytes = 0;
  while (n < h.chunkCount && raw < want) {
    raw += h.unpacked[n];
    packedBytes += 4 + h.packed[n];
    n++;
  }
  const head = CONTAINER_HEAD + h.chunkCount * 8;
  const src = readAt(fd, dataAt + head, packedBytes);
  const out = new Uint8Array(raw);
  let s = 0;
  let d = 0;
  for (let i = 0; i < n; i++) {
    s += 4; // checksum
    const pk = h.packed[i];
    const un = h.unpacked[i];
    if (s + pk > src.length) throw new RangeError(`asset @${offset}: data chunk ${i} truncated`);
    const chunk = src.subarray(s, s + pk);
    if (pk === un) out.set(chunk, d);
    else {
      if (!oodle) throw new Error('Oodle required to decompress this container');
      const got = oodle.decompressInto(chunk, out.subarray(d, d + un));
      if (got !== un) throw new Error(`Oodle: chunk ${i} decompressed ${got} of ${un}`);
    }
    s += pk;
    d += un;
  }
  return { toc, data: out, complete: n === h.chunkCount };
}

export interface RawMedia {
  /** File offset of the RIFF/PLUG magic. */
  offset: number;
  info: WemInfo;
}

export interface ScanStats {
  riffs: number;
  plugs: number;
  rejected: number;
  bytesRead: number;
}

const HEAD_READ = PAGE;
const SEARCH_BLOCK = 1 << 20;

/**
 * Enumerate raw media in a soundmedia forge: after each file, jump to the next 4 KiB page; when that
 * page is not a RIFF/PLUG, search forward page by page (1 MiB reads).
 */
export function scanSoundMedia(
  file: string,
  onMedia: (m: RawMedia) => void,
  signal?: AbortSignal,
): ScanStats {
  const stats: ScanStats = { riffs: 0, plugs: 0, rejected: 0, bytesRead: 0 };
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const read = (at: number, len: number): Uint8Array => {
      const b = readAt(fd, at, Math.min(len, size - at));
      stats.bytesRead += b.length;
      return b;
    };
    /** First page ≥ `from` that starts with a media magic, or -1. */
    const search = (from: number): number => {
      let pos = Math.ceil(from / PAGE) * PAGE;
      while (pos + 12 <= size) {
        const b = read(pos, SEARCH_BLOCK);
        for (let o = 0; o + 12 <= b.length; o += PAGE) if (mediaMagic(b, o)) return pos + o;
        pos += b.length;
      }
      return -1;
    };
    let pos = search(0);
    while (pos >= 0 && pos + 12 <= size) {
      if (signal?.aborted) throw new Error('aborted');
      let head = read(pos, HEAD_READ);
      if (!mediaMagic(head)) {
        pos = search(pos + PAGE);
        continue;
      }
      let info = parseMediaHeader(head);
      // headers with big cue/LIST chunks (voice lines) may need more than one page
      if (info === 'truncated' && head.length === HEAD_READ) {
        head = read(pos, 64 * 1024);
        info = parseMediaHeader(head);
      }
      if (typeof info === 'string' || info.size < 12 || pos + info.size > size) {
        stats.rejected++;
        pos = search(pos + PAGE);
        continue;
      }
      if (mediaMagic(head) === 'plug') stats.plugs++;
      else stats.riffs++;
      onMedia({ offset: pos, info });
      pos = Math.ceil((pos + info.size) / PAGE) * PAGE;
    }
    return stats;
  } finally {
    fs.closeSync(fd);
  }
}
