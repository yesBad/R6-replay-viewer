/**
 * Replay identity for the library (unit 76): season, build code and parser support of a match, and a summary for
 * matches the parser could not summarise, so they stay listed (`format: 'unsupported'` + `formatReason`).
 *
 * The format rules are the parser's (unit 138): `formatSupport` from `@r6/rec-parser` decides `full | legacy |
 * unsupported`, its reason and season from the header's version, build code and container version, exactly as
 * `summarizeMatch` does. A summary that already carries `format` (the parser's own) wins.
 */
import path from 'node:path';
import { mapName } from '@r6/game-data';
import {
  chainScores,
  chainStartingScores,
  formatSupport,
  KNOWN_CONTAINER_VERSIONS,
  matchProfile,
  openRecProbe,
  type ReplayIdentity,
  type RoundHeaderSummary,
  summarizeRound,
  UnsupportedReplayError,
} from '@r6/rec-parser';
import type { MatchSummary, ReplayFormatSupport, RoundSummary } from '@r6/shared';
import type { MatchFolder } from './folders';

/** Header identity of one round: `version`, build `code` and container version (`u32` after the magic). */
export type ReplayIdent = ReplayIdentity;

/**
 * Header identity of one round (header-only probe; reads an unknown container's version / code too). Throws for
 * a file that is not a replay and for a known layout whose header does not read (truncated, corrupt), so the
 * caller tries the next round.
 */
export async function readRecIdent(file: string): Promise<ReplayIdent> {
  const p = await openRecProbe(file);
  const knownLayout =
    p.containerVersion !== undefined && KNOWN_CONTAINER_VERSIONS.includes(p.containerVersion);
  if (!p.magic || (knownLayout && !p.header) || p.containerVersion === undefined)
    throw new UnsupportedReplayError(`${path.basename(file)}: ${p.error ?? 'replay header is unreadable'}`);
  return { version: p.version ?? '', code: p.code, containerVersion: p.containerVersion };
}

/** The library's format fields of a match. */
export interface LibraryFormat {
  format: ReplayFormatSupport;
  formatReason?: string;
  season?: string;
}

/** Library format, reason and season of a header identity: the parser's `formatSupport`, nothing added. */
export function formatOfIdent(id: ReplayIdent): LibraryFormat {
  const p = formatSupport(id);
  const out: LibraryFormat = { format: p.support };
  if (p.reason) out.formatReason = p.reason;
  if (p.season) out.season = p.season;
  return out;
}

export function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split('\n')[0];
}

/**
 * Adds season, code and format to a summary (keeps whatever the parser already set). The first readable round
 * header gives the code and container version when the summary lacks the code or the format.
 */
export async function identifySummary(
  s: MatchSummary,
  readIdent: (file: string) => Promise<ReplayIdent> = readRecIdent,
): Promise<MatchSummary> {
  const out: MatchSummary = { ...s };
  let containerVersion: number | undefined;
  if (out.code === undefined || out.format === undefined) {
    for (const r of s.rounds) {
      try {
        const id = await readIdent(r.file);
        // the container version only describes the summary's identity when it is the same round's
        if (!s.version || id.version === s.version) containerVersion = id.containerVersion;
        if (out.code === undefined && id.code) out.code = id.code;
        if (!out.version && id.version) out.version = id.version;
        break;
      } catch {
        /* unreadable round header: try the next round */
      }
    }
  }
  const f = formatOfIdent({ version: out.version ?? '', code: out.code, containerVersion });
  if (out.season === undefined && f.season) out.season = f.season;
  if (out.format === undefined) {
    out.format = f.format;
    if (f.formatReason) out.formatReason = f.formatReason;
  }
  return out;
}

