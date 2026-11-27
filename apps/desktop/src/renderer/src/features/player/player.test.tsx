import { createMockMatchDetail, createMockRound, DEFAULT_HOTKEYS, type HotkeyAction } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getSettings, useSettingsStore } from '../../data';
import { releaseAllKeys } from '../../input/keymap';
import { useScreenStore } from '../../screens';
import { playback, playbackClock, usePlayback } from '../playback/store';
import { CONTROL_BAR_PX, ControlBar } from './ControlBar';
import { bindGameHotkeys, GAME_HOTKEYS } from './hotkeys';
import { buildMarkers, formatElapsed, nearestMarker } from './markers';
import { RoundMenu } from './RoundMenu';
import { nextRoundRef, switchRound } from './rounds';

const press = (code: string) => {
  window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
  window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
};

afterEach(() => {
  cleanup();
  act(() => {
    playback.load(null);
    playback.setSpeed(1);
    playback.setCameraMode('fpv');
    playback.resetZoom();
    if (!usePlayback.getState().hudVisible) playback.toggleHud();
    if (!usePlayback.getState().controlsVisible) playback.toggleControls();
  });
  releaseAllKeys();
});

describe('game hotkeys', () => {
  let off: () => void = () => undefined;
  beforeEach(() => {
    off = bindGameHotkeys();
    playback.load(createMockRound(1), { time: 60, cameraMode: 'fpv', followed: 0 });
  });
  afterEach(() => off());

  it('cover every HotkeyAction', () => {
    expect(Object.keys(GAME_HOTKEYS).sort()).toEqual((Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[]).sort());
  });

  it('drive the playback store', () => {
    const st = () => usePlayback.getState();
    press('Space');
    expect(st().playing).toBe(true);
    press('Space');
    expect(st().playing).toBe(false);
    press('KeyK');
    expect(st().speed).toBe(1.5);
    const t = playbackClock.getTime();
    press('KeyL');
    expect(playbackClock.getTime()).toBeCloseTo(t - 5, 3);
    press('ArrowRight');
    expect(playbackClock.getTime()).toBeCloseTo(t, 3);
    press('KeyE');
    expect(st().followed).toBe(1);
    press('KeyQ');
    expect(st().followed).toBe(0);
    press('Digit7');
    expect(st().followed).toBe(6);
    press('Digit0');
    expect(st().followed).toBe(9);
    press('KeyC');
    expect(st().cameraMode).toBe('overhead');
    press('KeyC');
    expect(st().cameraMode).toBe('fpv');
    press('KeyT');
    expect(st().cameraMode).toBe('follow3p');
    press('KeyF');
    expect(st().cameraMode).toBe('free');
    press('KeyE'); // free-cam "up" key: does not switch players
    expect(st().followed).toBe(9);
    press('KeyF');
    press('KeyV');
    expect(st().cameraMode).toBe('device');
    press('KeyH');
    expect(st().hudVisible).toBe(false);
    press('KeyR');
    expect(st().controlsVisible).toBe(false);
    press('KeyU');
    expect(st().roundMenuOpen).toBe(true);
    press('Escape');
    expect(st().roundMenuOpen).toBe(false);
    press('PageUp');
    expect(st().zoom).toBeCloseTo(1.25);
    press('PageDown');
    expect(st().zoom).toBeCloseTo(1);
    press('BracketRight');
    expect(st().floor).not.toBe('auto');
    press('Backslash');
    expect(st().floor).toBe('auto');
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Tab', cancelable: true }));
    expect(st().scoreboardOpen).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Tab', cancelable: true }));
    expect(st().scoreboardOpen).toBe(false);
  });
});

describe('timeline markers', () => {
  const round = createMockRound(1);
  it('lists kills, plant / defuse and the action phase, sorted, with tooltip text', () => {
    const m = buildMarkers(round);
    expect(m.filter((x) => x.kind === 'kill')).toHaveLength(6);
    expect(m.find((x) => x.kind === 'plant' && x.major)?.t).toBe(157);
    expect(m.find((x) => x.kind === 'defuse' && x.major)?.t).toBe(202);
    expect(m.find((x) => x.kind === 'phase')?.t).toBe(45);
    for (let i = 1; i < m.length; i++) expect(m[i].t).toBeGreaterThanOrEqual(m[i - 1].t);
    const k = m.find((x) => x.kind === 'kill' && x.t === 70);
    expect(k?.headshot).toBe(true);
    expect(k?.team).toBe(1); // killer is a defender
    expect(k?.detail).toContain('→');
    expect(nearestMarker(m, 70.5, 1)?.t).toBe(70);
    expect(nearestMarker(m, 75, 1)).toBeUndefined();
    expect(formatElapsed(125.9)).toBe('2:05');
    expect(buildMarkers(round)).toBe(m); // cached
  });
});

