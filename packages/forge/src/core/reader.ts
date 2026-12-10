/**
 * Resource reader on top of the index: uid → decompressed sub-file (kind + payload). Keeps file
 * descriptors open and an LRU of decompressed assets. Synchronous (use in a worker). Sub-files written
 * in a re-hashed class-id dialect come out with canonical ids (core/classIds.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { canonicalizeSubFiles } from './classIds';
import { parseToc, readContainerAt, type SubFile, splitSubFiles } from './container';
import type { ForgeIndex, ForgeLocation } from './forgeIndex';
import type { Oodle } from './oodle';

export interface Resource extends SubFile {
  location: ForgeLocation;
  /** The whole decompressed asset data (other sub-files of the same asset are siblings). */
  assetData: Uint8Array;
  /** Sibling sub-files in the same asset (including this one). */
  siblings: SubFile[];
}

export interface ReaderOptions {
  /** Max decompressed bytes kept in the asset LRU (default 512 MiB). */
  cacheBytes?: number;
  /** Prefer locations whose forge name matches. */
  prefer?: (forgeName: string) => boolean;
}

interface CachedAsset {
  data: Uint8Array;
  subs: SubFile[];
}

export class ForgeReader {
  private fds = new Map<number, number>();
  private lru = new Map<number, CachedAsset>();
  private lruBytes = 0;
  private kinds = new Map<bigint, number>();
  readonly cacheBytes: number;
  /**
   * Unit 123: asset reads that threw (decompression, I/O) since the reader opened, with the first error. Most
   * callers skip such an asset and fall back, so a job compares the count before and after to report them.
   */
  readonly readErrors: { count: number; first?: string } = { count: 0 };

  constructor(
    readonly index: ForgeIndex,
    readonly oodle: Oodle | undefined,
    readonly opts: ReaderOptions = {},
  ) {
    this.cacheBytes = opts.cacheBytes ?? 512 << 20;
  }

  private fd(forge: number): number {
    let fd = this.fds.get(forge);
    if (fd === undefined) {
      fd = fs.openSync(path.join(this.index.gameDir, this.index.forges[forge].name), 'r');
      this.fds.set(forge, fd);
    }
    return fd;
  }

  /** Decompressed asset (all sub-files) for an asset number. Throws when it can't be read (counted, unit 123). */
  readAsset(asset: number): CachedAsset {
    try {
      return this.readAssetOnce(asset);
    } catch (e) {
      this.readErrors.count++;
      if (this.readErrors.first === undefined) {
        const forge = this.index.forges[this.index.d.assetForge[asset]]?.name ?? '?';
        this.readErrors.first = `${forge} asset ${asset}: ${e instanceof Error ? e.message : String(e)}`;
      }
      throw e;
    }
  }

  private readAssetOnce(asset: number): CachedAsset {
    const hit = this.lru.get(asset);
    if (hit) {
      this.lru.delete(asset);
      this.lru.set(asset, hit);
      return hit;
    }
    const forge = this.index.d.assetForge[asset];
    const offset = this.index.d.assetPage[asset] * 4096;
    const fd = this.fd(forge);
    const toc = readContainerAt(fd, offset, this.oodle);
    const entries = parseToc(toc.data);
    const data = readContainerAt(fd, offset + toc.header.totalSize, this.oodle).data;
    const subs = splitSubFiles(data, entries);
    // re-hashed class ids (Y11S4 data forges) → the canonical ids every decoder compares against
    canonicalizeSubFiles(data, subs);
    const item = { data, subs };
    this.lru.set(asset, item);
    this.lruBytes += data.length;
    while (this.lruBytes > this.cacheBytes && this.lru.size > 1) {
      const [k, v] = this.lru.entries().next().value as [number, CachedAsset];
      this.lru.delete(k);
      this.lruBytes -= v.data.length;
    }
    for (const s of subs) this.kinds.set(s.uid, s.kind);
    return item;
  }

  locate(uid: bigint): ForgeLocation | undefined {
    return this.index.locate(uid, this.opts.prefer);
  }

  /** Read a resource by uid (preferred location), or undefined if unknown. */
  read(uid: bigint, loc = this.locate(uid)): Resource | undefined {
    if (!loc) return undefined;
    const a = this.readAsset(loc.asset);
    // The index sub number is a hint: verify the uid (v1 indexes wrapped sub numbers at 65,536).
    const hinted = a.subs[loc.sub];
    const sub = hinted && hinted.uid === uid ? hinted : a.subs.find((s) => s.uid === uid);
    if (!sub) return undefined;
    return { ...sub, location: loc, assetData: a.data, siblings: a.subs };
  }

  /** Resource kind (u32 type id) — cached; reads the asset on first use. */
  kindOf(uid: bigint): number | undefined {
    const k = this.kinds.get(uid);
    if (k !== undefined) return k;
    return this.read(uid)?.kind;
  }

  /**
   * Scan `bytes` for u64 values (any byte offset) that are uids in the index.
   * Returns unique uids in first-seen order with their offsets.
   */
  scanRefs(
    bytes: Uint8Array,
    opts: { aligned?: boolean; exclude?: bigint } = {},
  ): { uid: bigint; at: number }[] {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const seen = new Set<bigint>();
    const out: { uid: bigint; at: number }[] = [];
    const step = opts.aligned ? 4 : 1;
    for (let o = 0; o + 8 <= bytes.length; o += step) {
      const hi = dv.getUint32(o + 4, true);
      if (hi === 0 || hi > 0x00ffffff) continue; // uids observed are < 2^56 and > 2^32
      const v = dv.getBigUint64(o, true);
      if (v === opts.exclude || seen.has(v)) continue;
      if (this.index.has(v)) {
        seen.add(v);
        out.push({ uid: v, at: o });
      }
    }
    return out;
  }

  close(): void {
    for (const fd of this.fds.values()) fs.closeSync(fd);
    this.fds.clear();
    this.lru.clear();
    this.lruBytes = 0;
  }
}
