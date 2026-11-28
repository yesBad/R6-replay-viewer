/**
 * The data layer keeps one bridge listener per main → renderer event however many hooks subscribe
 * (regression: `MaxListenersExceededWarning: 11 assets:progress listeners added`).
 */
import type { ExtractionProgress, R6Bridge } from '@r6/shared';
import { act, cleanup, render } from '@testing-library/react';
import { afterAll, describe, expect, it } from 'vitest';

// a counting bridge, installed before the data layer first asks for one
const listeners = new Map<string, Set<(p: unknown) => void>>();
const bridge: R6Bridge = {
  invoke: (async (channel: string) => {
    if (channel === 'assets:getManifest') return null;
    if (channel === 'assets:getSoundMap') return null;
    if (channel === 'settings:get') return (await import('@r6/shared')).defaultSettings();
    return null;
  }) as R6Bridge['invoke'],
  on: ((event: string, cb: (p: unknown) => void) => {
    let s = listeners.get(event);
    if (!s) {
      s = new Set();
      listeners.set(event, s);
    }
    s.add(cb);
    return () => s?.delete(cb);
  }) as R6Bridge['on'],
};
window.r6 = bridge;
const emit = (event: string, p: unknown) => {
  for (const cb of listeners.get(event) ?? []) cb(p);
};
const count = (event: string) => listeners.get(event)?.size ?? 0;

/** The data layer, imported after the bridge above is installed. */
let data: typeof import('./index');
/** A component using the asset hooks, like the many HUD / library widgets do. */
function Hook() {
  data.useAssetManifest();
  data.useSoundMap();
  data.useAssetStatus();
  return null;
}

afterAll(() => {
  window.r6 = undefined;
});

describe('shared event subscriptions', () => {
  it('fans one bridge listener out to every subscriber', async () => {
    const { subscribe, subscriptionStats } = await import('./events');
    const got: number[] = [];
    const offs = Array.from({ length: 20 }, (_, i) => subscribe('library:scanProgress', () => got.push(i)));
    expect(count('library:scanProgress')).toBe(1);
    expect(subscriptionStats('library:scanProgress')).toEqual({ bridge: 1, callbacks: 20 });
    emit('library:scanProgress', { done: 1, total: 2 });
    expect(got).toHaveLength(20);
    for (const off of offs) off();
    expect(count('library:scanProgress')).toBe(0);
    expect(subscriptionStats('library:scanProgress').bridge).toBe(0);
  });

  it('a throwing subscriber does not starve the others', async () => {
    const { subscribe } = await import('./events');
    let ok = 0;
    const err = console.error;
    console.error = () => undefined;
    const a = subscribe('library:scanProgress', () => {
      throw new Error('boom');
    });
    const b = subscribe('library:scanProgress', () => ok++);
    emit('library:scanProgress', { done: 1, total: 1 });
    console.error = err;
    expect(ok).toBe(1);
    a();
    b();
  });

  it('many asset hooks share one assets:progress listener and re-key on a finished ui job', async () => {
    data = await import('./index');
    render(
      <div>
        {Array.from({ length: 15 }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static list
          <Hook key={i} />
        ))}
      </div>,
    );
    data.initLoadSignals();
    // data hooks + load signals: one listener each, never one per component
    expect(count('assets:progress')).toBe(1);
    expect(count('assets:status')).toBe(1);
    const done: ExtractionProgress = {
      jobId: 'j1',
      kind: 'ui',
      state: 'done',
      phase: 'done',
      done: 1,
      total: 1,
    };
    await act(async () => emit('assets:progress', done));
    expect(data.useLoadSignals.getState().jobs['ui:']?.state).toBe('done');
    cleanup();
    expect(count('assets:status')).toBe(0);
  });
});
