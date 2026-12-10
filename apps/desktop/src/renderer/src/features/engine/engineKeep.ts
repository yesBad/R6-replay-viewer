/**
 * Unit 99: whether the 3D engine is kept loaded while the library is shown (EngineHost.ts), from Settings ›
 * Graphics › "Keep 3D view loaded" (`render.keepLoaded`) and the machine's memory.
 *
 * Kept: the WebGL context and its shader programs, the last map (one map: another map's open disposes it
 * before loading its own) and the last round's operators (characters/assets.ts `evictStaleCharacters`: the
 * player keeps two rounds' worth, and leaving it counts as a round). That is no more than the player held while
 * the last round was open, so keeping it never raises the peak; it only stops giving the memory back between
 * opens. `auto` gives it back when that memory is likely needed elsewhere:
 *   - machines with 8 GB of RAM or less (integrated GPUs take their VRAM from the same RAM);
 *   - available RAM under MIN_FREE_BYTES or MIN_FREE_SHARE of the total;
 *   - the renderer's JS heap over MAX_HEAP_SHARE of its limit.
 * Facts that could not be read never cause a release (nothing says memory is short).
 */

/** Settings › Graphics › Keep 3D view loaded (`render.keepLoaded`; missing = auto). */
export type KeepLoadedMode = 'auto' | 'on' | 'off';

export interface MemoryFacts {
  /** Physical RAM (bytes; main process `os.totalmem`). */
  totalBytes?: number;
  /** RAM available to programs now (bytes; main process `os.freemem`). */
  freeBytes?: number;
  /** Renderer JS heap in use and its limit (bytes; Chromium `performance.memory`). */
  heapUsedBytes?: number;
  heapLimitBytes?: number;
}

export type KeepReason =
  /** Kept: Settings says always. */
  | 'setting-on'
  /** Released: Settings says never. */
  | 'setting-off'
  /** Released: 8 GB of RAM or less. */
  | 'low-ram'
  /** Released: little RAM available. */
  | 'low-free'
  /** Released: the renderer's JS heap is near its limit. */
  | 'heap'
  /** Kept: memory is fine. */
  | 'ok';

export interface KeepDecision {
  keep: boolean;
  reason: KeepReason;
}

const GIB = 1024 ** 3;
/**
 * "8 GB or less": an 8 GB machine reports a little under 8 GiB (firmware / iGPU reservations), a 12 GB one
 * well above 8.5 GiB.
 */
export const LOW_RAM_BYTES = 8.5 * GIB;
/** Release when less than this is available... */
export const MIN_FREE_BYTES = 1.5 * GIB;
/** ...or less than this share of the total. */
export const MIN_FREE_SHARE = 0.12;
/** Release when the renderer's JS heap uses more than this share of its limit. */
export const MAX_HEAP_SHARE = 0.75;
/** How often a kept engine re-checks the memory while the library is shown (ms). */
export const KEEP_RECHECK_MS = 60_000;

export function keepMode(v: unknown): KeepLoadedMode {
  return v === 'on' || v === 'off' ? v : 'auto';
}

const known = (n: number | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** Keep the engine (true) or give its memory back (false), and why. */
export function keepDecision(mode: KeepLoadedMode, f: MemoryFacts): KeepDecision {
  if (mode === 'off') return { keep: false, reason: 'setting-off' };
  if (mode === 'on') return { keep: true, reason: 'setting-on' };
  if (known(f.totalBytes) && f.totalBytes <= LOW_RAM_BYTES) return { keep: false, reason: 'low-ram' };
  if (typeof f.freeBytes === 'number' && Number.isFinite(f.freeBytes) && f.freeBytes >= 0) {
    const share = known(f.totalBytes) ? f.freeBytes / f.totalBytes : 1;
    if (f.freeBytes < MIN_FREE_BYTES || share < MIN_FREE_SHARE) return { keep: false, reason: 'low-free' };
  }
  if (
    known(f.heapUsedBytes) &&
    known(f.heapLimitBytes) &&
    f.heapUsedBytes / f.heapLimitBytes > MAX_HEAP_SHARE
  )
    return { keep: false, reason: 'heap' };
  return { keep: true, reason: 'ok' };
}

/** The renderer's own heap figures (Chromium only; undefined elsewhere). */
export function heapFacts(): Pick<MemoryFacts, 'heapUsedBytes' | 'heapLimitBytes'> {
  const m = (globalThis.performance as { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } })
    ?.memory;
  return m ? { heapUsedBytes: m.usedJSHeapSize, heapLimitBytes: m.jsHeapSizeLimit } : {};
}
