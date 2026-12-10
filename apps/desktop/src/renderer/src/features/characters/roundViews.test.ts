import { describe, expect, it, vi } from 'vitest';
import { replaceStale, runSliced, type SliceRun, sameView } from './roundViews';

const model = {};
const team = {};
const built = { tier: 2 as const, character: model, mats: team, root: { userData: { playerIndex: 3 } } };

describe('sameView (unit 111)', () => {
  it('keeps a view that already shows the player’s model, tier and team', () => {
    expect(sameView(built, { index: 3, character: model, tier: 2, mats: team })).toBe(true);
  });

  it('builds again when the model arrived, the tier, the team or the player differs', () => {
    const want = { index: 3, character: model, tier: 2 as const, mats: team };
    expect(sameView({ ...built, character: undefined }, want)).toBe(false);
    expect(sameView(built, { ...want, character: {} })).toBe(false);
    expect(sameView(built, { ...want, tier: 1 })).toBe(false);
    expect(sameView(built, { ...want, mats: {} })).toBe(false);
    expect(sameView(built, { ...want, index: 4 })).toBe(false);
  });
});

describe('replaceStale (unit 111)', () => {
  /** Entries 'old' / 'new'; each replacement costs `cost` ms on a fake clock. */
  function setup(entries: string[], cost: number) {
    let t = 0;
    const replaced: number[] = [];
    return {
      entries,
      replaced,
      now: () => t,
      stale: (i: number) => entries[i] === 'old',
      replace: (i: number) => {
        entries[i] = 'new';
        replaced.push(i);
        t += cost;
      },
    };
  }

  it('replaces only the stale entries, in order, and stops at the deadline (one at least)', () => {
    const s = setup(['new', 'old', 'old', 'new', 'old'], 5);
    expect(replaceStale(5, s.stale, s.replace, 8, s.now)).toBe(false); // 1 (t 5), 2 (t 10 ≥ 8): stop
    expect(s.replaced).toEqual([1, 2]);
    expect(replaceStale(5, s.stale, s.replace, 0, s.now)).toBe(true); // past the deadline: still one, the last
    expect(s.replaced).toEqual([1, 2, 4]);
    expect(s.entries.every((e) => e === 'new')).toBe(true);
  });

  it('nothing stale: true without a replacement', () => {
    const s = setup(['new', 'new'], 5);
    expect(replaceStale(2, s.stale, s.replace, 0, s.now)).toBe(true);
    expect(s.replaced).toEqual([]);
  });
});

describe('runSliced (unit 111)', () => {
  function opts(o: Partial<SliceRun> = {}) {
    const queued: (() => void)[] = [];
    const run: SliceRun & { queued: (() => void)[] } = {
      budgetMs: 8,
      schedule: (next) => queued.push(next),
      current: () => true,
      failed: vi.fn(),
      done: vi.fn(),
      now: () => 100,
      queued,
      ...o,
    };
    return run;
  }

  it('runs a slice now and one per schedule until the work is done, with the deadline', () => {
    const o = opts();
    const deadlines: number[] = [];
    let left = 3;
    runSliced((d) => {
      deadlines.push(d);
      return --left === 0;
    }, o);
    expect(deadlines).toEqual([108]);
    expect(o.queued).toHaveLength(1);
    o.queued.shift()?.();
    o.queued.shift()?.();
    expect(deadlines).toHaveLength(3);
    expect(o.done).toHaveBeenCalledTimes(1);
    expect(o.queued).toHaveLength(0);
  });

  it('a superseded run stops without done; a throw ends the run through failed', () => {
    let current = true;
    const o = opts({ current: () => current });
    const work = vi.fn(() => false);
    runSliced(work, o);
    current = false;
    o.queued.shift()?.();
    expect(work).toHaveBeenCalledTimes(1);
    expect(o.done).not.toHaveBeenCalled();

    const f = opts();
    const err = new Error('rig');
    runSliced(() => {
      throw err;
    }, f);
    expect(f.failed).toHaveBeenCalledWith(err);
    expect(f.done).toHaveBeenCalledTimes(1);
    expect(f.queued).toHaveLength(0);
  });
});
