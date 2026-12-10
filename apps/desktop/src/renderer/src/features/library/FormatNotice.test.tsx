/**
 * Unit 139: the library shows each match's season and, for a legacy / unsupported / unverified format, a badge
 * on the row and a notice in the match detail saying what will be missing.
 */
import {
  createMockLibrary,
  createMockMatchDetail,
  defaultSettings,
  type MatchDetail,
  type MatchSummary,
} from '@r6/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidate, setPlayerNamesHidden } from '../../data';
import { useScreenStore } from '../../screens';
import { installTestApi } from '../../test/r6test';
import { LibraryScreen } from './LibraryScreen';
import { resetLibraryLive } from './store';

const bridge = vi.hoisted(() => ({
  handlers: {} as Record<string, (...a: unknown[]) => unknown>,
}));

vi.mock('../../bridge', () => ({
  invoke: async (channel: string, ...args: unknown[]) => {
    const h = bridge.handlers[channel];
    if (!h) throw new Error(`test bridge: ${channel} not mocked`);
    return h(...args);
  },
  on: () => () => undefined,
  isMockBridge: () => true,
}));

/** villa: legacy Y9S3 · clubhouse: full, unverified build · mock house: verified full (no format = full). */
const FORMATS: Record<number, Partial<MatchSummary>> = {
  0: {
    season: 'Y9S3',
    version: 'Y9S3_Test',
    format: 'legacy',
    formatReason: 'Y9S3_Test (build 1) predates the Y11S3 layout; read by the legacy parser',
  },
  1: {
    season: 'Y11S2',
    format: 'full',
    formatReason: 'build 2 was not verified; decoded with the Y11S3 profile',
  },
};

function library(): MatchSummary[] {
  return createMockLibrary().map((m, i) => ({ ...m, ...FORMATS[i] }));
}

function detail(id: string): MatchDetail | null {
  const i = library().findIndex((m) => m.matchId === id);
  const d = createMockMatchDetail(id);
  return d ? { ...d, ...FORMATS[i] } : null;
}

const rows = () => screen.queryAllByTestId('match-row');

beforeEach(() => {
  installTestApi();
  bridge.handlers = {
    'library:list': () => library(),
    'library:getMatch': (id) => detail(id as string),
    'library:rescan': () => undefined,
    'assets:getManifest': () => null,
    'settings:get': () => defaultSettings(),
  };
});

afterEach(() => {
  cleanup();
  resetLibraryLive();
  invalidate('');
  setPlayerNamesHidden(false);
  useScreenStore.setState({ screen: 'library', params: {}, history: [] });
});

async function renderLoaded() {
  render(<LibraryScreen />);
  await waitFor(() => expect(rows().length).toBe(3));
  await waitFor(() => expect(screen.getByTestId('match-detail').dataset.ready).toBe('true'));
}

describe('format badges and notice (unit 139)', () => {
  it('rows carry the season and a badge for legacy and unverified matches only', async () => {
    await renderLoaded();
    const [legacy, unverified, full] = rows();
    expect(within(legacy).getByTestId('badge-season').textContent).toBe('Y9S3');
    expect(within(legacy).getByTestId('badge-format-legacy').textContent).toBe('Partial');
    expect(within(legacy).getByTestId('badge-format-legacy').getAttribute('title')).toMatch(
      /no player positions/,
    );
    expect(within(unverified).getByTestId('badge-season').textContent).toBe('Y11S2');
    expect(within(unverified).getByTestId('badge-format-unverified').textContent).toBe('Unverified');
    expect(within(full).getByTestId('badge-season').textContent).toBe('Y11S3'); // from the version string
    expect(within(full).queryByTestId(/badge-format-/)).toBeNull();
  });

  it('match detail: season fact and a notice saying what will be missing', async () => {
    await renderLoaded();
    const d = screen.getByTestId('match-detail');
    expect(within(d).getByTestId('fact-season').textContent).toBe('Y9S3');
    const n = within(d).getByTestId('format-notice');
    expect(n.dataset.level).toBe('legacy');
    expect(n.textContent).toMatch(/partial playback/i);
    expect(within(n).getByTestId('format-notice-body').textContent).toMatch(
      /player positions, weapons, devices, health, destruction/,
    );
    expect(within(n).getByTestId('format-notice-reason').textContent).toMatch(/legacy parser/);
    // still watchable: the kill feed, clock and timeline play
    expect((within(d).getByTestId('watch-button') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(rows()[1]);
    await waitFor(() => expect(screen.getByTestId('format-notice').dataset.level).toBe('unverified'));
    fireEvent.click(rows()[2]);
    await waitFor(() =>
      expect(screen.getByTestId('match-detail').dataset.matchId).toBe(library()[2].matchId),
    );
    expect(screen.queryByTestId('format-notice')).toBeNull();
  });

  it('with Hide player names on, the notice and badges name nobody', async () => {
    act(() => setPlayerNamesHidden(true));
    await renderLoaded();
    const names = library()[0].players.map((p) => p.name);
    const n = screen.getByTestId('format-notice');
    const badges = rows()[0].querySelectorAll('[data-testid^="badge-"]');
    const text = [
      n.textContent ?? '',
      ...[...badges].map((b) => `${b.textContent} ${b.getAttribute('title')}`),
    ].join(' ');
    for (const name of names) expect(text).not.toContain(name);
  });
});
