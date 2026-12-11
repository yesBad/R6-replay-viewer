/**
 * Round / match assembly. OWNER: unit 05.
 *   parseRound(file | bytes)      container → decoders (isolated, dependency order) → assembleRound
 *   parseRoundCached(file, cache) the same through the disk cache (serialize/)
 *   parseMatchFolder(folder)      every round of a match + header summary, outcome and match stats
 * Pure join / inference logic lives in assemble.ts; the decoder runner in decoders.ts.
 */
import type {
  DecoderReport,
  MatchStats,
  MatchSummary,
  ReplayFormatSupport,
  RoundData,
  RoundHeader,
  RoundTruncation,
  TeamIndex,
} from '@r6/shared';
import { computeMatchStats } from '@r6/shared';
import { collectFacts } from '../channels/properties';
import type { DecodeContext, DecoderName, ParseOptions } from '../contracts';
import { describeDamage, inspectHeader, readContainer } from '../core/container';
import { CHANNEL, PacketStream } from '../core/PacketStream';
import {
  type FormatSupport,
  formatSupport,
  identityFromKV,
  type ProfileResolution,
  profileFor,
  unsupportedError,
} from '../core/profiles';
import { headerFromKV, listRoundFiles, summarizeMatch } from '../core/summary';
import { UnsupportedReplayError } from '../core/version';
import { zstdBackend } from '../core/zstd';
import { parseLegacyRound, readLegacyHeader } from '../legacy';
import { previousRoundScores } from '../legacy/previous';
import { createRoundCache, type RoundCache } from '../serialize';
import { assembleRound } from './assemble';
import { hasStartingScores, idByProfileOf, legacyBodyRound, mergeBodyPlayers } from './bodyPlayers';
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

function makeContext(kv: [string, string][], profile?: ProfileResolution): DecodeContext {
  const { header, players } = headerFromKV(kv);
  return {
    header,
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
    profile,
  };
}

/**
 * A profile whose header lists only some players (Y9S3, `bodyPlayers`): add the players the legacy reader
 * finds in the body, and its starting scores when the header has none (unit 137). Header players keep their
 * indices. When the legacy reader fails, the round is decoded with the header players and a warning.
 */
function addBodyPlayers(
  ctx: DecodeContext,
  bytes: Uint8Array,
  profile: ProfileResolution,
  ps?: PacketStream,
): void {
  const lg = legacyBodyRound(bytes);
  if (!lg.round) {
    ctx.warnings.push(
      `players: the ${profile.id} header lists ${ctx.players.length} players and the body players did not read (${lg.error})`,
    );
    return;
  }
  // without frames (a header-only round) the body players keep the ids the body gives them
  const records = ps?.byType(CHANNEL.properties) ?? [];
  const idByProfile =
    ps && records.length ? idByProfileOf(collectFacts(ps.static(CHANNEL.properties), records)) : undefined;
  const { players, added } = mergeBodyPlayers(ctx.players, lg.round.players, {
    idByProfile,
    recordingPlayerId: ctx.header.recordingPlayerId,
  });
  ctx.players = players;
  ctx.playerIndexById = Object.fromEntries(
    players.filter((p) => p.playerId !== '0').map((p) => [p.playerId, p.index]),
  );
  if (!hasStartingScores(ctx.header)) ctx.header.startingScores = [...lg.round.header.startingScores];
  if (added)
    ctx.warnings.push(
      `players: ${added} player(s) added from the body records (the ${profile.id} header lists ${players.length - added}; legacy reader, ${lg.ms} ms)`,
    );
}

const allDisabled = (opts: ParseOptions) =>
  DECODER_ORDER.every((n: DecoderName) => opts.decoders?.[n] === false);

const baseName = (file: string) => file.replace(/\\/g, '/').split('/').pop() || file;

/** Record the version profile (and the truncation, if any) in a round's diagnostics. */
function withProfile(round: RoundData, profile: FormatSupport, truncated?: RoundTruncation): RoundData {
  const d = round.diagnostics;
  d.profile ??= profile.id;
  d.format ??= profile.support;
  if (profile.reason) d.formatReason ??= profile.reason;
  if (truncated) d.truncated = truncated;
  return round;
}

/** The damage of a stream's container or frame stream (a truncated file), if any. */
function streamDamage(ps: PacketStream): RoundTruncation | undefined {
  // `container` / `frames` may be absent on stream-like test doubles ({ header, duration })
  const c = ps.container as PacketStream['container'] | undefined;
  if (!c) return undefined;
  if (c.truncated)
    return c.truncated.frameData === 'partial' && !ps.frames?.sections.length
      ? { ...c.truncated, frameData: 'none' }
      : c.truncated;
  if (ps.frames?.truncated)
    return {
      size: c.bytes.length,
      at: c.bytes.length,
      section: 'frame stream',
      frameData: 'partial',
      reason: 'the frame stream ends inside a record',
    };
  return undefined;
}

