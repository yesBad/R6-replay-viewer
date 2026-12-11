/**
 * Unit 145: main answers a cancelled request with `IpcCancelled` instead of rejecting (no "Error occurred in
 * handler" in its console); `invoke` turns it back into the rejection Electron used to deliver.
 */
import type { R6Bridge } from '@r6/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { ipcErrorMessage } from './data/loading';

const answers: Record<string, unknown> = {};
window.r6 = {
  invoke: (async (channel: string) => answers[channel]) as R6Bridge['invoke'],
  on: (() => () => undefined) as R6Bridge['on'],
};
afterAll(() => {
  window.r6 = undefined;
});

describe('invoke', () => {
  it('rejects a cancelled request as before, and passes other results through', async () => {
    const { invoke } = await import('./bridge');
    answers['library:getRound'] = { r6Cancelled: 'Round load cancelled' };
    const err = await invoke('library:getRound', { file: 'x.rec' }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(
      "Error invoking remote method 'library:getRound': AbortError: Round load cancelled",
    );
    expect(ipcErrorMessage((err as Error).message)).toBe('Round load cancelled');
    answers['settings:get'] = { ui: {} };
    await expect(invoke('settings:get')).resolves.toEqual({ ui: {} });
  });
});
