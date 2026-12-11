import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chooseCurrentLayout,
  clearCurrentLayout,
  currentLayoutFor,
  onCurrentLayoutChange,
} from './currentLayout';

describe('current-layout choice (unit 140)', () => {
  afterEach(() => clearCurrentLayout());

  it('is off by default and only for older layouts', () => {
    expect(currentLayoutFor('42090092951')).toBeUndefined();
    expect(chooseCurrentLayout('436375283234')).toBe(false); // current Coastline
    expect(chooseCurrentLayout('1')).toBe(false);
    expect(currentLayoutFor('436375283234')).toBeUndefined();
  });

  it('maps a chosen older World to its current one and notifies once', () => {
    const cb = vi.fn();
    const off = onCurrentLayoutChange(cb);
    expect(chooseCurrentLayout('42090092951')).toBe(true);
    expect(chooseCurrentLayout('42090092951')).toBe(true);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(currentLayoutFor('42090092951')).toBe('436375283234');
    expect(currentLayoutFor('1460220617')).toBeUndefined();
    clearCurrentLayout('42090092951');
    expect(currentLayoutFor('42090092951')).toBeUndefined();
    expect(cb).toHaveBeenCalledTimes(2);
    off();
    chooseCurrentLayout('1460220617');
    expect(cb).toHaveBeenCalledTimes(2);
  });
});
