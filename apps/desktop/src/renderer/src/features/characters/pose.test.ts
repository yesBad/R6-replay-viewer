import { describe, expect, it } from 'vitest';
import {
  approach,
  deathCurves,
  FALL_START,
  FALL_TIME,
  gaitCycleLength,
  isBodyVisible,
  isSelfHidden,
  leanSide,
  resetCharTierFlags,
  selectPoseKind,
  selectTier,
  setCharTierFlags,
  stanceIndex,
  tierKey,
} from './pose';

describe('pose selection', () => {
  it('maps the stance enum, rounding and clamping, NaN → stand', () => {
    expect(stanceIndex(0)).toBe(0);
    expect(stanceIndex(1)).toBe(1);
    expect(stanceIndex(2)).toBe(2);
    expect(stanceIndex(1.4)).toBe(1);
    expect(stanceIndex(7)).toBe(2);
    expect(stanceIndex(-3)).toBe(0);
    expect(stanceIndex(Number.NaN)).toBe(0);
    expect(stanceIndex(undefined)).toBe(0);
  });

  it('dead beats DBNO beats stance', () => {
    expect(selectPoseKind({ alive: true, dbno: false, stance: 0 })).toBe('stand');
    expect(selectPoseKind({ alive: true, dbno: false, stance: 1 })).toBe('crouch');
    expect(selectPoseKind({ alive: true, dbno: false, stance: 2 })).toBe('prone');
    expect(selectPoseKind({ alive: true, dbno: true, stance: 1 })).toBe('dbno');
    expect(selectPoseKind({ alive: false, dbno: true, stance: 2 })).toBe('dead');
  });

  it('lean enum (unit 03): 1 left, 2 right, anything else none', () => {
    expect(leanSide(1)).toBe(-1);
    expect(leanSide(2)).toBe(1);
    expect(leanSide(0)).toBe(0);
    expect(leanSide(undefined)).toBe(0);
    expect(leanSide(3)).toBe(0);
  });

  it('unit 136: every preset draws the animated operators (charTiers on, the default)', () => {
    resetCharTierFlags();
    for (const q of ['low', 'medium', 'high', 'ultra'] as const) {
      expect(selectTier(q, { bodyGlb: true })).toBe(2);
      expect(selectTier(q, { bodyGlb: false })).toBe(2);
    }
  });

  it('charTiers off: unit 26 tiers follow quality and asset availability', () => {
    setCharTierFlags({ charTiers: false });
    try {
      expect(selectTier('low', { bodyGlb: true })).toBe(0);
      expect(selectTier('medium', { bodyGlb: true })).toBe(1);
      expect(selectTier('medium', { bodyGlb: false })).toBe(0);
      expect(selectTier('high', { bodyGlb: false })).toBe(2);
      expect(selectTier('ultra', { bodyGlb: true })).toBe(2);
    } finally {
      resetCharTierFlags();
    }
  });

  it('the views are rebuilt when the preset or the tier switch changes', () => {
    const on = tierKey('low');
    expect(tierKey('medium')).not.toBe(on);
    setCharTierFlags({ charTiers: false });
    try {
      expect(tierKey('low')).not.toBe(on);
    } finally {
      resetCharTierFlags();
    }
    expect(tierKey('low')).toBe(on);
  });
});

