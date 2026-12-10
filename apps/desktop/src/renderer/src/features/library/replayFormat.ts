/**
 * What a replay's format lets the viewer show (unit 139). Pure helpers over the parser support the main process
 * puts on `MatchSummary` (`season`, `format`, `formatReason`) and on a round (`diagnostics.format`,
 * `diagnostics.formatReason`), turned into the library badges, the match-detail notice and the player notice.
 *
 * Levels:
 *  - `full`: a verified build: everything plays. No badge, no notice.
 *  - `unverified`: decoded with the full parser, but this build (or season) was not checked on real replays:
 *    the parser's `formatReason` says which layout it used. Usually complete; parts may be missing.
 *  - `legacy`: read by the legacy parser: header, players, kill feed, plant / defuse, clock and winner only.
 *  - `unsupported`: the rounds do not parse; the match stays listed with what its headers hold.
 *  - `damaged`: a full format whose summary failed (main's `fallbackSummary` puts the error into
 *    `formatReason`): some rounds may not open, the others play.
 *
 * The parser's reasons hold versions, builds and layouts; a summary failure's reason is an error message, which
 * can name a file: `cleanReason` cuts every path to its file name, so no Windows user name (and no player name:
 * neither kind of reason holds one) reaches these texts, and "Hide player names" needs nothing more.
 */
import type { ReplayFormatSupport } from '@r6/shared';
import type { Badge } from './model';

export type FormatLevel = 'full' | 'unverified' | 'damaged' | 'legacy' | 'unsupported';

/** The format fields of a match summary or of a round's diagnostics. */
export interface FormatInfo {
  format?: ReplayFormatSupport;
  formatReason?: string;
}

/** What plays from a legacy replay, and what its format does not hold. */
export const LEGACY_SHOWS = ['players', 'kill feed', 'plant / defuse', 'round clock', 'winner'] as const;
export const LEGACY_MISSING = ['player positions', 'weapons', 'devices', 'health', 'destruction'] as const;

/**
 * `full` with a reason: the parser's own reasons for a full format all say what was not verified
 * (rec-parser `formatSupport`); any other reason is a summary failure (`damaged`). No format (a cache written
 * before phase 5) is `full`.
 */
export function formatLevel(f: FormatInfo | undefined): FormatLevel {
  const format = f?.format ?? 'full';
  if (format !== 'full') return format;
  if (!f?.formatReason) return 'full';
  return /verified/i.test(f.formatReason) ? 'unverified' : 'damaged';
}

/**
 * Windows paths (`C:\…`, `C:/…`, `\\server\…`, `file:///C:/…`) up to a quote, comma, semicolon, `)` or line end:
 * Windows folders hold spaces (`My Games`, a user name), so the match runs on and only the text after the last
 * separator is kept (the file name, and any message words after it).
 */
const WIN_PATH_RE = /(?:file:\/\/\/?)?(?:[A-Za-z]:[\\/]|\\\\)[^'"`\r\n,;)]*/g;
/** POSIX paths (`/home/…/R01.rec`): at least two segments, not inside a word (`1/2`, `plant / defuse` stay). */
const POSIX_PATH_RE = /(?<![\w.])\/(?=[^\s/]+\/)[^\s'"`,;)]*/g;

const lastSegment = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? '';

/** A reason fit to show: every path becomes its last segment (`C:\Users\x\R01.rec` → `R01.rec`). */
export function cleanReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  return reason.replace(WIN_PATH_RE, lastSegment).replace(POSIX_PATH_RE, lastSegment);
}

/** `Y11S3` from `season`, else from a `Y11S3_Alpha04`-style version string; undefined when neither has one. */
export function seasonLabel(m: { season?: string; version?: string }): string | undefined {
  if (m.season) return m.season;
  const v = /^Y(\d{1,2})S(\d)/i.exec(m.version ?? '');
  return v ? `Y${Number(v[1])}S${v[2]}` : undefined;
}

const BADGE: Record<Exclude<FormatLevel, 'full'>, Omit<Badge, 'title'>> = {
  legacy: { key: 'format-legacy', label: 'Partial', tone: 'yellow' },
  unsupported: { key: 'format-unsupported', label: 'Unsupported', tone: 'accent' },
  unverified: { key: 'format-unverified', label: 'Unverified', tone: 'info' },
  damaged: { key: 'format-damaged', label: 'Read errors', tone: 'accent' },
};

const BADGE_TITLE: Record<Exclude<FormatLevel, 'full'>, string> = {
  legacy: `Older replay format: ${LEGACY_SHOWS.join(', ')} only (no ${LEGACY_MISSING.join(', ')})`,
  unsupported: 'This replay format cannot be played yet',
  unverified: 'Decoded with the closest known layout: this build was not checked on real replays',
  damaged: 'Some rounds of this match could not be read',
};

/** Library badges of a match's format: the season chip, then one for anything but a verified full format. */
export function formatBadges(m: FormatInfo & { season?: string; version?: string }): Badge[] {
  const out: Badge[] = [];
  const season = seasonLabel(m);
  if (season) out.push({ key: 'season', label: season, tone: 'slate', title: m.version || season });
  const level = formatLevel(m);
  if (level !== 'full') {
    const clean = cleanReason(m.formatReason);
    const reason = clean ? `\n${clean}` : '';
    out.push({ ...BADGE[level], title: `${BADGE_TITLE[level]}${reason}` });
  }
  return out;
}

export interface FormatNotice {
  level: Exclude<FormatLevel, 'full'>;
  title: string;
  /** One or two sentences on what plays and what is missing. */
  body: string;
  /** The reason (versions, builds, layouts, or a read error with paths cut to file names): a detail line. */
  reason?: string;
}

/** The match-detail notice for a match whose format is not a verified full one; null when it is. */
export function matchFormatNotice(
  m: FormatInfo & { season?: string; version?: string },
): FormatNotice | null {
  const level = formatLevel(m);
  if (level === 'full') return null;
  const season = seasonLabel(m);
  const of = season ? `This ${season} replay` : 'This replay';
  const reason = cleanReason(m.formatReason);
  if (level === 'legacy')
    return {
      level,
      title: 'Older replay: partial playback',
      body: `${of} uses an older recording format. The viewer plays its ${LEGACY_SHOWS.join(', ')}. The format does not hold ${LEGACY_MISSING.join(', ')}: the 3D view shows the map without moving players.`,
      reason,
    };
  if (level === 'unsupported')
    return {
      level,
      title: 'Replay format not supported',
      body: `${of} uses a recording format the viewer cannot read yet: its rounds will not open. The match stays listed with what its file headers hold.`,
      reason,
    };
  if (level === 'damaged')
    return {
      level,
      title: 'Some rounds could not be read',
      body: `${of} could not be read completely. A round that does not open says why; the others play normally.`,
      reason,
    };
  return {
    level,
    title: 'Unverified game build',
    body: `${of} comes from a game build the viewer was not checked against. It plays with the closest known layout; some players, weapons, devices or effects may be missing or wrong.`,
    reason,
  };
}
