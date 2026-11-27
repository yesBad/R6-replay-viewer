/** Round switching (U menu, auto-advance). */
import type { MatchDetail, RoundData, RoundRef, RoundSummary } from '@r6/shared';
import { navigate, useScreenStore } from '../../screens';

/** Rounds of the match in file order. */
export function matchRounds(match: MatchDetail | null | undefined): RoundSummary[] {
  return match ? [...match.rounds].sort((a, b) => a.roundIndex - b.roundIndex) : [];
}

/** The round after `round` in its match, if any. */
export function nextRoundRef(match: MatchDetail | null | undefined, round: RoundData): RoundRef | undefined {
  if (!match || match.matchId !== round.matchId) return undefined;
  const next = matchRounds(match).find((r) => r.roundIndex > round.roundIndex);
  return next ? { matchId: match.matchId, roundIndex: next.roundIndex } : undefined;
}

/**
 * Open another round in the player via `navigate('player', …)`. When already in the player, the
 * history is restored to what it was before the call (a replace, not a push), so Esc still returns to
 * where the player was opened from rather than stepping back through rounds; restoring the saved array
 * also stays correct when navigate's 20-entry cap trimmed the oldest entry.
 */
export function switchRound(ref: RoundRef): void {
  const before = useScreenStore.getState();
  navigate('player', { round: ref });
  if (before.screen === 'player') useScreenStore.setState({ history: before.history });
}