describe('<ControlBar/>', () => {
  it('renders the scrubber, players, camera modes and reacts to clicks', () => {
    const round = createMockRound(1);
    act(() => playback.load(round, { time: 75, followed: 0 }));
    render(<ControlBar />);
    const scrubber = screen.getByTestId('scrubber');
    expect(Number(scrubber.dataset.markers)).toBeGreaterThanOrEqual(10);
    expect(screen.getAllByTestId(/^follow-\d$/)).toHaveLength(10);
    expect(screen.getByTestId('follow-1').dataset.dead).toBe('true'); // killed at 70
    expect(screen.getByTestId('follow-0').dataset.followed).toBe('true');
    expect(screen.getByTestId('round-phase').textContent).toMatch(/action/i);
    expect(screen.getByTestId('round-clock').textContent).toMatch(/^\d+:\d\d$/);
    fireEvent.click(screen.getByTestId('follow-3'));
    expect(usePlayback.getState().followed).toBe(3);
    fireEvent.click(screen.getByTestId('mode-overhead'));
    expect(usePlayback.getState().cameraMode).toBe('overhead');
    fireEvent.click(screen.getByTestId('speed'));
    expect(usePlayback.getState().speed).toBe(1.5);
    fireEvent.click(screen.getByTestId('play-toggle'));
    expect(usePlayback.getState().playing).toBe(true);
    fireEvent.click(screen.getByTestId('play-toggle'));
    fireEvent.click(screen.getByTestId('rewind'));
    expect(playbackClock.getTime()).toBeLessThan(71);
    fireEvent.click(screen.getByTestId('round-menu-button'));
    expect(usePlayback.getState().roundMenuOpen).toBe(true);
  });

  it('is hidden by the controls toggle', () => {
    act(() => {
      playback.load(createMockRound(1));
      playback.toggleControls();
    });
    render(<ControlBar />);
    expect(screen.queryByTestId('controlbar')).toBeNull();
  });

  it('honours settings.hud.elements.controlBar and fits the HUD reservation', async () => {
    expect(CONTROL_BAR_PX).toBeLessThanOrEqual(104);
    await act(async () => {
      getSettings(); // start the settings load so it cannot overwrite the patch below
      await new Promise((r) => setTimeout(r, 0));
    });
    const base = useSettingsStore.getState().settings;
    act(() => playback.load(createMockRound(1)));
    try {
      act(() =>
        useSettingsStore.setState({
          settings: { ...base, hud: { elements: { ...base.hud.elements, controlBar: false } } },
        }),
      );
      render(<ControlBar />);
      expect(screen.queryByTestId('controlbar')).toBeNull();
      act(() => useSettingsStore.setState({ settings: base }));
      expect(screen.getByTestId('controlbar').style.height).toBe(`${CONTROL_BAR_PX}px`);
    } finally {
      useSettingsStore.setState({ settings: base });
    }
  });
});

describe('<RoundMenu/>', () => {
  it('lists the match rounds and switches with navigate(), replacing the player history entry', () => {
    const round = createMockRound(1);
    const match = createMockMatchDetail(round.matchId);
    expect(match).toBeDefined();
    useScreenStore.setState({
      screen: 'player',
      params: { round: { mock: 1 } },
      history: [{ screen: 'library', params: {} }],
    });
    act(() => {
      playback.load(round);
      playback.setRoundMenu(true);
    });
    render(<RoundMenu round={round} match={match} />);
    const rows = screen.getAllByTestId('round-option');
    expect(rows).toHaveLength(match?.rounds.length ?? -1);
    expect(rows.find((r) => r.dataset.current === 'true')?.dataset.roundIndex).toBe(String(round.roundIndex));
    fireEvent.click(rows[1]);
    const s = useScreenStore.getState();
    expect(s.screen).toBe('player');
    expect(s.params.round).toEqual({ matchId: round.matchId, roundIndex: 1 });
    expect(s.history).toEqual([{ screen: 'library', params: {} }]);
    expect(usePlayback.getState().roundMenuOpen).toBe(false);
    expect(nextRoundRef(match, round)).toEqual({ matchId: round.matchId, roundIndex: round.roundIndex + 1 });
    expect(nextRoundRef(match, { ...round, roundIndex: 6 })).toBeUndefined();
  });

  it('switchRound keeps a full (20-entry) history intact', () => {
    const history = Array.from({ length: 20 }, (_, i) => ({
      screen: 'library' as const,
      params: { matchId: `m${i}` },
    }));
    useScreenStore.setState({ screen: 'player', params: { round: { mock: 1 } }, history });
    switchRound({ matchId: 'x', roundIndex: 2 });
    switchRound({ matchId: 'x', roundIndex: 3 });
    const s = useScreenStore.getState();
    expect(s.params.round).toEqual({ matchId: 'x', roundIndex: 3 });
    expect(s.history).toEqual(history);
  });
});
