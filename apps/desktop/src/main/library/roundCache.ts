/**
 * Parsed-round cache: in-flight de-duplication → small in-memory LRU → on-disk cache
 * (`<userData>/cache/rounds/<sha1>.r6rd`, unit 05's `encodeRound` format) → parse (in the worker).
 * Keys are path + size + mtime (+ app build id + ROUND_CACHE_VERSION for disk), so a changed file or a
 * new parser never serves stale data. The disk cache is size-capped (oldest files evicted).
 *
 * Progress (unit 32): `get(file, { onProgress })` reports the cache lookup, a disk hit and the parse
 * worker's steps. Callers joining an in-flight load get its latest progress replayed, then follow it.
 *
 * Cancellation (unit 97): every `get` waiting for an in-flight load is one consumer of it. A consumer with a
 * `signal` leaves when the signal fires (its `get` rejects with CancelledError at once); when the last
 * consumer has left, the load is aborted — the parse / decode call gets the load's own signal, so the worker
 * pool terminates its worker — and dropped from the in-flight table, so the next `get` starts afresh.
 * Consumers without a signal (the launch prefetch, the stats warm-up) never leave, so they keep the load.
 * A disk hit is decoded by `decode` (the worker pool) when given, else in this thread (tests).
 */
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { decodeRound, encodeRound, ROUND_CACHE_VERSION } from '@r6/rec-parser';
import type { RoundData } from '@r6/shared';
import { writeFileAtomic } from '../settings/atomicWrite';
import { CancelledError, isCancelled, raceAbort, throwIfAborted } from '../workers/abort';
import { normPath } from './folders';

export interface LoadedRound {
  round: RoundData;
  size: number;
  mtimeMs: number;
  from: 'memory' | 'disk' | 'parse';
}

/** One step of a round load through the cache (fractions of this load, 0..1, monotonic). */
export interface RoundCacheProgress {
  phase: 'cache' | 'read' | 'container' | 'decode' | 'assemble';
  step?: string;
  progress: number;
  source?: LoadedRound['from'];
  bytes?: number;
}

/** Parse step as reported by the parse worker (main/workers/parseProgress.ts `ParseStep`). */
export interface ParseProgressStep {
  phase?: string;
  step?: string;
  progress?: number;
  bytes?: number;
}

export interface RoundCacheOptions {
  /** Parse a `.rec`; `signal` fires when nobody waits for the round any more (abort the work). */
  parse(file: string, onProgress?: (p: ParseProgressStep) => void, signal?: AbortSignal): Promise<RoundData>;
  /**
   * Read and decode a disk cache file (`decodeRound` format) off the main thread (unit 97). Undefined: read and
   * decode here. Must reject for a missing, stale or corrupt file (the load then parses).
   */
  decode?(file: string, signal?: AbortSignal): Promise<RoundData>;
  /** Disk cache dir; undefined disables the disk layer. */
  dir?: string;
  buildId: string;
  memoryEntries?: number;
  maxDiskBytes?: number;
  log?(msg: string): void;
}

const PARSE_PHASES: ReadonlySet<string> = new Set(['read', 'container', 'decode', 'assemble']);

interface Inflight {
  promise: Promise<LoadedRound>;
  listeners: Set<(p: RoundCacheProgress) => void>;
  last?: RoundCacheProgress;
  /** `get` calls waiting for this load. */
  consumers: number;
  /** Aborts the load once every consumer has left (unit 97). */
  ac: AbortController;
}

const cancelled = () => new CancelledError('round load cancelled');

export class RoundCache {
  private readonly mem = new Map<string, LoadedRound>();
  private readonly inflight = new Map<string, Inflight>();
  private evicting: Promise<void> | undefined;
  private readonly writes = new Set<Promise<void>>();
  /** Running size of the disk cache (undefined until the first eviction pass measured it). */
  private diskBytes: number | undefined;

  constructor(private readonly o: RoundCacheOptions) {}

