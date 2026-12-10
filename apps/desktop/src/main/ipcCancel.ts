/**
 * Unit 145: a cancelled request is a normal IPC result, not an error. Electron logs every rejected `ipcMain.handle`
 * as "Error occurred in handler for '<channel>'" in main's console; a request the renderer released (unit 97: Back
 * during a round load, a round switch) rejects with a CancelledError by design. The wrapper answers such a
 * rejection with `IpcCancelled` (@r6/shared), which the renderer's `invoke` turns back into the same rejection.
 * Real errors still reject (and are logged by Electron as before).
 */
import type { IpcCancelled } from '@r6/shared';
import { isCancelled } from './workers/abort';

export function quietCancel<A extends unknown[], R>(
  fn: (...args: A) => R | Promise<R>,
): (...args: A) => Promise<R | IpcCancelled> {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (e) {
      if (isCancelled(e)) return { r6Cancelled: e instanceof Error ? e.message : String(e) };
      throw e;
    }
  };
}
