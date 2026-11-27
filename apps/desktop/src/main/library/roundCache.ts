/**
 * Parsed-round cache: in-flight de-duplication → small in-memory LRU → on-disk cache
 * (`<userData>/cache/rounds/<sha1>.r6rd`, unit 05's `encodeRound` format) → parse (in the worker).
 * Keys are path + size + mtime (+ app build id + ROUND_CACHE_VERSION for disk), so a changed file or a
 * new parser never serves stale data. The disk cache is size-capped (oldest files evicted).
 */
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { decodeRound, encodeRound, ROUND_CACHE_VERSION } from '@r6/rec-parser';
import type { RoundData } from '@r6/shared';
import { writeFileAtomic } from '../settings/atomicWrite';
import { normPath } from './folders';

export interface LoadedRound {
  round: RoundData;
  size: number;
  mtimeMs: number;
  from: 'memory' | 'disk' | 'parse';
}

export interface RoundCacheOptions {
  parse(file: string): Promise<RoundData>;
  /** Disk cache dir; undefined disables the disk layer. */
  dir?: string;
  buildId: string;
  memoryEntries?: number;
  maxDiskBytes?: number;
  log?(msg: string): void;
}

export class RoundCache {
  private readonly mem = new Map<string, LoadedRound>();
  private readonly inflight = new Map<string, Promise<LoadedRound>>();
  private evicting: Promise<void> | undefined;
  private readonly writes = new Set<Promise<void>>();
  /** Running size of the disk cache (undefined until the first eviction pass measured it). */
  private diskBytes: number | undefined;

  constructor(private readonly o: RoundCacheOptions) {}

  /** `keep: false` (background warm-up) skips the memory LRU so it does not evict the user's rounds. */
  async get(file: string, opts: { keep?: boolean } = {}): Promise<LoadedRound> {
    const st = await fsp.stat(file);
    const size = st.size;
    const mtimeMs = Math.floor(st.mtimeMs);
    const key = `${normPath(file)}|${size}|${mtimeMs}`;
    const hit = this.mem.get(key);
    if (hit) {
      this.mem.delete(key);
      this.mem.set(key, hit);
      return { ...hit, from: 'memory' };
    }
    let p = this.inflight.get(key);
    if (!p) {
      p = this.load(file, key, size, mtimeMs).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    const r = await p;
    if (opts.keep !== false) this.remember(key, r);
    return r;
  }

  clearMemory(): void {
    this.mem.clear();
  }

  private remember(key: string, r: LoadedRound): void {
    this.mem.delete(key);
    this.mem.set(key, r);
    const max = this.o.memoryEntries ?? 3;
    while (this.mem.size > max) {
      const oldest = this.mem.keys().next().value as string;
      this.mem.delete(oldest);
    }
  }

  diskPath(key: string): string | undefined {
    if (!this.o.dir) return undefined;
    const h = createHash('sha1').update(`${key}|${this.o.buildId}|${ROUND_CACHE_VERSION}`).digest('hex');
    return path.join(this.o.dir, `${h}.r6rd`);
  }

  private async load(file: string, key: string, size: number, mtimeMs: number): Promise<LoadedRound> {
    const disk = this.diskPath(key);
    if (disk) {
      try {
        const b = await fsp.readFile(disk);
        const round = decodeRound(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
        const now = new Date();
        void fsp.utimes(disk, now, now).catch(() => undefined);
        return { round, size, mtimeMs, from: 'disk' };
      } catch {
        /* miss, stale format or corrupt → parse */
      }
    }
    const round = await this.o.parse(file);
    if (disk) {
      const w = this.store(disk, round).finally(() => this.writes.delete(w));
      this.writes.add(w);
    }
    return { round, size, mtimeMs, from: 'parse' };
  }

  private async store(disk: string, round: RoundData): Promise<void> {
    try {
      const bytes = encodeRound(round);
      await writeFileAtomic(disk, bytes);
      // The directory is only listed when the running total may exceed the cap (first write of the
      // session, or after enough new bytes), not after every round.
      if (this.diskBytes !== undefined) this.diskBytes += bytes.byteLength;
      if (this.diskBytes === undefined || this.diskBytes > this.maxDisk)
        this.evicting ??= this.evict().finally(() => {
          this.evicting = undefined;
        });
    } catch (e) {
      this.o.log?.(`round cache write failed: ${String(e)}`);
    }
  }

  private get maxDisk(): number {
    return this.o.maxDiskBytes ?? 1024 ** 3;
  }

  private async evict(): Promise<void> {
    const dir = this.o.dir;
    if (!dir) return;
    const names = (await fsp.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.r6rd'));
    const stats = await Promise.all(names.map((n) => fsp.stat(path.join(dir, n)).catch(() => undefined)));
    const files: { f: string; size: number; t: number }[] = [];
    names.forEach((n, i) => {
      const st = stats[i];
      if (st) files.push({ f: path.join(dir, n), size: st.size, t: st.mtimeMs });
    });
    let total = files.reduce((s, x) => s + x.size, 0);
    files.sort((a, b) => a.t - b.t);
    for (const x of files) {
      if (total <= this.maxDisk) break;
      await fsp.rm(x.f, { force: true }).catch(() => undefined);
      total -= x.size;
    }
    this.diskBytes = total;
  }

  /** Wait for pending disk writes/evictions (tests, shutdown). */
  async idle(): Promise<void> {
    await Promise.all([...this.writes]);
    await this.evicting;
  }
}
