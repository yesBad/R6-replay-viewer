/**
 * Warm-ups a scene gate can wait for (unit 93; a minimal registry for unit 94's scene gate to adopt or replace).
 * A source registers how many of its program groups are still to compile; `pendingWarmups()` sums them and
 * `whenWarm()` resolves once they are all done (or after a timeout). Nothing in the app awaits it yet: the
 * loading screen's Equipment stage gates the reveal itself. Sources: the equipment prefetch
 * (characters/equipment.ts). Others (vmWarm, decalWarm) can register the same way.
 */
export interface WarmupSource {
  /** Groups (or programs) still to compile; 0 = nothing pending. */
  pending(): number;
}

const sources = new Map<string, WarmupSource>();

/** Register a warm-up under `id` (a later registration with the same id replaces it). */
export function registerWarmup(id: string, src: WarmupSource): () => void {
  sources.set(id, src);
  return () => {
    if (sources.get(id) === src) sources.delete(id);
  };
}

/** Pending work of every registered warm-up. */
export function pendingWarmups(): { total: number; by: Record<string, number> } {
  const by: Record<string, number> = {};
  let total = 0;
  for (const [id, s] of sources) {
    let n = 0;
    try {
      n = Math.max(0, s.pending() || 0);
    } catch {
      n = 0; // a broken source never holds the gate
    }
    by[id] = n;
    total += n;
  }
  return { total, by };
}

/** Resolves once no registered warm-up is pending, or after `timeoutMs` (false then). */
export function whenWarm(timeoutMs = 30_000, pollMs = 50): Promise<boolean> {
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = now();
  return new Promise((resolve) => {
    const check = () => {
      if (pendingWarmups().total === 0) resolve(true);
      else if (now() - t0 >= timeoutMs) resolve(false);
      else setTimeout(check, pollMs);
    };
    check();
  });
}
