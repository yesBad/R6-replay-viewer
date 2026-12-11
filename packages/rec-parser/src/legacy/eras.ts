/**
 * Replay eras before Y11S3 (unit 79). Which header the legacy parser claims, and the version switches the
 * byte layouts depend on.
 *
 * Build codes are ported from r6-dissect (https://github.com/redraskal/r6-dissect, `dissect/version.go`,
 * commit e6c2ca8, MIT © 2022 Benjamin Ryan) and its fork nicktstewart/r6-dissect (`dissect/version.go`,
 * commit c65ca82, MIT © 2022 Benjamin Ryan, © 2026 Nick Stewart), which adds Y10S4, Y11S1 and Y11S2. See
 * docs/research/rec-legacy.md §1.
 */
import { parseGameVersion } from '../core/version';

/** Header `code` of the first build of each era r6-dissect switches on. */
export const CODES = {
  Y7S1: 6884476,
  Y7S2: 7040830,
  Y7S4: 7338571,
  Y8S1: 7408213,
  Y8S2: 7601998,
  Y8S3: 7762708,
  Y8S4: 7921866,
  Y9S1: 8111697,
  Y9S1Update3: 8211379,
  Y9S2: 8303162,
  Y9S3: 8506016,
  Y9S4: 8673114,
  Y10S1: 8825661,
  Y10S2: 9034019,
  Y10S3: 9199003,
  Y10S4: 9394857,
  Y11S1: 9540659,
  Y11S2: 9718747,
  Y11S2_1: 9734089,
} as const;

/**
 * Codes at or above this are not claimed when the `version` string does not parse. Y11S2_1 is the last
 * known pre-Y11S3 code (9734089); the Y11S3 replays here are 10030685 and 10048442. The margin is a guess
 * for the unseen late Y11S2 / early Y11S3 builds; the season in `version` decides whenever it parses.
 */
export const LEGACY_CODE_LIMIT = 9_900_000;

/** First season the legacy parser handles (r6-dissect's earliest switch, Y7S1). */
export const FIRST_SEASON = { year: 7, season: 1 } as const;
/** First season that is NOT legacy (Siege X layout of docs/research/rec-format.md). */
export const CURRENT_SEASON = { year: 11, season: 3 } as const;

const seasonKey = (year: number, season: number) => year * 10 + season;

/** Season start codes, used when a header has a season but no usable `code`. */
const SEASON_CODE: Record<string, number> = {
  Y7S1: CODES.Y7S1,
  Y7S2: CODES.Y7S2,
  // r6-dissect's Y7S2 switches are `code <= Y7S2`: a Y7S3 header without a code must land above it
  Y7S3: CODES.Y7S2 + 1,
  Y7S4: CODES.Y7S4,
  Y8S1: CODES.Y8S1,
  Y8S2: CODES.Y8S2,
  Y8S3: CODES.Y8S3,
  Y8S4: CODES.Y8S4,
  Y9S1: CODES.Y9S1,
  Y9S2: CODES.Y9S2,
  Y9S3: CODES.Y9S3,
  Y9S4: CODES.Y9S4,
  Y10S1: CODES.Y10S1,
  Y10S2: CODES.Y10S2,
  Y10S3: CODES.Y10S3,
  Y10S4: CODES.Y10S4,
  Y11S1: CODES.Y11S1,
  Y11S2: CODES.Y11S2,
};

export interface LegacyHeaderInfo {
  version: string;
  code?: number;
  containerVersion?: number;
}

/** Era name for reports, e.g. `Y8S1–Y8S3 (container v7)`. */
export type LegacyEraId =
  | 'Y7S1-Y7S3'
  | 'Y7S4'
  | 'Y8S1-Y8S3'
  | 'Y8S4'
  | 'Y9S1'
  | 'Y9S1U3-Y9S2'
  | 'Y9S3'
  | 'Y9S4-Y10S3'
  | 'Y10S4-Y11S1'
  | 'Y11S2';

