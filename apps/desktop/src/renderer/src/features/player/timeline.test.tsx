/** Unit 100: timeline markers and navigation, speed ladder, new transport keys, the scrubber's coalesced drag. */
import { createMockRound, type GameEvent, type RoundData } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { releaseAllKeys } from '../../input/keymap';
import {
  FRAME_STEP_S,
  nextLadderSpeed,
  onSeek,
  playback,
  playbackClock,
  usePlayback,
} from '../playback/store';
import { ControlBar } from './ControlBar';
import { bindGameHotkeys } from './hotkeys';
import {
  adjacentEventTime,
  buildMarkers,
  formatElapsed,
  isNavigable,
  MARKER_LEAD_S,
  markerJumpTime,
  nearestMarker,
  PREV_GRACE_S,
  type TimelineMarker,
} from './markers';
import { uiSeek } from './seekCoalescer';
import { playersSignature, uiSceneAt } from './uiScene';

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

const key = (code: string, repeat = false) =>
  window.dispatchEvent(new KeyboardEvent('keydown', { code, repeat, bubbles: true, cancelable: true }));
const keyUp = (code: string) =>
  window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
const press = (code: string) => {
  key(code);
  keyUp(code);
};

afterEach(() => {
  cleanup();
  act(() => {
    playback.load(null);
    playback.setSpeed(1);
  });
  uiSeek.cancel();
  uiSeek.enabled = true;
  releaseAllKeys();
});

/** The mock round plus gadget deployments (named, unnamed camera, the defuser, a throw). */
function roundWithGadgets(): RoundData {
  const base = createMockRound(1);
  const cam = base.devices.find((d) => d.kind === 'camera') ?? base.devices[0];
  const extra: GameEvent[] = [
    { kind: 'gadget', t: 30, action: 'deploy', player: 6, gadget: 'drone', entityId: 'a1' },
    { kind: 'gadget', t: 31, action: 'deploy', player: 7, entityId: cam?.entityId },
    { kind: 'gadget', t: 157, action: 'deploy', player: 3, gadget: 'defuser', entityId: 'a2' },
    { kind: 'gadget', t: 33, action: 'throw', player: 4, entityId: 'a3' },
    { kind: 'gadget', t: 70.4, action: 'deploy', player: 2, gadget: 'black_eye', entityId: 'a4' },
  ];
  return { ...base, events: [...base.events, ...extra] };
}

