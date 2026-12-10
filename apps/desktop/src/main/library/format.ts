/**
 * Replay identity for the library (unit 76): season, build code and parser support of a match, and a summary for
 * matches the parser could not summarise, so they stay listed (`format: 'unsupported'` + `formatReason`).
 *
 * Format until unit 78's detection lands in `@r6/rec-parser` (a summary that already carries `format` wins):
 *   - a `UnsupportedReplayError` (or any failure) while summarising → `unsupported`, with its message;
 *   - a season before Siege X (Y10S1) → `legacy` when `isLegacyFormat` claims it (unit 79), else `unsupported`;
 *   - anything else → `full`.
 */
import path from 'node:path';
import { mapName } from '@r6/game-data';
import {
  chainStartingScores,
  isLegacyFormat,
  openRecHeader,
  parseGameVersion,
  type RoundHeaderSummary,
  summarizeRound,
  UnsupportedReplayError,
} from '@r6/rec-parser';
import type { MatchSummary, ReplayFormatSupport, RoundSummary } from '@r6/shared';
import type { MatchFolder } from './folders';

/** First season whose `.rec` layout the parser reads (Siege X). */
const SIEGE_X = { year: 10, season: 1 };

export interface ReplayIdent {
  version: string;
  code?: number;
}

/** Header `version` + `code` of one round (header-only read). */
export async function readRecIdent(file: string): Promise<ReplayIdent> {
  const h = await openRecHeader(file);
  const kv = (k: string) => h.kv.find(([key]) => key === k)?.[1];
  const code = Number(kv('code'));
  return { version: kv('version') ?? '', code: Number.isInteger(code) && code > 0 ? code : undefined };
}

export function formatOfVersion(
  version: string,
  code?: number,
): { format: ReplayFormatSupport; formatReason?: string } {
  const v = parseGameVersion(version);
  if (!v) return { format: 'full' };
  if (v.year * 10 + v.season >= SIEGE_X.year * 10 + SIEGE_X.season) return { format: 'full' };
  if (isLegacyFormat({ version, code }))
    return {
      format: 'legacy',
      formatReason: `${v.id} replay (before Siege X): players, kill feed and score only`,
    };
  return {
    format: 'unsupported',
    formatReason: `${v.id} replay: formats before Siege X (Y10S1) are not supported yet`,
  };
}

export function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split('\n')[0];
}

/** Adds season, code and format to a summary (keeps whatever the parser already set). */
export async function identifySummary(
  s: MatchSummary,
  readIdent: (file: string) => Promise<ReplayIdent> = readRecIdent,
): Promise<MatchSummary> {
  const out: MatchSummary = { ...s };
  if (out.code === undefined) {
    for (const r of s.rounds) {
      try {
        const id = await readIdent(r.file);
        if (id.code) out.code = id.code;
        if (!out.version && id.version) out.version = id.version;
        break;
      } catch {
        /* unreadable round header: try the next round */
      }
    }
  }
  if (out.season === undefined) {
    const v = parseGameVersion(out.version ?? '');
    if (v) out.season = v.id;
  }
  if (out.format === undefined) {
    const f = formatOfVersion(out.version ?? '', out.code);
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
 * are listed from their files. `format` is `unsupported` when no round header reads, else the version's format
 * with the failure in `formatReason`.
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
  // pre-Y9S4 headers carry no starting scores: winners from the round before (unit 144)
  chainStartingScores(read);
  const ok = read.filter((r): r is RoundHeaderSummary => !!r);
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
  const code = first?.header.code || undefined;
  const v = parseGameVersion(version);
  let format: ReplayFormatSupport = 'unsupported';
  let formatReason = reason;
  if (first) {
    const f = formatOfVersion(version, code);
    format = f.format;
    const bad = rounds.length - ok.length;
    formatReason =
      f.formatReason ?? (bad ? `${bad} of ${rounds.length} round(s) unreadable: ${reason}` : reason);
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
  if (v) summary.season = v.id;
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
