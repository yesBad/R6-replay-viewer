/**
 * Which parser reads a replay: the support rules of the version profiles (unit 78). OWNER: unit 78.
 *
 * This module decides `full | legacy | unsupported` from the header identity alone (`version`, `code`,
 * container version). It has no channel imports, so the container reader can use it without an import cycle;
 * `profiles.ts` adds each profile's parse constants on top (`profileFor`).
 *
 * Rules, in order:
 *   1. **full**: container version 8 (the only layout in docs/research/rec-format.md) and a season some
 *      `FULL_LAYOUTS` entry covers, decoded with the newest such layout:
 *      - Y9S3 (verified builds 8583286 / 8605680, docs/units/137-y9s3-full.md): the Y10S4 layout without the
 *        possession channel; its header lists one team only, so round assembly adds the players the legacy
 *        reader finds in the body (`VersionProfile.bodyPlayers`);
 *      - Y10S4 (verified build 9429324, docs/research/rec-y10s4.md) and the seasons measured with its layout
 *        (`Y10S4_LAYOUT_SEASONS`: Y11S1). Y9S3, Y10S4 and Y11S1 are checked before the legacy claim, which
 *        still covers these seasons for tools that call the legacy parser directly;
 *      - Y11S3 (verified builds 10030685 / 10048442);
 *      - Y11S4 and every newer season (verified build 10050079, docs/research/rec-y11s4.md).
 *      Any other build, a season listed but not the layout's own, or a season newer than the newest layout
 *      is decoded the same way with `verified: false` and a reason; decoder failures are reported per round
 *      in `diagnostics.decoders`. A newer version is never refused outright. A container-8 header whose
 *      `version` is not a season string (`Y<yy>S<s>…`) takes its season from the build `code`
 *      (`seasonOfCode`, the game-data build catalog) and follows the same rules, unverified; when the code
 *      has no known season either, the legacy claim below decides, else the newest layout.
 *   2. **legacy**: whatever unit 79's `isLegacyFormat` claims (pre-Y11S3 formats, r6-dissect) and no full
 *      layout covers: the seasons not measured with a full layout (Y7S1–Y9S2, Y9S4–Y10S3, Y11S2).
 *   3. **full, unverified**: an earlier Siege X season (Y10S1–Y11S2) on container 8 that the legacy parser
 *      does not claim (version.ts: Siege X replays share this layout; the Y11S2 overhaul is unit 79's call).
 *   4. **unsupported**: anything else with a readable identity (a pre-Siege-X season on container 8 that the
 *      legacy parser does not claim, or an unknown container version), with a reason.
 */

import { seasonOfCode } from '@r6/game-data';
import type { ReplayFormatSupport } from '@r6/shared';
import { isLegacyFormat } from '../legacy';
import { compareGameVersions, type GameVersion, parseGameVersion, UnsupportedReplayError } from './version';

/** Container versions whose layout the full parser reads (rec-format.md §1.1: `u32 8` after the magic). */
export const KNOWN_CONTAINER_VERSIONS: readonly number[] = [8];

/** The first verified full layout (Siege X, Y11S3): older Siege X seasons are tried with it. */
export const FULL_SINCE: GameVersion = { raw: 'Y11S3', year: 11, season: 3, id: 'Y11S3' };

/** Build codes the Y11S3 profile was verified on (the 35-match corpus, 2026-11). */
export const VERIFIED_CODES: readonly number[] = [10030685, 10048442];

/** Y10S4: the oldest full layout (docs/research/rec-y10s4.md); the legacy parser reads the seasons before it. */
export const Y10S4_SEASON: GameVersion = { raw: 'Y10S4', year: 10, season: 4, id: 'Y10S4' };

/** Build codes the Y10S4 profile was verified on (12 matches, 63 rounds, 2026-01). */
export const Y10S4_VERIFIED_CODES: readonly number[] = [9429324];

/**
 * Seasons decoded with the Y10S4 layout. Y11S1 (build 9636829) measured the same: 100 % exact possession,
 * 99.26 % of camera blocks, every track, and the legacy reader's kill feed and winners (rec-y10s4.md §5).
 */
export const Y10S4_LAYOUT_SEASONS: readonly string[] = ['Y10S4', 'Y11S1'];

/**
 * Y9S3: the Y10S4 layout (camera blocks parse in 88.6–97.8 % of updates) with no possession channel
 * (`35C4A4AC`); pawns map to players by their trailer. Its header lists one team only (docs/units/137-y9s3-full.md).
 */
