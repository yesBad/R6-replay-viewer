/** Worker-side RPC loop for WorkerClient (see client.ts). */
import { parentPort } from 'node:worker_threads';

export type WorkerHandler = (args: unknown[], progress: (p: unknown) => void) => unknown | Promise<unknown>;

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
      port.postMessage({ id: m.id, result });
    } catch (e) {
      port.postMessage({
        id: m.id,
        error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e),
      });
    }
  });
}