/**
 * Assemble a round from an opened PacketStream (decoders injectable for tests / tools). The round's version
 * profile goes on the decode context and in `diagnostics.profile`; a truncated container is reported in the
 * container report (`ok: false`), `diagnostics.truncated` and a warning, and one without frame data becomes a
 * header-only round.
 */
export function parseRoundFromStream(
  ps: PacketStream,
  opts: ParseOptions & { file?: string; containerReport?: DecoderReport } = {},
  decoders?: Partial<DecoderTable>,
): RoundData {
  const profile = profileFor(identityFromKV(ps.header, ps.container?.containerVersion));
  const damage = streamDamage(ps);
  let containerReport = opts.containerReport;
  if (damage) {
    containerReport = { ok: false, ms: containerReport?.ms ?? 0, note: describeDamage(damage) };
    if (damage.frameData === 'none')
      return headerOnlyRound(
        opts.file ?? '<memory>',
        ps.header,
        opts,
        containerReport,
        ps.duration || undefined,
        profile,
        damage,
        (ps.container as PacketStream['container'] | undefined)?.bytes,
      );
  }
  const ctx = makeContext(ps.header, profile);
  if (damage) ctx.warnings.push(`container: ${containerReport?.note}`);
  // `container` may be absent on stream-like test doubles
  const bytes = (ps.container as PacketStream['container'] | undefined)?.bytes;
  if (profile.profile?.bodyPlayers && bytes) addBodyPlayers(ctx, bytes, profile, ps);
  const { results, reports } = runDecoders(ps, ctx, opts, decoders);
  const round = assembleRound({
    file: opts.file ?? '<memory>',
    header: ctx.header,
    players: ctx.players,
    duration: ps.duration,
    results,
    reports: containerReport ? { container: containerReport, ...reports } : reports,
    pawnToPlayer: ctx.pawnToPlayer,
    playerEntityToPlayer: ctx.playerEntityToPlayer,
    playerIndexById: ctx.playerIndexById,
    warnings: ctx.warnings,
    matchId: opts.matchId,
    roundIndex: opts.roundIndex,
  });
  return withProfile(round, profile, damage);
}

/** A RoundData with header, players and summary fields only (no frame data). */
function headerOnlyRound(
  file: string,
  kv: [string, string][],
  opts: ParseOptions,
  container: DecoderReport,
  duration?: number,
  profile?: ProfileResolution,
  truncated?: RoundTruncation,
  bytes?: Uint8Array,
): RoundData {
  const ctx = makeContext(kv, profile);
  // a damaged file of a `bodyPlayers` layout still lists every player the body records name
  if (profile?.profile?.bodyPlayers && bytes) addBodyPlayers(ctx, bytes, profile);
  const reports: Record<string, DecoderReport> = { container };
  for (const n of DECODER_ORDER) reports[n] = { ok: true, ms: 0, note: 'skipped (no frame data)' };
  if (!container.ok) ctx.warnings.push(`container: ${container.note}`);
  const round = assembleRound({
    file,
    header: ctx.header,
    players: ctx.players,
    duration: duration ?? Math.max(0, (ctx.header.endTime - ctx.header.startTime) / 1000),
    reports,
    warnings: ctx.warnings,
    matchId: opts.matchId,
    roundIndex: opts.roundIndex,
  });
  return profile ? withProfile(round, profile, truncated) : round;
}

/**
 * Parse one `.rec` round, dispatched on its version profile (`profileFor`, core/profiles.ts):
 *  - `full`: the Siege X decoders. Each decoder is isolated (failures are reported in `diagnostics.decoders`).
 *    When the frame stream cannot be read, a header-only round is returned (`diagnostics.decoders.container.ok`
 *    = false); a truncated file keeps what it holds (`diagnostics.truncated`). With every decoder disabled the
 *    frame stream is skipped.
 *  - `legacy`: `parseLegacyRound` (unit 79).
 *  - `unsupported`: throws `UnsupportedReplayError` (with the version and season), as does a file that is not
 *    a replay (bad magic). A known layout whose KV header is unreadable throws a plain Error.
 */
