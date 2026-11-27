/**
 * Round / match assembly. OWNER: unit 05.
 *   parseRound(file | bytes)      container → decoders (isolated, dependency order) → assembleRound
 *   parseRoundCached(file, cache) the same through the disk cache (serialize/)
 *   parseMatchFolder(folder)      every round of a match + header summary, outcome and match stats
 * Pure join / inference logic lives in assemble.ts; the decoder runner in decoders.ts.
 */
import type { DecoderReport, MatchStats, MatchSummary, RoundData, RoundHeader, TeamIndex } from '@r6/shared';
import { computeMatchStats } from '@r6/shared';
import type { DecodeContext, DecoderName, ParseOptions } from '../contracts';
import { readContainer, readHeader } from '../core/container';
import { PacketStream } from '../core/PacketStream';
import { headerFromKV, listRoundFiles, summarizeMatch } from '../core/summary';
import { zstdBackend } from '../core/zstd';
import { createRoundCache, type RoundCache } from '../serialize';
import { assembleRound } from './assemble';
import { DECODER_ORDER, type DecoderTable, round1, runDecoders } from './decoders';
import { type MatchOutcome, matchOutcome } from './outcome';

export { type AssemblyInput, assembleRound, inferAttackerTeam, inferPhases, inferRoundEnd } from './assemble';
export {
  DECODER_ORDER,
  DEFAULT_DECODERS,
  type DecoderResults,
  type DecoderTable,
  emptyResults,
  runDecoders,
} from './decoders';
export {
  decidedWinner,
  MATCH_RESULT_ABANDONED,
  MATCH_RESULT_LOSS,
  MATCH_RESULT_WIN,
  type MatchOutcome,
  matchOutcome,
  roundWinner,
} from './outcome';
export { isPlainData, plainify } from './plain';

