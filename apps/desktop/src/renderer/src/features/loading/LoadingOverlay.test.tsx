import { createMockMatchDetail, createMockRound, defaultSettings } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../data';
import { applyRoundProgress, mapLoadProgress, resetLoadSignals, trackMapScene } from '../../data/loading';
import { loadInfo } from './info';
import { FADE_MS, formatElapsed, LoadingOverlay } from './LoadingOverlay';
import { beginLoading, endLoading, feedLoading, resetLoadingEnv, setLoadingEnv, useLoading } from './session';

const KEY = 'm1#1';
const REF = { matchId: 'm1', roundIndex: 1 };

function settings(reducedMotion: boolean) {
  const s = defaultSettings();
  useSettingsStore.setState({ settings: { ...s, ui: { ...s.ui, reducedMotion } }, loaded: true });
}

beforeEach(() => {
  resetLoadSignals();
  setLoadingEnv({ engine: () => false, featureReady: () => false });
  settings(true);
});
afterEach(() => {
  cleanup();
  act(() => endLoading());
  resetLoadingEnv();
  vi.useRealTimers();
});

describe('loadInfo', () => {
  it('uses the match before the round arrives, then the round header', () => {
    const match = createMockMatchDetail(createMockRound(1).matchId);
    expect(match).toBeTruthy();
    if (!match) return;
    const ref = { matchId: match.matchId, roundIndex: match.rounds[1].roundIndex };
    const early = loadInfo(ref, undefined, match);
    expect(early.mapName).toBe(match.mapName);
    expect(early.roundNumber).toBe(match.rounds[1].roundNumber + 1);
    expect(early.roundCount).toBe(match.rounds.length);
    expect(early.scores).toEqual(match.rounds[0].scoresAfter);
    expect(early.worldId).toBe(match.worldId);
    const round = createMockRound({ matchId: match.matchId, roundIndex: 1 });
    const late = loadInfo(ref, round, match);
    expect(late.scores).toEqual(round.header.startingScores);
    expect(late.roundNumber).toBe(round.header.roundNumber + 1);
    expect(late.teamNames).toHaveLength(2);
  });

  it('knows nothing for a bare file ref', () => {
    const info = loadInfo({ file: 'x.rec' }, undefined, undefined);
    expect(info.mapName).toBeUndefined();
    expect(info.roundNumber).toBeUndefined();
    expect(info.scores).toBeUndefined();
  });
});

describe('formatElapsed', () => {
  it('formats seconds and minutes', () => {
    expect(formatElapsed(400)).toBe('0.4 s');
    expect(formatElapsed(12_340)).toBe('12.3 s');
    expect(formatElapsed(62_000)).toBe('1:02');
    expect(formatElapsed(undefined)).toBe('');
  });
});

