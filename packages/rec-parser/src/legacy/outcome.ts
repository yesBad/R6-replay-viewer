/**
 * Round outcome and scoreboard of replays before Y9S4 (unit 142; docs/research/rec-legacy.md §6). Their
 * headers have no `startingteamscore`, only `teamscore0/1` after the round, so the winner comes from, in
 * order:
 *  1. the team score in the body (`tree.ts`: first value = before the round, last = after);
 *  2. the score chain of the match (the previous round's `teamscore`), when the caller has it;
 *  3. the round events (r6-dissect roundEnd), checked against the header score.
 */
import type { ScoreboardRow, TeamIndex } from '@r6/shared';
import type { LPlayer } from './scan';
import type { Counter, CounterValue, TreeResult } from './tree';

export type Scores = [number, number];

/** The team that scored this round: exactly one team's score rose by one, the other stayed. */
export function scoreWinner(before: readonly number[], after: readonly number[]): TeamIndex | undefined {
  const d0 = after[0] - before[0];
  const d1 = after[1] - before[1];
  if (d0 === 1 && d1 === 0) return 0;
  if (d0 === 0 && d1 === 1) return 1;
  return undefined;
}

/** Team index of each team entity: the majority team of the players whose record references it. */
function teamOfEntity(players: readonly LPlayer[]): Map<string, TeamIndex> {
  const votes = new Map<string, [number, number]>();
  for (const p of players) {
    if (!p.teamEntity) continue;
    const v = votes.get(p.teamEntity) ?? [0, 0];
    v[p.teamIndex === 1 ? 1 : 0]++;
    votes.set(p.teamEntity, v);
  }
  const out = new Map<string, TeamIndex>();
  for (const [e, [a, b]] of votes) if (a !== b) out.set(e, a > b ? 0 : 1);
  return out;
}

export interface TreeTeamScores {
  /** Score before the round (first value in the file) per team index. */
  start: Scores;
  /** Score after the round (last value). */
  end: Scores;
}

/** Team scores from the team entities, when both teams have one (and no two entities claim a team). */
export function treeTeamScores(players: readonly LPlayer[], tree: TreeResult): TreeTeamScores | undefined {
  const teams = teamOfEntity(players);
  const start: (number | undefined)[] = [undefined, undefined];
  const end: (number | undefined)[] = [undefined, undefined];
  for (const [ent, ti] of teams) {
    const s = tree.counters.get(ent)?.score;
    if (!s?.length) continue;
    if (start[ti] !== undefined) return undefined; // two team entities for one team: ambiguous
    start[ti] = s[0].v;
    end[ti] = s[s.length - 1].v;
  }
  if (start[0] === undefined || start[1] === undefined) return undefined;
  return { start: [start[0], start[1] as number], end: [end[0] as number, end[1] as number] };
}

const last = (xs: CounterValue[] | undefined) => (xs?.length ? xs[xs.length - 1] : undefined);

/**
 * Scoreboard (match totals at the end of the round) from the stats entities: each player's stats entities
 * are the children of its `0x389B21EB` links; a reconnecting player gets a new one, so the most recently
 * updated entity wins (as the Siege X parser does).
 */
export function treeScoreboard(players: readonly LPlayer[], tree: TreeResult): ScoreboardRow[] {
  const byEntity = new Map<string, number>();
  players.forEach((p, i) => {
    if (p.entity && !byEntity.has(p.entity)) byEntity.set(p.entity, i);
  });
  const rows = new Map<number, { row: ScoreboardRow; at: number }>();
  const seen = new Set<string>();
  for (const l of tree.statsLinks) {
    const i = byEntity.get(l.parent);
    if (i === undefined || seen.has(l.child)) continue;
    seen.add(l.child);
    const c = tree.counters.get(l.child);
    if (!c) continue;
    const v: Partial<Record<Counter, CounterValue>> = {
      kills: last(c.kills),
      deaths: last(c.deaths),
      assists: last(c.assists),
      score: last(c.score),
    };
    const at = Math.max(-1, ...Object.values(v).map((x) => x?.at ?? -1));
    if (at < 0) continue;
    const prev = rows.get(i);
    if (prev && prev.at > at) continue;
    const row: ScoreboardRow = {
      playerIndex: i,
      score: v.score?.v ?? 0,
      kills: v.kills?.v ?? 0,
      assists: v.assists?.v ?? 0,
    };
    if (v.deaths) row.deaths = v.deaths.v;
    rows.set(i, { row, at });
  }
  return [...rows.values()].map((r) => r.row).sort((a, b) => a.playerIndex - b.playerIndex);
}

/**
 * Check an event-derived winner against the header score after the round (`final`) and the 0-based
 * `roundNumber`. When every round so far had a winner (`final[0] + final[1] === roundNumber + 1`), a
 * team still on 0 cannot have won this round. Returns the winner to use and whether it was changed.
 */
export function constrainWinner(
  winner: TeamIndex | undefined,
  final: readonly number[],
  roundNumber: number,
): { winner?: TeamIndex; changed: boolean } {
  if (final[0] + final[1] !== roundNumber + 1) return { winner, changed: false };
  const only: TeamIndex | undefined = final[0] === 0 ? 1 : final[1] === 0 ? 0 : undefined;
  if (only === undefined || winner === only) return { winner, changed: false };
  return { winner: only, changed: true };
}

export interface ChainRound {
  roundNumber: number;
  finalScores: readonly number[];
}

/** Every round so far had a winner: the scores add up to the rounds played. */
const complete = (r: ChainRound) => r.finalScores[0] + r.finalScores[1] === r.roundNumber + 1;

/**
 * Starting scores from the score chain of a match's rounds (in order): a round starts from the previous
 * round's final score (0–0 for round 0) when the round numbers follow on, both scores add up to the rounds
 * played, and exactly one team gained a point. Undefined where the chain does not hold (a missing or
 * unreadable round file, a round without a winner).
 */
export function chainStartingScores(rounds: readonly ChainRound[]): (Scores | undefined)[] {
  return rounds.map((r, i) => {
    if (!complete(r)) return undefined;
    let before: Scores | undefined;
    if (r.roundNumber === 0) before = [0, 0];
    else if (i > 0 && rounds[i - 1].roundNumber === r.roundNumber - 1 && complete(rounds[i - 1]))
      before = [rounds[i - 1].finalScores[0], rounds[i - 1].finalScores[1]];
    return before && scoreWinner(before, r.finalScores) !== undefined ? before : undefined;
  });
}
