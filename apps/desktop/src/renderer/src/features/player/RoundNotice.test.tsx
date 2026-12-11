import { createMockRound, type RoundData } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { playback, usePlayback } from '../playback/store';
import { RoundNotice, resetRoundNoticeDismissals } from './RoundNotice';

function legacyRound(roundIndex = 4): RoundData {
  const r = createMockRound({ seed: 1, roundIndex });
  return {
    ...r,
    tracks: [],
    diagnostics: { ...r.diagnostics, format: 'legacy', formatReason: 'read by the legacy parser' },
  };
}

afterEach(() => {
  cleanup();
  resetRoundNoticeDismissals();
  act(() => {
    if (!usePlayback.getState().hudVisible) playback.toggleHud();
    playback.setScoreboard(false);
  });
});

describe('<RoundNotice> (unit 139)', () => {
  it('shows for a round without positions, not while loading, not for a round with tracks', () => {
    const r = legacyRound();
    const { rerender } = render(<RoundNotice round={r} loading={true} />);
    expect(screen.queryByTestId('round-notice')).toBeNull();
    rerender(<RoundNotice round={r} loading={false} />);
    const n = screen.getByTestId('round-notice');
    expect(n.dataset.level).toBe('legacy');
    expect(n.getAttribute('role')).toBe('status');
    expect(n.textContent).toMatch(/kill feed, timeline markers, scoreboard and round clock still work/);
    expect(screen.getByTestId('round-notice-reason').textContent).toBe('read by the legacy parser');
    rerender(<RoundNotice round={createMockRound(1)} loading={false} />);
    expect(screen.queryByTestId('round-notice')).toBeNull();
  });

  it('uses the match format when the round has none', () => {
    const r = { ...createMockRound(1), tracks: [] };
    render(<RoundNotice round={r} match={{ format: 'legacy' }} loading={false} />);
    expect(screen.getByTestId('round-notice').dataset.level).toBe('legacy');
  });

  it('hides with the HUD and under the scoreboard', () => {
    render(<RoundNotice round={legacyRound()} loading={false} />);
    act(() => playback.toggleHud());
    expect(screen.queryByTestId('round-notice')).toBeNull();
    act(() => playback.toggleHud());
    expect(screen.getByTestId('round-notice')).toBeTruthy();
    act(() => playback.setScoreboard(true));
    expect(screen.queryByTestId('round-notice')).toBeNull();
    act(() => playback.setScoreboard(false));
    expect(screen.getByTestId('round-notice')).toBeTruthy();
  });

  it('Hide lasts for that round (a reloaded copy too), not for the next one', () => {
    const { rerender, unmount } = render(<RoundNotice round={legacyRound(4)} loading={false} />);
    fireEvent.click(screen.getByTestId('round-notice-hide'));
    expect(screen.queryByTestId('round-notice')).toBeNull();
    rerender(<RoundNotice round={legacyRound(4)} loading={false} />); // a new object for the same round
    expect(screen.queryByTestId('round-notice')).toBeNull();
    unmount();
    render(<RoundNotice round={legacyRound(4)} loading={false} />); // retry remounts the player view
    expect(screen.queryByTestId('round-notice')).toBeNull();
    cleanup();
    render(<RoundNotice round={legacyRound(5)} loading={false} />);
    expect(screen.getByTestId('round-notice')).toBeTruthy();
  });
});
