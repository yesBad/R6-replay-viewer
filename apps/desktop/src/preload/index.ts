/**
 * Sandboxed preload (CommonJS, FROZEN): exposes a generic, allow-listed bridge as `window.r6`.
 * Adding channels to an existing domain needs no change here; a new IPC domain must be added to CHANNEL below
 * as well as to IPC_CHANNEL_PATTERN (`channel.test.ts` checks they match).
 */
import { contextBridge, ipcRenderer } from 'electron';

// Mirrors IPC_CHANNEL_PATTERN in @r6/shared contracts/ipc.ts (kept literal: the sandboxed preload imports nothing but electron).
const CHANNEL = /^(app|install|library|settings|assets|sound|depot):[A-Za-z]+$/;
// Unit 145: the key of IpcCancelled in @r6/shared contracts/ipc.ts (kept literal, `channel.test.ts` checks it). Main
// answers a cancelled request with `{ r6Cancelled: message }` instead of rejecting (Electron logs every rejected
// handler as "Error occurred in handler"); every caller still gets the rejection Electron used to deliver.
const CANCELLED = 'r6Cancelled';

function cancelledMessage(r: unknown): string | undefined {
  if (typeof r !== 'object' || r === null || Object.keys(r).length !== 1) return undefined;
  const m = (r as Record<string, unknown>)[CANCELLED];
  return typeof m === 'string' ? m : undefined;
}

const bridge = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (!CHANNEL.test(channel)) return Promise.reject(new Error(`blocked channel ${channel}`));
    return ipcRenderer.invoke(channel, ...args).then((r: unknown) => {
      const cancelled = cancelledMessage(r);
      if (cancelled !== undefined)
        throw new Error(`Error invoking remote method '${channel}': AbortError: ${cancelled}`);
      return r;
    });
  },
  on(event: string, cb: (payload: unknown) => void): () => void {
    if (!CHANNEL.test(event)) throw new Error(`blocked event ${event}`);
    const listener = (_e: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on(event, listener);
    return () => ipcRenderer.removeListener(event, listener);
  },
};

contextBridge.exposeInMainWorld('r6', bridge);
