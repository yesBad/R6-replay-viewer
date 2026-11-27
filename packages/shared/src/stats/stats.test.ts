import { describe, expect, it } from 'vitest';
import type { GameEvent, RoundData } from '../contracts/replay';
import { createMockRound } from '../mock/round';
import { computeMatchStats, computeRoundStats, TRADE_WINDOW_S } from './index';

const col = (s: ReturnType<typeof computeRoundStats>, k: keyof (typeof s.players)[number]) =>
  s.players.map((p) => p[k]);

/** Mock round with its kill / death / damage / dbno / roundEnd events replaced. */
function withEvents(events: GameEvent[]): RoundData {
  const r = createMockRound(1);
  const keep = r.events.filter((e) => !['kill', 'death', 'damage', 'dbno', 'roundEnd'].includes(e.kind));
  r.events = [...keep, ...events].sort((a, b) => a.t - b.t);
  return r;
}
const kill = (t: number, killer: number | undefined, victim: number, headshot = false): GameEvent => ({
  kind: 'kill',
  t,
  killer,
  victim,
  headshot,
  teamkill: false,
});

describe('computeRoundStats on createMockRound', () => {
  // known kills: 70 5→1 HS, 82 0→6, 110 8→9 teamkill, 125 0→5 HS, 165 7→2, 187 4→8 HS
  const s = computeRoundStats(createMockRound(1));
  it('kills, deaths, teamkills, headshots', () => {
    expect(col(s, 'kills')).toEqual([2, 0, 0, 0, 1, 1, 0, 1, 0, 0]);
    expect(col(s, 'deaths')).toEqual([0, 1, 1, 0, 0, 1, 1, 0, 1, 1]);
    expect(col(s, 'teamkills')).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
    expect(col(s, 'headshots')).toEqual([1, 0, 0, 0, 1, 1, 0, 0, 0, 0]);
    expect(col(s, 'hsRate')).toEqual([0.5, 0, 0, 0, 1, 1, 0, 0, 0, 0]);
    expect(col(s, 'assists')).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('opening kill / death', () => {
    expect(col(s, 'openingKills')).toEqual([0, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
    expect(col(s, 'openingDeaths')).toEqual([0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(s.openingKill).toEqual({ killer: 5, victim: 1, t: 70 });
  });
  it('trades, KOST, objectives, result', () => {
    expect(col(s, 'trades')).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(col(s, 'tradedDeaths')).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    // K: 0 4 5 7 · O: 3 (plant) 7 (defuse) · S: 0 3 4 7 · T: none
    expect(col(s, 'kost')).toEqual([1, 0, 0, 1, 1, 1, 0, 1, 0, 0]);
    expect(col(s, 'plants')).toEqual([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    expect(col(s, 'defuses')).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 0, 0]);
    expect(s.winnerTeam).toBe(1);
    expect(s.reason).toBe('defuse');
    expect(s.attackerTeam).toBe(0);
    expect(s.roundIndex).toBe(4);
    expect(s.players[0].operators).toEqual(['THERMITE']);
  });
});

describe('computeRoundStats on synthetic events', () => {
  it('trades within the window credit the avenger and the traded player', () => {
    // 5 (def) kills 1 (att) at 70; 0 (att) kills 5 at 73 → trade. 6 kills 2 at 80, 3 kills 6 at 86 → too late.
    const s = computeRoundStats(withEvents([kill(70, 5, 1), kill(73, 0, 5), kill(80, 6, 2), kill(86, 3, 6)]));
    expect(TRADE_WINDOW_S).toBe(5);
    expect(col(s, 'trades')).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(col(s, 'tradedDeaths')).toEqual([0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(s.players[1].kost).toBe(1); // traded
    expect(s.players[2].kost).toBe(0); // not traded (6 s)
  });
  it('one avenging kill can trade two deaths', () => {
    const s = computeRoundStats(withEvents([kill(10, 5, 1), kill(12, 5, 2), kill(14, 0, 5)]));
    expect(s.players[0].trades).toBe(1);
    expect(s.players[1].tradedDeaths).toBe(1);
    expect(s.players[2].tradedDeaths).toBe(1);
  });
  it('assists from damage / DBNO by enemies other than the killer', () => {
    const s = computeRoundStats(
      withEvents([
        { kind: 'damage', t: 60, victim: 5, amount: 40, by: 1 },
        { kind: 'damage', t: 61, victim: 5, amount: 20, by: 1 },
        { kind: 'dbno', t: 62, victim: 5, by: 2 },
        { kind: 'damage', t: 62.5, victim: 5, amount: 10, by: 6 }, // teammate damage: no assist
        kill(63, 0, 5),
        { kind: 'damage', t: 64, victim: 5, amount: 10, by: 3 }, // after the kill: no assist
      ]),
    );
    expect(col(s, 'assists')).toEqual([0, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('suicides, environment deaths and duplicate kill-feed entries', () => {
    const s = computeRoundStats(
      withEvents([
        kill(50, 3, 3), // suicide
        kill(55, undefined, 4), // environment
        { kind: 'death', t: 60, victim: 6 }, // death without kill feed
        kill(70, 1, 7, true),
        kill(70.2, 1, 7, true), // duplicate entry
      ]),
    );
    expect(col(s, 'kills')).toEqual([0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(col(s, 'deaths')).toEqual([0, 0, 0, 1, 1, 0, 1, 1, 0, 0]);
    expect(s.players[1].headshots).toBe(1);
    expect(s.players[3].teamkills).toBe(0);
    expect(s.openingKill).toEqual({ killer: undefined, victim: 3, t: 50 });
    expect(s.players[3].openingDeaths).toBe(1);
    expect(col(s, 'openingKills').every((v) => v === 0)).toBe(true);
  });
  it('falls back to the header score delta for the winner; no S in KOST without kill-feed data', () => {
    const s = computeRoundStats(withEvents([]));
    expect(s.winnerTeam).toBe(1); // mock header 2-1 → 2-2
    expect(s.reason).toBeUndefined();
    expect(col(s, 'kost')).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0, 0]); // plant (3) and defuse (7) only
  });
  it('a death event long before the kill-feed entry keeps the killer', () => {
    const s = computeRoundStats(
      withEvents([{ kind: 'death', t: 40, victim: 7 }, kill(41.5, 3, 7, true), kill(43, 6, 3)]),
    );
    expect(s.players[3]).toMatchObject({ kills: 1, headshots: 1, openingKills: 1, deaths: 1 });
    expect(s.players[7]).toMatchObject({ deaths: 1, openingDeaths: 1, tradedDeaths: 1 });
    expect(s.openingKill).toEqual({ killer: 3, victim: 7, t: 41.5 });
    expect(s.players[6].trades).toBe(1); // 6 killed 3 within 5 s of 3 killing teammate 7
  });
});

describe('computeMatchStats', () => {
  it('aggregates rounds by profile, KOST as a share of rounds', () => {
    const rounds = [0, 1, 2].map((roundIndex) => createMockRound({ seed: 1, roundIndex }));
    // round 2: only the teamkill 8→9 happens, so everybody else survives
    rounds[1].events = rounds[1].events.filter((e) => e.kind !== 'kill' || e.victim === 9);
    const m = computeMatchStats([rounds[2], rounds[0], rounds[1]]);
    expect(m.rounds.map((r) => r.roundIndex)).toEqual([0, 1, 2]);
    expect(m.players).toHaveLength(10);
    const p0 = m.players[0];
    expect(p0.roundsPlayed).toBe(3);
    expect(p0.kills).toBe(4);
    expect(p0.headshots).toBe(2);
    expect(p0.hsRate).toBe(0.5);
    const p1 = m.players[1];
    expect(p1.deaths).toBe(2);
    expect(p1.kost).toBeCloseTo(1 / 3, 10); // survived only in round 2
    expect(m.players[8].teamkills).toBe(3);
    expect(m.players[7].defuses).toBe(3);
  });
  it('accepts precomputed RoundStats and stays structured-clone safe', () => {
    const rs = computeRoundStats(createMockRound(1));
    const m = computeMatchStats([rs, { ...rs, roundIndex: 5 }]);
    expect(m.players[0].kills).toBe(4);
    expect(m.players[0].kost).toBe(1);
    expect(structuredClone(m)).toEqual(m);
  });
});
