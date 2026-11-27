/**
 * Browser-safe stats computation. OWNER: unit 05 (internals). Signatures are frozen.
 * Scaffold implementation: kills / deaths / headshots / plants / defuses / opening kill only.
 */
import type { KillEvent, RoundData } from '../contracts/replay';
import type { MatchStats, PlayerStats, RoundStats } from '../contracts/stats';

function emptyStats(round: RoundData, i: number): PlayerStats {
  const p = round.players[i];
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
    operators: p.operator.name ? [p.operator.name] : [],
  };
}

export function computeRoundStats(round: RoundData): RoundStats {
  const players = round.players.map((_, i) => emptyStats(round, i));
  const kills = round.events.filter((e): e is KillEvent => e.kind === 'kill').sort((a, b) => a.t - b.t);
  for (const k of kills) {
    if (k.killer !== undefined && players[k.killer] && !k.teamkill) {
      players[k.killer].kills++;
      if (k.headshot) players[k.killer].headshots++;
    }
    if (players[k.victim]) players[k.victim].deaths++;
  }
  for (const e of round.events) {
    if (e.kind === 'plant' && e.phase === 'complete' && e.player !== undefined && players[e.player])
      players[e.player].plants++;
    if (e.kind === 'defuse' && e.phase === 'complete' && e.player !== undefined && players[e.player])
      players[e.player].defuses++;
  }
  const first = kills[0];
  if (first) {
    if (first.killer !== undefined && players[first.killer]) players[first.killer].openingKills++;
    if (players[first.victim]) players[first.victim].openingDeaths++;
  }
  for (const p of players) p.hsRate = p.kills ? p.headshots / p.kills : 0;
  const end = round.events.find((e) => e.kind === 'roundEnd');
  return {
    roundIndex: round.roundIndex,
    winnerTeam: end?.kind === 'roundEnd' ? end.winnerTeam : undefined,
    reason: end?.kind === 'roundEnd' ? end.reason : undefined,
    players,
    openingKill: first ? { killer: first.killer, victim: first.victim, t: first.t } : undefined,
  };
}

export function computeMatchStats(rounds: (RoundData | RoundStats)[]): MatchStats {
  const roundStats = rounds.map((r) => ('schema' in r ? computeRoundStats(r) : r));
  const byProfile = new Map<string, PlayerStats>();
  for (const rs of roundStats) {
    for (const p of rs.players) {
      const acc = byProfile.get(p.profileId);
      if (!acc) {
        byProfile.set(p.profileId, { ...p, operators: [...p.operators] });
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
      for (const o of p.operators) if (!acc.operators.includes(o)) acc.operators.push(o);
    }
  }
  const players = [...byProfile.values()];
  for (const p of players) p.hsRate = p.kills ? p.headshots / p.kills : 0;
  return { players, rounds: roundStats };
}
