/**
 * Sound worker (unit 14): hosts the forge-backed SoundBackend so Oodle/koffi and forge reads stay off
 * the main thread. Every call carries the backend options; the backend is (re)created when they change
 * (the previous one is closed once its in-flight calls finish).
 *   media(opts, id) → SoundMediaResult | null
 *   plug(opts, id) → PlugInfo | null
 *   catalog(opts, query, tags) → SoundCatalogPage
 *   status(opts) → SoundStatus
 */
import type { SoundCatalogQuery } from '@r6/shared';
import { serveWorker } from '../workers/serve';
import { backendKey, createForgeBackend, type SoundBackend, type SoundBackendOptions } from './backend';
import type { TagMap } from './catalog';

interface Slot {
  key: string;
  backend: SoundBackend;
  active: number;
  retired: boolean;
}

let current: Slot | undefined;

function slotFor(o: unknown): Slot {
  const opts = o as SoundBackendOptions;
  const k = backendKey(opts);
  if (!current || current.key !== k) {
    const old = current;
    current = {
      key: k,
      backend: createForgeBackend(opts, (message) => console.log(`[sound] ${message}`)),
      active: 0,
      retired: false,
    };
    if (old) {
      old.retired = true;
      if (old.active === 0) old.backend.close();
    }
  }
  return current;
}

async function withBackend<T>(o: unknown, fn: (b: SoundBackend) => Promise<T>): Promise<T> {
  const slot = slotFor(o);
  slot.active++;
  try {
    return await fn(slot.backend);
  } finally {
    slot.active--;
    if (slot.retired && slot.active === 0) slot.backend.close();
  }
}

serveWorker({
  ping: () => 'pong',
  media: ([o, id]) => withBackend(o, (b) => b.media(id as number)),
  plug: ([o, id]) => withBackend(o, (b) => b.plug(id as number)),
  catalog: ([o, q, tags]) => withBackend(o, (b) => b.catalog(q as SoundCatalogQuery, (tags ?? {}) as TagMap)),
  status: ([o]) => withBackend(o, (b) => b.status()),
});
