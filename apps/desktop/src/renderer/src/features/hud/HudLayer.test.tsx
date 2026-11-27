import { createMockRound, defaultSettings, type HudElementKey } from '@r6/shared';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useSettingsStore } from '../../data';
import { installTestApi } from '../../test/r6test';
import { playback, usePlayback } from '../playback/store';
import { HudLayer } from './HudLayer';

const round = createMockRound(1);

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function renderAt(t: number, opts: { followed?: number; mode?: 'fpv' | 'overhead' | 'free' } = {}) {
  act(() => {
    playback.load(round, { time: t, followed: opts.followed ?? 0, cameraMode: opts.mode ?? 'fpv' });
  });
  const r = render(<HudLayer />);
  await flush();
  return r;
}

function seek(t: number) {
  act(() => playback.seek(t));
}

function setElements(patch: Partial<Record<HudElementKey, boolean>>) {
  const s = defaultSettings();
  act(() =>
    useSettingsStore.setState({
      settings: { ...s, hud: { elements: { ...s.hud.elements, ...patch } } },
      loaded: true,
    }),
  );
}

beforeEach(() => {
  installTestApi();
  useSettingsStore.setState({ settings: defaultSettings(), loaded: true });
  usePlayback.setState({ hudVisible: true, controlsVisible: true });
});

afterEach(() => {
  cleanup();
  act(() => playback.load(null));
});