export interface LegacyEra {
  /** True when the legacy parser claims this header. */
  legacy: boolean;
  /** Why it is or is not claimed (shown in diagnostics / unsupported errors). */
  reason: string;
  era?: LegacyEraId;
  /** Season id from `version` (`Y8S1`), when it parses. */
  season?: string;
  /** Build code the version switches use (header `code`, else the season's first code). */
  code: number;
  /**
   * How well the era is verified: real replays with r6-dissect's golden output, real replays checked
   * against their header scores and the patched r6-dissect (unit 142), or byte layouts only.
   */
  verified: 'golden' | 'real' | 'layout';
}

function eraOfCode(code: number): LegacyEraId {
  if (code >= CODES.Y11S2) return 'Y11S2';
  if (code >= CODES.Y10S4) return 'Y10S4-Y11S1';
  if (code >= CODES.Y9S4) return 'Y9S4-Y10S3';
  if (code >= CODES.Y9S3) return 'Y9S3';
  if (code >= CODES.Y9S1Update3) return 'Y9S1U3-Y9S2';
  if (code >= CODES.Y9S1) return 'Y9S1';
  if (code >= CODES.Y8S4) return 'Y8S4';
  if (code >= CODES.Y8S1) return 'Y8S1-Y8S3';
  if (code >= CODES.Y7S4) return 'Y7S4';
  return 'Y7S1-Y7S3';
}

/** Eras checked against r6-dissect's own test replays and golden JSON (docs/units/79-rec-legacy.md). */
const GOLDEN: ReadonlySet<LegacyEraId> = new Set(['Y8S1-Y8S3', 'Y9S1U3-Y9S2']);
/** Eras checked on local real replays (no golden output): docs/units/142-legacy-accuracy.md. */
const REAL: ReadonlySet<LegacyEraId> = new Set(['Y9S3']);
const verifiedOf = (era: LegacyEraId): LegacyEra['verified'] =>
  GOLDEN.has(era) ? 'golden' : REAL.has(era) ? 'real' : 'layout';

/**
 * Classify a header. The season in `version` decides; when it does not parse, the build `code` and the
 * container version do (container v4 and v7 are always older than Siege X).
 */
export function legacyEraOf(h: LegacyHeaderInfo): LegacyEra {
  const v = parseGameVersion(h.version ?? '');
  const headerCode = Number.isFinite(h.code) && (h.code as number) > 0 ? (h.code as number) : undefined;
  if (v) {
    const key = seasonKey(v.year, v.season);
    const code = headerCode ?? SEASON_CODE[v.id] ?? 0;
    if (key >= seasonKey(CURRENT_SEASON.year, CURRENT_SEASON.season))
      return {
        legacy: false,
        reason: `${v.id} uses the current (Siege X) layout`,
        season: v.id,
        code,
        verified: 'layout',
      };
    if (key < seasonKey(FIRST_SEASON.year, FIRST_SEASON.season))
      return {
        legacy: false,
        reason: `${v.id} is older than Y7S1, the oldest format r6-dissect reads`,
        season: v.id,
        code,
        verified: 'layout',
      };
    // the era names the layout the scanner reads, so both come from the same code
    const era = eraOfCode(code);
    return {
      legacy: true,
      reason: `${v.id} (${era})`,
      era,
      season: v.id,
      code,
      verified: verifiedOf(era),
    };
  }
  const cv = h.containerVersion;
  if (headerCode !== undefined) {
    if (headerCode < CODES.Y7S1)
      return {
        legacy: false,
        reason: `build ${headerCode} is older than Y7S1`,
        code: headerCode,
        verified: 'layout',
      };
    if (headerCode < LEGACY_CODE_LIMIT || (cv !== undefined && cv > 0 && cv < 8)) {
      const era = eraOfCode(headerCode);
      return {
        legacy: true,
        reason: `build ${headerCode} (${era}; version "${h.version}" unreadable)`,
        era,
        code: headerCode,
        verified: verifiedOf(era),
      };
    }
    return {
      legacy: false,
      reason: `build ${headerCode} is a current build`,
      code: headerCode,
      verified: 'layout',
    };
  }
  return {
    legacy: false,
    reason: `version "${h.version}" and build code unreadable`,
    code: 0,
    verified: 'layout',
  };
}