export const Y9S3_SEASON: GameVersion = { raw: 'Y9S3', year: 9, season: 3, id: 'Y9S3' };

/** Build codes the Y9S3 profile was verified on (4 matches, 21 rounds, 2026-12). */
export const Y9S3_VERIFIED_CODES: readonly number[] = [8583286, 8605680];

/** A full layout: the season it starts at and the build codes it was verified on. */
export interface FullLayout {
  since: GameVersion;
  verifiedCodes: readonly number[];
  /**
   * The seasons this layout decodes, for a layout older than `FULL_SINCE`: only seasons measured with it are
   * listed, the others before `FULL_SINCE` stay with the legacy parser. Absent = every season from `since`.
   */
  seasons?: readonly string[];
}

/**
 * Every full layout, oldest first (docs/research/rec-y10s4.md, rec-y11s4.md). A season decodes with the
 * newest layout that covers it (`since` not after it and, when listed, one of its `seasons`); seasons after
 * the newest one decode with the newest (unverified).
 */
export const FULL_LAYOUTS: readonly FullLayout[] = [
  { since: Y9S3_SEASON, verifiedCodes: Y9S3_VERIFIED_CODES, seasons: [Y9S3_SEASON.id] },
  { since: Y10S4_SEASON, verifiedCodes: Y10S4_VERIFIED_CODES, seasons: Y10S4_LAYOUT_SEASONS },
  { since: FULL_SINCE, verifiedCodes: VERIFIED_CODES },
  { since: { raw: 'Y11S4', year: 11, season: 4, id: 'Y11S4' }, verifiedCodes: [10050079] },
];

/** The newest full layout. */
export const NEWEST_LAYOUT: FullLayout = FULL_LAYOUTS[FULL_LAYOUTS.length - 1];

/** First Siege X season (version.ts: Siege X replays use the rec-format.md layout). */
export const SIEGE_X_SINCE: GameVersion = { raw: 'Y10S1', year: 10, season: 1, id: 'Y10S1' };

/** Header identity a profile is chosen from. */
export interface ReplayIdentity {
  /** Header `version` (`Y11S3_Alpha04`); empty when unknown. */
  version: string;
  /** Header build `code`. */
  code?: number;
  /** `u32` after the magic; undefined = not known (treated as a known layout). */
  containerVersion?: number;
}

export interface FormatSupport {
  /** Profile id: `Y9S3` / `Y10S4` / `Y11S3` / `Y11S4` (full), `legacy:<season>` / `legacy`, or `unsupported`. */
  id: string;
  support: ReplayFormatSupport;
  /** Why the format is legacy, unsupported, or full but not verified on real replays. */
  reason?: string;
  /** Season from the version (`Y11S3`), when the version is a season string. */
  season?: string;
  version: string;
  code?: number;
  containerVersion?: number;
  /** True when this exact build was verified on real replays (its season's layout lists the code). */
  verified: boolean;
}

const known = (cv: number | undefined) => cv === undefined || KNOWN_CONTAINER_VERSIONS.includes(cv);

/** The newest full layout that decodes season `v` (`since` not after it and, when listed, one of its `seasons`). */
export function layoutForSeason(v: GameVersion): FullLayout | undefined {
  for (let i = FULL_LAYOUTS.length - 1; i >= 0; i--) {
    const l = FULL_LAYOUTS[i];
    if (compareGameVersions(v, l.since) >= 0 && (!l.seasons || l.seasons.includes(v.id))) return l;
  }
  return undefined;
}

/** The seasons a full layout decodes, for reasons: `Y9S3, Y10S4, Y11S1, Y11S3+`. */
export function fullSeasonsText(): string {
  const out: string[] = [];
  for (const l of FULL_LAYOUTS) {
    if (l.seasons) out.push(...l.seasons);
    else {
      out.push(`${l.since.id}+`);
      break;
    }
  }
  return out.join(', ');
}