describe('timeline markers (unit 100)', () => {
  it('adds DBNO and gadget-deploy markers (not the defuser, not throws)', () => {
    const round = roundWithGadgets();
    const m = buildMarkers(round);
    const dbno = m.filter((x) => x.kind === 'dbno');
    expect(dbno).toHaveLength(1);
    expect(dbno[0]).toMatchObject({ t: 95, title: 'Down', major: false });
    expect(dbno[0].detail).toContain('→');
    const gadgets = m.filter((x) => x.kind === 'gadget');
    expect(gadgets.map((g) => g.t)).toEqual([30, 31, 70.4]);
    expect(gadgets[0].title).toBe('Drone deployed');
    expect(gadgets[2].title).toBe('Black Eye deployed');
    expect(gadgets.every((g) => !isNavigable(g) && !g.major)).toBe(true);
    for (let i = 1; i < m.length; i++) expect(m[i].t).toBeGreaterThanOrEqual(m[i - 1].t);
  });

  it('nearestMarker: binary search agrees with a linear scan; events win over gadgets in reach', () => {
    const round = roundWithGadgets();
    const m = buildMarkers(round);
    // the black eye at 70.4 is nearer to 70.3 than the kill at 70, but the kill is an event in reach
    expect(nearestMarker(m, 70.3, 1)?.kind).toBe('kill');
    // with only gadgets in reach, the nearest gadget
    expect(nearestMarker(m, 30.4, 0.5)?.t).toBe(30);
    const linear = (t: number, d: number) => {
      let best: TimelineMarker | undefined;
      let bestD = d;
      let bestNav = false;
      for (const x of m) {
        const dist = Math.abs(x.t - t);
        if (dist > d) continue;
        const nav = isNavigable(x);
        if (best && bestNav && !nav) continue;
        if (!best || (nav && !bestNav) || dist < bestD || (dist === bestD && !best.major && x.major)) {
          best = x;
          bestD = dist;
          bestNav = nav;
        }
      }
      return best;
    };
    for (let i = 0; i < 2000; i++) {
      const t = (i * 0.137) % round.duration;
      const d = 0.2 + (i % 7) * 0.4;
      expect(nearestMarker(m, t, d)?.id).toBe(linear(t, d)?.id);
    }
  });

  it('previous / next event land MARKER_LEAD_S before events and skip gadgets', () => {
    const m = buildMarkers(roundWithGadgets());
    const nav = m.filter(isNavigable);
    // from 60: the kill at 70
    expect(adjacentEventTime(m, 60, 1)).toBe(70 - MARKER_LEAD_S);
    expect(adjacentEventTime(m, 68, 1)).toBe(82 - MARKER_LEAD_S);
    // previous right after a jump goes one further back; later it restarts the current event
    expect(adjacentEventTime(m, 68, -1)).toBe(45 - MARKER_LEAD_S);
    expect(adjacentEventTime(m, 68 + PREV_GRACE_S + 0.5, -1)).toBe(68);
    // no gadget at 30/31 between 0 and the action phase
    expect(adjacentEventTime(m, 0, 1)).toBe(45 - MARKER_LEAD_S);
    expect(adjacentEventTime(m, 10, -1)).toBeUndefined();
    const lastNav = nav[nav.length - 1];
    expect(adjacentEventTime(m, markerJumpTime(lastNav), 1)).toBeUndefined();
    // walking forward visits every navigable marker once (in order) except jump targets that coincide
    const seen: number[] = [];
    let t = 0;
    for (let k = 0; k < 100; k++) {
      const n = adjacentEventTime(m, t, 1);
      if (n === undefined) break;
      expect(n).toBeGreaterThan(t);
      seen.push(n);
      t = n;
    }
    expect(seen).toEqual([...new Set(nav.map(markerJumpTime))]);
  });

  it('previous steps back one event even when two events are close together', () => {
    const mk = (id: number, t: number, kind: TimelineMarker['kind']): TimelineMarker => ({
      id,
      t,
      kind,
      major: kind === 'kill',
      title: kind,
    });
    const m = [mk(0, 5, 'kill'), mk(1, 10, 'dbno'), mk(2, 10.5, 'kill'), mk(3, 10.6, 'gadget')];
    expect(adjacentEventTime(m, 7, 1)).toBe(8); // the DBNO
    expect(adjacentEventTime(m, 8, 1)).toBe(8.5); // the kill half a second later
    expect(adjacentEventTime(m, 8.5, -1)).toBe(8); // back to the DBNO, not past it
    expect(adjacentEventTime(m, 8, -1)).toBe(3);
    expect(adjacentEventTime(m, 8.5 + PREV_GRACE_S + 0.2, -1)).toBe(8.5); // restart the current event
    expect(adjacentEventTime(m, 3, -1)).toBeUndefined();
  });
});

describe('speed ladder (unit 100)', () => {
  it('steps 0.25 → 0.5 → 1 → 1.5 → 2 → 4 and stays at the ends', () => {
    expect(nextLadderSpeed(1, 1)).toBe(1.5);
    expect(nextLadderSpeed(2, 1)).toBe(4);
    expect(nextLadderSpeed(4, 1)).toBe(4);
    expect(nextLadderSpeed(1, -1)).toBe(0.5);
    expect(nextLadderSpeed(0.25, -1)).toBe(0.25);
    // between rungs: the next rung in that direction
    expect(nextLadderSpeed(0.75, 1)).toBe(1);
    expect(nextLadderSpeed(0.75, -1)).toBe(0.5);
    expect(nextLadderSpeed(8, -1)).toBe(4);
    expect(nextLadderSpeed(0.1, 1)).toBe(0.25);
    // past an end: never a step the other way
    expect(nextLadderSpeed(8, 1)).toBe(8);
    expect(nextLadderSpeed(0.1, -1)).toBe(0.1);
  });
});

