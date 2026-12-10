import type { MatchId, RoundRef, TeamIndex, U64 } from './common';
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
  /** Match stats over the rounds parsed so far (`statsRounds` says how many when not all of them). */
  stats?: MatchStats;
  /**
   * Present while `stats` covers only part of the match: rounds whose stats are in it, rounds that could not
   * be parsed, and the match's round count. Absent once every round is in `stats`.
   */
  statsRounds?: { parsed: number; failed: number; total: number };
}

/**
 * Options of `library:getRound` (unit 97). `handle`: a renderer-chosen id that `library:releaseRound(handle)`
 * cancels: the request rejects at once and, when no other request (or the launch prefetch, or the stats
 * warm-up) still waits for the same round, its parse stops.
 */
export interface RoundLoadOptions {
  handle?: string;
}

/**
 * Event `library:roundCancelled` (unit 97): the request `handle` for `ref` was cancelled by
 * `library:releaseRound`. Sent after every `library:roundProgress` of that request, so the renderer can drop the
 * round's load signal without a late event bringing it back.
 */
export interface RoundLoadCancelled {
  ref: RoundRef | { mock: number };
  handle: string;
}

/**
 * Progress of an interactive `library:getRound` (event `library:roundProgress`, unit 32): round cache
 * lookups, the parse worker's steps and the hand-off to the renderer. `ref` is the request's ref exactly
 * as passed to `library:getRound`, so the renderer matches it with its own key.
 */
export interface RoundLoadProgress {
  ref: RoundRef | { mock: number };
  /**
   * `queued` (request accepted) · `cache` (memory / disk cache lookup) · `read` (file read) ·
   * `container` (header + frame-stream decompression) · `decode` (channel decoders; `step` = decoder) ·
   * `assemble` · `transfer` (sending the round to the renderer) · `done` · `error`.
   */
  phase: 'queued' | 'cache' | 'read' | 'container' | 'decode' | 'assemble' | 'transfer' | 'done' | 'error';
  /** Sub-step, e.g. the decoder name during `decode`. */
  step?: string;
  /** Overall fraction of the round load (0..1, monotonic per request). */
  progress: number;
  /** Where the round comes from once known: memory LRU, disk cache, a fresh parse, or the mock. */
  source?: 'memory' | 'disk' | 'parse' | 'mock';
  /** Size of the `.rec` in bytes, when known. */
  bytes?: number;
  message?: string;
}