/** Classify a replay by its header identity (see the module comment for the rules). Never throws. */
export function formatSupport(input: ReplayIdentity): FormatSupport {
  const version = input.version ?? '';
  const code = Number.isFinite(input.code) && input.code !== 0 ? input.code : undefined;
  const { containerVersion } = input;
  const fromVersion = parseGameVersion(version);
  // a header whose version is not a season string: the build code names the season (game-data catalog)
  const codeSeason = !fromVersion && code !== undefined ? seasonOfCode(code) : undefined;
  const v = fromVersion ?? (codeSeason ? parseGameVersion(codeSeason) : undefined);
  // `season` stays the header's own (as documented on FormatSupport); a code-derived season is named in the reason
  const season = fromVersion?.id;
  const base = { version, code, containerVersion, season };
  const label = version
    ? `${version}${code !== undefined ? ` (build ${code})` : ''}`
    : code !== undefined
      ? `build ${code}`
      : 'unknown version';
  const notSeason = `version ${JSON.stringify(version)} is not a season string`;

  if (known(containerVersion)) {
    const layout = v ? layoutForSeason(v) : undefined;
    if (v && layout) {
      const id = layout.since.id;
      const codes = layout.verifiedCodes;
      const sameSeason = v.id === id;
      const verified = !!fromVersion && sameSeason && code !== undefined && codes.includes(code);
      let reason: string | undefined;
      if (!fromVersion)
        reason = `${notSeason}; build ${code} is a ${v.id} build (game-data); decoded with the ${id} profile (unverified)`;
      else if (!sameSeason)
        reason = layout.seasons
          ? `${v.id} measured as the ${id} layout (not verified per build); decoded with the ${id} profile`
          : `${v.id} is newer than the verified ${id} layout; decoded with the ${id} profile (unverified)`;
      else if (code === undefined)
        reason = `the header has no build code (verified: ${codes.join(', ')}); decoded with the ${id} profile`;
      else if (!verified)
        reason = `build ${code} was not verified (verified: ${codes.join(', ')}); decoded with the ${id} profile`;
      return { ...base, id, support: 'full', verified, reason };
    }
    // no season from the version or the code: the legacy claim (by code) decides, else the newest layout
    if (!v && !isLegacyFormat({ version, code, containerVersion })) {
      const newest = NEWEST_LAYOUT.since.id;
      const why = code === undefined ? 'the header has no build code' : `build ${code} has no known season`;
      return {
        ...base,
        id: newest,
        support: 'full',
        verified: false,
        reason: `${notSeason} and ${why}; decoded with the ${newest} profile (unverified)`,
      };
    }
  }

  if (isLegacyFormat({ version, code, containerVersion }))
    return {
      ...base,
      id: season ? `legacy:${season}` : 'legacy',
      support: 'legacy',
      verified: false,
      reason: `${label}${!fromVersion && v ? ` (a ${v.id} build)` : ''} is not a season a full layout was measured on (${fullSeasonsText()}); read by the legacy parser (header, players, kill feed, outcome)`,
    };

  // an earlier Siege X season on the same container (Y10S1+, version.ts): tried with the Y11S3 profile
  if (known(containerVersion) && v && compareGameVersions(v, SIEGE_X_SINCE) >= 0)
    return {
      ...base,
      id: FULL_SINCE.id,
      support: 'full',
      verified: false,
      reason: `${v.id} is a Siege X season with no measured full layout and the legacy parser does not claim it; decoded with the ${FULL_SINCE.id} profile (unverified)`,
    };

  const reason = !known(containerVersion)
    ? `${label}: container version ${containerVersion} is not a known layout (known: ${KNOWN_CONTAINER_VERSIONS.join(', ')})`
    : `${label} predates Siege X (${SIEGE_X_SINCE.id}), whose layout this parser decodes, and the legacy parser does not read it`;
  return { ...base, id: 'unsupported', support: 'unsupported', reason, verified: false };
}

/** Header identity from KV pairs (first `version` / `code`). */
export function identityFromKV(kv: readonly [string, string][], containerVersion?: number): ReplayIdentity {
  const get = (k: string) => kv.find(([key]) => key === k)?.[1];
  const code = Number(get('code'));
  return {
    version: get('version') ?? '',
    code: Number.isFinite(code) && code > 0 ? code : undefined,
    containerVersion,
  };
}

/** The error for a replay this parser cannot read (`what` prefixes the reason, e.g. the file name). */
export function unsupportedError(s: FormatSupport, what?: string): UnsupportedReplayError {
  const reason = s.reason ?? `${s.version || 'unknown version'} is not supported`;
  return new UnsupportedReplayError(what ? `${what}: ${reason}` : reason, s.version || undefined, s.season);
}