describe('<HudLayer/> on the mock round', () => {
  it('renders the top bar, clock and caster cards during the action phase (t=50)', async () => {
    await renderAt(50);
    const hud = screen.getByTestId('hud');
    expect(hud.dataset.ready).toBe('true');
    expect(window.__r6test?.isReady('hud')).toBe(true);
    expect(screen.getByTestId('hud-clock').dataset.mode).toBe('action');
    expect(screen.getByTestId('hud-clock-text').textContent).toBe('2:55');
    expect(screen.getByTestId('hud-score-0').textContent).toBe('2');
    expect(screen.getByTestId('hud-score-1').textContent).toBe('1');
    expect(screen.getByTestId('hud-round').textContent).toBe('Round 5');
    expect(screen.getByTestId('hud-side-0').dataset.side).toBe('attack');
    expect(screen.getByTestId('hud-side-1').dataset.side).toBe('defense');
    expect(within(screen.getByTestId('hud-team-0')).getAllByTestId('hud-slot')).toHaveLength(5);
    expect(within(screen.getByTestId('hud-team-1')).getAllByTestId('hud-slot')).toHaveLength(5);
    expect(screen.getAllByTestId('caster-card')).toHaveLength(10);
    expect(screen.getByTestId('hud-minimap-slot')).toBeTruthy();
    expect(screen.queryAllByTestId('killfeed-row')).toHaveLength(0);
  });

  it('shows the first-person HUD: ammo, weapon, health, indicators, crosshair', async () => {
    await renderAt(50);
    expect(screen.getByTestId('hud-ammo').textContent).toMatch(/^30\s*\/\s*150$/);
    expect(screen.getByTestId('hud-weapon-name').textContent).toBe('556XI');
    expect(screen.getByTestId('hud-hp').textContent).toBe('100');
    expect(screen.getByTestId('hud-health').dataset.state).toBe('alive');
    expect(screen.getByTestId('hud-indicators')).toBeTruthy();
    expect(screen.getByTestId('hud-crosshair')).toBeTruthy();
    expect(screen.queryByTestId('hud-viewing')).toBeNull();
  });

  it('before / after the headshot kill at 70', async () => {
    await renderAt(69.5);
    expect(screen.queryAllByTestId('killfeed-row')).toHaveLength(0);
    const victimSlot = () =>
      within(screen.getByTestId('hud-team-0'))
        .getAllByTestId('hud-slot')
        .find((s) => s.dataset.player === '1');
    expect(victimSlot()?.dataset.state).toBe('alive');
    seek(72);
    const rows = screen.getAllByTestId('killfeed-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].dataset.headshot).toBe('true');
    expect(rows[0].dataset.killer).toBe('5');
    expect(rows[0].dataset.victim).toBe('1');
    expect(rows[0].textContent).toContain('MockFoxtrot');
    expect(rows[0].textContent).toContain('MPX');
    expect(rows[0].textContent).toContain('MockBravo');
    expect(victimSlot()?.dataset.state).toBe('dead');
    const card = screen.getAllByTestId('caster-card').find((c) => c.dataset.player === '1');
    expect(card?.dataset.state).toBe('dead');
    // fades out and leaves
    seek(80);
    expect(screen.queryAllByTestId('killfeed-row')).toHaveLength(0);
  });

  it('switches the clock to the defuser countdown after the plant (t=158)', async () => {
    await renderAt(158);
    const clock = screen.getByTestId('hud-clock');
    expect(clock.dataset.mode).toBe('defuser');
    expect(screen.getByTestId('hud-clock-text').textContent).toBe('0:44');
    expect(clock.querySelector('[data-glyph="defuserPlanted"]')).toBeTruthy();
    expect(screen.getByTestId('hud-phase').textContent).toMatch(/defuser planted/i);
    seek(160);
    expect(screen.getByTestId('hud-clock-text').textContent).toBe('0:42');
  });

  it('shows defusing, then the defuse and round winner (t=200 → 202 → 204)', async () => {
    await renderAt(200, { followed: 7 });
    expect(screen.getByTestId('hud-clock').dataset.mode).toBe('defusing');
    const defuser = screen.getAllByTestId('caster-card').find((c) => c.dataset.player === '7');
    expect(defuser?.dataset.followed).toBe('true');
    expect(defuser?.querySelector('[data-glyph="defuser"]')).toBeTruthy();
    seek(202.5);
    expect(screen.getByTestId('hud-clock').dataset.mode).toBe('defused');
    seek(204);
    expect(screen.getByTestId('hud-winner').textContent).toMatch(/team b wins/i);
    expect(screen.getByTestId('hud-winner').textContent).toMatch(/defuser disabled/i);
    expect(screen.getByTestId('hud-score-1').textContent).toBe('2');
  });

  it('shows DBNO state in the top bar, caster card and first-person HUD (t=96)', async () => {
    await renderAt(96, { followed: 2 });
    const slot = within(screen.getByTestId('hud-team-0'))
      .getAllByTestId('hud-slot')
      .find((s) => s.dataset.player === '2');
    expect(slot?.dataset.state).toBe('dbno');
    expect(screen.getByTestId('hud-health').dataset.state).toBe('dbno');
    expect(screen.getByTestId('hud-health').textContent).toMatch(/down/i);
    expect(screen.getByTestId('hud-dbno-vignette')).toBeTruthy();
  });

  it('shows the viewing banner while the followed player watches a drone (t=20)', async () => {
    await renderAt(20);
    expect(screen.getByTestId('hud-viewing').textContent).toMatch(/viewing drone/i);
    expect(screen.queryByTestId('hud-crosshair')).toBeNull();
  });

  it('shows "eliminated by" for a dead followed player', async () => {
    await renderAt(75, { followed: 1 });
    expect(screen.getByTestId('hud-health').dataset.state).toBe('dead');
    expect(screen.getByTestId('hud-killedby').textContent).toContain('MockFoxtrot');
    expect(screen.queryByTestId('hud-crosshair')).toBeNull();
    expect(screen.queryByTestId('hud-weapon')).toBeNull();
  });

  it('hides first-person elements outside pawn views', async () => {
    await renderAt(50, { mode: 'overhead' });
    expect(screen.queryByTestId('hud-player')).toBeNull();
    expect(screen.queryByTestId('hud-crosshair')).toBeNull();
    expect(screen.queryByTestId('hud-minimap-slot')).toBeNull();
    expect(screen.getByTestId('hud-topbar')).toBeTruthy();
    expect(screen.getAllByTestId('caster-card')).toHaveLength(10);
  });

  it('H toggles the whole HUD', async () => {
    await renderAt(72);
    expect(screen.getByTestId('hud-topbar')).toBeTruthy();
    act(() => playback.toggleHud());
    expect(screen.queryByTestId('hud-topbar')).toBeNull();
    expect(screen.queryByTestId('hud-killfeed')).toBeNull();
    expect(screen.getByTestId('hud').dataset.visible).toBe('false');
    act(() => playback.toggleHud());
    expect(screen.getByTestId('hud-topbar')).toBeTruthy();
  });

  it('respects per-element toggles', async () => {
    await renderAt(72);
    setElements({ killFeed: false, casterCards: false, crosshair: false, minimap: false });
    expect(screen.queryByTestId('hud-killfeed')).toBeNull();
    expect(screen.queryByTestId('hud-castercards')).toBeNull();
    expect(screen.queryByTestId('hud-crosshair')).toBeNull();
    expect(screen.queryByTestId('hud-minimap-slot')).toBeNull();
    expect(screen.getByTestId('hud-topbar')).toBeTruthy();
    expect(screen.getByTestId('hud-player')).toBeTruthy();
    setElements({ topBar: false, fpvHud: false });
    expect(screen.queryByTestId('hud-topbar')).toBeNull();
    expect(screen.queryByTestId('hud-player')).toBeNull();
  });

  it('clicking a caster card follows that player', async () => {
    await renderAt(50);
    const card = screen.getAllByTestId('caster-card').find((c) => c.dataset.player === '6');
    act(() => card?.click());
    expect(usePlayback.getState().followed).toBe(6);
    expect(screen.getAllByTestId('caster-card').find((c) => c.dataset.player === '6')?.dataset.followed).toBe(
      'true',
    );
  });

  it('keeps unchanged elements stable across sub-second ticks', async () => {
    await renderAt(100.1);
    const topBar = screen.getByTestId('hud-topbar');
    const cards = screen.getByTestId('hud-castercards');
    const firstSlot = screen.getAllByTestId('hud-slot')[0];
    seek(100.2);
    seek(100.3);
    // same DOM nodes (memoised children are not remounted) and same clock text
    expect(screen.getByTestId('hud-topbar')).toBe(topBar);
    expect(screen.getByTestId('hud-castercards')).toBe(cards);
    expect(screen.getAllByTestId('hud-slot')[0]).toBe(firstSlot);
    expect(screen.getByTestId('hud-clock-text').textContent).toBe('2:05');
  });
});
