import {
  createMockLibrary,
  createMockMatchDetail,
  defaultSettings,
  type MatchDetail,
  type MatchSummary,
} from '@r6/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidate, setPlayerNamesHidden } from '../../data';
import { useScreenStore } from '../../screens';
import { installTestApi } from '../../test/r6test';
import { LibraryScreen } from './LibraryScreen';
import { resetLibraryLive, useLibraryUi } from './store';

// ── controllable bridge (replaces window.r6 / the built-in mock bridge) ──
const bridge = vi.hoisted(() => {
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  return {
    listeners,
    handlers: {} as Record<string, (...a: unknown[]) => unknown>,
    calls: [] as { channel: string; args: unknown[] }[],
    emit(event: string, payload: unknown) {
      for (const cb of listeners.get(event) ?? []) cb(payload);
    },
  };
});

vi.mock('../../bridge', () => ({
  invoke: async (channel: string, ...args: unknown[]) => {
    bridge.calls.push({ channel, args });
    const h = bridge.handlers[channel];
    if (!h) throw new Error(`test bridge: ${channel} not mocked`);
    return h(...args);
  },
  on: (event: string, cb: (p: unknown) => void) => {
    let s = bridge.listeners.get(event);
    if (!s) {
      s = new Set();
      bridge.listeners.set(event, s);
    }
    s.add(cb);
    return () => s?.delete(cb);
  },
  isMockBridge: () => true,
}));

function defaultHandlers(): Record<string, (...a: unknown[]) => unknown> {
  return {
    'library:list': () => createMockLibrary(),
    'library:getMatch': (id) => createMockMatchDetail(id as string) ?? null,
    'library:rescan': () => undefined,
    'library:archiveMatch': () => undefined,
    'assets:getManifest': () => null,
    'settings:get': () => defaultSettings(),
  };
}

const LIB = createMockLibrary(); // newest first: villa, clubhouse, mock house
const VILLA = LIB[0];
const CLUBHOUSE = LIB[1];

const rows = () => screen.queryAllByTestId('match-row');
const detail = () => screen.getByTestId('match-detail');
const calls = (channel: string) => bridge.calls.filter((c) => c.channel === channel);

async function renderLoaded(props: { matchId?: string } = {}) {
  const r = render(<LibraryScreen {...props} />);
  await waitFor(() => expect(rows().length).toBeGreaterThan(0));
  await waitFor(() => expect(screen.getByTestId('match-detail')).toBeTruthy());
  return r;
}

beforeEach(() => {
  installTestApi();
  bridge.handlers = defaultHandlers();
  bridge.calls.length = 0;
});

afterEach(() => {
  cleanup();
  resetLibraryLive();
  invalidate('');
  bridge.listeners.clear();
  useScreenStore.setState({ screen: 'library', params: {}, history: [] });
});

