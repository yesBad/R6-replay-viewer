/**
 * Unit 124: the fallback registry. Every place that silently degrades (a proxy gun instead of the real model, a
 * procedural swing instead of the game's clip, a default texture) records one entry; repeats only bump its count.
 * Cheap by design: one Map lookup per call, listeners notified once per microtask, a cap on distinct entries.
 * Callers record on load or state-change paths, never per frame (docs/DEVELOPMENT.md "Fallbacks").
 */
import type { FallbackArea, FallbackEntry } from '../contracts/diagnostics';

/** Longest reason kept (the first line of an error message, trimmed). */
export const FALLBACK_REASON_MAX = 300;
/** Distinct entries kept; later new ones are only counted in `dropped`. */
export const FALLBACK_MAX_ENTRIES = 400;

/** The first line of an error or value, trimmed to `max` characters (undefined for nothing useful). */
export function reasonText(e: unknown, max = FALLBACK_REASON_MAX): string | undefined {
  if (e === undefined || e === null || e === '') return undefined;
  let s: string;
  if (e instanceof Error) s = e.message || e.name;
  else if (typeof e === 'string') s = e;
  else if (typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string')
    s = (e as { message: string }).message;
  else s = String(e);
  s = s.split('\n')[0]?.trim() ?? '';
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export interface FallbackRegistryOptions {
  now?: () => number;
  max?: number;
  /** Called once per new entry (the renderer logs it). */
  onNew?: (e: FallbackEntry) => void;
}

export class FallbackRegistry {
  private entries = new Map<string, FallbackEntry>();
  private listeners = new Set<() => void>();
  private scheduled = false;
  /** New entries refused because the cap was reached. */
  dropped = 0;
  /** Bumped on every change (React `useSyncExternalStore` snapshots). */
  version = 0;

  constructor(private readonly opts: FallbackRegistryOptions = {}) {}

  /**
   * Record a fallback. Returns true when it is new. `reason` is an error or text; the first non-empty one is kept.
   */
  record(area: FallbackArea, item: string, fallback: string, reason?: unknown): boolean {
    const key = `${area}\u0000${item}\u0000${fallback}`;
    const now = (this.opts.now ?? Date.now)();
    const hit = this.entries.get(key);
    if (hit) {
      hit.count++;
      hit.lastAt = now;
      if (hit.reason === undefined && reason !== undefined) hit.reason = reasonText(reason);
      this.changed();
      return false;
    }
    if (this.entries.size >= (this.opts.max ?? FALLBACK_MAX_ENTRIES)) {
      this.dropped++;
      return false;
    }
    const e: FallbackEntry = { area, item, fallback, firstAt: now, lastAt: now, count: 1 };
    const r = reasonText(reason);
    if (r) e.reason = r;
    this.entries.set(key, e);
    this.changed();
    try {
      this.opts.onNew?.(e);
    } catch {
      /* a logging problem never breaks the caller */
    }
    return true;
  }

  /** Distinct entries. */
  get size(): number {
    return this.entries.size;
  }

  /** Copies of the entries, oldest first. */
  list(): FallbackEntry[] {
    return [...this.entries.values()].map((e) => ({ ...e }));
  }

  /** Whether an entry for (area, item) exists (any fallback). */
  has(area: FallbackArea, item: string): boolean {
    for (const e of this.entries.values()) if (e.area === area && e.item === item) return true;
    return false;
  }

  clear(): void {
    if (!this.entries.size && !this.dropped) return;
    this.entries.clear();
    this.dropped = 0;
    this.changed();
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private changed(): void {
    this.version++;
    if (this.scheduled || !this.listeners.size) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      for (const cb of [...this.listeners])
        try {
          cb();
        } catch {
          /* ignore */
        }
    });
  }
}

/** One line per entry for a report: `area: item → fallback ×count (reason)`. */
export function formatFallback(e: FallbackEntry): string {
  const n = e.count > 1 ? ` ×${e.count}` : '';
  return `${e.area}: ${e.item} → ${e.fallback}${n}${e.reason ? ` (${e.reason})` : ''}`;
}
