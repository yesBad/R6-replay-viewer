/**
 * Browser-safe round / match statistics. OWNER: unit 05. Signatures are frozen.
 *
 * Everything is derived from `RoundData.events` (plus the header score delta as a winner fallback), so the
 * numbers are reproducible from any RoundData, including `createMockRound`. Definitions, per round:
 *
 *  - kill:      a `kill` event whose killer is on the other team. Teamkills count as `teamkills` (not kills);
 *               suicides / environment deaths (killer undefined or killer === victim) only count as a death.
 *  - death:     unique victims of `kill` and `death` events (the first event per victim; no respawns in Bomb).
 *  - headshots: kills flagged `headshot`; `hsRate = headshots / kills` (0 when there are no kills).
 *  - assists:   enemies of the victim, other than the killer, who hit (`damage.by`) or downed (`dbno.by`) the
 *               victim before the kill. Each assister counts once per victim.
 *  - opening:   the round's first death. The victim gets the opening death; the killer gets the opening kill
 *               only for an enemy kill.
 *  - trades:    player C kills enemy B no later than TRADE_WINDOW_S seconds after B killed C's teammate A.
 *               C gets one trade per such kill; A's death counts as traded (`tradedDeaths`).
 *  - KOST:      1 when the player got a Kill, completed an Objective (plant or defuse), Survived or was
 *               Traded, else 0. At match level it is the share of rounds played with KOST. "Survived" needs
 *               kill-feed data: in a round without any kill / death event nobody gets the S.
 *  - plants / defuses: `plant` / `defuse` events with phase `complete`.
 */
import type { TeamIndex } from '../contracts/common';
import type { GameEvent, KillEvent, RoundData, RoundEndEvent } from '../contracts/replay';
import type { MatchStats, PlayerStats, RoundStats } from '../contracts/stats';

// Additive extensions of the stats contract (declaration merging, see CONVENTIONS.md).
declare module '../contracts/stats' {
  interface PlayerStats {
    /** Kills of teammates (not counted in `kills`). */
    teamkills?: number;
    /** Deaths that a teammate avenged within TRADE_WINDOW_S. */
    tradedDeaths?: number;
  }
  interface RoundStats {
    attackerTeam?: TeamIndex;
    site?: string;
  }
}

/** Trade window in seconds (kill of the killer within this time after the death). */
export const TRADE_WINDOW_S = 5;

interface Death {
  t: number;
  victim: number;
  killer?: number;
  kind: 'enemy' | 'team' | 'self';
  headshot: boolean;
}

function validIndex(round: RoundData, i: number | undefined): i is number {
  return i !== undefined && Number.isInteger(i) && i >= 0 && i < round.players.length;
}

/**
 * One death per victim, in time order, classified as enemy kill / teamkill / suicide-environment. A victim
 * dies once per round, so its first `kill` event (which carries the killer, at kill-feed time) wins over
 * any `death` event; a `death` without a kill is a suicide / environment death.
 */
function deathsOf(round: RoundData): Death[] {
  const events = round.events
    .filter(
      (e): e is KillEvent | Extract<GameEvent, { kind: 'death' }> => e.kind === 'kill' || e.kind === 'death',
    )
    .slice()
    .sort((a, b) => a.t - b.t);
  const killFor = new Map<number, KillEvent>();
  const deathAt = new Map<number, number>();
  for (const e of events) {
    if (!validIndex(round, e.victim)) continue;
    if (e.kind === 'kill') {
      if (!killFor.has(e.victim)) killFor.set(e.victim, e);
    } else if (!deathAt.has(e.victim)) deathAt.set(e.victim, e.t);
  }
  const out: Death[] = [];
  for (const victim of new Set([...killFor.keys(), ...deathAt.keys()])) {
    const k = killFor.get(victim);
    const killer = k && validIndex(round, k.killer) && k.killer !== victim ? k.killer : undefined;
    let kind: Death['kind'] = 'self';
    if (killer !== undefined)
      kind = round.players[killer].teamIndex === round.players[victim].teamIndex ? 'team' : 'enemy';
    out.push({ t: k ? k.t : (deathAt.get(victim) as number), victim, killer, kind, headshot: !!k?.headshot });
  }
  return out.sort((a, b) => a.t - b.t);
}

function emptyStats(round: RoundData, i: number): PlayerStats {
  const p = round.players[i];
  const op = p.operator.name ?? p.operator.key;
  return {
    profileId: p.profileId,
    playerId: p.playerId,
    name: p.name,
    teamIndex: p.teamIndex,
    roundsPlayed: 1,
    kills: 0,
    deaths: 0,
    assists: 0,
    headshots: 0,
    hsRate: 0,
    openingKills: 0,
    openingDeaths: 0,
    trades: 0,
    kost: 0,
    plants: 0,
    defuses: 0,
    operators: op ? [op] : [],
    teamkills: 0,
    tradedDeaths: 0,
  };
}

function winnerFromHeader(round: RoundData): TeamIndex | undefined {
  const h = round.header;
  const d0 = h.finalScores[0] - h.startingScores[0];
  const d1 = h.finalScores[1] - h.startingScores[1];
  if (d0 > d1) return 0;
  if (d1 > d0) return 1;
  return undefined;
}