describe('LibraryScreen', () => {
  it('lists matches newest first in day groups and marks ready', async () => {
    await renderLoaded();
    const root = screen.getByTestId('library');
    expect(root.dataset.ready).toBe('true');
    expect(window.__r6test?.isReady('library')).toBe(true);
    expect(rows().map((r) => r.dataset.matchId)).toEqual(LIB.map((m) => m.matchId));
    expect(screen.getAllByTestId('date-header')).toHaveLength(3);
    expect(screen.getByTestId('library-count').textContent).toMatch(/3 of 3 matches/i);

    const first = rows()[0];
    expect(within(first).getByText('Villa')).toBeTruthy();
    expect(within(first).getByTestId('match-result').textContent).toBe('Victory');
    expect(within(first).getByTestId('match-score').textContent?.replace(/\s/g, '')).toBe('4–1');
    expect(within(first).getByText('Ranked · Bomb')).toBeTruthy();
    expect(within(first).getByTestId('map-art').dataset.art).toBe('glyph');
    expect(within(first).getByTestId('badge-mock')).toBeTruthy();
    // operator played by the recording player
    const op = VILLA.players[0].operator.key;
    expect(first.querySelector(`[data-operator="${op}"]`)).toBeTruthy();
    expect(rows()[1].dataset.result).toBe('loss');
  });

  it('auto-selects the first match and shows its detail, rounds and scoreboard', async () => {
    await renderLoaded();
    expect(rows()[0].dataset.selected).toBe('true');
    const d = detail();
    expect(d.dataset.matchId).toBe(VILLA.matchId);
    expect(within(d).getByTestId('detail-map').textContent).toBe('Villa');
    expect(within(d).getByTestId('detail-result').textContent).toBe('Victory');
    expect(within(d).getAllByTestId('round-button')).toHaveLength(VILLA.rounds.length);
    expect(within(d).getAllByTestId('round-side')[0].textContent).toBe('ATK');
    expect(within(d).getByTestId('match-scoreboard').querySelectorAll('tbody tr')).toHaveLength(10);
  });

  it('filters by map and result, and clears filters', async () => {
    await renderLoaded();
    fireEvent.change(screen.getByTestId('filter-map'), { target: { value: 'clubhouse' } });
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0].dataset.matchId).toBe(CLUBHOUSE.matchId);
    await waitFor(() => expect(detail().dataset.matchId).toBe(CLUBHOUSE.matchId));
    expect(within(detail()).getByTestId('detail-result').textContent).toBe('Defeat');
    // faceted counts: with Clubhouse picked there is no victory to show
    const win = screen.getByTestId('filter-result-win') as HTMLButtonElement;
    expect(win.disabled).toBe(true);
    expect(win.textContent).toBe('Victory0');
    expect(screen.getByTestId('filter-result-loss').textContent).toBe('Defeat1');
    expect(screen.getByTestId('filter-result-all').textContent).toBe('All1');

    fireEvent.change(screen.getByTestId('filter-map'), { target: { value: '' } });
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByTestId('filter-result-loss'));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getByTestId('filter-result-loss').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('filter-result-draw') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('clear-filters'));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it('keeps a remembered filter for a map that left the library visible and clearable', async () => {
    useLibraryUi.setState({ filters: { map: 'kafe', mode: '', result: 'all' } });
    render(<LibraryScreen />);
    await waitFor(() => expect(screen.getByTestId('library-filtered-empty')).toBeTruthy());
    const select = screen.getByTestId('filter-map') as HTMLSelectElement;
    expect(select.value).toBe('kafe');
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(rows()).toHaveLength(3));
    useLibraryUi.setState({ filters: { map: 'kafe', mode: '', result: 'all' } });
    await waitFor(() => expect(screen.getByTestId('library-filtered-empty')).toBeTruthy());
    fireEvent.click(within(screen.getByTestId('library-filtered-empty')).getByRole('button'));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it('sorts and drops day headers for non-date sorts', async () => {
    await renderLoaded();
    fireEvent.change(screen.getByTestId('sort'), { target: { value: 'oldest' } });
    await waitFor(() => expect(rows()[0].dataset.matchId).toBe(LIB[2].matchId));
    fireEvent.change(screen.getByTestId('sort'), { target: { value: 'map' } });
    await waitFor(() => expect(rows()[0].dataset.matchId).toBe(CLUBHOUSE.matchId));
    expect(screen.queryAllByTestId('date-header')).toHaveLength(0);
  });

  it('opens a round in the player', async () => {
    await renderLoaded();
    fireEvent.click(rows()[1]);
    await waitFor(() => expect(detail().dataset.matchId).toBe(CLUBHOUSE.matchId));
    fireEvent.click(within(detail()).getAllByTestId('round-button')[1]);
    const s = useScreenStore.getState();
    expect(s.screen).toBe('player');
    expect(s.params.round).toEqual({ matchId: CLUBHOUSE.matchId, roundIndex: 1 });

    // "Watch replay" opens the first round
    useScreenStore.setState({ screen: 'library', params: {}, history: [] });
    fireEvent.click(within(detail()).getByTestId('watch-button'));
    expect(useScreenStore.getState().params.round).toEqual({ matchId: CLUBHOUSE.matchId, roundIndex: 0 });
  });

  it('remembers the selection when remounted (back from the player)', async () => {
    const r = await renderLoaded();
    fireEvent.click(rows()[2]);
    await waitFor(() => expect(detail().dataset.matchId).toBe(LIB[2].matchId));
    r.unmount();
    expect(window.__r6test?.isReady('library')).toBe(false);
    await renderLoaded();
    await waitFor(() => expect(detail().dataset.matchId).toBe(LIB[2].matchId));
    expect(rows()[2].dataset.selected).toBe('true');
  });

  it('honours the matchId prop once, then keeps the user selection across remounts', async () => {
    useLibraryUi.setState({ filters: { map: 'villa', mode: '', result: 'all' } });
    const r = await renderLoaded({ matchId: CLUBHOUSE.matchId });
    // applied on the first render (no fetch of another match), filters cleared so it is visible
    expect(detail().dataset.matchId).toBe(CLUBHOUSE.matchId);
    expect(calls('library:getMatch').map((c) => c.args[0])).toEqual([CLUBHOUSE.matchId]);
    expect(rows()).toHaveLength(3);
    fireEvent.click(rows()[0]);
    await waitFor(() => expect(detail().dataset.matchId).toBe(VILLA.matchId));
    r.unmount();
    await renderLoaded({ matchId: CLUBHOUSE.matchId }); // goBack restores the same params
    expect(detail().dataset.matchId).toBe(VILLA.matchId);
  });

  it('does not move the auto-selected match when re-sorting', async () => {
    await renderLoaded();
    expect(detail().dataset.matchId).toBe(VILLA.matchId);
    fireEvent.change(screen.getByTestId('sort'), { target: { value: 'map' } });
    await waitFor(() => expect(rows()[0].dataset.matchId).toBe(CLUBHOUSE.matchId));
    expect(rows().find((r) => r.dataset.selected)?.dataset.matchId).toBe(VILLA.matchId);
    expect(detail().dataset.matchId).toBe(VILLA.matchId);
  });

  it('keeps the previous detail dimmed and inert while the next one loads', async () => {
    await renderLoaded();
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => (release = r));
    bridge.handlers['library:getMatch'] = async (id) => {
      await slow;
      return createMockMatchDetail(id as string) ?? null;
    };
    fireEvent.click(rows()[1]);
    const d = detail();
    expect(d.dataset.matchId).toBe(VILLA.matchId);
    expect(d.dataset.stale).toBe('true');
    expect(d.dataset.ready).toBeUndefined();
    expect(screen.queryByTestId('detail-none')).toBeNull();
    await act(async () => release());
    await waitFor(() => expect(detail().dataset.matchId).toBe(CLUBHOUSE.matchId));
    expect(detail().dataset.ready).toBe('true');
    expect(detail().dataset.stale).toBeUndefined();
  });

  it('supports keyboard navigation between the list and the round strip', async () => {
    const user = userEvent.setup();
    await renderLoaded();
    rows()[0].focus();
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(rows()[1].dataset.selected).toBe('true'));
    await waitFor(() => expect(document.activeElement).toBe(rows()[1]));
    await user.keyboard('{End}');
    await waitFor(() => expect(rows()[2].dataset.selected).toBe('true'));
    await user.keyboard('{Home}');
    await waitFor(() => expect(rows()[0].dataset.selected).toBe('true'));
    await waitFor(() => expect(detail().dataset.matchId).toBe(VILLA.matchId));
    expect(rows()[0].tabIndex).toBe(0);
    expect(rows()[1].tabIndex).toBe(-1);

    await user.keyboard('{Enter}');
    const tiles = within(detail()).getAllByTestId('round-button');
    expect(document.activeElement).toBe(tiles[0]);
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(tiles[1]);
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(document.activeElement).toBe(rows()[0]);
    expect(useScreenStore.getState().screen).toBe('library');
  });

  it('archives a match and reports failures', async () => {
    await renderLoaded();
    const btn = within(detail()).getByTestId('archive-button') as HTMLButtonElement;
    expect(btn.textContent).toBe('Archive');
    fireEvent.click(btn);
    await waitFor(() => expect(btn.textContent).toBe('Archived'));
    expect(btn.disabled).toBe(true);
    expect(calls('library:archiveMatch')[0].args).toEqual([VILLA.matchId]);
    expect(within(rows()[0]).getByTestId('badge-archived')).toBeTruthy();

    // A failing request keeps its status while the user looks at another match.
    let fail: (e: Error) => void = () => undefined;
    bridge.handlers['library:archiveMatch'] = () => new Promise((_, rej) => (fail = rej));
    fireEvent.click(rows()[1]);
    await waitFor(() => expect(detail().dataset.matchId).toBe(CLUBHOUSE.matchId));
    fireEvent.click(within(detail()).getByTestId('archive-button'));
    await waitFor(() => expect(within(detail()).getByTestId('archive-button').textContent).toBe('Archiving'));
    fireEvent.click(rows()[2]);
    await waitFor(() => expect(detail().dataset.matchId).toBe(LIB[2].matchId));
    await act(async () => fail(new Error('disk full')));
    fireEvent.click(rows()[1]);
    await waitFor(() => expect(detail().dataset.matchId).toBe(CLUBHOUSE.matchId));
    expect(screen.getByTestId('archive-error').textContent).toMatch(/disk full/);
    const retry = within(detail()).getByTestId('archive-button') as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    expect(calls('library:archiveMatch')).toHaveLength(2);
  });

  it('refreshes the list row and the detail on library:matchUpdated', async () => {
    await renderLoaded();
    expect(bridge.listeners.get('library:matchUpdated')?.size).toBe(1);
    const base = createMockMatchDetail(VILLA.matchId) as MatchDetail;
    const stats = base.stats!;
    const updated: MatchDetail = {
      ...base,
      result: 'unknown',
      finalScore: [3, 3],
      stats: { ...stats, players: stats.players.slice(0, 2) },
    };
    act(() => bridge.emit('library:matchUpdated', updated));
    await waitFor(() => expect(within(detail()).getByTestId('detail-result').textContent).toBe('No result'));
    expect(within(detail()).getByTestId('match-scoreboard').querySelectorAll('tbody tr')).toHaveLength(2);
    expect(rows()[0].dataset.result).toBe('unknown');
    // detail and row survive a remount (the hook cache was invalidated, the overlay persists)
    cleanup();
    await renderLoaded();
    expect(within(detail()).getByTestId('detail-result').textContent).toBe('No result');
    expect(within(rows()[0]).getByTestId('match-result').className).toMatch(/text-slate/);
    // junk payloads are ignored
    act(() => bridge.emit('library:matchUpdated', { nope: true }));
    expect(rows()[0].dataset.result).toBe('unknown');
  });

  it('fills the scoreboard round by round while the rounds are read, and notes rounds that failed', async () => {
    const full = createMockMatchDetail(VILLA.matchId) as MatchDetail;
    const total = full.rounds.length;
    bridge.handlers['library:getMatch'] = (id) =>
      id === VILLA.matchId
        ? { ...full, stats: undefined, statsRounds: { parsed: 0, failed: 0, total } }
        : createMockMatchDetail(id as string);
    await renderLoaded();
    expect(within(detail()).getByTestId('stats-loading')).toBeTruthy();
    expect(within(detail()).getByTestId('stats-pending').textContent).toContain(`Reading rounds 0/${total}`);
    act(() => bridge.emit('library:matchUpdated', { ...full, statsRounds: { parsed: 1, failed: 0, total } }));
    await waitFor(() => expect(within(detail()).getByTestId('match-scoreboard')).toBeTruthy());
    expect(within(detail()).getByTestId('stats-pending').textContent).toContain(`Reading rounds 1/${total}`);
    act(() =>
      bridge.emit('library:matchUpdated', { ...full, statsRounds: { parsed: total - 1, failed: 1, total } }),
    );
    await waitFor(() =>
      expect(within(detail()).getByTestId('stats-partial').textContent).toBe(
        `${total - 1} of ${total} rounds`,
      ),
    );
    expect(within(detail()).queryByTestId('stats-pending')).toBeNull();
  });

  it('hides player names in background-parsed updates (scoreboard and "Recorded by")', async () => {
    await renderLoaded();
    const updated = createMockMatchDetail(VILLA.matchId) as MatchDetail;
    const real = [
      ...updated.players.map((p) => p.name),
      ...(updated.stats?.players.map((p) => p.name) ?? []),
      updated.recordingPlayer?.name ?? '',
    ].filter((n) => n.length > 2);
    expect(real.length).toBeGreaterThan(0);
    try {
      act(() => setPlayerNamesHidden(true));
      act(() => bridge.emit('library:matchUpdated', updated));
      await waitFor(() => expect(within(detail()).getByTestId('match-scoreboard')).toBeTruthy());
      const text = () => detail().textContent ?? '';
      await waitFor(() => expect(text()).toMatch(/Blue 1/));
      for (const n of real) expect(text()).not.toContain(n);
      // toggling back restores the real names in the live overlay too
      act(() => setPlayerNamesHidden(false));
      await waitFor(() => expect(text()).toContain(updated.recordingPlayer?.name ?? ''));
    } finally {
      setPlayerNamesHidden(false);
    }
  });

  it('rescans and shows rescan errors inline', async () => {
    await renderLoaded();
    const listCalls = calls('library:list').length;
    fireEvent.click(screen.getByTestId('rescan-button'));
    await waitFor(() => expect(calls('library:rescan')).toHaveLength(1));
    await waitFor(() => expect(calls('library:list').length).toBe(listCalls + 1));

    bridge.handlers['library:rescan'] = () => {
      throw new Error('replay folder missing');
    };
    fireEvent.click(screen.getByTestId('rescan-button'));
    await waitFor(() => expect(screen.getByTestId('rescan-error').textContent).toMatch(/folder missing/));
    expect(rows()).toHaveLength(3);
  });

  it('shows loading, then the empty state', async () => {
    let resolve: (v: MatchSummary[]) => void = () => undefined;
    bridge.handlers['library:list'] = () => new Promise<MatchSummary[]>((r) => (resolve = r));
    render(<LibraryScreen />);
    expect(screen.getByTestId('library-loading')).toBeTruthy();
    expect(screen.getByTestId('library').dataset.ready).toBeUndefined();
    await act(async () => resolve([]));
    await waitFor(() => expect(screen.getByTestId('library-empty')).toBeTruthy());
    expect(screen.getByTestId('library').dataset.ready).toBe('true');
    expect(screen.queryByTestId('match-detail')).toBeNull();
  });

  it('shows the error state when the library cannot be read', async () => {
    bridge.handlers['library:list'] = () => {
      throw new Error('EACCES MatchReplay');
    };
    render(<LibraryScreen />);
    await waitFor(() => expect(screen.getByTestId('library-error').textContent).toMatch(/EACCES/));
    expect(screen.getByTestId('library').dataset.ready).toBe('true');
  });

  it('shows a detail error when a match fails to load', async () => {
    bridge.handlers['library:getMatch'] = () => {
      throw new Error('parse failed');
    };
    render(<LibraryScreen />);
    await waitFor(() => expect(screen.getByTestId('detail-error').textContent).toMatch(/parse failed/));
  });

  it('renders many matches virtualized', async () => {
    const many: MatchSummary[] = Array.from({ length: 400 }, (_, i) => ({
      ...LIB[i % 3],
      matchId: `Match-2026-02-01_00-00-00-${String(i).padStart(4, '0')}`,
      startTime: LIB[i % 3].startTime - i * 3_600_000,
    }));
    bridge.handlers['library:list'] = () => many;
    const base = createMockMatchDetail(VILLA.matchId) as MatchDetail;
    bridge.handlers['library:getMatch'] = (id) => ({ ...base, matchId: id as string });
    await renderLoaded();
    expect(screen.getByTestId('library-count').textContent).toMatch(/400 of 400/);
    expect(rows().length).toBeGreaterThan(3);
    expect(rows().length).toBeLessThan(40);
  });
});
