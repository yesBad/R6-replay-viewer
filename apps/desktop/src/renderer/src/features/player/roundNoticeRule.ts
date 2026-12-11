/**
 * When the player shows the "no player positions" notice (unit 139, component ./RoundNotice.tsx). A round
 * without position samples plays as the map with nobody moving: legacy replays (the format holds no tracks),
 * a header-only truncated file, or a full decode that found nothing (an unverified build). The kill feed,
 * timeline, scoreboard and clock still work, and the notice says so.
 */
import type { MatchSummary, RoundData } from '@r6/shared';
import {
  cleanReason,
  type FormatInfo,
  type FormatLevel,
  formatLevel,
  LEGACY_MISSING,
  seasonLabel,
} from '../library/replayFormat';

export interface RoundNoticeModel {
  level: Exclude<FormatLevel, 'full'> | 'truncated' | 'empty';
  title: string;
  body: string;
  /** Parser detail (versions, builds, file layout): no player names. */
  reason?: string;
}

const STILL_WORKS = 'The kill feed, timeline markers, scoreboard and round clock still work.';

/** True when any player has at least one position sample. */
export function hasPositions(round: Pick<RoundData, 'tracks'>): boolean {
  return round.tracks.some((t) => t.t.length > 0 && t.pos.length >= 3);
}

/** The round's format: its own diagnostics, else the match's (a round parsed before phase 5 has neither). */
export function roundFormat(
  round: Pick<RoundData, 'diagnostics'>,
  match?: Pick<MatchSummary, 'format' | 'formatReason'> | null,
): FormatInfo {
  const d = round.diagnostics;
  if (d.format) return { format: d.format, formatReason: d.formatReason };
  if (match?.format) return { format: match.format, formatReason: match.formatReason };
  return { formatReason: d.formatReason };
}

/** The notice for a round without position tracks; null when players move. */
export function roundNotice(
  round: Pick<RoundData, 'tracks' | 'diagnostics' | 'header'>,
  match?: Pick<MatchSummary, 'format' | 'formatReason'> | null,
): RoundNoticeModel | null {
  if (hasPositions(round)) return null;
  const fmt = roundFormat(round, match);
  const level = formatLevel(fmt);
  const season = seasonLabel(round.header);
  const of = season ? `This ${season} replay` : 'This replay';
  if (level === 'legacy')
    return {
      level,
      title: 'Older replay: no player movement',
      body: `${of} uses an older recording format without ${LEGACY_MISSING.join(', ')}. ${STILL_WORKS}`,
      reason: cleanReason(fmt.formatReason),
    };
  const cut = round.diagnostics.truncated;
  if (cut && cut.frameData === 'none')
    return {
      level: 'truncated',
      title: 'Incomplete replay file',
      body: `This round's file ends before any frame data, so it holds no player positions. ${STILL_WORKS}`,
      reason: cleanReason(cut.reason),
    };
  if (level === 'unsupported')
    return {
      level,
      title: 'Replay format not supported',
      body: `${of} uses a recording format the viewer cannot fully read: no player positions. ${STILL_WORKS}`,
      reason: cleanReason(fmt.formatReason),
    };
  return {
    level: level === 'unverified' ? 'unverified' : 'empty',
    title: 'No player positions in this round',
    body:
      level === 'unverified'
        ? `${of} comes from a game build the viewer was not checked against, and no player positions were decoded. ${STILL_WORKS}`
        : `No player positions were decoded for this round. ${STILL_WORKS}`,
    reason: cleanReason(fmt.formatReason),
  };
}