export function computeRoundStats(round: RoundData): RoundStats {
  const players = round.players.map((_, i) => emptyStats(round, i));
  const deaths = deathsOf(round);

  // kills / deaths / headshots
  for (const d of deaths) {
    players[d.victim].deaths++;
    if (d.killer === undefined) continue;
    if (d.kind === 'team') players[d.killer].teamkills = (players[d.killer].teamkills ?? 0) + 1;
    else {
      players[d.killer].kills++;
      if (d.headshot) players[d.killer].headshots++;
    }
  }

  // assists: enemy hits / downs on the victim before the kill, by someone other than the killer
  for (const d of deaths) {
    if (d.kind !== 'enemy') continue;
    const victimTeam = round.players[d.victim].teamIndex;
    const assisters = new Set<number>();
    for (const e of round.events) {
      if ((e.kind !== 'damage' && e.kind !== 'dbno') || e.t > d.t || e.victim !== d.victim) continue;
      const by = e.by;
      if (!validIndex(round, by) || by === d.killer || round.players[by].teamIndex === victimTeam) continue;
      assisters.add(by);
    }
    for (const a of assisters) players[a].assists++;
  }

  // trades
  const traded = new Set<number>();
  for (const d of deaths) {
    if (d.kind !== 'enemy' || d.killer === undefined) continue;
    const avenger = d.killer;
    let isTrade = false;
    for (const prev of deaths) {
      if (prev.kind !== 'enemy' || prev.killer !== d.victim) continue;
      if (prev.t > d.t || d.t - prev.t > TRADE_WINDOW_S) continue;
      if (prev.victim === avenger) continue;
      if (round.players[prev.victim].teamIndex !== round.players[avenger].teamIndex) continue;
      traded.add(prev.victim);
      isTrade = true;
    }
    if (isTrade) players[avenger].trades++;
  }
  for (const v of traded) players[v].tradedDeaths = (players[v].tradedDeaths ?? 0) + 1;

  // objectives
  for (const e of round.events) {
    if (e.kind === 'plant' && e.phase === 'complete' && validIndex(round, e.player))
      players[e.player].plants++;
    if (e.kind === 'defuse' && e.phase === 'complete' && validIndex(round, e.player))
      players[e.player].defuses++;
  }

  // opening
  const first = deaths[0];
  if (first) {
    players[first.victim].openingDeaths++;
    if (first.kind === 'enemy' && first.killer !== undefined) players[first.killer].openingKills++;
  }

  // KOST + rates. Survival is only known when the round has kill-feed data: a round without any
  // kill / death event (header-only parse, missing decoder) gives no "S".
  const died = new Set(deaths.map((d) => d.victim));
  const survivalKnown = deaths.length > 0;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    p.hsRate = p.kills ? p.headshots / p.kills : 0;
    const survived = survivalKnown && !died.has(i);
    p.kost = p.kills > 0 || p.plants > 0 || p.defuses > 0 || survived || traded.has(i) ? 1 : 0;
  }

  const end = round.events.find((e): e is RoundEndEvent => e.kind === 'roundEnd');
  return {
    roundIndex: round.roundIndex,
    winnerTeam: end?.winnerTeam ?? winnerFromHeader(round),
    reason: end?.reason,
    players,
    openingKill: first
      ? { killer: first.kind === 'enemy' ? first.killer : undefined, victim: first.victim, t: first.t }
      : undefined,
    attackerTeam: round.attackerTeam,
    site: round.site,
  };
}

function playerKey(p: PlayerStats): string {
  return p.profileId || p.playerId || p.name;
}

export function computeMatchStats(rounds: (RoundData | RoundStats)[]): MatchStats {
  const roundStats = rounds
    .map((r) => ('schema' in r ? computeRoundStats(r) : r))
    .sort((a, b) => a.roundIndex - b.roundIndex);
  const byKey = new Map<string, PlayerStats>();
  const kostRounds = new Map<string, number>();
  for (const rs of roundStats) {
    for (const p of rs.players) {
      const key = playerKey(p);
      kostRounds.set(key, (kostRounds.get(key) ?? 0) + p.kost * p.roundsPlayed);
      const acc = byKey.get(key);
      if (!acc) {
        byKey.set(key, {
          ...p,
          operators: [...p.operators],
          teamkills: p.teamkills ?? 0,
          tradedDeaths: p.tradedDeaths ?? 0,
        });
        continue;
      }
      acc.roundsPlayed += p.roundsPlayed;
      acc.kills += p.kills;
      acc.deaths += p.deaths;
      acc.assists += p.assists;
      acc.headshots += p.headshots;
      acc.openingKills += p.openingKills;
      acc.openingDeaths += p.openingDeaths;
      acc.trades += p.trades;
      acc.plants += p.plants;
      acc.defuses += p.defuses;
      acc.teamkills = (acc.teamkills ?? 0) + (p.teamkills ?? 0);
      acc.tradedDeaths = (acc.tradedDeaths ?? 0) + (p.tradedDeaths ?? 0);
      if (p.score !== undefined) acc.score = (acc.score ?? 0) + p.score;
      for (const o of p.operators) if (!acc.operators.includes(o)) acc.operators.push(o);
    }
  }
  const players = [...byKey.values()];
  for (const p of players) {
    p.hsRate = p.kills ? p.headshots / p.kills : 0;
    p.kost = p.roundsPlayed ? (kostRounds.get(playerKey(p)) ?? 0) / p.roundsPlayed : 0;
  }
  return { players, rounds: roundStats };
}
