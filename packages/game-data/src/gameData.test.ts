import { describe, expect, it } from 'vitest';
import { floorForZ, mapByWorldId, mapName, operatorKeyFromName, resolveOperator } from './index';

describe('game-data', () => {
  it('maps by world id', () => {
    expect(mapByWorldId('409325881472')?.key).toBe('villa');
    expect(mapName('407193663917')).toBe('Clubhouse');
    expect(mapName('1')).toContain('Unknown');
  });
  it('floors', () => {
    expect(floorForZ('mock_house', 3.4)).toBe('2F');
    expect(floorForZ('villa', 0)).toBe('1F');
  });
  it('operators', () => {
    expect(operatorKeyFromName('JÄGER')).toBe('jager');
    expect(resolveOperator({ name: 'SOLID SNAKE' }).key).toBe('solid_snake');
  });
});
