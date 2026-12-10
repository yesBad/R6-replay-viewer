/**
 * Unit 124: the renderer's fallback registry (one per window). Every place that silently degrades calls
 * `recordFallback(area, item, fallback, reason)` once per item: on a load, a failed fetch or a state change, never
 * per frame. A new entry is logged once (`[fallback] …`, which main writes to the log file); repeats only count.
 * Settings › Diagnostics lists them, the F3 overlay and the loading screen show the count, and every diagnostics
 * report carries them.
 *
 * Privacy: `item` names an operator, map, weapon kind, resource uid or file, never a player.
 */
import { type FallbackArea, type FallbackEntry, FallbackRegistry } from '@r6/shared';
import { useSyncExternalStore } from 'react';

export const fallbacks = new FallbackRegistry({
  onNew: (e) =>
    console.warn(`[fallback] ${e.area}: ${e.item} → ${e.fallback}${e.reason ? ` (${e.reason})` : ''}`),
});

let muted = false;

/** Record a silent fallback (see the file header and docs/DEVELOPMENT.md "Fallbacks"). */
export function recordFallback(area: FallbackArea, item: string, fallback: string, reason?: unknown): void {
  if (!muted) fallbacks.record(area, item, fallback, reason);
}

/** Mock launches record nothing: everything there is a stand-in by design. Muting drops what was recorded. */
export function muteFallbacks(on: boolean): void {
  if (on === muted) return;
  muted = on;
  if (on) fallbacks.clear();
}

const subscribe = (cb: () => void) => fallbacks.subscribe(cb);
const version = () => fallbacks.version;
const count = () => fallbacks.size;

/** Distinct fallbacks this session (re-renders only when the count changes). */
export function useFallbackCount(): number {
  return useSyncExternalStore(subscribe, count, count);
}

/** The entries, re-read whenever one is added or counted. */
export function useFallbacks(): FallbackEntry[] {
  const v = useSyncExternalStore(subscribe, version, version);
  return listAt(v);
}

let cache: { v: number; list: FallbackEntry[] } | undefined;
function listAt(v: number): FallbackEntry[] {
  if (!cache || cache.v !== v) cache = { v, list: fallbacks.list() };
  return cache.list;
}
