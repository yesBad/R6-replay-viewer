/**
 * `.forge` data containers (forge-format.md §2):
 *   u64 magic 0x1015FA9957FBAA37 | u16 3 | u16 0x0F | u8 0 | u16 0x8004 | u32 chunkCount
 *   chunkCount × { u32 unpacked, u32 packed }
 *   per chunk: u32 checksum, data[packed]   (packed == unpacked → stored, else Oodle)
 * An asset = TOC container (`u32 count, count × {u64 uid, u32 size & 0x3FFFFFFF}` [+16 B hash]) followed
 * by the data container (concatenated sub-files); each asset starts on a 4 KiB boundary.
 */
import fs from 'node:fs';
import { indexOfBytes } from './bytes';
import type { Oodle } from './oodle';

export const CONTAINER_MAGIC = 0x1015fa9957fbaa37n;
export const CONTAINER_MAGIC_LO = 0x57fbaa37;
export const CONTAINER_MAGIC_HI = 0x1015fa99;
export const CONTAINER_HEAD = 19;
export const PAGE = 4096;
export const TOC_SIZE_MASK = 0x3fffffff;

export interface ContainerHeader {
  chunkCount: number;
  unpacked: Uint32Array;
  packed: Uint32Array;
  /** Total bytes of the container on disk (header + table + checksums + data). */
  totalSize: number;
  /** Total decompressed size. */
  rawSize: number;
}

export function isContainerMagic(b: Uint8Array, at = 0): boolean {
  if (at + 8 > b.length) return false;
  const dv = new DataView(b.buffer, b.byteOffset + at, 8);
  return dv.getUint32(0, true) === CONTAINER_MAGIC_LO && dv.getUint32(4, true) === CONTAINER_MAGIC_HI;
}

/** Parse a container header from `b` at `at` (needs CONTAINER_HEAD + 8·chunkCount bytes). */
export function parseContainerHeader(b: Uint8Array, at = 0): ContainerHeader | undefined {
  if (!isContainerMagic(b, at) || at + CONTAINER_HEAD > b.length) return undefined;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const chunkCount = dv.getUint32(at + 15, true);
  if (chunkCount > 1 << 16) return undefined;
  if (at + CONTAINER_HEAD + chunkCount * 8 > b.length) throw new RangeError('container table truncated');
  const unpacked = new Uint32Array(chunkCount);
  const packed = new Uint32Array(chunkCount);
  let totalSize = CONTAINER_HEAD + chunkCount * 8;
  let rawSize = 0;
  for (let i = 0; i < chunkCount; i++) {
    unpacked[i] = dv.getUint32(at + CONTAINER_HEAD + i * 8, true);
    packed[i] = dv.getUint32(at + CONTAINER_HEAD + i * 8 + 4, true);
    totalSize += 4 + packed[i];
    rawSize += unpacked[i];
  }
  return { chunkCount, unpacked, packed, totalSize, rawSize };
}

/** Decompress a full container whose bytes start at `at` in `b`. */
export function decompressContainer(
  b: Uint8Array,
  at: number,
  h: ContainerHeader,
  oodle: Oodle | undefined,
): Uint8Array {
  const out = new Uint8Array(h.rawSize);
  let src = at + CONTAINER_HEAD + h.chunkCount * 8;
  let dst = 0;
  for (let i = 0; i < h.chunkCount; i++) {
    src += 4; // checksum
    const pk = h.packed[i];
    const un = h.unpacked[i];
    const chunk = b.subarray(src, src + pk);
    if (pk === un) out.set(chunk, dst);
    else {
      if (!oodle) throw new Error('Oodle required to decompress this container');
      const n = oodle.decompressInto(chunk, out.subarray(dst, dst + un));
      if (n !== un) throw new Error(`Oodle: chunk ${i} decompressed ${n} of ${un}`);
    }
    src += pk;
    dst += un;
  }
  return out;
}

export interface TocEntry {
  uid: bigint;
  size: number;
}

export function parseToc(raw: Uint8Array): TocEntry[] {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = dv.getUint32(0, true);
  const out: TocEntry[] = [];
  for (let i = 0; i < count && 4 + i * 12 + 12 <= raw.length; i++) {
    out.push({
      uid: dv.getBigUint64(4 + i * 12, true),
      size: dv.getUint32(4 + i * 12 + 8, true) & TOC_SIZE_MASK,
    });
  }
  return out;
}

