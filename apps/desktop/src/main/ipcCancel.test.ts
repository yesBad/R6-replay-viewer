import { isIpcCancelled } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { quietCancel } from './ipcCancel';
import { CancelledError } from './workers/abort';

describe('quietCancel (unit 145)', () => {
  it('answers a cancelled request instead of rejecting', async () => {
    const run = quietCancel(async () => {
      throw new CancelledError('Round load cancelled');
    });
    const r = await run();
    expect(r).toEqual({ r6Cancelled: 'Round load cancelled' });
    expect(isIpcCancelled(r)).toBe(true);
  });

  it('passes results through and still rejects real errors', async () => {
    expect(await quietCancel((a: number) => a + 1)(1)).toBe(2);
    await expect(quietCancel(() => Promise.reject(new Error('parse failed')))()).rejects.toThrow(
      'parse failed',
    );
    const abort = new Error('x');
    abort.name = 'AbortError';
    expect(await quietCancel(() => Promise.reject(abort))()).toEqual({ r6Cancelled: 'x' });
  });

  it('a result that merely has the key among others is not a cancellation', () => {
    expect(isIpcCancelled({ r6Cancelled: 'x', other: 1 })).toBe(false);
    expect(isIpcCancelled(null)).toBe(false);
    expect(isIpcCancelled({ r6Cancelled: 1 })).toBe(false);
  });
});
