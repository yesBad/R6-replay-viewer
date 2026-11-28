/**
 * Shared main → renderer event subscriptions (unit 32). The preload's `window.r6.on` adds one
 * `ipcRenderer` listener per call, so hooks that each subscribed (every `useAssetManifest` user, map art
 * cards, HUD glyphs…) piled up listeners until Electron warned
 * `MaxListenersExceededWarning: 11 assets:progress listeners added`. `subscribe` keeps exactly one bridge
 * listener per event while anyone listens and fans the payload out.
 */
import type { IpcEvent, IpcEventMap } from '@r6/shared';
import { on } from '../bridge';

interface Channel {
  off: () => void;
  cbs: Set<(p: unknown) => void>;
}

const channels = new Map<IpcEvent, Channel>();

export function subscribe<E extends IpcEvent>(event: E, cb: (payload: IpcEventMap[E]) => void): () => void {
  let ch = channels.get(event);
  if (!ch) {
    const cbs = new Set<(p: unknown) => void>();
    const off = on(event, (p) => {
      for (const f of [...cbs]) {
        try {
          f(p);
        } catch (e) {
          console.error(`[data] ${event} listener failed`, e);
        }
      }
    });
    ch = { off, cbs };
    channels.set(event, ch);
  }
  const c = ch;
  const f = cb as (p: unknown) => void;
  c.cbs.add(f);
  return () => {
    c.cbs.delete(f);
    if (c.cbs.size === 0 && channels.get(event) === c) {
      channels.delete(event);
      c.off();
    }
  };
}

/** Number of bridge-level listeners / fan-out callbacks for `event` (tests). */
export function subscriptionStats(event: IpcEvent): { bridge: number; callbacks: number } {
  const ch = channels.get(event);
  return { bridge: ch ? 1 : 0, callbacks: ch?.cbs.size ?? 0 };
}