/** Synchronous positional read helper. */
export function readAt(fd: number, offset: number, length: number): Uint8Array {
  const b = new Uint8Array(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, b, got, length - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? b : b.subarray(0, got);
}

/** Read + parse the container header at a file offset. */
export function readContainerHeaderAt(fd: number, offset: number): ContainerHeader | undefined {
  const head = readAt(fd, offset, CONTAINER_HEAD);
  if (head.length < CONTAINER_HEAD || !isContainerMagic(head)) return undefined;
  const n = new DataView(head.buffer).getUint32(15, true);
  if (n > 1 << 16) return undefined;
  return parseContainerHeader(readAt(fd, offset, CONTAINER_HEAD + n * 8));
}

/** Read + decompress the container at a file offset. */
export function readContainerAt(
  fd: number,
  offset: number,
  oodle: Oodle | undefined,
): { data: Uint8Array; header: ContainerHeader } {
  const h = readContainerHeaderAt(fd, offset);
  if (!h) throw new Error(`no container at ${offset}`);
  const bytes = readAt(fd, offset, h.totalSize);
  return { data: decompressContainer(bytes, 0, h, oodle), header: h };
}

export interface SubFile {
  /** Offset of the sub-file in the asset data. */
  offset: number;
  size: number;
  nameLen: number;
  /** Obfuscated name bytes. */
  name: Uint8Array;
  kind: number;
  uid: bigint;
  /** Offset (in asset data) of the `kind` field (`at`). Payload usually repeats `kind` at at+12. */
  at: number;
  /** Bytes after the sub-file header (from at+12 to the end of the sub-file). */
  payload: Uint8Array;
}

/** Parse sub-file headers of an asset's data given its TOC. */
export function splitSubFiles(data: Uint8Array, toc: TocEntry[]): SubFile[] {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out: SubFile[] = [];
  let off = 0;
  for (const e of toc) {
    if (off + 8 > data.length) break;
    const nameLen = dv.getUint16(off, true);
    const at = off + 8 + nameLen;
    if (at + 12 > data.length) break;
    out.push({
      offset: off,
      size: e.size,
      nameLen,
      name: data.subarray(off + 8, at),
      kind: dv.getUint32(at, true),
      uid: dv.getBigUint64(at + 4, true),
      at,
      payload: data.subarray(at + 12, Math.min(data.length, off + e.size)),
    });
    off += e.size;
  }
  return out;
}

/**
 * Package descriptor in a forge trailer (map forges): `u32 6, u64 type, u32 1, u64 type, u32 1`, then the
 * plaintext package name (64 bytes, NUL padded) and the worldid at +0x5C. These are the Y11S3 (and
 * earlier) type hashes; Y11S4 re-hashed them (`PACKAGE_DESCRIPTOR_Y11S4`, see core/classIds.ts).
 */
export const PACKAGE_DESCRIPTOR = Uint8Array.from([
  0x06, 0x00, 0x00, 0x00, 0x2e, 0xeb, 0x8b, 0xab, 0x33, 0x2a, 0x04, 0x72, 0x01, 0x00, 0x00, 0x00, 0x0d, 0x82,
  0x02, 0xef, 0xbf, 0x32, 0x73, 0x54, 0x01, 0x00, 0x00, 0x00,
]);
export const PACKAGE_DESCRIPTOR_Y11S4 = Uint8Array.from([
  0x06, 0x00, 0x00, 0x00, 0x21, 0xff, 0x05, 0xe1, 0x67, 0x69, 0x08, 0x45, 0x01, 0x00, 0x00, 0x00, 0x8f, 0x68,
  0x7b, 0xf1, 0x92, 0x5c, 0x81, 0x20, 0x01, 0x00, 0x00, 0x00,
]);
/** Byte length of the descriptor head before the package name. */
export const PACKAGE_DESCRIPTOR_HEAD = PACKAGE_DESCRIPTOR.length;

function u32At(b: Uint8Array, i: number): number {
  return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
}

const isNameByte = (c: number) =>
  (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;

/**
 * Offset of the package descriptor in a forge trailer, or -1: a known descriptor head first, else the
 * layout (`u32 6, u64, u32 1, u64, u32 1` followed by a NUL-terminated `[A-Za-z0-9_]{3,63}` name) for
 * builds that re-hashed the two type ids again.
 */
export function findPackageDescriptor(tail: Uint8Array): number {
  for (const d of [PACKAGE_DESCRIPTOR, PACKAGE_DESCRIPTOR_Y11S4]) {
    const at = indexOfBytes(tail, d);
    if (at >= 0) return at;
  }
  const H = PACKAGE_DESCRIPTOR_HEAD;
  for (let i = 0; i + H + 4 <= tail.length; i++) {
    if (tail[i] !== 6 || u32At(tail, i) !== 6 || u32At(tail, i + 12) !== 1 || u32At(tail, i + 24) !== 1)
      continue;
    let n = 0;
    while (n < 64 && i + H + n < tail.length && isNameByte(tail[i + H + n])) n++;
    if (n >= 3 && n < 64 && tail[i + H + n] === 0) return i;
  }
  return -1;
}