/** Start time from a `Match-YYYY-MM-DD_HH-mm-ss-…` folder name (local time), else undefined. */
export function startFromMatchId(matchId: string): number | undefined {
  const m = /^Match-(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)/i.exec(matchId);
  if (!m) return undefined;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/**
 * Summary of a match whose `summarizeMatch` failed: rounds whose header still reads are summarised, the others
 * are listed from their files. `format` is `unsupported` when no round header reads, else the parser's
 * `matchProfile` of the rounds that read. `formatReason` keeps the failure: after it the profile's reason for a
 * `full` match, before it for a `legacy` / `unsupported` one. Season and code come from the first readable round.
 */
export async function fallbackSummary(
  mf: MatchFolder,
  source: MatchSummary['source'],
  error: unknown,
  readRound: (file: string, roundIndex: number) => Promise<RoundHeaderSummary> = summarizeRound,
): Promise<MatchSummary> {
  const reason = errorText(error);
  const read = await Promise.all(
    mf.files.map((f, i) =>
      readRound(path.join(mf.folder, f.name), i).then(
        (r): RoundHeaderSummary | undefined => r,
        () => undefined,
      ),
    ),
  );
  const ok = read.filter((r): r is RoundHeaderSummary => !!r);
  // before Y9S4: winners from the score chain of adjacent readable rounds (unit 142), then from the round
  // before by number where the chain does not reach (unit 144)
  chainScores(ok);
  chainStartingScores(read);
  const rounds: RoundSummary[] = mf.files.map(
    (f, i) =>
      read[i]?.summary ?? {
        roundIndex: i,
        roundNumber: i,
        file: path.join(mf.folder, f.name),
        size: f.size,
        startTime: 0,
        endTime: 0,
        durationSec: 0,
        scoresAfter: [0, 0],
        operators: [],
      },
  );
  const first = ok[0];
  const last = ok[ok.length - 1];
  const start =
    first?.header.startTime || startFromMatchId(mf.matchId) || Math.min(...mf.files.map((f) => f.mtimeMs));
  const worldId = first?.header.worldId ?? '0';
  const version = first?.header.version ?? '';
  // the rounds' own profiles (summarizeRound), combined as summarizeMatch does
  const profile = ok.length ? matchProfile(ok.map((r) => r.profile)) : undefined;
  const code = first?.header.code || first?.profile.code;
  let format: ReplayFormatSupport = 'unsupported';
  let formatReason = reason;
  if (profile) {
    format = profile.support;
    const bad = rounds.length - ok.length;
    const failure = bad ? `${bad} of ${rounds.length} round(s) unreadable: ${reason}` : reason;
    // a full match leads with the failure, a legacy / unsupported one with why it is not full
    const parts = format === 'full' ? [failure, profile.reason] : [profile.reason, failure];
    formatReason = parts.filter((x): x is string => !!x).join('; ');
  } else if (error instanceof UnsupportedReplayError) formatReason = error.message;
  const finalScore: [number, number] = last ? last.header.finalScores : [0, 0];
  const rec = last?.players.find((p) => p.isRecordingPlayer);
  const summary: MatchSummary = {
    matchId: mf.matchId,
    folder: mf.folder,
    date: new Date(start).toISOString(),
    startTime: start,
    worldId,
    mapName: first ? mapName(worldId) : 'Unreadable replay',
    gameModeId: first?.header.gameModeId ?? '0',
    matchType: first?.header.matchType ?? 0,
    version,
    teamNames: first?.header.teamNames ?? ['Team 1', 'Team 2'],
    finalScore,
    result: 'unknown',
    durationSec: first && last ? Math.max(0, (last.header.endTime - first.header.startTime) / 1000) : 0,
    players: last?.players ?? [],
    rounds,
    archived: source === 'archive',
    totalBytes: mf.files.reduce((s, f) => s + f.size, 0),
    source,
    format,
    formatReason,
  };
  if (rec) summary.recordingPlayer = { playerId: rec.playerId, name: rec.name, teamIndex: rec.teamIndex };
  if (first?.profile.season) summary.season = first.profile.season;
  if (code) summary.code = code;
  return summary;
}

/** A clear message for a round that fails to parse (truncated / damaged file, unsupported format). */
export function roundErrorMessage(
  e: unknown,
  file: string,
  m?: Pick<MatchSummary, 'format' | 'formatReason'>,
): string {
  const msg = errorText(e);
  const name = path.basename(file);
  if (e instanceof UnsupportedReplayError || (e as { name?: string })?.name === 'UnsupportedReplayError')
    return `This replay's format is not supported: ${msg} (${name})`;
  if (m?.format === 'unsupported')
    return `This replay's format is not supported: ${m.formatReason ?? msg} (${name})`;
  const errName = (e as { name?: string } | undefined)?.name ?? '';
  if (
    errName === 'RangeError' ||
    /read past end|out of (range|bounds)|outside the bounds|unexpected end|truncat/i.test(msg)
  )
    return `${name} is incomplete or damaged (${msg}); the match's other rounds can still be opened`;
  return msg;
}
