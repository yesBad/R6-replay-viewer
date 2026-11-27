/**
 * Match / round outcome from the KV headers. OWNER: unit 05.
 *
 * Observed on 30 local matches (Y11S3, ranked Bomb, `roundspermatch` 6 / `roundspermatchovertime` 3):
 *  - each round header carries `startingteamscore0/1` and `teamscore0/1` (after the round); the round winner is the
 *    team whose score went up.
 *  - only the final-round file carries `matchresult`, from the RECORDING player's point of view:
 *    1 = loss, 2 = win, 7 = abandoned / cancelled (e.g. a 0–0 single round with a missing player).
 *  - a match whose final file is missing (no `matchresult`) is incomplete; it is only decided when a team has
 *    reached the win target: `rpm/2 + 1` (4) in regulation, or `rpm/2 + ⌊rpmOT/2⌋ + 1` (5) after 3–3.
 */
import type { MatchResult, RoundHeader, TeamIndex } from '@r6/shared';
import { winnerOf } from '../core/summary';

export const MATCH_RESULT_LOSS = 1;
export const MATCH_RESULT_WIN = 2;
export const MATCH_RESULT_ABANDONED = 7;

export interface MatchOutcome {
  finalScore: [number, number];
  /** Team that won the match (undefined: abandoned, incomplete or unknown). */
  winnerTeam?: TeamIndex;
  /** From the recording player's point of view. */
  result: MatchResult;
  /** Header `matchresult` of the last round file, if present. */
  matchResultCode?: number;
  /** The last round file is the final one (it carries `matchresult`). */
  complete: boolean;
  abandoned: boolean;
}

/** Winner of a single round from the header score delta (= core/summary `winnerOf`). */
export const roundWinner: (h: RoundHeader) => TeamIndex | undefined = winnerOf;

/** Team that has mathematically won with `score` under the header's round rules, if any. */
export function decidedWinner(
  score: [number, number],
  roundsPerMatch: number,
  roundsPerMatchOvertime: number,
): TeamIndex | undefined {
  if (!(roundsPerMatch > 0)) return undefined;
  const half = Math.floor(roundsPerMatch / 2);
  const hi: TeamIndex = score[0] >= score[1] ? 0 : 1;
  const max = score[hi];
  const min = score[hi === 0 ? 1 : 0];
  if (max === min) return undefined;
  if (min < half && max >= half + 1) return hi;
  if (min >= half && max >= half + Math.floor(Math.max(0, roundsPerMatchOvertime) / 2) + 1) return hi;
  return undefined;
}

/**
 * Outcome of a match from its round headers (file order). `recordingTeam` is the team of the recording player
 * (header `recordingplayerid`), used to turn `matchresult` into a winner and the winner into a result.
 */
export function matchOutcome(headers: RoundHeader[], recordingTeam?: TeamIndex): MatchOutcome {
  const last = headers[headers.length - 1];
  if (!last) return { finalScore: [0, 0], result: 'unknown', complete: false, abandoned: false };
  const finalScore: [number, number] = [last.finalScores[0], last.finalScores[1]];
  const code = last.matchResult;
  const other = (t: TeamIndex): TeamIndex => (t === 0 ? 1 : 0);
  const out: MatchOutcome = {
    finalScore,
    result: 'unknown',
    matchResultCode: code,
    complete: code !== undefined,
    abandoned: code === MATCH_RESULT_ABANDONED,
  };
  if (code === MATCH_RESULT_WIN || code === MATCH_RESULT_LOSS) {
    out.result = code === MATCH_RESULT_WIN ? 'win' : 'loss';
    if (recordingTeam !== undefined)
      out.winnerTeam = code === MATCH_RESULT_WIN ? recordingTeam : other(recordingTeam);
    else if (finalScore[0] !== finalScore[1]) out.winnerTeam = finalScore[0] > finalScore[1] ? 0 : 1;
    return out;
  }
  if (out.abandoned) return out;
  // no (known) matchresult: decide from the score when a team has reached the win target
  out.winnerTeam = decidedWinner(finalScore, last.roundsPerMatch, last.roundsPerMatchOvertime);
  if (out.winnerTeam !== undefined && recordingTeam !== undefined)
    out.result = out.winnerTeam === recordingTeam ? 'win' : 'loss';
  return out;
}
