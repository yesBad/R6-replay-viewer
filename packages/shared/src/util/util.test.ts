import { describe, expect, it } from 'vitest';
import { crc32, fnv1Lower, formatClock, fromHalf, toHalf } from './index';

describe('util', () => {
  it('crc32 matches replay IK bone hashes', () => {
    expect(crc32('LeftFoot')).toBe(0x58988870);
    expect(crc32('RightFoot')).toBe(0x9b14362c);
    expect(crc32('Head')).toBe(0x07c159a2);
  });
  it('fnv1 is lower-cased', () => {
    expect(fnv1Lower('Play_Test')).toBe(fnv1Lower('play_test'));
  });
  it('half round-trips', () => {
    for (const v of [0, 1, -2.5, 0.333, 1000]) expect(fromHalf(toHalf(v))).toBeCloseTo(v, 1);
  });
  it('formats clock', () => {
    expect(formatClock(45)).toBe('0:45');
    expect(formatClock(179.2)).toBe('3:00');
  });
});
