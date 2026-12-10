/**
 * Referential stability for derived view models: the HUD rebuilds its models at UI rate (~10 Hz), and
 * `useStable` hands back the previous object while the new one is deep-equal, so `memo` children skip
 * rendering until what they display actually changes.
 */
import { useRef, useSyncExternalStore } from 'react';

/** Structural equality for plain data (primitives, arrays, plain objects). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka)
    if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  return true;
}

export function useStable<T>(value: T): T {
  const ref = useRef(value);
  if (ref.current !== value && !deepEqual(ref.current, value)) ref.current = value;
  return ref.current;
}

/** Shallow equality of dependency lists. */
function sameDeps(a: readonly unknown[] | undefined, b: readonly unknown[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/**
 * Unit 150: a view model derived from a zustand-style store, re-rendering the component only when the model
 * changes (deep equality), not on every store update. The HUD's models read the 10 Hz `time`; with a plain
 * selector every publish and seek re-rendered the whole HUD layer, the scoreboard and the minimap host. Here the
 * model is computed when the store (or `deps`) changes and handed back referentially identical while equal, so
 * `useSyncExternalStore` skips the render.
 */
export function useStoreModel<S, T>(
  store: { getState(): S; subscribe(l: () => void): () => void },
  derive: (s: S) => T,
  deps: readonly unknown[],
): T {
  const memo = useRef<{ s: S; deps: readonly unknown[]; v: T } | null>(null);
  const get = (): T => {
    const s = store.getState();
    const m = memo.current;
    if (m && m.s === s && sameDeps(m.deps, deps)) return m.v;
    const v = derive(s);
    const keep = m !== null && deepEqual(m.v, v);
    memo.current = { s, deps, v: keep && m ? m.v : v };
    return memo.current.v;
  };
  return useSyncExternalStore(store.subscribe, get, get);
}
