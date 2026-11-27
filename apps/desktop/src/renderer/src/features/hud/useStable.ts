/**
 * Referential stability for derived view models: the HUD rebuilds its models at UI rate (~10 Hz), and
 * `useStable` hands back the previous object while the new one is deep-equal, so `memo` children skip
 * rendering until what they display actually changes.
 */
import { useRef } from 'react';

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
