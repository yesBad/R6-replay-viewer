/**
 * Replay game version (COORDINATOR, phase 5; units 78 and 79 build on it).
 *
 * The header `version` is `Y<year>S<season>[_<tag>]` (`Y11S3_Alpha04`); `code` is the build code (`10030685`).
 * Siege X (Y10S1+) replays use the layout in docs/research/rec-format.md, verified on Y11S3 only.
 */

import type { ReplayFormatSupport } from '@r6/shared';

export interface GameVersion {
  raw: string;
  year: number;
  season: number;
  /** `Y11S3`. */
  id: string;
  /** Text after the season (`Alpha04`), if any. */
  tag?: string;
}

/** Parses `Y11S3_Alpha04` (also `y8s4`, `Y9S1Update2`); undefined when it is not a season string. */
export function parseGameVersion(version: string): GameVersion | undefined {
  const m = /^Y(\d{1,2})S(\d)(?:[_\s-]*(.+))?$/i.exec(version.trim());
  if (!m) return undefined;
  const year = Number(m[1]);
  const season = Number(m[2]);
  return { raw: version, year, season, id: `Y${year}S${season}`, tag: m[3] || undefined };
}

/** Orders versions by year and season (unknown first). */
export function compareGameVersions(a: GameVersion | undefined, b: GameVersion | undefined): number {
  const k = (v: GameVersion | undefined) => (v ? v.year * 10 + v.season : -1);
  return k(a) - k(b);
}

/** A replay the parser cannot read. `format` tells the library how to show it. */
export class UnsupportedReplayError extends Error {
  readonly format: ReplayFormatSupport = 'unsupported';
  constructor(
    message: string,
    readonly version?: string,
    readonly season?: string,
  ) {
    super(message);
    this.name = 'UnsupportedReplayError';
  }
}
