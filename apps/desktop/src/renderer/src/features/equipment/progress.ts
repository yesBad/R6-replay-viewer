/**
 * Unit 93: what the round's equipment prefetch has done, for the loading screen's Equipment stage
 * (loading/stages.ts). The prefetch (characters/equipment.ts) publishes one signal per round; the fx and decal
 * library loaders and the muzzle lookup report here too, since they belong to other systems.
 *
 * Plain module state (no store): the loading session reads it on its 100 ms tick while it is pending.
 */

/** A library fetch's last outcome (fx sprites, decals): `off` = never fetched by design (mock mode). */
export type LibraryStatus = 'idle' | 'loaded' | 'missing' | 'off';

export interface LibraryState {
  status: LibraryStatus;
  /** Failed fetches since the last load (a library the main process is still building misses once). */
  misses: number;
}

/** The game's fx sprite and decal libraries (one per game build; fetched once a map is loaded). */
export const equipmentLibraries: Record<'fx' | 'decals', LibraryState> = {
  fx: { status: 'idle', misses: 0 },
  decals: { status: 'idle', misses: 0 },
};

/** A library is in, or settled as missing: loaded, off, or missed `LIBRARY_MISSES` fetches. */
export const LIBRARY_MISSES = 2;

/** A library fetch finished (`fx/library.ts`, `decals/library.ts`), or the fx system is off (mock). */
export function reportLibrary(kind: 'fx' | 'decals', outcome: 'loaded' | 'missing' | 'off'): void {
  const s = equipmentLibraries[kind];
  if (outcome === 'missing') {
    s.misses++;
    // a library loaded once stays loaded for the session (a failed re-check does not drop it)
    if (s.status !== 'loaded') s.status = 'missing';
  } else {
    s.status = outcome;
    s.misses = 0;
  }
}

export function librarySettled(kind: 'fx' | 'decals'): boolean {
  const s = equipmentLibraries[kind];
  return (
    s.status === 'loaded' || s.status === 'off' || (s.status === 'missing' && s.misses >= LIBRARY_MISSES)
  );
}

export type MuzzleStatus = 'idle' | 'loading' | 'loaded' | 'failed';

let muzzles: { round: unknown; status: MuzzleStatus } = { round: null, status: 'idle' };

/** The fx system's muzzle lookup for a round (unit 59 `assets:fxMuzzles`). */
export function reportMuzzles(round: unknown, status: MuzzleStatus): void {
  muzzles = { round, status };
}

/** The muzzle lookup of `round` (undefined: not started for it yet). */
export function muzzleStatus(round: unknown): MuzzleStatus | undefined {
  return muzzles.round === round && round ? muzzles.status : undefined;
}

/** What the loading screen shows for the Equipment stage (loading/stages.ts). */
export interface EquipmentSignal {
  /** Items to load (gadget and held models, weapon parts, muzzles, libraries) and how many settled. */
  total: number;
  done: number;
  /** Settled items without a model (no build for the uid): their proxies stay. Not a failure. */
  missing: number;
  /** Shader warm-up groups planned / compiled (the programs of everything loaded). */
  warmTotal: number;
  warmDone: number;
  /** What is loading now ("Gadget models 3 / 12"). */
  detail?: string;
  /** Everything settled and compiled (or the prefetch gave up waiting: `timedOut`). */
  complete: boolean;
  /** Items or groups still pending when the prefetch stopped waiting (EQUIPMENT caps). */
  timedOut?: number;
  /** performance.now() when the prefetch began. */
  startedAt: number;
  /** The stage's bar (0..1, never back within a round); absent: items and groups settled / total. */
  progress?: number;
  /** A failed extraction of this round's own models (the stage fails soft with it once complete). */
  error?: string;
}

/** One kind of item: label for the detail line, counts. */
export interface EquipmentPart {
  label: string;
  done: number;
  total: number;
  missing?: number;
}

/** Fold the parts and the warm-up into a signal (pure). */
export function composeEquipment(
  parts: readonly EquipmentPart[],
  warm: { done: number; total: number },
  o: { startedAt: number; complete?: boolean; timedOut?: number; progress?: number; error?: string },
): EquipmentSignal {
  let total = 0;
  let done = 0;
  let missing = 0;
  let detail: string | undefined;
  for (const p of parts) {
    total += p.total;
    done += Math.min(p.done, p.total);
    missing += p.missing ?? 0;
    if (!detail && p.done < p.total) detail = p.total > 1 ? `${p.label} ${p.done} / ${p.total}` : p.label;
  }
  if (!detail && warm.done < warm.total) detail = `Compiling equipment shaders ${warm.done} / ${warm.total}`;
  const complete = o.complete ?? (done >= total && warm.done >= warm.total);
  return {
    total,
    done,
    missing,
    warmTotal: warm.total,
    warmDone: Math.min(warm.done, warm.total),
    ...(detail ? { detail } : {}),
    complete,
    ...(o.timedOut ? { timedOut: o.timedOut } : {}),
    startedAt: o.startedAt,
    ...(o.progress !== undefined ? { progress: o.progress } : {}),
    ...(o.error ? { error: o.error } : {}),
  };
}

let current: { round: unknown; signal: EquipmentSignal } | null = null;

/** The prefetch's state for `round` (replaces the previous round's). */
export function publishEquipment(round: unknown, signal: EquipmentSignal): void {
  current = { round, signal };
}

/** The signal of `round`; null while the prefetch has not started for it. */
export function equipmentSignal(round: unknown): EquipmentSignal | null {
  return current && round && current.round === round ? current.signal : null;
}

/** Tests / dispose: forget everything. */
export function resetEquipmentProgress(): void {
  current = null;
  muzzles = { round: null, status: 'idle' };
  equipmentLibraries.fx = { status: 'idle', misses: 0 };
  equipmentLibraries.decals = { status: 'idle', misses: 0 };
}