export async function parseRound(input: string | Uint8Array, opts: ParseOptions = {}): Promise<RoundData> {
  const file = typeof input === 'string' ? input : '<memory>';
  const what = typeof input === 'string' ? baseName(input) : 'replay';
  const t0 = performance.now();
  const bytes = await loadBytes(input);
  const probe = inspectHeader(bytes);
  if (!probe.magic) {
    // Y8S1–Y8S3 single-stream files start with a zstd frame, not `dissect\0` (unit 79).
    let legacy: ReturnType<typeof readLegacyHeader> | undefined;
    try {
      legacy = readLegacyHeader(bytes);
    } catch {
      legacy = undefined;
    }
    const lp = legacy ? profileFor(legacy) : undefined;
    if (!lp || lp.support !== 'legacy') throw new UnsupportedReplayError(`${what}: ${probe.error}`);
    const round = await parseLegacyRound(bytes, {
      file: typeof input === 'string' ? input : undefined,
      matchId: opts.matchId,
      roundIndex: opts.roundIndex,
      previousScores:
        typeof input === 'string' && legacy ? await previousRoundScores(input, legacy.kv) : undefined,
    });
    return withProfile(round, lp);
  }
  const profile = profileFor(probe);
  if (profile.support === 'legacy') {
    const round = await parseLegacyRound(bytes, {
      file: typeof input === 'string' ? input : undefined,
      matchId: opts.matchId,
      roundIndex: opts.roundIndex,
      // before Y9S4 the previous round's score decides the winner when the body's team score does not
      previousScores:
        typeof input === 'string' && probe.header
          ? await previousRoundScores(input, probe.header.kv)
          : undefined,
    });
    return withProfile(round, profile);
  }
  if (profile.support === 'unsupported') throw unsupportedError(profile, what);
  const h = probe.header;
  if (!h) throw new Error(`${what}: replay ${probe.error ?? 'header is unreadable'}`);
  if (allDisabled(opts))
    return headerOnlyRound(
      file,
      h.kv,
      opts,
      { ok: true, ms: round1(performance.now() - t0), note: 'header only' },
      undefined,
      profile,
    );
  let ps: PacketStream;
  try {
    ps = new PacketStream(readContainer(bytes));
  } catch (e) {
    const note = `frame stream unreadable: ${e instanceof Error ? e.message : String(e)}`;
    return headerOnlyRound(
      file,
      h.kv,
      opts,
      { ok: false, ms: round1(performance.now() - t0), note },
      undefined,
      profile,
      undefined,
      bytes,
    );
  }
  const containerReport: DecoderReport = {
    ok: true,
    ms: round1(performance.now() - t0),
    note: `${(bytes.length / 1048576).toFixed(1)} MB, ${(ps.frames.data.length / 1048576).toFixed(1)} MB frames (${zstdBackend()})`,
  };
  return parseRoundFromStream(ps, { ...opts, file, containerReport });
}

/** A header-only round for an unsupported round inside a readable match (header, or identity only). */
async function unsupportedRound(
  file: string,
  opts: ParseOptions,
  e: UnsupportedReplayError,
): Promise<RoundData> {
  const probe = inspectHeader(await loadBytes(file));
  const kv: [string, string][] = probe.header?.kv ?? [['version', probe.version]];
  if (!probe.header && probe.code !== undefined) kv.push(['code', String(probe.code)]);
  const s = formatSupport(probe);
  const support: FormatSupport =
    s.support === 'unsupported' ? s : { ...s, id: 'unsupported', support: 'unsupported', reason: e.message };
  const report = { ok: false, ms: 0, note: `unsupported: ${e.message}` };
  return headerOnlyRound(file, kv, opts, report, undefined, support);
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
  /** Season from the header `version` (`Y11S3`), as in the summary. */
  season?: string;
  /** Header build `code` of the first round. */
  code?: number;
  /** Parser support of the match's format (`full` or `legacy`; unsupported matches throw). Set by parseMatchFolder. */
  format?: ReplayFormatSupport;
  /** Why the format is legacy, or full but unverified. */
  formatReason?: string;
  /** Rounds (0-based, file order) whose file is truncated (`diagnostics.truncated`). Set by parseMatchFolder. */
  truncatedRounds?: number[];
}

/**
 * Parse every round of a match folder, in file order (sequentially: each round decompresses 30–90 MB).
 * The summary is the header summary (summarizeMatch) with the match result corrected from `matchresult`
 * and missing per-round attacker teams filled from the parsed rounds. A match whose rounds are all
 * unsupported throws `UnsupportedReplayError` (the summary's `formatReason`); legacy rounds go to the legacy
 * parser; an unsupported round in an otherwise readable match becomes a header-only round marked
 * `diagnostics.format = 'unsupported'` (so round indices stay aligned with the summary).
 */
export async function parseMatchFolder(folder: string, opts: MatchParseOptions = {}): Promise<ParsedMatch> {
  const t0 = performance.now();
  const summary = await summarizeMatch(folder, opts.source);
  if (summary.format === 'unsupported')
    throw new UnsupportedReplayError(
      `${summary.matchId}: ${summary.formatReason ?? 'unsupported replay format'}`,
      summary.version || undefined,
      summary.season,
    );
  const files = await listRoundFiles(folder);
  const cache = cacheOf(opts.cache);
  const rounds: RoundData[] = [];
  const timings: { file: string; ms: number; cached: boolean }[] = [];
  for (let i = 0; i < files.length; i++) {
    const ropts = { ...opts, roundIndex: i, matchId: summary.matchId };
    const r = await parseWithCache(files[i], ropts, cache).catch(async (e) => {
      if (!(e instanceof UnsupportedReplayError)) throw e;
      return { round: await unsupportedRound(files[i], ropts, e), cached: false, ms: 0 };
    });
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
    season: summary.season,
    code: summary.code,
    format: summary.format ?? 'full',
    formatReason: summary.formatReason,
    truncatedRounds: rounds.flatMap((r, i) => (r.diagnostics.truncated ? [i] : [])),
  };
}
