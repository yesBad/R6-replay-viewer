/**
 * Decoded media cache (unit 29): LRU with a byte budget (decoded Float32 size), a concurrent
 * fetch+decode limit with two priorities (urgent = a voice is waiting, prefetch = upcoming cue), a
 * bounded prefetch queue, pinning (buffers used by live voices are never evicted) and a negative cache
 * for failed media. The retry policy decides when a failed URL may be fetched again: r6snd:// answers
 * 503 while the index is building (exponential backoff) and 404 for unknown media (never again this
 * session). Each URL is warned about once.
 */

export type LoadPriority = 'urgent' | 'prefetch';

/** The subset of AudioBuffer the cache needs for its byte budget. */
export interface SizedBuffer {
  length: number;
  numberOfChannels: number;
}

/** Error carrying the HTTP status of a media fetch. */
export class MediaFetchError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`${url}: HTTP ${status}`);
    this.name = 'MediaFetchError';
  }
}

/** Default retry policy: 503 → 1 s, 2 s, 4 s … ≤ 30 s; 404 → never; anything else → 30 s. */
export function defaultRetryDelayMs(err: unknown, attempt: number): number {
  const status = err instanceof MediaFetchError ? err.status : 0;
  if (status === 404 || status === 410) return Number.POSITIVE_INFINITY;
  if (status === 503 || status === 429) return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1));
  return 30_000;
}

export interface BufferCacheOptions<B extends SizedBuffer> {
  /** Fetch + decode one URL. */
  load(url: string): Promise<B>;
  budgetBytes?: number;
  maxConcurrent?: number;
  maxQueuedPrefetch?: number;
  /** ms until a failed URL may be retried (Infinity = never), given the error and attempt count. */
  retryDelayMs?(err: unknown, attempt: number): number;
  now?: () => number;
  /** Called once per URL on its first failure. */
  onError?(url: string, err: unknown): void;
}

export interface BufferCacheStats {
  entries: number;
  ready: number;
  bytes: number;
  budgetBytes: number;
  inFlight: number;
  queued: number;
  loaded: number;
  evicted: number;
  failed: number;
  hits: number;
  misses: number;
  droppedPrefetch: number;
}

interface Entry<B> {
  url: string;
  state: 'queued' | 'loading' | 'ready' | 'failed';
  priority: LoadPriority;
  buffer?: B;
  bytes: number;
  pins: number;
  attempts: number;
  retryAt: number;
  promise: Promise<B | null>;
  resolve: (b: B | null) => void;
}

export const DEFAULT_BUDGET_BYTES = 192 * 1024 * 1024;

export function bufferBytes(b: SizedBuffer): number {
  return b.length * b.numberOfChannels * 4;
}

