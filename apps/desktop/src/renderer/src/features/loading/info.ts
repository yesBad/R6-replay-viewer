/**
 * What the loading screen says about the round (unit 32): map, match, round number, teams and the score
 * at the start of the round. Uses the match summary (known before the round is parsed when the round
 * was opened from the library) and the round header once it arrived; never invents a value.
 */
import { mapByWorldId } from '@r6/game-data';
import type { MatchDetail, RoundData, RoundRef, TeamIndex } from '@r6/shared';
import { teamLabel } from '../hud/model';

export interface LoadInfo {
  worldId?: string;
  mapKey?: string;
  mapName?: string;
  /** 1-based round number (header roundnumber + 1). */
  roundNumber?: number;
  roundCount?: number;
  teamNames: [string, string];
  /** Score when the round starts. */
  scores?: [number, number];
  attackerTeam?: TeamIndex;
  mode?: string;
  /** ISO date of the match. */
  date?: string;
  matchId?: string;
}

export function loadInfo(
  ref: RoundRef | { mock: number },
  round: RoundData | undefined,
  match: MatchDetail | null | undefined,
): LoadInfo {
  const m = match && (!round || match.matchId === round.matchId) ? match : undefined;
  const roundIndex = round?.roundIndex ?? ('matchId' in ref ? ref.roundIndex : undefined);
  const rounds = m ? [...m.rounds].sort((a, b) => a.roundIndex - b.roundIndex) : [];
  const pos = rounds.findIndex((r) => r.roundIndex === roundIndex);
  const summary = pos >= 0 ? rounds[pos] : undefined;
  const worldId = round?.header.worldId || m?.worldId || undefined;
  const mapKey = round?.mapKey ?? m?.mapKey ?? mapByWorldId(worldId)?.key;
  const mapName =
    (m && m.worldId === worldId ? m.mapName : undefined) ?? mapByWorldId(worldId)?.name ?? undefined;
  const names = round?.header.teamNames ?? m?.teamNames;
  let scores: [number, number] | undefined = round?.header.startingScores;
  if (!scores && summary) scores = pos > 0 ? rounds[pos - 1].scoresAfter : [0, 0];
  const roundNumber = round ? round.header.roundNumber + 1 : summary ? summary.roundNumber + 1 : undefined;
  return {
    worldId,
    mapKey,
    mapName,
    roundNumber,
    roundCount: rounds.length || undefined,
    teamNames: [teamLabel(names, 0), teamLabel(names, 1)],
    scores,
    attackerTeam: round?.attackerTeam ?? summary?.attackerTeam,
    mode: m?.gameMode ?? m?.playlist,
    date: m?.date,
    matchId: round?.matchId ?? m?.matchId ?? ('matchId' in ref ? ref.matchId : undefined),
  };
}