  /**
   * `keep: false` (background warm-up) skips the memory LRU so it does not evict the user's rounds.
   * `onProgress` follows this load (or the in-flight one it joins) until it settles.
   * `signal` (unit 97): this caller stops waiting when it fires (see the header).
   */
  async get(
    file: string,
    opts: { keep?: boolean; onProgress?: (p: RoundCacheProgress) => void; signal?: AbortSignal } = {},
  ): Promise<LoadedRound> {
    const cb = opts.onProgress;
    const signal = opts.signal;
    throwIfAborted(signal, 'round load cancelled');
    cb?.({ phase: 'cache', progress: 0 });
    const st = await fsp.stat(file);
    throwIfAborted(signal, 'round load cancelled');
    const size = st.size;
    const mtimeMs = Math.floor(st.mtimeMs);
    const key = `${normPath(file)}|${size}|${mtimeMs}`;
    const hit = this.mem.get(key);
    if (hit) {
      this.mem.delete(key);
      this.mem.set(key, hit);
      cb?.({ phase: 'cache', progress: 1, source: 'memory', bytes: size });
      return { ...hit, from: 'memory' };
    }
    let f = this.inflight.get(key);
    if (!f) {
      const entry: Inflight = {
        listeners: new Set(),
        promise: Promise.resolve() as never,
        consumers: 0,
        ac: new AbortController(),
      };
      const emit = (p: RoundCacheProgress) => {
        entry.last = p;
        for (const l of entry.listeners) {
          try {
            l(p);
          } catch {
            /* a listener's failure never breaks the load */
          }
        }
      };
      entry.promise = this.load(file, key, size, mtimeMs, emit, entry.ac.signal).finally(() => {
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
      });
      // consumers that left (unit 97) no longer await it: an aborted load must not be an unhandled rejection
      entry.promise.catch(() => undefined);
      this.inflight.set(key, entry);
      f = entry;
    } else if (cb && f.last) cb(f.last);
    const load = f;
    load.consumers++;
    if (cb) load.listeners.add(cb);
    let left = false;
    try {
      const r = await raceAbort(
        load.promise,
        signal,
        () => {
          left = true;
          if (cb) load.listeners.delete(cb);
          if (--load.consumers === 0) this.abortLoad(key, load);
        },
        'round load cancelled',
      );
      if (opts.keep !== false) this.remember(key, r);
      return r;
    } finally {
      if (!left) {
        load.consumers--;
        if (cb) load.listeners.delete(cb);
      }
    }
  }

  /** Nobody waits for `load` any more: stop its work and let the next `get` start a new one. */
  private abortLoad(key: string, load: Inflight): void {
    if (this.inflight.get(key) === load) this.inflight.delete(key);
    load.ac.abort();
    this.o.log?.(`round load cancelled: ${path.basename(key.split('|')[0])}`);
  }

  /** In-flight loads (tests). */
  get loading(): number {
    return this.inflight.size;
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

  private async load(
    file: string,
    key: string,
    size: number,
    mtimeMs: number,
    emit: (p: RoundCacheProgress) => void = () => undefined,
    signal?: AbortSignal,
  ): Promise<LoadedRound> {
    const disk = this.diskPath(key);
    emit({ phase: 'cache', progress: 0.02, bytes: size });
    if (disk) {
      try {
        let round: RoundData;
        if (this.o.decode) {
          // a miss costs one stat here, not a worker round trip
          await fsp.access(disk);
          throwIfAborted(signal);
          emit({ phase: 'cache', progress: 0.5, source: 'disk', bytes: size });
          round = await this.o.decode(disk, signal);
        } else {
          const b = await fsp.readFile(disk);
          throwIfAborted(signal);
          emit({ phase: 'cache', progress: 0.5, source: 'disk', bytes: size });
          round = decodeRound(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
        }
        const now = new Date();
        void fsp.utimes(disk, now, now).catch(() => undefined);
        return { round, size, mtimeMs, from: 'disk' };
      } catch (e) {
        if (signal?.aborted || isCancelled(e)) throw cancelled();
        /* miss, stale format or corrupt → parse */
      }
    }
    throwIfAborted(signal);
    let last = 0.05;
    emit({ phase: 'read', progress: last, source: 'parse', bytes: size });
    const round = await this.o.parse(
      file,
      (s) => {
        // worker steps are fractions of the parse; keep them monotonic within 0.05..1
        const p = Math.max(last, 0.05 + 0.95 * Math.min(1, Math.max(0, Number(s?.progress) || 0)));
        last = p;
        const phase = PARSE_PHASES.has(s?.phase as string)
          ? (s.phase as RoundCacheProgress['phase'])
          : 'decode';
        emit({ phase, step: s?.step, progress: p, source: 'parse', bytes: size });
      },
      signal,
    );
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
