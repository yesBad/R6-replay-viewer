/**
 * In-round scoreboard numbers at time t (K/D/A so far) and the round-history band, derived from the
 * round's events (and, when available, the match detail from the library).
 */
import {
  type DamageEvent,
  type DbnoEvent,
  type KillEvent,
  lowerIndex,
  type MatchDetail,
  type RoundData,
  type RoundEndEvent,
  type TeamIndex,
} from '@r6/shared';
import { creditedKill, roundDecided, roundIndex } from '../hud/model';

export interface LiveLine {
  kills: number;
  deaths: number;
  assists: number;
  teamkills: number;
  headshots: number;
  /** Final in-game score; only known once the round is decided (recorded scoreboard). */
  score?: number;
}

type StatEvent = KillEvent | DamageEvent | DbnoEvent;
interface StatIndex {
  events: StatEvent[];
  times: Float64Array;
}

const statCache = new WeakMap<RoundData, StatIndex>();

/** Kill / damage / DBNO events sorted by time (stable), cached per round. */
function statIndex(round: RoundData): StatIndex {
  let idx = statCache.get(round);
  if (!idx) {
    const events = round.events
      .filter((e): e is StatEvent => e.kind === 'kill' || e.kind === 'damage' || e.kind === 'dbno')
      .map((e, i) => ({ e, i }))
      .sort((a, b) => a.e.t - b.e.t || a.i - b.i)
      .map((x) => x.e);
    idx = { events, times: Float64Array.from(events, (e) => e.t) };
    statCache.set(round, idx);
  }
  return idx;
}

/**
 * Cheap change key for `liveLines(round, t)`: the lines only change when another stat event passes or
 * the round is decided, so the scoreboard memoises on this instead of the 10 Hz time.
 */
export function liveLinesKey(round: RoundData, t: number): string {
  return `${lowerIndex(statIndex(round).times, t)}:${roundDecided(round, t) ? 1 : 0}`;
}

/**
 * K/D/A up to t. Kills exclude team kills and suicides (`creditedKill`, shared with the caster cards).
 * Assists are estimated: an enemy of the victim who damaged or downed them before someone else got the
 * kill. Once the round is decided the recorded scoreboard (when present) supplies assists and score.
 */
export function liveLines(round: RoundData, t: number): LiveLine[] {
  const lines: LiveLine[] = round.players.map(() => ({
    kills: 0,
    deaths: 0,
    assists: 0,
    teamkills: 0,
    headshots: 0,
  }));
  const { events, times } = statIndex(round);
  const n = lowerIndex(times, t) + 1;
  const hurtBy = new Map<number, Set<number>>();
  for (let i = 0; i < n; i++) {
    const e = events[i];
    if (e.kind !== 'kill') {
      if (e.by === undefined || e.by === e.victim) continue;
      let s = hurtBy.get(e.victim);
      if (!s) {
        s = new Set();
        hurtBy.set(e.victim, s);
      }
      s.add(e.by);
      continue;
    }
    const v = lines[e.victim];
    if (v) v.deaths++;
    const k = e.killer !== undefined ? lines[e.killer] : undefined;
    if (k && creditedKill(e)) {
      k.kills++;
      if (e.headshot) k.headshots++;
    } else if (k && e.teamkill && e.killer !== e.victim) k.teamkills++;
    const vt = round.players[e.victim]?.teamIndex;
    for (const by of hurtBy.get(e.victim) ?? []) {
      if (by === e.killer || !lines[by] || round.players[by]?.teamIndex === vt) continue;
      lines[by].assists++;
    }
    hurtBy.delete(e.victim);
  }
  const sb = round.scoreboard;
  if (sb?.length && roundDecided(round, t)) {
    // An all-zero recorded scoreboard means "not decoded"; otherwise 0 is a real score.
    const scored = sb.some((row) => row.score > 0);
    for (const row of sb) {
      const l = lines[row.playerIndex];
      if (!l) continue;
      l.assists = Math.max(l.assists, row.assists);
      if (scored) l.score = row.score;
    }
  }
  return lines;
}

export type HistoryReason = 'elimination' | 'time' | 'objective' | 'other';

export interface HistoryPip {
  roundIndex: number;
  winner?: TeamIndex;
  reason: HistoryReason;
  current: boolean;
}

function toReason(r: RoundEndEvent['reason'] | undefined): HistoryReason {
  if (r === 'elimination' || r === 'time') return r;
  if (r === 'defuse' || r === 'detonate') return 'objective';
  return 'other';
}

/** Previous rounds from the match detail (if loaded), plus the current round once it is decided. */
export function roundHistory(
  round: RoundData,
  t: number,
  match: MatchDetail | null | undefined,
): HistoryPip[] {
  const pips: HistoryPip[] = [];
  if (match && match.matchId === round.matchId) {
    for (const r of match.rounds) {
      if (r.roundIndex >= round.roundIndex) continue;
      const rs = match.stats?.rounds.find((x) => x.roundIndex === r.roundIndex);
      pips.push({
        roundIndex: r.roundIndex,
        winner: r.winnerTeam ?? rs?.winnerTeam,
        reason: toReason(rs?.reason),
        current: false,
      });
    }
  }
  const end = roundIndex(round).roundEnd;
  if (end && t >= end.t)
    pips.push({
      roundIndex: round.roundIndex,
      winner: end.winnerTeam,
      reason: toReason(end.reason),
      current: true,
    });
  return pips.sort((a, b) => a.roundIndex - b.roundIndex);
}
