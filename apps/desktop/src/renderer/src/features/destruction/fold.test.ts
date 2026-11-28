import { describe, expect, it } from 'vitest';
import {
  countUpTo,
  DestructionFold,
  type FoldSubject,
  intactVisible,
  pieceBreakTime,
  type ResolvedEvent,
} from './fold';

const wall: FoldSubject = { procedural: true, pieces: 0, covers: (_p, r) => r >= 2 };
const prop: FoldSubject = { procedural: false, pieces: 4 };

function events(): ResolvedEvent[] {
  return [
    { t: 10, subject: 0, action: 'hole', pos: [0, 0, 1], radius: 0.1 },
    { t: 12, subject: 0, action: 'hole', pos: [0, 0.5, 1], radius: 0.2 },
    { t: 12, subject: 0, action: 'hole', pos: [0, 1, 1], radius: 0.3 }, // same time: kept in order
    { t: 15, subject: 1, action: 'break', pieces: [1, 2], cause: 'bullet' },
    { t: 16, subject: 1, action: 'damage' },
    { t: 20, subject: 1, action: 'break', cause: 'explosion', pos: [1, 1, 1] },
    { t: 25, subject: 0, action: 'repair' },
    { t: 30, subject: 0, action: 'hole', pos: [0, 0, 1], radius: 3 }, // covers the surface
    { t: 31, subject: 0, action: 'hole', pos: [0, 0, 1], radius: 0.1 }, // ignored (removed)
    { t: 32, subject: 1, action: 'hole', pos: [0, 0, 1], radius: 0.1 }, // ignored (not procedural / broken)
  ];
}

/** Fresh fold folded straight to t (the reference every seek path must match). */
function reference(t: number) {
  const f = new DestructionFold([wall, prop], events());
  f.seek(t);
  return f.states.map((s) => JSON.stringify({ ...s, version: 0, pieceT: s.pieceT ? [...s.pieceT] : null }));
}

const snapshot = (f: DestructionFold) =>
  f.states.map((s) => JSON.stringify({ ...s, version: 0, pieceT: s.pieceT ? [...s.pieceT] : null }));

describe('DestructionFold', () => {
  it('accumulates holes in time order', () => {
    const f = new DestructionFold([wall, prop], events());
    f.seek(9.99);
    expect(f.states[0].holes).toHaveLength(0);
    expect(f.seek(10)).toEqual(new Set([0]));
    expect(f.states[0].holes.map((h) => h.radius)).toEqual([0.1]);
    f.seek(12);
    expect(f.states[0].holes.map((h) => h.radius)).toEqual([0.1, 0.2, 0.3]);
    expect(intactVisible(f.states[0])).toBe(true);
    expect(f.appliedCount).toBe(3);
  });

  it('breaks listed pieces, then the whole object', () => {
    const f = new DestructionFold([wall, prop], events());
    f.seek(14);
    expect(pieceBreakTime(f.states[1], 0)).toBeNull(); // intact: pieces not shown
    f.seek(17);
    const s = f.states[1];
    expect(intactVisible(s)).toBe(false);
    expect(pieceBreakTime(s, 1)).toBe(15);
    expect(Number.isNaN(pieceBreakTime(s, 0) as number)).toBe(true); // shown at rest
    expect(s.hits).toBe(1);
    f.seek(21);
    expect(s.broken).toBe(true);
    expect(pieceBreakTime(s, 0)).toBe(20);
    expect(pieceBreakTime(s, 2)).toBe(15); // keeps its earlier break
    expect(s.cause).toBe('explosion');
  });

  it('repair resets; a covering hole removes the surface; later holes are ignored', () => {
    const f = new DestructionFold([wall, prop], events());
    f.seek(26);
    expect(f.states[0].holes).toHaveLength(0);
    f.seek(40);
    expect(f.states[0].removed).toBe(true);
    expect(f.states[0].holes).toHaveLength(1);
    expect(intactVisible(f.states[0])).toBe(false);
    expect(pieceBreakTime(f.states[0], 0)).toBeNull();
    expect(f.states[1].ignoredHoles).toBe(0); // broken subjects ignore holes before counting
  });

  it('seeks exactly in both directions (any path = fresh fold)', () => {
    const f = new DestructionFold([wall, prop], events());
    const path = [40, 5, 12, 11, 17, 33, 15, 15, 0, 26, 30, 100, 12.5];
    for (const t of path) {
      f.seek(t);
      expect(snapshot(f), `at ${t}`).toEqual(reference(t));
    }
  });

  it('returns only the subjects that changed, also when rewinding', () => {
    const f = new DestructionFold([wall, prop], events());
    f.seek(100);
    expect(f.seek(100).size).toBe(0);
    expect(f.seek(18)).toEqual(new Set([0, 1])); // repair/removal of 0 and the 20 s break of 1 undone
    expect(f.seek(13)).toEqual(new Set([1]));
    expect(f.seek(12.5).size).toBe(0);
  });

  it('ignores holes on non-procedural subjects and events for unknown subjects', () => {
    const f = new DestructionFold(
      [prop],
      [
        { t: 1, subject: 0, action: 'hole', pos: [0, 0, 0], radius: 0.1 },
        { t: 2, subject: 5, action: 'break' },
        { t: Number.NaN, subject: 0, action: 'break' },
      ],
    );
    expect(f.events).toHaveLength(1);
    f.seek(10);
    expect(f.states[0].ignoredHoles).toBe(1);
    expect(intactVisible(f.states[0])).toBe(true);
  });

  it('countUpTo', () => {
    expect(countUpTo([1, 2, 2, 5], 2)).toBe(3);
    expect(countUpTo([1, 2, 2, 5], 0)).toBe(0);
    expect(countUpTo([], 3)).toBe(0);
  });
});
