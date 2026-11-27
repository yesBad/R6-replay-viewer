/**
 * Flush-on-quit for unit-18 state (settings file, library caches). Electron does not await promises in
 * `will-quit`, so the first `will-quit` is deferred (preventDefault), registered tasks run (bounded by a
 * timeout), then the app quits for real. Outside Electron (tests) registration is a no-op.
 */
import { app } from 'electron';

const tasks = new Set<() => Promise<unknown>>();
let installed = false;
let state: 'idle' | 'flushing' | 'done' = 'idle';

export function flushOnQuit(task: () => Promise<unknown>, timeoutMs = 2000): void {
  tasks.add(task);
  if (installed) return;
  try {
    app.on('will-quit', (e) => {
      if (state === 'done' || !tasks.size) return;
      e.preventDefault();
      if (state === 'flushing') return;
      state = 'flushing';
      const all = Promise.allSettled([...tasks].map((t) => t()));
      const timeout = new Promise((r) => setTimeout(r, timeoutMs));
      void Promise.race([all, timeout]).finally(() => {
        state = 'done';
        app.quit();
      });
    });
    installed = true;
  } catch {
    /* not running under Electron */
  }
}
