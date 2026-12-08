/**
 * Memory unit: a small pool of BC encoder workers (bcEncode.worker.ts). Workers start on the first
 * request and are terminated after `IDLE_MS` without work, so their heaps do not outlive a round load.
 * `encodeImage` resolves to null where workers or OffscreenCanvas are missing (tests) or on any error:
 * the caller then keeps the uncompressed texture.
 */
import type { BcLevel } from './bcEncode';

export interface EncodedImage {
  format: 'bc1' | 'bc3';
  width: number;
  height: number;
  levels: BcLevel[];
}

interface Slot {
  worker: Worker;
  busy: number;
}

const IDLE_MS = 10_000;
let slots: Slot[] | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let seq = 0;
const pending = new Map<number, { slot: Slot; resolve: (r: EncodedImage | null) => void }>();

function available(): boolean {
  return typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
}

function start(): Slot[] {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  const n = Math.max(1, Math.min(6, cores - 2));
  const out: Slot[] = [];
  for (let i = 0; i < n; i++) {
    const worker = new Worker(new URL('./bcEncode.worker.ts', import.meta.url), { type: 'module' });
    const slot: Slot = { worker, busy: 0 };
    worker.onmessage = (e: MessageEvent<{ id: number; error?: string } & Partial<EncodedImage>>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      p.slot.busy--;
      const d = e.data;
      p.resolve(d.error || !d.levels?.length ? null : (d as EncodedImage));
      scheduleIdle();
    };
    worker.onerror = (e) => {
      e.preventDefault();
      // fail everything queued on this worker; the pool restarts on the next request
      for (const [id, p] of pending)
        if (p.slot === slot) {
          pending.delete(id);
          p.resolve(null);
        }
      stop();
    };
    out.push(slot);
  }
  return out;
}

function stop(): void {
  for (const s of slots ?? []) s.worker.terminate();
  slots = null;
  for (const p of pending.values()) p.resolve(null);
  pending.clear();
}

function scheduleIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!pending.size) stop();
  }, IDLE_MS);
}

/** Decode `bytes` (an embedded PNG / JPEG) and encode its BC mip chain in a worker. */
export function encodeImage(
  bytes: ArrayBuffer,
  mime: string,
  o: { srgb: boolean; maxEdge: number },
): Promise<EncodedImage | null> {
  if (!available()) return Promise.resolve(null);
  try {
    slots ??= start();
  } catch {
    return Promise.resolve(null);
  }
  let slot = slots[0];
  for (const s of slots) if (s.busy < slot.busy) slot = s;
  slot.busy++;
  const id = ++seq;
  if (idleTimer) clearTimeout(idleTimer);
  return new Promise((resolve) => {
    pending.set(id, { slot, resolve });
    // a copy: the parser keeps its buffer view for other users
    const copy = bytes.slice(0);
    slot.worker.postMessage({ id, bytes: copy, mime, srgb: o.srgb, maxEdge: o.maxEdge }, [copy]);
  });
}
