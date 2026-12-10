/** Worker-side RPC loop for WorkerClient (see client.ts). */
import { parentPort } from 'node:worker_threads';

export type WorkerHandler = (args: unknown[], progress: (p: unknown) => void) => unknown | Promise<unknown>;

/**
 * A handler result whose buffers are moved to the main thread instead of copied (unit 97). The message is the
 * usual `{ id, result }`; only `postMessage`'s transfer list changes. Every listed buffer is detached in the
 * worker afterwards, so list only buffers that nothing in the worker uses again.
 */
export class Transfer<T = unknown> {
  constructor(
    readonly value: T,
    readonly list: ArrayBuffer[],
  ) {}
}

/** The distinct (non-shared) ArrayBuffers behind every typed array / DataView reachable from `value`. */
export function transferables(value: unknown): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (!v || typeof v !== 'object' || seen.has(v)) continue;
    seen.add(v);
    if (ArrayBuffer.isView(v)) {
      if (v.buffer instanceof ArrayBuffer && v.buffer.byteLength > 0) out.add(v.buffer);
      continue;
    }
    if (v instanceof ArrayBuffer) {
      if (v.byteLength > 0) out.add(v);
      continue;
    }
    if (Array.isArray(v)) for (const x of v) stack.push(x);
    else for (const k in v) stack.push((v as Record<string, unknown>)[k]);
  }
  return [...out];
}

export function serveWorker(handlers: Record<string, WorkerHandler>): void {
  const port = parentPort;
  if (!port) throw new Error('serveWorker must run inside a worker thread');
  port.on('message', async (m: { id: number; method: string; args: unknown[] }) => {
    const h = handlers[m.method];
    if (!h) {
      port.postMessage({ id: m.id, error: `unknown method ${m.method}` });
      return;
    }
    try {
      const result = await h(m.args ?? [], (progress) => port.postMessage({ id: m.id, progress }));
      if (result instanceof Transfer) port.postMessage({ id: m.id, result: result.value }, result.list);
      else port.postMessage({ id: m.id, result });
    } catch (e) {
      port.postMessage({
        id: m.id,
        error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e),
      });
    }
  });
}
