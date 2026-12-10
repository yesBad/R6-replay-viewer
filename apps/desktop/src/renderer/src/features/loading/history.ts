/**
 * Load timings of earlier loads (unit 96): how long each loading stage took, per map where the map matters,
 * for the loading screen's time-left estimate (eta.ts). A small record in localStorage (one moving average
 * per key, at most MAX_ENTRIES keys, the least recently used dropped first). Storage may be missing, full
 * or blocked (private window, tests): every access is wrapped and the estimate then works without history.
 *
 * Keys: `<stage>:<variant>` across maps and `<stage>:<variant>:<worldId>` for one map, e.g.
 * `build:built:441825219764` (a cold map scene build), `map:load` (any map's renderer load),
 * `characters:extract`. The variant says what kind of work the stage did (built / cached / loaded …), so a
 * cache hit never averages with a cold build.
 */

export interface TimingEntry {
  /** Moving average of the stage's duration (ms). */
  ms: number;
  /** Loads averaged (capped). */
  n: number;
  /** Last update (Date.now()). */
  at: number;
}

export type TimingRecord = Record<string, TimingEntry>;

export const HISTORY_KEY = 'r6.loading.timings.v1';
export const MAX_ENTRIES = 96;
/** Weight of the newest load in the average once there are a few (recent machines / caches matter most). */
const NEW_WEIGHT = 0.4;
const MAX_N = 20;

export interface TimingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): TimingStorage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

let storage: TimingStorage | undefined | null = null;
let cache: TimingRecord | undefined;

/** Replace the storage (tests); `undefined` = none. Clears the in-memory copy. */
export function setTimingStorage(s: TimingStorage | undefined): void {
  storage = s;
  cache = undefined;
}

function store(): TimingStorage | undefined {
  if (storage === null) storage = defaultStorage();
  return storage;
}

function valid(e: unknown): e is TimingEntry {
  const v = e as TimingEntry;
  return (
    !!v &&
    typeof v.ms === 'number' &&
    Number.isFinite(v.ms) &&
    v.ms >= 0 &&
    typeof v.n === 'number' &&
    typeof v.at === 'number'
  );
}

/** The timings recorded so far (read once, then kept in memory). */
export function readTimings(): TimingRecord {
  if (cache) return cache;
  const out: TimingRecord = {};
  try {
    const raw = store()?.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : undefined;
    if (parsed && typeof parsed === 'object')
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (valid(v)) out[k] = v;
  } catch {
    /* unreadable: start empty */
  }
  cache = out;
  return out;
}

/** Fold new durations (key → ms) into the record and save it. */
export function recordTimings(durations: Record<string, number>, now = Date.now()): void {
  const cur = { ...readTimings() };
  for (const [k, ms] of Object.entries(durations)) {
    if (!Number.isFinite(ms) || ms < 0) continue;
    const prev = cur[k];
    const w = prev ? Math.max(NEW_WEIGHT, 1 / (prev.n + 1)) : 1;
    cur[k] = {
      ms: Math.round(prev ? prev.ms + (ms - prev.ms) * w : ms),
      n: Math.min(MAX_N, (prev?.n ?? 0) + 1),
      at: now,
    };
  }
  const keys = Object.keys(cur);
  const kept =
    keys.length <= MAX_ENTRIES
      ? cur
      : Object.fromEntries(
          keys
            .sort((a, b) => cur[b].at - cur[a].at)
            .slice(0, MAX_ENTRIES)
            .map((k) => [k, cur[k]]),
        );
  cache = kept;
  try {
    store()?.setItem(HISTORY_KEY, JSON.stringify(kept));
  } catch {
    /* full or blocked: keep the in-memory copy for this run */
  }
}

/** Forget the recorded timings (tests). */
export function clearTimings(): void {
  cache = {};
  try {
    store()?.setItem(HISTORY_KEY, '{}');
  } catch {
    /* ignore */
  }
}