function deferred<B>(): { promise: Promise<B | null>; resolve: (b: B | null) => void } {
  let resolve!: (b: B | null) => void;
  const promise = new Promise<B | null>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export class BufferCache<B extends SizedBuffer> {
  private entries = new Map<string, Entry<B>>();
  private urgent: Entry<B>[] = [];
  private prefetchQ: Entry<B>[] = [];
  private inFlight = 0;
  private bytes = 0;
  private warned = new Set<string>();
  private readonly budget: number;
  private readonly maxConcurrent: number;
  private readonly maxQueuedPrefetch: number;
  private readonly now: () => number;
  private counters = { loaded: 0, evicted: 0, failed: 0, hits: 0, misses: 0, droppedPrefetch: 0 };
  private disposed = false;

  constructor(private readonly opts: BufferCacheOptions<B>) {
    this.budget = opts.budgetBytes ?? DEFAULT_BUDGET_BYTES;
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 4);
    this.maxQueuedPrefetch = Math.max(1, opts.maxQueuedPrefetch ?? 48);
    this.now = opts.now ?? (() => Date.now());
  }

  /** Ready buffer (marks it most recently used), or undefined. */
  get(url: string): B | undefined {
    const e = this.entries.get(url);
    if (e?.state !== 'ready') return undefined;
    this.touch(e);
    return e.buffer;
  }

  has(url: string): boolean {
    return this.entries.get(url)?.state === 'ready';
  }

  /** True while a failed URL is inside its retry delay (callers skip the voice). */
  isBlocked(url: string): boolean {
    const e = this.entries.get(url);
    return e?.state === 'failed' && this.now() < e.retryAt;
  }

  /** Load (or join the load of) a buffer; resolves null on failure. */
  request(url: string, priority: LoadPriority = 'urgent'): Promise<B | null> {
    if (this.disposed) return Promise.resolve(null);
    const e = this.entries.get(url);
    if (e) {
      switch (e.state) {
        case 'ready':
          this.counters.hits++;
          this.touch(e);
          return e.promise;
        case 'failed': {
          if (this.now() < e.retryAt) return Promise.resolve(null);
          const d = deferred<B>();
          e.promise = d.promise;
          e.resolve = d.resolve;
          e.state = 'queued';
          e.priority = priority;
          this.enqueue(e);
          return e.promise;
        }
        case 'queued':
          if (priority === 'urgent' && e.priority === 'prefetch') {
            const i = this.prefetchQ.indexOf(e);
            if (i >= 0) this.prefetchQ.splice(i, 1);
            e.priority = 'urgent';
            this.urgent.push(e);
            this.pump();
          }
          return e.promise;
        default:
          return e.promise;
      }
    }
    this.counters.misses++;
    const d = deferred<B>();
    const entry: Entry<B> = {
      url,
      state: 'queued',
      priority,
      bytes: 0,
      pins: 0,
      attempts: 0,
      retryAt: 0,
      promise: d.promise,
      resolve: d.resolve,
    };
    this.entries.set(url, entry);
    this.enqueue(entry);
    return entry.promise;
  }

  /**
   * Fire-and-forget low-priority load. 'full' = the prefetch queue is at capacity: nothing was queued
   * and the caller should retry later (queued prefetches are needed sooner than new ones, so they are
   * never dropped to make room).
   */
  prefetch(url: string): 'queued' | 'present' | 'full' {
    const e = this.entries.get(url);
    if (e && (e.state !== 'failed' || this.now() < e.retryAt)) return 'present';
    if (this.prefetchQ.length >= this.maxQueuedPrefetch) {
      this.counters.droppedPrefetch++;
      return 'full';
    }
    void this.request(url, 'prefetch');
    return 'queued';
  }

  /**
   * Withdraw a load that has not started yet (still queued, any priority): its promise resolves null.
   * Loads in flight and ready buffers are kept. Used when a warm window moves on (unit 95).
   */
  cancelQueued(url: string): boolean {
    const e = this.entries.get(url);
    if (e?.state !== 'queued') return false;
    const q = e.priority === 'urgent' ? this.urgent : this.prefetchQ;
    const i = q.indexOf(e);
    if (i >= 0) q.splice(i, 1);
    // a retry keeps its backoff (attempts, retryAt) for the next request
    if (e.attempts > 0) e.state = 'failed';
    else this.entries.delete(url);
    e.resolve(null);
    return true;
  }

  /** Account extra bytes derived from a cached buffer (e.g. a downmix) against the budget. */
  grow(url: string, extraBytes: number): void {
    const e = this.entries.get(url);
    if (e?.state !== 'ready' || !(extraBytes > 0)) return;
    e.bytes += extraBytes;
    this.bytes += extraBytes;
    this.evict(e);
  }

  /** Protect a buffer from eviction while a voice uses it. */
  pin(url: string): void {
    const e = this.entries.get(url);
    if (e) e.pins++;
  }

  unpin(url: string): void {
    const e = this.entries.get(url);
    if (e && e.pins > 0) {
      e.pins--;
      if (e.pins === 0 && this.bytes > this.budget) this.evict();
    }
  }

  stats(): BufferCacheStats {
    let ready = 0;
    for (const e of this.entries.values()) if (e.state === 'ready') ready++;
    return {
      entries: this.entries.size,
      ready,
      bytes: this.bytes,
      budgetBytes: this.budget,
      inFlight: this.inFlight,
      queued: this.urgent.length + this.prefetchQ.length,
      ...this.counters,
    };
  }

  /** Drop everything (pending loads resolve null). */
  clear(): void {
    for (const e of this.entries.values()) if (e.state !== 'ready') e.resolve(null);
    this.urgent = [];
    this.prefetchQ = [];
    this.entries.clear();
    this.bytes = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private enqueue(e: Entry<B>) {
    if (e.priority === 'urgent') this.urgent.push(e);
    else if (this.prefetchQ.length >= this.maxQueuedPrefetch) {
      // full: refuse the newest (furthest-ahead) request, keep the ones needed sooner
      this.entries.delete(e.url);
      this.counters.droppedPrefetch++;
      e.resolve(null);
      return;
    } else this.prefetchQ.push(e);
    this.pump();
  }

  private touch(e: Entry<B>) {
    this.entries.delete(e.url);
    this.entries.set(e.url, e);
  }

  private pump() {
    while (!this.disposed && this.inFlight < this.maxConcurrent) {
      const e = this.urgent.shift() ?? this.prefetchQ.shift();
      if (!e) return;
      if (this.entries.get(e.url) !== e || e.state !== 'queued') continue;
      e.state = 'loading';
      e.attempts++;
      this.inFlight++;
      let p: Promise<B>;
      try {
        p = this.opts.load(e.url);
      } catch (err) {
        p = Promise.reject(err);
      }
      p.then(
        (b) => {
          if (this.disposed || this.entries.get(e.url) !== e) {
            e.resolve(null);
            return;
          }
          e.state = 'ready';
          e.buffer = b;
          e.bytes = bufferBytes(b);
          e.promise = Promise.resolve(b);
          this.bytes += e.bytes;
          this.counters.loaded++;
          this.touch(e);
          // the buffer just loaded is about to be used: evict older ones first
          this.evict(e);
          e.resolve(b);
        },
        (err) => {
          this.counters.failed++;
          if (this.entries.get(e.url) === e) {
            e.state = 'failed';
            const delay = (this.opts.retryDelayMs ?? defaultRetryDelayMs)(err, e.attempts);
            e.retryAt = this.now() + (Number.isNaN(delay) ? 30_000 : delay);
          }
          if (!this.warned.has(e.url)) {
            this.warned.add(e.url);
            this.opts.onError?.(e.url, err);
          }
          e.resolve(null);
        },
      ).finally(() => {
        this.inFlight--;
        this.pump();
      });
    }
  }

  /** Evict least-recently-used, unpinned, ready buffers until within budget (never `keep`). */
  private evict(keep?: Entry<B>) {
    if (this.bytes <= this.budget) return;
    for (const e of this.entries.values()) {
      if (this.bytes <= this.budget) break;
      if (e === keep || e.state !== 'ready' || e.pins > 0) continue;
      this.entries.delete(e.url);
      this.bytes -= e.bytes;
      this.counters.evicted++;
    }
  }
}
