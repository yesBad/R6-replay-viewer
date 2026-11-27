import { createMockMatchDetail, createMockRound, type MatchDetail } from '@r6/shared';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { playback } from '../playback/store';
import { liveLines, roundHistory } from './roundStats';
import { MatchScoreboard, matchWinner, Scoreboard } from './Scoreboard';

const round = createMockRound(1);
const MATCH_ID = 'Match-2026-01-01_12-00-00-0000';

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function row(player: number) {
  const r = screen.getAllByTestId('scoreboard-row').find((x) => x.dataset.player === String(player));
  if (!r) throw new Error(`row ${player} missing`);
  return r;
}
const cell = (player: number, id: string) => within(row(player)).getByTestId(id).textContent;

afterEach(() => {
  cleanup();
  act(() => playback.load(null));
});

describe('liveLines / roundHistory', () => {
  it('counts K/D so far, excluding team kills', () => {
    expect(liveLines(round, 69)[5].kills).toBe(0);
    const at72 = liveLines(round, 72);
    expect(at72[5]).toMatchObject({ kills: 1, headshots: 1 });
    expect(at72[1].deaths).toBe(1);
    const at111 = liveLines(round, 111);
    expect(at111[8]).toMatchObject({ kills: 0, teamkills: 1 });
    expect(at111[9].deaths).toBe(1);
    const end = liveLines(round, 209);
    expect(end[0].kills).toBe(2);
    expect(end.reduce((s, l) => s + l.deaths, 0)).toBe(6);
  });

  it('estimates assists from damage by a teammate of the killer', () => {
    const r = createMockRound(1);
    // player 3 damages player 6 before player 0 kills them at 82
    r.events = [...r.events, { kind: 'damage' as const, t: 81, victim: 6, by: 3, amount: 20 }].sort(
      (a, b) => a.t - b.t,
    );
    expect(liveLines(r, 81.5)[3].assists).toBe(0);
    expect(liveLines(r, 83)[3].assists).toBe(1);
    expect(liveLines(r, 83)[0].assists).toBe(0);
  });

  it('does not depend on the event order', () => {
    const shuffled = { ...round, events: [...round.events].reverse() };
    expect(liveLines(shuffled, 150)).toEqual(liveLines(round, 150));
  });

  it('takes the recorded score once the round is decided, keeping real zeros', () => {
    const r = createMockRound(1);
    r.scoreboard = r.players.map((p) => ({
      playerIndex: p.index,
      score: p.index === 0 ? 0 : 100,
      kills: 0,
      assists: 1,
    }));
    expect(liveLines(r, 202)[3].score).toBeUndefined(); // not decided yet (roundEnd at 203)
    const decided = liveLines(r, 203.5);
    expect(decided[3]).toMatchObject({ score: 100, assists: 1 });
    expect(decided[0].score).toBe(0);
    // an all-zero recorded scoreboard is treated as unknown
    expect(liveLines(round, 209)[0].score).toBeUndefined();
  });

  it('builds the round history from the match detail + current outcome', () => {
    const match = createMockMatchDetail(MATCH_ID);
    expect(roundHistory(round, 100, match).map((p) => p.roundIndex)).toEqual([0, 1, 2, 3]);
    const end = roundHistory(round, 204, match);
    expect(end).toHaveLength(5);
    expect(end[4]).toMatchObject({ roundIndex: 4, winner: 1, reason: 'objective', current: true });
    expect(roundHistory(round, 204, null)).toHaveLength(1);
  });
});

describe('<Scoreboard/> (Tab)', () => {
  async function renderAt(t: number, followed = 0) {
    act(() => playback.load(round, { time: t, followed }));
    render(<Scoreboard round={round} />);
    await flush();
  }

  it('lists both teams with operator, K/D/A, ping layout (before the kill at 70)', async () => {
    await renderAt(69);
    expect(screen.getByTestId('scoreboard').dataset.ready).toBe('true');
    expect(within(screen.getByTestId('scoreboard-team-0')).getAllByTestId('scoreboard-row')).toHaveLength(5);
    expect(within(screen.getByTestId('scoreboard-team-1')).getAllByTestId('scoreboard-row')).toHaveLength(5);
    expect(cell(5, 'sb-kills')).toBe('0');
    expect(row(1).dataset.state).toBe('alive');
    expect(row(0).dataset.followed).toBe('true');
    expect(within(screen.getByTestId('scoreboard-team-0')).getByText('Team A')).toBeTruthy();
  });

  it('updates after the kill at 70', async () => {
    await renderAt(72);
    expect(cell(5, 'sb-kills')).toBe('1');
    expect(cell(1, 'sb-deaths')).toBe('1');
    expect(row(1).dataset.state).toBe('dead');
  });

  it('shows post-plant state at 158 and the defuse outcome at 204', async () => {
    await renderAt(158);
    expect(cell(0, 'sb-kills')).toBe('2');
    expect(screen.getByTestId('scoreboard-score-0').textContent).toBe('2');
    expect(screen.getByTestId('scoreboard-score-1').textContent).toBe('1');
    // history from the (mock) library match detail
    expect(await screen.findAllByTestId('history-pip')).toHaveLength(4);
    act(() => playback.seek(204));
    const pips = screen.getAllByTestId('history-pip');
    expect(pips).toHaveLength(5);
    expect(pips[4].dataset.winner).toBe('1');
    expect(pips[4].dataset.reason).toBe('objective');
    expect(screen.getByTestId('scoreboard-score-1').textContent).toBe('2');
  });

  it('marks DBNO players', async () => {
    await renderAt(96);
    expect(row(2).dataset.state).toBe('dbno');
  });
});

describe('<MatchScoreboard/> (library)', () => {
  const match = createMockMatchDetail(MATCH_ID) as MatchDetail;

  it('renders one table per team with match stats', () => {
    render(<MatchScoreboard match={match} />);
    const root = screen.getByTestId('match-scoreboard');
    expect(root.dataset.result).toBe(match.result);
    const t0 = within(screen.getByTestId('match-team-0')).getAllByTestId('match-stat-row');
    const t1 = within(screen.getByTestId('match-team-1')).getAllByTestId('match-stat-row');
    expect(t0.length + t1.length).toBe(match.stats?.players.length);
    expect(t0).toHaveLength(5);
    // sorted by kills: MockAlpha (2 kills / round) leads team 0
    expect(t0[0].textContent).toContain('MockAlpha');
    expect(t0[0].textContent).toContain('REC');
    expect(screen.getByTestId('match-tag-0').textContent).toBe('Victory');
    expect(screen.getByTestId('match-tag-1').textContent).toBe('Defeat');
  });

  it('handles an unknown result (incomplete / abandoned match)', () => {
    const unknown: MatchDetail = { ...match, result: 'unknown' };
    expect(matchWinner(unknown)).toBeUndefined();
    render(<MatchScoreboard match={unknown} />);
    expect(screen.getByTestId('match-result-unknown')).toBeTruthy();
    expect(screen.queryByTestId('match-tag-0')).toBeNull();
    expect(screen.queryByTestId('match-tag-1')).toBeNull();
  });

  it('handles draws and missing stats', () => {
    expect(matchWinner({ ...match, result: 'draw' })).toBe('draw');
    expect(matchWinner({ ...match, result: 'loss' })).toBe(1);
    render(<MatchScoreboard match={{ ...match, stats: undefined }} />);
    expect(screen.getByTestId('match-scoreboard').dataset.empty).toBe('true');
  });
});
