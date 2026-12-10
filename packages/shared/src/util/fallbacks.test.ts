import { describe, expect, it } from 'vitest';
import { FALLBACK_REASON_MAX, FallbackRegistry, formatFallback, reasonText } from './fallbacks';

describe('FallbackRegistry (unit 124)', () => {
  it('records once per (area, item, fallback) and counts repeats', () => {
    let t = 1000;
    const seen: string[] = [];
    const r = new FallbackRegistry({ now: () => t, onNew: (e) => seen.push(e.item) });
    expect(r.record('weapons', 'rifle (third person)', 'proxy gun', 'no model')).toBe(true);
    t = 2000;
    expect(r.record('weapons', 'rifle (third person)', 'proxy gun')).toBe(false);
    expect(r.record('weapons', 'rifle (third person)', 'proxy gun', new Error('other'))).toBe(false);
    expect(r.record('weapons', 'pistol (first person)', 'proxy gun')).toBe(true);
    expect(r.size).toBe(2);
    expect(seen).toEqual(['rifle (third person)', 'pistol (first person)']);
    const [rifle] = r.list();
    expect(rifle).toEqual({
      area: 'weapons',
      item: 'rifle (third person)',
      fallback: 'proxy gun',
      reason: 'no model',
      firstAt: 1000,
      lastAt: 2000,
      count: 3,
    });
    expect(r.has('weapons', 'pistol (first person)')).toBe(true);
    expect(r.has('weapons', 'smg')).toBe(false);
  });

  it('keeps the first reason, fills a missing one later', () => {
    const r = new FallbackRegistry();
    r.record('sound', 'bank 12', 'silence');
    r.record('sound', 'bank 12', 'silence', new Error('decode failed\n    at x'));
    r.record('sound', 'bank 12', 'silence', 'later');
    expect(r.list()[0]?.reason).toBe('decode failed');
  });

  it('caps distinct entries and counts the dropped ones', () => {
    const r = new FallbackRegistry({ max: 2 });
    r.record('map', 'a', 'x');
    r.record('map', 'b', 'x');
    expect(r.record('map', 'c', 'x')).toBe(false);
    expect(r.size).toBe(2);
    expect(r.dropped).toBe(1);
    r.clear();
    expect(r.size).toBe(0);
    expect(r.dropped).toBe(0);
  });

  it('notifies listeners once per microtask', async () => {
    const r = new FallbackRegistry();
    let calls = 0;
    const off = r.subscribe(() => calls++);
    for (let i = 0; i < 50; i++) r.record('textures', `t${i % 3}`, 'grey');
    expect(calls).toBe(0);
    await Promise.resolve();
    expect(calls).toBe(1);
    off();
    r.record('textures', 'z', 'grey');
    await Promise.resolve();
    expect(calls).toBe(1);
  });

  it('a throwing onNew never breaks the caller', () => {
    const r = new FallbackRegistry({
      onNew: () => {
        throw new Error('log failed');
      },
    });
    expect(r.record('fx', 'muzzle', 'default flash')).toBe(true);
  });

  it('reason text: first line, trimmed, capped', () => {
    expect(reasonText(undefined)).toBeUndefined();
    expect(reasonText('')).toBeUndefined();
    expect(reasonText({ message: 'from object' })).toBe('from object');
    expect(reasonText(42)).toBe('42');
    const long = reasonText('x'.repeat(1000));
    expect(long?.length).toBe(FALLBACK_REASON_MAX);
    expect(long?.endsWith('…')).toBe(true);
  });

  it('formats a report line', () => {
    expect(
      formatFallback({
        area: 'animation',
        item: 'melee',
        fallback: 'procedural swing',
        reason: 'state machine not found',
        firstAt: 0,
        lastAt: 0,
        count: 4,
      }),
    ).toBe('animation: melee → procedural swing ×4 (state machine not found)');
  });
});
