import { describe, expect, it } from 'vitest';
import {
  keepDecision,
  keepMode,
  LOW_RAM_BYTES,
  MAX_HEAP_SHARE,
  MIN_FREE_BYTES,
  MIN_FREE_SHARE,
} from './engineKeep';

const GIB = 1024 ** 3;

describe('keepDecision', () => {
  it('follows the setting when it is on or off, whatever the memory', () => {
    expect(keepDecision('on', { totalBytes: 4 * GIB, freeBytes: 0.1 * GIB })).toEqual({
      keep: true,
      reason: 'setting-on',
    });
    expect(keepDecision('off', { totalBytes: 64 * GIB, freeBytes: 40 * GIB })).toEqual({
      keep: false,
      reason: 'setting-off',
    });
  });

  it('auto: releases on machines with 8 GB of RAM or less', () => {
    // an 8 GB machine reports a little under 8 GiB
    expect(keepDecision('auto', { totalBytes: 7.8 * GIB, freeBytes: 5 * GIB })).toEqual({
      keep: false,
      reason: 'low-ram',
    });
    expect(keepDecision('auto', { totalBytes: LOW_RAM_BYTES, freeBytes: 5 * GIB }).keep).toBe(false);
    expect(keepDecision('auto', { totalBytes: 15.9 * GIB, freeBytes: 6 * GIB })).toEqual({
      keep: true,
      reason: 'ok',
    });
  });

  it('auto: releases when little RAM is available (absolute or share)', () => {
    expect(keepDecision('auto', { totalBytes: 16 * GIB, freeBytes: MIN_FREE_BYTES - 1 }).reason).toBe(
      'low-free',
    );
    // 64 GB machine with 6 GB free: above the absolute floor but under the share
    const total = 64 * GIB;
    expect(keepDecision('auto', { totalBytes: total, freeBytes: total * MIN_FREE_SHARE * 0.9 }).reason).toBe(
      'low-free',
    );
    expect(keepDecision('auto', { totalBytes: total, freeBytes: total * MIN_FREE_SHARE * 1.1 }).keep).toBe(
      true,
    );
    // free memory known, total not: the absolute floor still applies
    expect(keepDecision('auto', { freeBytes: 0.5 * GIB }).reason).toBe('low-free');
    expect(keepDecision('auto', { freeBytes: 4 * GIB }).keep).toBe(true);
  });

  it('auto: releases when the renderer heap is near its limit', () => {
    const limit = 4 * GIB;
    expect(
      keepDecision('auto', {
        totalBytes: 32 * GIB,
        freeBytes: 20 * GIB,
        heapLimitBytes: limit,
        heapUsedBytes: limit * (MAX_HEAP_SHARE + 0.01),
      }),
    ).toEqual({ keep: false, reason: 'heap' });
    expect(
      keepDecision('auto', {
        totalBytes: 32 * GIB,
        freeBytes: 20 * GIB,
        heapLimitBytes: limit,
        heapUsedBytes: limit * 0.5,
      }).keep,
    ).toBe(true);
  });

  it('auto: unknown facts never release', () => {
    expect(keepDecision('auto', {})).toEqual({ keep: true, reason: 'ok' });
    expect(keepDecision('auto', { totalBytes: Number.NaN, freeBytes: undefined })).toEqual({
      keep: true,
      reason: 'ok',
    });
    expect(keepDecision('auto', { heapUsedBytes: 10, heapLimitBytes: 0 }).keep).toBe(true);
  });

  it('auto: the low-RAM rule comes before the free-memory rule', () => {
    expect(keepDecision('auto', { totalBytes: 6 * GIB, freeBytes: 0.2 * GIB }).reason).toBe('low-ram');
  });
});

describe('keepMode', () => {
  it('reads the setting, missing or unknown values are auto', () => {
    expect(keepMode('on')).toBe('on');
    expect(keepMode('off')).toBe('off');
    expect(keepMode('auto')).toBe('auto');
    expect(keepMode(undefined)).toBe('auto');
    expect(keepMode('sometimes')).toBe('auto');
  });
});
