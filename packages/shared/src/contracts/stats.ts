import type { TeamIndex, U64 } from './common';

export interface PlayerStats {
  profileId: string;
  playerId: U64;
  name: string;
  teamIndex: TeamIndex;
  roundsPlayed: number;
  kills: number;
  deaths: number;
  assists: number;
  headshots: number;
  /** 0..1 */
  hsRate: number;
  openingKills: number;
  openingDeaths: number;
  trades: number;
  /** Kill/Objective/Survive/Trade rate 0..1 */
  kost: number;
  plants: number;
  defuses: number;
  score?: number;
  operators: string[]; // operator keys/names played
}

export interface RoundStats {
  roundIndex: number;
  winnerTeam?: TeamIndex;
  reason?: 'elimination' | 'time' | 'defuse' | 'detonate' | 'surrender' | 'other';
  players: PlayerStats[];
  openingKill?: { killer?: number; victim: number; t: number };
}

export interface MatchStats {
  players: PlayerStats[];
  rounds: RoundStats[];
}
