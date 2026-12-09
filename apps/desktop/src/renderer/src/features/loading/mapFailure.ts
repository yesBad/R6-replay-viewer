/**
 * Words and diagnostics for a map that could not be loaded (unit 108, docs/units/108-world-not-found.md). The
 * build stage's error comes from main in words ("Clubhouse is not in the game files of Steam install · Y11S4 ·
 * 10050079"); this adds what the replay needs and how to get it, from `RoundData.build`.
 */
import type { AssetDiagnosticsQuery, ReplayBuildNeed, RoundData } from '@r6/shared';

/** "Y11S3 (build 10030685)", or the header version when the season is unknown. */
export function replayBuildName(b: Pick<ReplayBuildNeed, 'season' | 'code' | 'version'>): string {
  const season = b.season ?? b.version;
  if (season && b.code) return `${season} (build ${b.code})`;
  return season || (b.code ? `build ${b.code}` : 'an unknown build');
}

/**
 * When the replay's own build is not on this PC (the installed game's files were used instead): which build it is
 * and how to get its map. Undefined when the replay's build served the round.
 */
export function replayBuildHint(b: ReplayBuildNeed | undefined): string | undefined {
  if (!b || b.available) return undefined;
  const fix =
    b.missing === 'login'
      ? 'Sign in under Settings › Game files to download its map files'
      : b.missing === 'build' || b.missing === 'map'
        ? b.jobId
          ? 'Its map files are downloading (Settings › Game files); open the round again when they are done'
          : 'Download its map files in Settings › Game files'
        : b.missing === 'tool'
          ? 'Game downloads are unavailable right now (Settings › Game files)'
          : 'Its game files cannot be downloaded yet';
  const why = b.reason ? `: ${b.reason.replace(/^weaker match: /, '')}` : '';
  return `This replay is ${replayBuildName(b)}${why}. ${fix}.`;
}

/** The diagnostics query for a round (no player or account data: ids, version, build). */
export function diagnosticsQuery(
  round: RoundData | undefined,
  worldId: string | undefined,
): AssetDiagnosticsQuery {
  const h = round?.header;
  const b = round?.build;
  const q: AssetDiagnosticsQuery = {};
  const w = h?.worldId && h.worldId !== '0' ? h.worldId : worldId;
  if (w) q.worldId = w;
  if (h?.version) q.version = h.version;
  if (h?.code) q.code = h.code;
  if (b?.available && b.buildKey) q.buildKey = b.buildKey;
  return q;
}
