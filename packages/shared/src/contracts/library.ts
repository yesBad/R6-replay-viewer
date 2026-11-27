import type { MatchId, TeamIndex, U64 } from './common';
import type { OperatorRef, PlayerInfo } from './replay';
import type { MatchStats } from './stats';

export interface RoundSummary {
  roundIndex: number; // 0-based, file order
  roundNumber: number; // header roundnumber
  file: string; // absolute path to the .rec
  size: number;
  startTime: number; // epoch ms
  endTime: number;
  durationSec: number;
  /** teamscore0/1 at the end of this round. */
  scoresAfter: [number, number];
  winnerTeam?: TeamIndex;
  attackerTeam?: TeamIndex;
  operators: OperatorRef[]; // by player index
}

export type MatchResult = 'win' | 'loss' | 'draw' | 'unknown';

export interface MatchSummary {
  matchId: MatchId;
  folder: string;
  /** ISO 8601 of the first round start. */
  date: string;
  startTime: number;
  worldId: U64;
  mapKey?: string;
  mapName: string;
  gameModeId: U64;
  gameMode?: string;
  matchType: number;
  playlist?: string;
  version: string;
  teamNames: [string, string];
  finalScore: [number, number];
  recordingPlayer?: { playerId: U64; name: string; teamIndex: TeamIndex };
  result: MatchResult;
  durationSec: number;
  players: PlayerInfo[];
  rounds: RoundSummary[];
  archived: boolean;
  totalBytes: number;
  /** Where the summary came from (game MatchReplay dir, archive, extra dir). */
  source: 'game' | 'archive' | 'extra' | 'mock';
}

export interface MatchDetail extends MatchSummary {
  stats?: MatchStats;
}
