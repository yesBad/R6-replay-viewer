/**
 * Replays before Siege X Y11S3 (unit 79): header, players, kill feed, plant / defuse and the outcome, from
 * r6-dissect's byte markers (MIT; see the attribution headers of eras.ts, container.ts and scan.ts, and
 * docs/research/rec-legacy.md). Unit 78's dispatch calls `parseLegacyRound` for headers `isLegacyFormat`
 * claims. Tracks, weapons, devices and the other channel decoders are not run on these formats.
 */
import type { RoundData } from '@r6/shared';
import { UnsupportedReplayError } from '../core/version';
import { LegacyFormatError, openLegacyContainer, readLegacyHeaderBytes } from './container';
import { CODES, type LegacyEra, type LegacyHeaderInfo, legacyEraOf } from './eras';
import { buildLegacyRound } from './round';

export { CODES as LEGACY_CODES, type LegacyEra, type LegacyEraId, legacyEraOf } from './eras';
export { type ChainRound, chainStartingScores, scoreWinner } from './outcome';

export interface LegacyParseOptions {
  file?: string;
  matchId?: string;
  roundIndex?: number;
  /**
   * Team scores after the match's previous round (its header `teamscore0/1`). Before Y9S4 the header has
   * no starting scores; this decides the winner when the body's team score does not (unit 142).
   */
  previousScores?: [number, number];
}

/** True when the legacy parser claims this header (`version`, `code`, container version): Y7S1 … Y11S2. */
export function isLegacyFormat(header: {
  version: string;
  code?: number;
  containerVersion?: number;
}): boolean {
  return legacyEraOf(header).legacy;
}

export interface LegacyHeader extends LegacyHeaderInfo {
  /** `stream`: the whole file is zstd (container v4 / v7, before Y8S4); `chunked`: v8. */
  form: 'stream' | 'chunked';
  containerVersion: number;
  kv: [string, string][];
  era: LegacyEra;
}

/**
 * Header of any `.rec`, including the single-stream files `readHeader` cannot open (they start with a zstd
 * frame, not `dissect\0`). Decompresses only the first frames. Throws `UnsupportedReplayError` when no
 * header reads.
 */
export function readLegacyHeader(bytes: Uint8Array): LegacyHeader {
  let h: ReturnType<typeof readLegacyHeaderBytes>;
  try {
    h = readLegacyHeaderBytes(bytes);
  } catch (e) {
    throw new UnsupportedReplayError(
      `unreadable replay header: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const get = (k: string) => h.kv.find(([key]) => key === k)?.[1];
  const version = get('version') ?? '';
  const n = Number(get('code'));
  const code = Number.isFinite(n) && n > 0 ? n : undefined;
  const info = { version, code, containerVersion: h.containerVersion };
  return { ...info, form: h.form, containerVersion: h.containerVersion, kv: h.kv, era: legacyEraOf(info) };
}

/** Parse one pre-Y11S3 round. Throws `UnsupportedReplayError` (with the reason) for eras it does not claim. */
export async function parseLegacyRound(bytes: Uint8Array, opts: LegacyParseOptions = {}): Promise<RoundData> {
  const t0 = performance.now();
  let c: ReturnType<typeof openLegacyContainer>;
  try {
    c = openLegacyContainer(bytes);
  } catch (e) {
    if (e instanceof LegacyFormatError)
      throw new UnsupportedReplayError(`unreadable older replay: ${e.message}`);
    throw e;
  }
  const containerMs = Math.round((performance.now() - t0) * 10) / 10;
  const get = (k: string) => c.kv.find(([key]) => key === k)?.[1];
  const version = get('version') ?? '';
  const n = Number(get('code'));
  const era = legacyEraOf({
    version,
    code: Number.isFinite(n) && n > 0 ? n : undefined,
    containerVersion: c.containerVersion,
  });
  const season = era.season;
  if (!era.legacy)
    throw new UnsupportedReplayError(
      `not an older replay format the legacy parser reads: ${era.reason}`,
      version,
      season,
    );
  return buildLegacyRound(c, {
    file: opts.file ?? '<memory>',
    matchId: opts.matchId,
    roundIndex: opts.roundIndex,
    era,
    containerMs,
    previousScores: opts.previousScores,
  });
}

/** First build code of the eras r6-dissect switches on (re-exported for reports and `cli versions`). */
export const LEGACY_FIRST_CODE = CODES.Y7S1;
