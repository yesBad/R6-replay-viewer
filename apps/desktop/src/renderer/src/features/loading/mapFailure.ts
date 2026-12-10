/**
 * Words and diagnostics for a map that could not be loaded (unit 108, docs/units/108-world-not-found.md). The
 * build stage's error comes from main in words ("Clubhouse is not in the game files of Steam install · Y11S4 ·
 * 10050079"); this adds what the replay needs and how to get it, from `RoundData.build`.
 */
import { olderLayout, seasonOfVersion } from '@r6/game-data';
import type { AssetDiagnosticsQuery, DepotDownloadRequest, ReplayBuildNeed, RoundData } from '@r6/shared';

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

/** What the loading screen offers for a round recorded on an older map layout (unit 140). */
export interface OlderLayoutFailure {
  title: string;
  message: string;
  /** What the replay's own files need (download, sign-in, none known). */
  hint: string;
  /** "Download Y10S4 map files": the downloads to queue, in order; absent when none can start from here. */
  download?: { label: string; login: boolean; requests: DepotDownloadRequest[] };
  /** The replay's files are already downloading (follow them in Settings › Game files). */
  downloading?: boolean;
  /** Label of the opt-in current-layout view. */
  currentLayout: string;
}

/**
 * Words and actions for a map that failed to load because the replay was recorded on an older layout of it (a
 * World uid the installed game no longer has); undefined for any other world. `build` is `RoundData.build`,
 * `version` / `code` the replay header's.
 */
export function olderLayoutFailure(
  worldId: string | undefined,
  build: ReplayBuildNeed | undefined,
  header: { version?: string; code?: number } = {},
): OlderLayoutFailure | undefined {
  const o = olderLayout(worldId);
  if (!o) return undefined;
  const map = o.map.name;
  const version = build?.version || header.version || '';
  const code = build?.code ?? header.code;
  const season = build?.season ?? seasonOfVersion(version);
  const what = season ? `the ${season} layout of ${map}` : `an older layout of ${map}`;
  const message = `This round was played on ${what}. The game files on this PC only have ${map}'s current layout.`;
  const name = replayBuildName({ season, code, version });
  const files = `${season ?? 'its'} map files`;
  const base = {
    title: 'Older map layout',
    message,
    currentLayout: 'Show current layout (geometry may differ)',
  };
  if (build?.available)
    return {
      ...base,
      hint: `This replay is ${name}. Its own game files are on this PC, but ${map} could not be built from them: Copy diagnostics says why.`,
    };
  if (!build)
    return {
      ...base,
      hint: `This replay is ${name}. Its own game files are needed to show the map it was played on.`,
    };
  if (build.jobId)
    return {
      ...base,
      downloading: true,
      hint: `The ${files} of ${name} are downloading (Settings › Game files); open the round again when they are done.`,
    };
  switch (build.missing) {
    case 'manifest':
      return {
        ...base,
        hint: `No download is known for ${name}: the app does not know where to get this build's game files, so ${map}'s ${season ?? 'older'} layout cannot be shown.`,
      };
    case 'tool':
      return {
        ...base,
        hint: `This replay is ${name}. Game downloads are unavailable right now (Settings › Game files).`,
      };
    case 'login':
    case 'build':
    case 'map': {
      if (!code) break;
      const common = { code, ...(season ? { season } : {}) };
      const requests: DepotDownloadRequest[] = [];
      if (build.missing !== 'map') requests.push({ ...common, scope: 'core' });
      requests.push({ ...common, scope: 'map', ...(worldId ? { worldId } : {}) });
      const login = build.missing === 'login';
      return {
        ...base,
        hint: `This replay is ${name}. ${login ? 'Sign in with Steam to download' : 'Download'} its ${files} to see the map it was played on.`,
        download: { label: `${login ? 'Sign in and download' : 'Download'} ${files}`, login, requests },
      };
    }
  }
  return {
    ...base,
    hint: `This replay is ${name}. Its own game files are needed to show the map it was played on.`,
  };
}
