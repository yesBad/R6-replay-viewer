/**
 * Sandboxed preload (CommonJS, FROZEN): exposes a generic, allow-listed bridge as `window.r6`.
 * Adding IPC channels never requires changes here (IPC_CHANNEL_PATTERN gates every call).
 */
import { contextBridge, ipcRenderer } from 'electron';

const CHANNEL = /^(app|install|library|settings|assets|sound):[A-Za-z]+$/;

const bridge = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (!CHANNEL.test(channel)) return Promise.reject(new Error(`blocked channel ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
  on(event: string, cb: (payload: unknown) => void): () => void {
    if (!CHANNEL.test(event)) throw new Error(`blocked event ${event}`);
    const listener = (_e: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on(event, listener);
    return () => ipcRenderer.removeListener(event, listener);
  },
};

contextBridge.exposeInMainWorld('r6', bridge);
