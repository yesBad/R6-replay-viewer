import { afterEach, describe, expect, it } from 'vitest';
import {
  composeEquipment,
  equipmentSignal,
  LIBRARY_MISSES,
  librarySettled,
  muzzleStatus,
  publishEquipment,
  reportLibrary,
  reportMuzzles,
  resetEquipmentProgress,
} from './progress';

afterEach(resetEquipmentProgress);

describe('composeEquipment', () => {
  it('sums the parts and names the first unfinished one', () => {
    const s = composeEquipment(
      [
        { label: 'Gadget models', done: 4, total: 4, missing: 1 },
        { label: 'Weapon attachments', done: 2, total: 6 },
        { label: 'Effects library', done: 0, total: 1 },
      ],
      { done: 0, total: 0 },
      { startedAt: 5 },
    );
    expect(s).toEqual({
      total: 11,
      done: 6,
      missing: 1,
      warmTotal: 0,
      warmDone: 0,
      detail: 'Weapon attachments 2 / 6',
      complete: false,
      startedAt: 5,
    });
    const lib = composeEquipment(
      [{ label: 'Effects library', done: 0, total: 1 }],
      { done: 0, total: 0 },
      {
        startedAt: 0,
      },
    );
    expect(lib.detail).toBe('Effects library');
  });

  it('then the shader warm-up; complete when both are through (or forced)', () => {
    const parts = [{ label: 'Gadget models', done: 3, total: 3 }];
    const warming = composeEquipment(parts, { done: 1, total: 4 }, { startedAt: 0 });
    expect(warming).toMatchObject({ complete: false, detail: 'Compiling equipment shaders 1 / 4' });
    expect(composeEquipment(parts, { done: 4, total: 4 }, { startedAt: 0 }).complete).toBe(true);
    const capped = composeEquipment(
      parts,
      { done: 1, total: 4 },
      { startedAt: 0, complete: true, timedOut: 3 },
    );
    expect(capped).toMatchObject({ complete: true, timedOut: 3 });
    // over-counting never shows more than the total
    expect(
      composeEquipment([{ label: 'x', done: 5, total: 2 }], { done: 9, total: 1 }, { startedAt: 0 }),
    ).toMatchObject({ done: 2, warmDone: 1, complete: true });
  });
});

describe('libraries and muzzles', () => {
  it('a library settles when loaded, off, or after repeated misses; a loaded one stays loaded', () => {
    expect(librarySettled('fx')).toBe(false);
    reportLibrary('fx', 'missing');
    expect(librarySettled('fx')).toBe(LIBRARY_MISSES <= 1);
    for (let i = 1; i < LIBRARY_MISSES; i++) reportLibrary('fx', 'missing');
    expect(librarySettled('fx')).toBe(true);
    reportLibrary('decals', 'loaded');
    reportLibrary('decals', 'missing');
    expect(librarySettled('decals')).toBe(true);
    resetEquipmentProgress();
    reportLibrary('fx', 'off');
    expect(librarySettled('fx')).toBe(true);
    expect(librarySettled('decals')).toBe(false);
  });

  it('muzzle status and the published signal belong to one round', () => {
    const a = { id: 'a' };
    const b = { id: 'b' };
    reportMuzzles(a, 'loading');
    expect(muzzleStatus(a)).toBe('loading');
    expect(muzzleStatus(b)).toBeUndefined();
    expect(muzzleStatus(null)).toBeUndefined();
    const s = composeEquipment([], { done: 0, total: 0 }, { startedAt: 1 });
    publishEquipment(a, s);
    expect(equipmentSignal(a)).toBe(s);
    expect(equipmentSignal(b)).toBeNull();
    expect(equipmentSignal(undefined)).toBeNull();
  });
});
