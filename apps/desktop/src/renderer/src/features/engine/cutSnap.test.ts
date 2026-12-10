import { describe, expect, it } from 'vitest';
import { CUT_SNAP_FRAMES, CUT_SNAP_MAX_FRAMES, CUT_SNAP_READINGS, CutSnap } from './cutSnap';

/** Frames that snap while `reading(frame)` gives the reading in use. */
function run(snap: CutSnap, reading: (frame: number) => { meteredAt: number } | null, limit = 100): number {
  let n = 0;
  for (let f = 0; f < limit && snap.step(reading(f)); f++) n++;
  return n;
}

describe('CutSnap', () => {
  it('without a cut, nothing snaps', () => {
    expect(new CutSnap().step(null)).toBe(false);
  });

  it('frame rule (before unit 113): CUT_SNAP_FRAMES frames', () => {
    const s = new CutSnap();
    s.cut(false, 100);
    expect(run(s, () => ({ meteredAt: 200 }))).toBe(CUT_SNAP_FRAMES);
    expect(s.snapping).toBe(false);
  });

  it('reading rule: until the CUT_SNAP_READINGS-th reading metered after the cut', () => {
    const s = new CutSnap();
    s.cut(true, 100);
    const old = { meteredAt: 90 }; // metered before the cut, still in use
    const a = { meteredAt: 120 };
    const b = { meteredAt: 140 };
    // frames 0–3: the old reading; 4–7: a; 8 on: b
    const n = run(s, (f) => (f < 4 ? old : f < 8 ? a : b));
    expect(CUT_SNAP_READINGS).toBe(2);
    expect(n).toBe(9); // the frame b arrives in still snaps onto it
  });

  it('reading rule: a reading in use for several frames counts once', () => {
    const s = new CutSnap();
    s.cut(true, 0);
    const a = { meteredAt: 1 };
    expect(run(s, () => a)).toBe(CUT_SNAP_MAX_FRAMES);
  });

  it('reading rule without a meter falls back to the frame count', () => {
    const s = new CutSnap();
    s.cut(true, 0);
    expect(run(s, () => null)).toBe(CUT_SNAP_FRAMES);
  });

  it('a new cut restarts the count', () => {
    const s = new CutSnap();
    s.cut(true, 0);
    s.step({ meteredAt: 1 });
    s.cut(true, 10);
    let k = 0;
    // a new reading every frame after the second cut: CUT_SNAP_READINGS frames
    expect(run(s, () => ({ meteredAt: 11 + k++ }))).toBe(CUT_SNAP_READINGS);
  });
});
