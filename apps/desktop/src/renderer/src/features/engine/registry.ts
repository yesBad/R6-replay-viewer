/** System registry (FROZEN API). Features call `registerSystem` from their `register()`. */
import type { EngineSystem } from './context';

const systems = new Map<string, EngineSystem>();
const listeners = new Set<() => void>();

export function registerSystem(system: EngineSystem): () => void {
  systems.set(system.id, system);
  for (const l of listeners) l();
  return () => {
    if (systems.get(system.id) === system) systems.delete(system.id);
    for (const l of listeners) l();
  };
}

export function getSystems(): EngineSystem[] {
  return [...systems.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

export function onSystemsChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
