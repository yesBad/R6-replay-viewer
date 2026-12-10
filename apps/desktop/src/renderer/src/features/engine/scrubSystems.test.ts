import { describe, expect, it } from 'vitest';
import { usePlayback } from '../playback/store';
import {
  applyScrubExperiment,
  DRAG_MARK,
  DragDeferred,
  dragging,
  HeldValue,
  RefreshSchedule,
  scrubExperimentState,
  scrubFlags,
} from './scrubSystems';

const idle = { seeked: false, playing: false, dragging: false };
const play = { seeked: false, playing: true, dragging: false };
const drag = { seeked: false, playing: false, dragging: true };

describe('RefreshSchedule', () => {
  it('refreshes nothing until marked', () => {
    const s = new RefreshSchedule(1);
    expect(s.frame(0, idle)).toBe(false);
    expect(s.frame(5, { ...play, seeked: true })).toBe(false);
  });

  it('outside a drag: at once when paused or after a discrete seek, else once per interval while playing', () => {
    const s = new RefreshSchedule(1);
    s.mark();
    expect(s.frame(0, idle)).toBe(true);
    s.mark();
    expect(s.frame(0.1, idle)).toBe(true); // paused: every change
    s.mark();
    expect(s.frame(0.2, play)).toBe(false); // playing: waits for the interval
    expect(s.frame(0.9, play)).toBe(false);
    expect(s.frame(1.1, play)).toBe(true);
    s.mark();
    expect(s.frame(1.2, { ...play, seeked: true })).toBe(true); // a discrete seek: at once
    expect(s.count).toBe(4);
  });

  it('during a drag: at most once per interval however often the state changes, then once at the end', () => {
    const s = new RefreshSchedule(1);
    let refreshes = 0;
    // 3 s of drag at 60 fps, the state changing on every frame
    for (let f = 0; f <= 180; f++) {
      s.mark();
      if (s.frame(f / 60, drag)) refreshes++;
    }
    expect(refreshes).toBe(4); // t = 0, 1, 2, 3
    // a change after the last throttled refresh is still pending when the drag ends
    s.mark();
    expect(s.frame(3.01, drag)).toBe(false);
    expect(s.pending).toBe(true);
    expect(s.frame(3.02, idle)).toBe(true); // drag ended: exact state at once
    expect(s.pending).toBe(false);
  });

  it('a drag that refreshed refreshes once more at its end (the refresh saw another playhead)', () => {
    const s = new RefreshSchedule(1);
    s.mark();
    expect(s.frame(0, drag)).toBe(true);
    expect(s.frame(0.5, drag)).toBe(false);
    expect(s.frame(0.6, idle)).toBe(true);
    expect(s.frame(0.7, idle)).toBe(false);
    expect(s.count).toBe(2);
  });

  it('a drag that changed nothing refreshes nothing', () => {
    const s = new RefreshSchedule(1);
    for (let f = 0; f < 60; f++) expect(s.frame(f / 60, drag)).toBe(false);
    expect(s.frame(1.1, idle)).toBe(false);
    expect(s.count).toBe(0);
  });

  it('the end of a drag refreshes even while playing resumes (inside the interval)', () => {
    const s = new RefreshSchedule(1);
    s.mark();
    expect(s.frame(0, drag)).toBe(true);
    s.mark();
    expect(s.frame(0.2, drag)).toBe(false);
    expect(s.frame(0.3, play)).toBe(true);
  });
});

describe('HeldValue', () => {
  it('follows the live value outside a drag', () => {
    const h = new HeldValue(1);
    expect(h.get(1, 0, false)).toBe(1);
    expect(h.get(2, 0.01, false)).toBe(2);
    expect(h.get(3, 0.02, false)).toBe(3);
  });

  it('moves at most once per interval during a drag (marked) and catches up after it', () => {
    const h = new HeldValue(1);
    const m = DRAG_MARK;
    expect(h.get(1, 0, false)).toBe(1);
    expect(h.get(2, 0.1, true)).toBe(1 + m); // changed 0.1 s ago: held
    expect(h.get(3, 0.2, true)).toBe(1 + m);
    expect(h.get(4, 0.9, true)).toBe(1 + m);
    expect(h.get(5, 1.15, true)).toBe(5 + m);
    expect(h.get(6, 1.2, true)).toBe(5 + m);
    expect(h.get(7, 1.3, false)).toBe(7); // drag over: exact
  });

  it('takes the first change of a drag at once when the last one is old', () => {
    const h = new HeldValue(1);
    expect(h.get(1, 0, false)).toBe(1);
    expect(h.get(2, 5, true)).toBe(2 + DRAG_MARK);
    expect(h.get(3, 5.5, true)).toBe(2 + DRAG_MARK);
  });

  it('a value read during a drag never equals one read after it, even without a change', () => {
    const h = new HeldValue(1);
    const before = h.get(7, 0, false);
    const during = h.get(7, 0.5, true);
    const after = h.get(7, 1, false);
    expect(before).toBe(after);
    expect(during).not.toBe(after); // a tile drawn during the drag is drawn again after it
  });
});

describe('DragDeferred', () => {
  it('acts at once outside a drag', () => {
    const d = new DragDeferred();
    expect(d.seek(false)).toBe(true);
    expect(d.frame(false)).toBe(false);
  });

  it('defers every seek of a drag to one request when it ends', () => {
    const d = new DragDeferred();
    for (let i = 0; i < 20; i++) expect(d.seek(true)).toBe(false);
    expect(d.frame(true)).toBe(false);
    expect(d.pending).toBe(true);
    expect(d.frame(false)).toBe(true);
    expect(d.frame(false)).toBe(false);
  });
});

describe('scrub switches', () => {
  it('dragging() follows the store flag and the throttle switch', () => {
    usePlayback.setState({ scrubbing: true });
    expect(dragging()).toBe(true);
    applyScrubExperiment({ scrubThrottle: false });
    expect(dragging()).toBe(false);
    expect(scrubExperimentState().scrubThrottle).toBe(false);
    applyScrubExperiment({ nextRoundWarm: false });
    expect(scrubFlags.nextRoundWarm).toBe(false);
    applyScrubExperiment({ reset: true });
    expect(scrubExperimentState()).toEqual({ scrubThrottle: true, nextRoundWarm: true });
    expect(dragging()).toBe(true);
    usePlayback.setState({ scrubbing: false });
    expect(dragging()).toBe(false);
  });
});
