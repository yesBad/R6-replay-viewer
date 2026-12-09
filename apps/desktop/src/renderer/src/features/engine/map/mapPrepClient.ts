/**
 * Main-thread side of the map worker (unit 98): one worker per map load (mapPrep.worker.ts), terminated when
 * the job ends, fails or is aborted, so its heap (the geometry buffers while it merges) never outlives a load.
 * Pattern as characters/bcPool.ts (electron-vite bundles the worker from `new URL(…, import.meta.url)`).
 */
import type { MapPrepMessage, MapPrepRequest, PackedBlas } from './mapPrep';
import type { PreparedGeometry } from './prepare';
import type { TlasData } from './raycast';

export interface WorkerPrepResult {
  geometry: PreparedGeometry;
  /** The fetched geometry buffers (the instanced meshes' attribute data are views into them). */
  buffers: ArrayBuffer[];
  tlas: TlasData;
  blas: PackedBlas | null;
  phases: Record<string, number>;
}

/**
 * The worker could not do the job; the main thread does it instead. Every worker failure maps to this (the
 * main-thread path reports its own error if the data itself is bad): a script that failed to load, a changed
 * manifest, a fetch or parse error there, a result that could not be posted or received.
 */
export class WorkerPrepUnavailable extends Error {
  override name = 'WorkerPrepUnavailable';
}

export function mapWorkerAvailable(): boolean {
  return typeof Worker !== 'undefined';
}

let seq = 0;

/** A worker started ahead of its job (`prewarmMapWorker`); `failed`: an error it raised before the job. */
interface WarmWorker {
  worker: Worker;
  timer: ReturnType<typeof setTimeout>;
  failed: string | null;
}
let warm: WarmWorker | null = null;
/** An unused prewarmed worker is dropped after this long (its heap is small, but not nothing). */
const WARM_MS = 30_000;

function startWorker(): Worker {
  return new Worker(new URL('./mapPrep.worker.ts', import.meta.url), { type: 'module' });
}

/**
 * Start the map worker now (the map system calls this when a load begins, before the manifest is ready), so
 * loading and compiling its script does not delay the job: measured 2.4 s on a busy machine.
 */
export function prewarmMapWorker(): void {
  if (!mapWorkerAvailable() || warm) return;
  try {
    const worker = startWorker();
    const timer = setTimeout(() => {
      if (warm?.worker === worker) warm = null;
      worker.terminate();
    }, WARM_MS);
    const w: WarmWorker = { worker, timer, failed: null };
    // a script that fails to load or evaluate raises its error now, before the job has a listener: keep it
    worker.onerror = (e) => {
      e.preventDefault();
      w.failed = e.message || 'failed to start';
    };
    warm = w;
  } catch {
    warm = null;
  }
}

function takeWorker(): Worker {
  const w = warm;
  if (!w) return startWorker();
  warm = null;
  clearTimeout(w.timer);
  if (w.failed !== null) {
    w.worker.terminate();
    throw new WorkerPrepUnavailable(`worker error: ${w.failed}`);
  }
  return w.worker;
}

/** Run one map preparation job in a new worker. Rejects with WorkerPrepUnavailable to ask for the fallback. */
export function prepareInWorker(
  req: Omit<MapPrepRequest, 'id'>,
  opts: {
    signal?: AbortSignal;
    onProgress?(phase: 'buffers' | 'merge' | 'raycast', done: number, total: number): void;
  } = {},
): Promise<WorkerPrepResult> {
  if (!mapWorkerAvailable()) return Promise.reject(new WorkerPrepUnavailable('no Worker'));
  const { signal } = opts;
  if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  let worker: Worker;
  try {
    worker = takeWorker();
  } catch (e) {
    return Promise.reject(
      e instanceof WorkerPrepUnavailable
        ? e
        : new WorkerPrepUnavailable(`worker start: ${e instanceof Error ? e.message : e}`),
    );
  }
  const id = ++seq;
  const postedAt = performance.timeOrigin + performance.now();
  return new Promise<WorkerPrepResult>((resolve, reject) => {
    let geometry: { geometry: PreparedGeometry; buffers: ArrayBuffer[] } | null = null;
    /** Main-thread time spent receiving (deserializing) the geometry message (ms). */
    let geometryMs = 0;
    const finish = () => {
      worker.terminate();
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      finish();
      reject(new DOMException('aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (e: MessageEvent<MapPrepMessage>) => {
      const t = performance.now();
      const m = e.data; // deserialized here, on first access
      if (m.id !== id) return;
      if ('progress' in m) opts.onProgress?.(m.progress.phase, m.progress.done, m.progress.total);
      else if ('geometry' in m) {
        geometry = { geometry: m.geometry, buffers: m.buffers };
        geometryMs = performance.now() - t;
      } else if ('raycast' in m) {
        finish();
        const ph = m.raycast.phases;
        const now = performance.timeOrigin + performance.now();
        // diagnostics (engine.map phases): worker start delay, result delivery delay, receive cost
        ph.workerStartDelay = Math.round(ph.workerStartedAt - postedAt);
        ph.workerDeliveryDelay = Math.round(now - ph.workerPostedAt);
        ph.workerReceiveMs = Math.round(geometryMs + performance.now() - t);
        delete ph.workerStartedAt;
        delete ph.workerPostedAt;
        if (!geometry) reject(new WorkerPrepUnavailable('raycast before geometry'));
        else resolve({ ...geometry, ...m.raycast });
      } else if ('error' in m) {
        finish();
        reject(new WorkerPrepUnavailable(m.fallback ? m.error : `worker failed: ${m.error}`));
      }
    };
    worker.onerror = (e) => {
      e.preventDefault();
      finish();
      reject(new WorkerPrepUnavailable(`worker error: ${e.message || 'failed to start'}`));
    };
    worker.onmessageerror = () => {
      finish();
      reject(new WorkerPrepUnavailable('worker result could not be received'));
    };
    try {
      // in-memory scenes hand their buffers over (fresh copies from `fetchBytes`)
      worker.postMessage({ ...req, id } satisfies MapPrepRequest, [...new Set(req.bufferData ?? [])]);
    } catch (e) {
      finish();
      reject(new WorkerPrepUnavailable(`worker post: ${e instanceof Error ? e.message : e}`));
    }
  });
}