describe('visibility', () => {
  const pawn = { mode: 'pawn' as const, playerIndex: 3 };
  const device = { mode: 'device' as const, playerIndex: 3 };

  it('hides only the followed body, and only when the camera sits in their eyes', () => {
    expect(isSelfHidden(3, 3, 'fpv', pawn)).toBe(true);
    expect(isSelfHidden(2, 3, 'fpv', pawn)).toBe(false);
    expect(isSelfHidden(3, 3, 'follow3p', pawn)).toBe(false);
    expect(isSelfHidden(3, 3, 'overhead', null)).toBe(false);
    // device mode: on a drone/camera the body stays visible; falling back to the pawn eye hides it
    expect(isSelfHidden(3, 3, 'device', device)).toBe(false);
    expect(isSelfHidden(3, 3, 'device', pawn)).toBe(true);
    expect(isSelfHidden(3, 3, 'device', null)).toBe(true);
  });

  it('living players need a pawn; bodies persist after death', () => {
    expect(isBodyVisible({ present: true, alive: true, deadFor: undefined }, false)).toBe(true);
    expect(isBodyVisible({ present: false, alive: true, deadFor: undefined }, false)).toBe(false);
    expect(isBodyVisible({ present: false, alive: false, deadFor: 30 }, false)).toBe(true);
    expect(isBodyVisible({ present: true, alive: false, deadFor: undefined }, false)).toBe(false);
    expect(isBodyVisible({ present: true, alive: true, deadFor: undefined }, true)).toBe(false);
  });
});

describe('death curves', () => {
  it('starts upright, falls monotonically and lands at FALL_START + FALL_TIME', () => {
    expect(deathCurves(0)).toEqual({ crumple: 0, fall: 0, bounce: 0, splay: 0 });
    let prev = -1;
    for (let t = 0; t <= 2; t += 0.02) {
      const c = deathCurves(t);
      expect(c.fall).toBeGreaterThanOrEqual(prev);
      expect(c.fall).toBeLessThanOrEqual(1);
      expect(c.crumple).toBeGreaterThanOrEqual(0);
      expect(c.crumple).toBeLessThanOrEqual(1);
      prev = c.fall;
    }
    expect(deathCurves(FALL_START).fall).toBe(0);
    expect(deathCurves(FALL_START + FALL_TIME).fall).toBe(1);
    // gravity ease-in: half the time covers a quarter of the rotation
    expect(deathCurves(FALL_START + FALL_TIME / 2).fall).toBeCloseTo(0.25, 6);
  });

  it('bounces briefly after landing, then settles fully splayed', () => {
    const land = FALL_START + FALL_TIME;
    expect(deathCurves(land - 0.01).bounce).toBe(0);
    expect(deathCurves(land + 0.1).bounce).toBeGreaterThan(0);
    const late = deathCurves(10);
    expect(late.bounce).toBeLessThan(1e-6);
    expect(late.crumple).toBe(0);
    expect(late.splay).toBe(1);
    expect(deathCurves(-5)).toEqual(deathCurves(0));
  });
});

describe('smoothing and gait', () => {
  it('approach converges exponentially, snaps on seek and ignores dt ≤ 0', () => {
    expect(approach(0, 1, 0.1, 10, true)).toBe(1);
    expect(approach(Number.NaN, 1, 0.1, 10, false)).toBe(1);
    expect(approach(0.3, 1, 0, 10, false)).toBe(0.3);
    expect(approach(0, 1, 0.1, 10, false)).toBeCloseTo(1 - Math.exp(-1), 9);
    // frame-rate independent: two half steps equal one full step
    const half = approach(approach(0, 1, 0.05, 10, false), 1, 0.05, 10, false);
    expect(half).toBeCloseTo(approach(0, 1, 0.1, 10, false), 9);
  });

  it('stride lengthens with speed and shortens with stance', () => {
    expect(gaitCycleLength(0, 3.12)).toBeGreaterThan(gaitCycleLength(0, 1));
    expect(gaitCycleLength(0, 3.12)).toBeGreaterThan(gaitCycleLength(1, 1.9));
    expect(gaitCycleLength(1, 1.9)).toBeGreaterThan(gaitCycleLength(2, 0.73));
    // cadence at the unit 03 median speeds stays in a human range (0.6–2 Hz)
    for (const [stance, v] of [
      [0, 3.12],
      [1, 1.9],
      [2, 0.73],
    ] as const) {
      const hz = v / gaitCycleLength(stance, v);
      expect(hz).toBeGreaterThan(0.6);
      expect(hz).toBeLessThan(2);
    }
  });
});
