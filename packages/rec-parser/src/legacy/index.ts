/**
 * Pre-Siege-X / pre-Y11S3 replay formats (unit 79 — STUB, filled in by unit 79 from r6-dissect, MIT).
 * Unit 78's dispatch calls `parseLegacyRound` for replays whose profile is `legacy`.
 */

import type { RoundData } from '@r6/shared';
import { UnsupportedReplayError } from '../core/version';

export interface LegacyParseOptions {
  file?: string;
  matchId?: string;
  roundIndex?: number;
}

/** True when the legacy parser claims this header (`version`, `code`, container version). */
export function isLegacyFormat(_header: {
  version: string;
  code?: number;
  containerVersion?: number;
}): boolean {
  return false;
}

export async function parseLegacyRound(
  _bytes: Uint8Array,
  _opts: LegacyParseOptions = {},
): Promise<RoundData> {
  throw new UnsupportedReplayError('older replay formats are not supported yet (unit 79)');
}
