/**
 * Warm-up registry (unit 94): work that has to finish before the loading screen reveals the scene, so that
 * nothing compiles (or uploads) on the first frames the user sees. The scene gate (loading/session.ts) waits
 * until `pendingWarmups()` is 0, next to the program gate's pending programs and the map lighting.
 *
 * Two ways in, both by name (the name shows in `engine.warmups` and the counts in the loading screen):
 *   - `registerWarmup(name, pending)`: a source polled while the loading screen is up; `pending()` returns the
 *     items it still has to do (queued groups, definitions waiting for their textures). For queues that fill
 *     over time. Returns the unregister function. A source whose count stays the same (above 0) for
 *     TRACK_TIMEOUT_MS while loading counts as stalled (0), like a tracked promise that never settles.
 *   - `trackWarmup(name, promise)`: one item until the promise settles (a compile of a template, a sweep).
 *     An item stops counting after TRACK_TIMEOUT_MS even if its promise never settles (lost context, driver),
 *     so a stuck compile cannot hold the loading screen.
 *
 * `warmupState.loading` is true while the loading screen covers the scene: warm-ups may then use the GPU
 * process harder (bigger batches, no gaps), since there is no frame rate to protect. `onWarmupLoading` tells
 * when it changes.
 *
 * Plain module state (one engine per window); `resetWarmups()` for tests.
 */

/** A tracked promise stops counting after this (ms), and so does a source whose count does not move. */
export const TRACK_TIMEOUT_MS = 20_000;

interface Source {
  name: string;
  pending: () => number;
  /** Its last count, and since when (Date.now()). */
  last: number;
  since: number;
}

const sources = new Set<Source>();
/** Unsettled tracked promises per name. */
const inFlight = new Map<string, number>();
/** Items finished per name (tracked promises settled) since the last reset. */
const finished = new Map<string, number>();

export const warmupState = {
  /** The loading screen covers the scene (set by loading/session.ts). */
  loading: false,
};
const loadingListeners = new Set<(on: boolean) => void>();

/** What the scene gate saw when it let the loading screen go (`engine.warmups`, e2e). */
export interface RevealSnapshot {
  /** performance.now() of the reveal. */
  at: number;
  /** Warm-up items and program-gate programs still pending then (0 unless the gate timed out). */
  pending: number;
  programs: number;
  lighting: boolean;
  byName: Record<string, number>;
}
let reveal: RevealSnapshot | undefined;

/** Poll `pending()` for this warm-up's outstanding items while loading. Returns the unregister function. */
export function registerWarmup(name: string, pending: () => number): () => void {
  const s: Source = { name, pending, last: 0, since: Date.now() };
  sources.add(s);
  return () => void sources.delete(s);
}

/** Count `p` as one pending item of `name` until it settles (or TRACK_TIMEOUT_MS). Returns `p`. */
export function trackWarmup<T>(name: string, p: Promise<T>): Promise<T> {
  inFlight.set(name, (inFlight.get(name) ?? 0) + 1);
  let open = true;
  const end = () => {
    if (!open) return;
    open = false;
    clearTimeout(timer);
    inFlight.set(name, Math.max(0, (inFlight.get(name) ?? 1) - 1));
    finished.set(name, (finished.get(name) ?? 0) + 1);
  };
  const timer = setTimeout(end, TRACK_TIMEOUT_MS);
  p.then(end, end);
  return p;
}

function count(fn: () => number): number {
  try {
    const n = fn();
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  } catch {
    return 0; // a broken source must not hold the loading screen
  }
}

/** Sources counted as stalled by the last `warmupsByName()`. */
let stalled: string[] = [];

/** Pending items per warm-up name (sources and tracked promises; names with 0 left out). */
export function warmupsByName(): Record<string, number> {
  const out: Record<string, number> = {};
  const now = Date.now();
  stalled = [];
  for (const s of sources) {
    const n = count(s.pending);
    if (n !== s.last) {
      s.last = n;
      s.since = now;
    } else if (n && warmupState.loading && now - s.since > TRACK_TIMEOUT_MS) {
      stalled.push(s.name);
      continue;
    }
    if (n) out[s.name] = (out[s.name] ?? 0) + n;
  }
  for (const [name, n] of inFlight) if (n) out[name] = (out[name] ?? 0) + n;
  return out;
}

/** All pending warm-up items. */
export function pendingWarmups(): number {
  let n = 0;
  for (const v of Object.values(warmupsByName())) n += v;
  return n;
}

export function setWarmupLoading(on: boolean): void {
  if (on === warmupState.loading) return;
  warmupState.loading = on;
  // a new load: every source gets its full time again
  if (on) for (const s of sources) s.since = Date.now();
  for (const cb of [...loadingListeners]) {
    try {
      cb(on);
    } catch (e) {
      console.warn('[warmups] loading listener', e);
    }
  }
}

/** Call `cb` whenever the loading screen comes or goes. Returns the unsubscribe function. */
export function onWarmupLoading(cb: (on: boolean) => void): () => void {
  loadingListeners.add(cb);
  return () => void loadingListeners.delete(cb);
}

/** The scene gate let the loading screen go: remember what was still pending (normally nothing). */
export function noteReveal(s: Omit<RevealSnapshot, 'byName'> & { byName?: Record<string, number> }): void {
  reveal = { ...s, byName: s.byName ?? warmupsByName() };
}

/** `engine.warmups` test hook. */
export function warmupStats(): {
  loading: boolean;
  pending: number;
  byName: Record<string, number>;
  done: Record<string, number>;
  sources: string[];
  /** Sources counted as 0 because their count has not moved for TRACK_TIMEOUT_MS while loading. */
  stalled: string[];
  atReveal?: RevealSnapshot;
} {
  const byName = warmupsByName();
  return {
    loading: warmupState.loading,
    pending: Object.values(byName).reduce((a, b) => a + b, 0),
    byName,
    done: Object.fromEntries(finished),
    sources: [...sources].map((s) => s.name),
    stalled,
    atReveal: reveal,
  };
}

/** Tests: forget every source, tracked item and the reveal snapshot. */
export function resetWarmups(): void {
  sources.clear();
  inFlight.clear();
  finished.clear();
  loadingListeners.clear();
  stalled = [];
  reveal = undefined;
  warmupState.loading = false;
}
