import { afterEach, describe, expect, it } from 'vitest';
import { pendingWarmups, registerWarmup, whenWarm } from './warmups';

const off: Array<() => void> = [];
afterEach(() => {
  for (const f of off.splice(0)) f();
});

describe('warm-up registry (unit 93)', () => {
  it('sums the pending work of every source; a broken source counts as nothing', () => {
    let a = 3;
    off.push(registerWarmup('a', { pending: () => a }));
    off.push(
      registerWarmup('broken', {
        pending: () => {
          throw new Error('x');
        },
      }),
    );
    off.push(registerWarmup('negative', { pending: () => -2 }));
    expect(pendingWarmups()).toEqual({ total: 3, by: { a: 3, broken: 0, negative: 0 } });
    a = 0;
    expect(pendingWarmups().total).toBe(0);
  });

  it('a later registration replaces the source; a stale unregister leaves the new one', () => {
    const stale = registerWarmup('x', { pending: () => 1 });
    off.push(registerWarmup('x', { pending: () => 5 }));
    stale();
    expect(pendingWarmups().by.x).toBe(5);
  });

  it('whenWarm resolves once nothing is pending, or false after the timeout', async () => {
    let n = 2;
    off.push(registerWarmup('w', { pending: () => n }));
    const p = whenWarm(5_000, 5);
    setTimeout(() => {
      n = 0;
    }, 20);
    await expect(p).resolves.toBe(true);
    n = 1;
    await expect(whenWarm(20, 5)).resolves.toBe(false);
  });
});