describe('transport keys (unit 100)', () => {
  let off: () => void = () => undefined;
  beforeEach(async () => {
    off = bindGameHotkeys();
    playback.load(createMockRound(1), { time: 60, followed: 0 });
    await nextFrame(); // a fresh frame for the coalescer
  });
  afterEach(() => off());

  it('frame step pauses and moves one 60 fps frame', () => {
    playback.play();
    press('Period');
    expect(usePlayback.getState().playing).toBe(false);
    const t = playbackClock.getTime();
    press('Period');
    expect(playbackClock.getTime()).toBeCloseTo(t + FRAME_STEP_S, 6);
    press('Comma');
    press('Comma');
    expect(playbackClock.getTime()).toBeCloseTo(t - FRAME_STEP_S, 6);
  });

  it('previous / next event and the speed keys', () => {
    press('ArrowDown');
    expect(playbackClock.getTime()).toBeCloseTo(70 - MARKER_LEAD_S, 6);
    press('ArrowDown');
    expect(playbackClock.getTime()).toBeCloseTo(82 - MARKER_LEAD_S, 6);
    press('ArrowUp');
    expect(playbackClock.getTime()).toBeCloseTo(70 - MARKER_LEAD_S, 6);
    press('ArrowUp');
    expect(playbackClock.getTime()).toBeCloseTo(45 - MARKER_LEAD_S, 6);
    press('Equal');
    press('Equal');
    press('Equal');
    expect(usePlayback.getState().speed).toBe(4);
    press('Equal');
    expect(usePlayback.getState().speed).toBe(4);
    for (let i = 0; i < 6; i++) press('Minus');
    expect(usePlayback.getState().speed).toBe(0.25);
    press('KeyK'); // the in-game cycle is unchanged
    expect(usePlayback.getState().speed).toBe(0.5);
  });

  it('coalesces a held arrow to one seek per frame without losing steps', async () => {
    const seeks: number[] = [];
    const offSeek = onSeek((t) => seeks.push(t));
    try {
      key('ArrowRight'); // the press: at once
      expect(playbackClock.getTime()).toBeCloseTo(65, 6);
      key('ArrowRight', true);
      key('ArrowRight', true);
      key('ArrowRight', true);
      expect(seeks).toHaveLength(1); // the repeats wait for the next frame
      await nextFrame();
      expect(seeks).toHaveLength(2);
      expect(playbackClock.getTime()).toBeCloseTo(80, 6);
      keyUp('ArrowRight');
    } finally {
      offSeek();
    }
  });
});