describe('<LoadingOverlay/>', () => {
  it('is up from the first frame, before the session exists', () => {
    render(<LoadingOverlay roundKey={KEY} roundRef={REF} onBack={() => undefined} />);
    expect(screen.getByTestId('loading-overlay').dataset.state).toBe('loading');
    expect(screen.getByTestId('loading-phase').textContent).toMatch(/Opening replay/);
  });

  it('shows stages, the phase and the overall percentage', () => {
    act(() => {
      beginLoading(KEY);
      applyRoundProgress({ ref: REF, phase: 'decode', step: 'devices', progress: 0.6, source: 'parse' });
    });
    render(<LoadingOverlay roundKey={KEY} roundRef={REF} onBack={() => undefined} />);
    expect(screen.getByTestId('loading-stage-round').dataset.state).toBe('running');
    expect(screen.getByTestId('loading-stage-round').textContent).toContain('60%');
    expect(screen.getByTestId('loading-stage-round').textContent).toContain('Decoding gadgets');
    expect(screen.getByTestId('loading-phase').textContent).toBe('Decoding gadgets…');
    const pct = Number(screen.getByTestId('loading-overlay').dataset.progress);
    expect(pct).toBeGreaterThan(0);
    expect(screen.getByTestId('loading-percent').textContent).toBe(`${pct}%`);
    expect(screen.getByTestId('loading-progress').getAttribute('aria-valuenow')).toBe(String(pct));
  });

  it('shows the map, round and teams from the match', () => {
    const round = createMockRound(1);
    const match = createMockMatchDetail(round.matchId);
    const ref = { matchId: round.matchId, roundIndex: 0 };
    render(
      <LoadingOverlay
        roundKey={`${round.matchId}#0`}
        roundRef={ref}
        match={match}
        onBack={() => undefined}
      />,
    );
    expect(screen.getByTestId('loading-map').textContent).toBe(match?.mapName);
    expect(screen.getByTestId('loading-round').textContent).toMatch(/^Round \d+ of \d+$/);
    expect(screen.getByTestId('loading-teams')).toBeTruthy();
    expect(screen.getByTestId('loading-score').textContent).toBe('0:0');
  });

  it('a fatal error offers back and retry', () => {
    const onBack = vi.fn();
    const onRetry = vi.fn();
    act(() => {
      beginLoading(KEY);
      feedLoading(KEY, { loaded: false, error: 'Replay could not be read' });
    });
    render(<LoadingOverlay roundKey={KEY} roundRef={REF} onBack={onBack} onRetry={onRetry} />);
    expect(screen.getByTestId('loading-overlay').dataset.state).toBe('fatal');
    expect(screen.getByTestId('loading-failure').textContent).toContain('Replay could not be read');
    fireEvent.click(screen.getByTestId('loading-fail-back'));
    fireEvent.click(screen.getByTestId('loading-retry'));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('loading-back'));
    expect(onBack).toHaveBeenCalledTimes(2);
  });

  it('a map that failed to build says which build the replay needs and copies diagnostics (unit 108)', async () => {
    const round = createMockRound(1);
    round.build = {
      version: 'Y11S3_Alpha04',
      season: 'Y11S3',
      code: 10030685,
      available: false,
      missing: 'map',
    };
    // the map scene job failed; the ghost map is in the scene (a degraded load)
    setLoadingEnv({
      engine: () => true,
      engineRound: () => round,
      featureReady: () => true,
      frames: () => ({ lastFrameAt: performance.now(), lastLongAt: Number.NEGATIVE_INFINITY }),
      settleMs: 0,
      // the operators' report (unit 92) and the equipment prefetch (unit 93) are not tracked here
      charactersLoad: undefined,
      equipment: undefined,
    });
    const w = round.header.worldId;
    act(() => {
      beginLoading(KEY);
      feedLoading(KEY, { loaded: true, round, worldId: w, heroes: [] });
      mapLoadProgress.begin(w);
      trackMapScene(w, 'ensuring');
      trackMapScene(w, 'error', 'Clubhouse is not in the game files of Y11S4');
      mapLoadProgress.end(true);
    });
    render(<LoadingOverlay roundKey={KEY} roundRef={REF} round={round} onBack={() => undefined} />);
    expect(screen.getByTestId('loading-overlay').dataset.state).toBe('degraded');
    expect(screen.getByTestId('loading-failure').textContent).not.toMatch(/0x|kind/i);
    expect(screen.getByTestId('loading-failure-hint').textContent).toBe(
      'This replay is Y11S3 (build 10030685). Download its map files in Settings › Game files.',
    );
    expect(screen.getByTestId('loading-continue').textContent).toMatch(/Watch without map \(\d+\)/);
    const own = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn(async (_: string) => undefined);
    try {
      // no page clipboard and main did not copy (the browser bridge): it says so
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      await act(async () => {
        fireEvent.click(screen.getByTestId('loading-copy-diagnostics'));
      });
      expect(screen.getByTestId('loading-copy-diagnostics').textContent).toBe('Copy failed');
      // with the page's clipboard, the report lands there
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      await act(async () => {
        fireEvent.click(screen.getByTestId('loading-copy-diagnostics'));
      });
    } finally {
      if (own) Object.defineProperty(navigator, 'clipboard', own);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^R6 Replay Viewer diagnostics/));
    expect(screen.getByTestId('loading-copy-diagnostics').textContent).toBe('Diagnostics copied');
    // copying holds the screen: no countdown any more
    expect(useLoading.getState().continueAt).toBe(Number.POSITIVE_INFINITY);
    expect(screen.getByTestId('loading-continue').textContent).toBe('Watch without map');
  });

  it('a file that failed shows its name, not "Loading"', () => {
    const key = 'file:C:\\replays\\Match-X\\Match-X-R03.rec';
    act(() => {
      beginLoading(key);
      feedLoading(key, { loaded: false, error: 'Replay not found' });
    });
    render(
      <LoadingOverlay
        roundKey={key}
        roundRef={{ file: 'C:\\replays\\Match-X\\Match-X-R03.rec' }}
        onBack={() => undefined}
      />,
    );
    expect(screen.getByTestId('loading-round').textContent).toBe('Match-X-R03.rec');
    expect(screen.getByTestId('loading-map').textContent).toBe('Not loaded');
  });

  it('goes away when ready: instantly with reduced motion, after a fade otherwise', () => {
    const round = createMockRound(1);
    act(() => beginLoading(KEY));
    const { rerender } = render(<LoadingOverlay roundKey={KEY} roundRef={REF} onBack={() => undefined} />);
    act(() => feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] }));
    expect(useLoading.getState().ready).toBe(true);
    rerender(<LoadingOverlay roundKey={KEY} roundRef={REF} round={round} onBack={() => undefined} />);
    expect(screen.queryByTestId('loading-overlay')).toBeNull();

    // a new round with motion: the overlay fades (no pointer events), then unmounts
    settings(false);
    vi.useFakeTimers();
    act(() => beginLoading('m1#2'));
    rerender(<LoadingOverlay roundKey="m1#2" roundRef={REF} onBack={() => undefined} />);
    expect(screen.getByTestId('loading-overlay').dataset.state).toBe('loading');
    act(() => feedLoading('m1#2', { loaded: true, round, worldId: round.header.worldId, heroes: [] }));
    const el = screen.getByTestId('loading-overlay');
    expect(el.dataset.state).toBe('ready');
    expect(el.className).toContain('pointer-events-none');
    act(() => vi.advanceTimersByTime(FADE_MS + 10));
    expect(screen.queryByTestId('loading-overlay')).toBeNull();
  });
});