async function loadBytes(input: string | Uint8Array): Promise<Uint8Array> {
  if (typeof input !== 'string') return input;
  const fs = await import('node:fs/promises');
  const b = await fs.readFile(input);
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

function makeContext(kv: [string, string][]): DecodeContext {
  const { header, players } = headerFromKV(kv);
  return {
    header,
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
  };
}

const allDisabled = (opts: ParseOptions) =>
  DECODER_ORDER.every((n: DecoderName) => opts.decoders?.[n] === false);

/** Assemble a round from an opened PacketStream (decoders injectable for tests / tools). */
export function parseRoundFromStream(
  ps: PacketStream,
  opts: ParseOptions & { file?: string; containerReport?: DecoderReport } = {},
  decoders?: Partial<DecoderTable>,
): RoundData {
  const ctx = makeContext(ps.header);
  const { results, reports } = runDecoders(ps, ctx, opts, decoders);
  return assembleRound({
    file: opts.file ?? '<memory>',
    header: ctx.header,
    players: ctx.players,
    duration: ps.duration,
    results,
    reports: opts.containerReport ? { container: opts.containerReport, ...reports } : reports,
    pawnToPlayer: ctx.pawnToPlayer,
    playerEntityToPlayer: ctx.playerEntityToPlayer,
    playerIndexById: ctx.playerIndexById,
    warnings: ctx.warnings,
    matchId: opts.matchId,
    roundIndex: opts.roundIndex,
  });
}

/** A RoundData with header, players and summary fields only (no frame data). */
function headerOnlyRound(
  file: string,
  kv: [string, string][],
  opts: ParseOptions,
  container: DecoderReport,
  duration?: number,
): RoundData {
  const ctx = makeContext(kv);
  const reports: Record<string, DecoderReport> = { container };
  for (const n of DECODER_ORDER) reports[n] = { ok: true, ms: 0, note: 'skipped (no frame data)' };
  if (!container.ok) ctx.warnings.push(`container: ${container.note}`);
  return assembleRound({
    file,
    header: ctx.header,
    players: ctx.players,
    duration: duration ?? Math.max(0, (ctx.header.endTime - ctx.header.startTime) / 1000),
    reports,
    warnings: ctx.warnings,
    matchId: opts.matchId,
    roundIndex: opts.roundIndex,
  });
}

/**
 * Parse one `.rec` round. Each decoder is isolated (failures are reported in `diagnostics.decoders`).
 * When the frame stream cannot be read, a header-only round is returned (`diagnostics.decoders.container.ok`
 * = false); only an unreadable KV header throws. With every decoder disabled the frame stream is skipped.
 */
export async function parseRound(input: string | Uint8Array, opts: ParseOptions = {}): Promise<RoundData> {
  const file = typeof input === 'string' ? input : '<memory>';
  const t0 = performance.now();
  const bytes = await loadBytes(input);
  if (allDisabled(opts)) {
    const h = readHeader(bytes);
    return headerOnlyRound(file, h.kv, opts, {
      ok: true,
      ms: round1(performance.now() - t0),
      note: 'header only',
    });
  }
  let ps: PacketStream;
  try {
    ps = new PacketStream(readContainer(bytes));
  } catch (e) {
    const h = readHeader(bytes); // throws when even the header is unreadable
    const note = `frame stream unreadable: ${e instanceof Error ? e.message : String(e)}`;
    return headerOnlyRound(file, h.kv, opts, { ok: false, ms: round1(performance.now() - t0), note });
  }
  const containerReport: DecoderReport = {
    ok: true,
    ms: round1(performance.now() - t0),
    note: `${(bytes.length / 1048576).toFixed(1)} MB, ${(ps.frames.data.length / 1048576).toFixed(1)} MB frames (${zstdBackend()})`,
  };
  return parseRoundFromStream(ps, { ...opts, file, containerReport });
}

export interface CachedParseOptions extends ParseOptions {
  /** Disk cache (or its directory). Full parses only: rounds parsed with disabled decoders are not cached. */
  cache?: RoundCache | string;
}

export interface CachedParseResult {
  round: RoundData;
  cached: boolean;
  ms: number;
}

function cacheOf(c: RoundCache | string | undefined): RoundCache | undefined {
  return typeof c === 'string' ? createRoundCache(c) : c;
}

async function parseWithCache(
  file: string,
  opts: CachedParseOptions,
  cache?: RoundCache,
): Promise<CachedParseResult> {
  const t0 = performance.now();
  const usable = cache && !DECODER_ORDER.some((n) => opts.decoders?.[n] === false);
  if (usable) {
    const hit = await cache.get(file);
    if (hit) {
      if (opts.matchId !== undefined) hit.matchId = opts.matchId;
      if (opts.roundIndex !== undefined) hit.roundIndex = opts.roundIndex;
      return { round: hit, cached: true, ms: round1(performance.now() - t0) };
    }
  }
  const round = await parseRound(file, opts);
  if (usable && round.diagnostics.decoders.container?.ok !== false)
    await cache
      .put(file, round)
      .catch((e) => round.diagnostics.warnings.push(`cache: write failed: ${String(e)}`));
  return { round, cached: false, ms: round1(performance.now() - t0) };
}

/** parseRound through the disk cache (a hit skips decompression and decoding entirely). */
export async function parseRoundCached(file: string, opts: CachedParseOptions = {}): Promise<RoundData> {
  return (await parseWithCache(file, opts, cacheOf(opts.cache))).round;
}

export interface MatchParseOptions extends CachedParseOptions {
  /** Library source recorded in the summary. */
  source?: MatchSummary['source'];
  /** Progress callback after each round. */
  onRound?: (info: { index: number; total: number; file: string; ms: number; cached: boolean }) => void;
}

export interface ParsedMatch {
  summary: MatchSummary;
  rounds: RoundData[];
  /** Match statistics over all rounds (computeMatchStats). */
  stats?: MatchStats;
  /** Winner / completeness from the headers (`matchresult` of the final round file). */
  outcome?: MatchOutcome;
  /** Parse time per round in file order (ms) and whether it came from the cache. */
  timings?: { totalMs: number; rounds: { file: string; ms: number; cached: boolean }[] };
}

/**
 * Parse every round of a match folder, in file order (sequentially: each round decompresses 30–90 MB).
 * The summary is the header summary (summarizeMatch) with the match result corrected from `matchresult`
 * and missing per-round attacker teams filled from the parsed rounds.
 */
export async function parseMatchFolder(folder: string, opts: MatchParseOptions = {}): Promise<ParsedMatch> {
  const t0 = performance.now();
  const summary = await summarizeMatch(folder, opts.source);
  const files = await listRoundFiles(folder);
  const cache = cacheOf(opts.cache);
  const rounds: RoundData[] = [];
  const timings: { file: string; ms: number; cached: boolean }[] = [];
  for (let i = 0; i < files.length; i++) {
    const r = await parseWithCache(files[i], { ...opts, roundIndex: i, matchId: summary.matchId }, cache);
    rounds.push(r.round);
    timings.push({ file: files[i], ms: r.ms, cached: r.cached });
    opts.onRound?.({ index: i, total: files.length, file: files[i], ms: r.ms, cached: r.cached });
  }

  const headers: RoundHeader[] = rounds.map((r) => r.header);
  const recTeam: TeamIndex | undefined = summary.recordingPlayer?.teamIndex;
  const outcome = matchOutcome(headers, recTeam);
  summary.result = outcome.result;
  summary.finalScore = outcome.finalScore;
  // winners stay header-derived (score delta = ground truth); attackers are often unknown from the
  // header operator sides, so take the assembly's inference (decoded / spawn times)
  summary.rounds.forEach((rs, i) => {
    const r = rounds[i];
    if (r) rs.attackerTeam ??= r.attackerTeam;
  });
  summary.mapKey ??= rounds[0]?.mapKey;
  return {
    summary,
    rounds,
    stats: computeMatchStats(rounds),
    outcome,
    timings: { totalMs: round1(performance.now() - t0), rounds: timings },
  };
}