describe('<ControlBar/> timeline (unit 100)', () => {
  const layout = (el: HTMLElement, width = 1000) => {
    el.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: width,
        bottom: 24,
        width,
        height: 24,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  };

  it('writes the elapsed time and the playhead through refs, following seeks', () => {
    const round = createMockRound(1);
    act(() => playback.load(round, { time: 75, followed: 0 }));
    render(<ControlBar />);
    expect(screen.getByTestId('time-elapsed').textContent).toBe('1:15');
    const f = 75 / round.duration;
    expect(screen.getByTestId('progress').style.transform).toBe(`scaleX(${f})`);
    expect(screen.getByTestId('playhead').parentElement?.style.transform).toBe(`translateX(${f * 100}%)`);
    act(() => playback.seek(100));
    expect(screen.getByTestId('time-elapsed').textContent).toBe('1:40');
  });

  it('a click on a marker jumps before the event; a drag scrubs with coalesced seeks and an exact release', async () => {
    const round = createMockRound(1);
    act(() => playback.load(round, { time: 20, followed: 0 }));
    render(<ControlBar />);
    const scrubber = screen.getByTestId('scrubber');
    layout(scrubber);
    const x = (t: number) => (t / round.duration) * 1000;
    await nextFrame();

    // click on the t = 70 kill: jump MARKER_LEAD_S before it, without scrubbing
    fireEvent.pointerDown(scrubber, { button: 0, pointerId: 1, clientX: x(70) + 2 });
    expect(usePlayback.getState().scrubbing).toBe(false);
    fireEvent.pointerUp(scrubber, { button: 0, pointerId: 1, clientX: x(70) + 2 });
    expect(playbackClock.getTime()).toBeCloseTo(70 - MARKER_LEAD_S, 6);
    await nextFrame();

    // drag from 30 s: the first position seeks at once, moves in the same frame are coalesced
    const seeks: number[] = [];
    const offSeek = onSeek((t) => seeks.push(t));
    try {
      fireEvent.pointerDown(scrubber, { button: 0, pointerId: 2, clientX: x(30) });
      expect(usePlayback.getState().scrubbing).toBe(true);
      expect(seeks).toEqual([30]);
      for (const t of [31, 32, 33]) fireEvent.pointerMove(scrubber, { pointerId: 2, clientX: x(t) });
      expect(seeks).toHaveLength(1);
      await nextFrame();
      expect(seeks).toHaveLength(2);
      expect(seeks[1]).toBeCloseTo(33, 6);
      fireEvent.pointerMove(scrubber, { pointerId: 2, clientX: x(34) });
      fireEvent.pointerMove(scrubber, { pointerId: 2, clientX: x(36.5) });
      fireEvent.pointerUp(scrubber, { button: 0, pointerId: 2, clientX: x(36.5) });
      expect(usePlayback.getState().scrubbing).toBe(false);
      expect(playbackClock.getTime()).toBeCloseTo(36.5, 6); // final position, exactly
      expect(seeks.length).toBeLessThanOrEqual(4);
    } finally {
      offSeek();
    }
  });

  it('a click next to a gadget dot seeks there; unmounting mid-drag ends the scrub', async () => {
    const round = roundWithGadgets();
    act(() => playback.load(round, { time: 60, followed: 0 }));
    const view = render(<ControlBar />);
    const scrubber = screen.getByTestId('scrubber');
    layout(scrubber);
    const x = (t: number) => (t / round.duration) * 1000;
    await nextFrame();
    // the drone dot at 30 s is within the hover reach of 30.5 s: still a plain seek to 30.5
    fireEvent.pointerDown(scrubber, { button: 0, pointerId: 1, clientX: x(30.5) });
    fireEvent.pointerUp(scrubber, { button: 0, pointerId: 1, clientX: x(30.5) });
    expect(playbackClock.getTime()).toBeCloseTo(30.5, 6);
    await nextFrame();
    // R mid-drag: the bar unmounts, the scrub ends
    fireEvent.pointerDown(scrubber, { button: 0, pointerId: 2, clientX: x(40) });
    expect(usePlayback.getState().scrubbing).toBe(true);
    view.unmount();
    expect(usePlayback.getState().scrubbing).toBe(false);
    expect(playbackClock.getTime()).toBeCloseTo(40, 6);
  });

  it('a press on a gadget dot in its lane jumps before the deployment (unit 150); ↑ / ↓ still skip it', async () => {
    const round = roundWithGadgets();
    act(() => playback.load(round, { time: 60, followed: 0 }));
    render(<ControlBar />);
    const scrubber = screen.getByTestId('scrubber');
    layout(scrubber);
    const x = (t: number) => (t / round.duration) * 1000;
    await nextFrame();
    // hovering the lane under the track near the drone dot (30 s) shows it with the click hint
    fireEvent.pointerMove(scrubber, { pointerId: 1, clientX: x(30.4), clientY: 20 });
    await act(nextFrame);
    const tip = screen.getByTestId('scrubber-tooltip');
    expect(tip.textContent).toContain('Drone deployed');
    expect(tip.textContent).toContain(`click: from ${formatElapsed(30 - MARKER_LEAD_S)}`);
    // on the track itself the same x shows only the time
    fireEvent.pointerMove(scrubber, { pointerId: 1, clientX: x(30.4), clientY: 12 });
    await act(nextFrame);
    expect(screen.getByTestId('scrubber-tooltip').textContent).not.toContain('Drone');
    // press + release in the lane: a jump, not a scrub
    fireEvent.pointerDown(scrubber, { button: 0, pointerId: 1, clientX: x(30.4), clientY: 20 });
    expect(usePlayback.getState().scrubbing).toBe(false);
    fireEvent.pointerUp(scrubber, { button: 0, pointerId: 1, clientX: x(30.4), clientY: 20 });
    expect(playbackClock.getTime()).toBeCloseTo(30 - MARKER_LEAD_S, 6);
    // a drag that starts on a dot still scrubs
    fireEvent.pointerDown(scrubber, { button: 0, pointerId: 2, clientX: x(70.4), clientY: 20 });
    fireEvent.pointerMove(scrubber, { pointerId: 2, clientX: x(80), clientY: 20 });
    expect(usePlayback.getState().scrubbing).toBe(true);
    fireEvent.pointerUp(scrubber, { button: 0, pointerId: 2, clientX: x(80), clientY: 20 });
    expect(playbackClock.getTime()).toBeCloseTo(80, 6);
    // the gadget lane only: nearestMarker without gadgets
    const m = buildMarkers(round);
    expect(nearestMarker(m, 30.4, 0.5)?.kind).toBe('gadget');
    expect(nearestMarker(m, 30.4, 0.5, false)).toBeUndefined();
  });

  it('memoises the bar snapshot per (round, time) and signs the player state', () => {
    const round = createMockRound(1);
    const a = uiSceneAt(round, 75);
    expect(uiSceneAt(round, 75)).toBe(a);
    const b = uiSceneAt(round, 75.1);
    expect(b).not.toBe(a);
    expect(playersSignature(uiSceneAt(round, 60))).toBe(playersSignature(uiSceneAt(round, 61)));
    // player 1 dies at 70
    expect(playersSignature(uiSceneAt(round, 69))).not.toBe(playersSignature(uiSceneAt(round, 71)));
  });
});
