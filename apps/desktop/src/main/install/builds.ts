/**
 * Which game build serves a replay (unit 76; `ctx.use('builds')`).
 *
 * Builds the app can read, local first:
 *   - `live`: the detected install (Steam / settings / env / Ubisoft). Its replay build code comes from the build
 *     catalog by the content depot's manifest, else from its newest replay (./identity.ts).
 *   - downloaded builds: `ctx.use('depot').builds()` (unit 75), keyed by code (`10030685`) or `m<manifest>`.
 *
 * `resolve({ version, code, worldId })` — never starts a download:
 *   1. a local install whose code matches;
 *   2. a local install whose code is unknown (or the replay's is) but whose season matches — a weaker match;
 *   3. a downloaded build with that code whose scopes cover `core` and `map:<worldId>` (or `all`);
 *   4. otherwise what is missing: `manifest` (the catalog has no manifests for the code; the reason says why, from
 *      `whyNoManifests`: e.g. Y9S3 ran inside a gap of the Steam history), `tool` / `login`
 *      (DepotDownloader unusable / no remembered Steam login), `build` (nothing of that build on disk) or `map`
 *      (the build's core files are there but not this map's).
 * The fallback rule: a download is only ever recommended when no local install serves the replay.
 */

import {
  codesForManifest,
  manifestsForCode,
  SIEGE_DEPOTS,
  seasonOfVersion,
  whyNoManifests,
} from '@r6/game-data';
import type { DepotStatus, GameBuild, InstallInfo, ReplayBuildNeed, ReplayBuildQuery } from '@r6/shared';
import type { MainContext } from '../context';
import type { BuildResolverApi } from '../depot/contracts';
import type { InstallIdentity } from './identity';

/** Build key of the detected install. */
export const LIVE_BUILD_KEY = 'live';

export interface BuildResolverDeps {
  detect(): Promise<InstallInfo>;
  /** How the install's code was found (catalog / newest replay), for the reason text. */
  identity?(): Promise<InstallIdentity | undefined>;
  /** Downloaded builds (unit 75); [] when the depot service is unavailable. */
  depotBuilds(): GameBuild[];
  /** DepotDownloader + login state (unit 75); undefined when the depot service is unavailable. */
  depotStatus(): DepotStatus | undefined;
}

const INSTALL_LABEL: Record<NonNullable<InstallInfo['source']>, string> = {
  steam: 'Steam install',
  settings: 'Game folder (settings)',
  env: 'Game folder (R6_GAME_DIR)',
  ubisoft: 'Ubisoft Connect install',
  default: 'Steam install',
};

/** The detected install as a `GameBuild` (key `live`), or undefined when there is none. */
export function liveBuild(info: InstallInfo): GameBuild | undefined {
  if (!info.exists || !info.gameDir) return undefined;
  const src = info.source ?? 'default';
  const b: GameBuild = {
    key: LIVE_BUILD_KEY,
    label: [INSTALL_LABEL[src], info.season, info.code].filter(Boolean).join(' · '),
    source: src === 'env' ? 'env' : src === 'settings' ? 'settings' : 'steam',
    gameDir: info.gameDir,
    complete: true,
    scopes: ['all'],
  };
  if (info.season) b.season = info.season;
  // Every replay code the install's content manifest serves (several codes can share one Steam build).
  const content = info.manifests?.[SIEGE_DEPOTS.content];
  const codes = new Set<number>(info.code ? [info.code] : []);
  for (const c of content ? codesForManifest(SIEGE_DEPOTS.content, content) : []) codes.add(c);
  if (codes.size) b.codes = [...codes];
  if (info.manifests) b.manifests = info.manifests;
  if (info.buildId) b.buildId = info.buildId;
  return b;
}

/** True when a downloaded build has the core files and the map (`all`, or `map:<worldId>`; core alone without a map). */
export function buildCovers(b: GameBuild, worldId: string | undefined): boolean {
  const s = new Set(b.scopes ?? []);
  if (s.has('all')) return true;
  if (!s.has('core')) return false;
  return worldId === undefined || s.has(`map:${worldId}`);
}

export function createBuildResolver(d: BuildResolverDeps): BuildResolverApi {
  const locals = async (): Promise<{ builds: GameBuild[]; codeFrom?: InstallIdentity['codeFrom'] }> => {
    const info = await d.detect();
    const live = liveBuild(info);
    if (!live) return { builds: [] };
    const id = await d.identity?.();
    return { builds: [live], codeFrom: id?.codeFrom };
  };
  const downloaded = (): GameBuild[] => {
    try {
      return d.depotBuilds().filter((b) => b.key !== LIVE_BUILD_KEY);
    } catch {
      return [];
    }
  };

  const list = async (): Promise<GameBuild[]> => [...(await locals()).builds, ...downloaded()];

  const resolve = async (q: ReplayBuildQuery): Promise<{ build?: GameBuild; need: ReplayBuildNeed }> => {
    const code = q.code || undefined;
    const season = seasonOfVersion(q.version);
    const base: ReplayBuildNeed = { version: q.version, available: false };
    if (code) base.code = code;
    if (season) base.season = season;
    const found = (build: GameBuild, reason: string) => ({
      build,
      need: { ...base, available: true, buildKey: build.key, reason },
    });

    // 1–2. Local installs.
    const local = await locals();
    for (const b of local.builds) {
      if (code && b.codes?.includes(code)) {
        const how = local.codeFrom === 'replay' ? ' (install build from its newest replay)' : '';
        const same =
          b.codes.length > 1 ? ` (same files as ${b.codes.filter((c) => c !== code).join(', ')})` : '';
        return found(b, `the game install is build ${code}${same}${how}`);
      }
    }
    for (const b of local.builds) {
      const unknownCode = !code || !b.codes?.length;
      if (unknownCode && season && b.season === season)
        return found(
          b,
          `weaker match: same season ${season}, build code ${!code ? 'of the replay' : 'of the install'} unknown`,
        );
    }

    // 3. Downloaded builds.
    const dl = code ? downloaded().filter((b) => b.codes?.includes(code)) : [];
    const serving = dl.find((b) => buildCovers(b, q.worldId));
    if (serving) return found(serving, `downloaded build ${serving.label}`);

    // 4. What is missing.
    const why = (missing: NonNullable<ReplayBuildNeed['missing']>, reason: string) => ({
      need: { ...base, missing, reason },
    });
    const install = local.builds[0];
    const notLocal = install
      ? `the game install is build ${install.codes?.[0] ?? `unknown (${install.season ?? 'season unknown'})`}`
      : 'no game install found';
    if (!code) return why('manifest', `the replay has no build code and ${notLocal}`);
    if (!manifestsForCode(code))
      return why(
        'manifest',
        `${notLocal}; ${whyNoManifests(code) ?? `the depot manifests of build ${code} are not known`}`,
      );
    let st: DepotStatus | undefined;
    try {
      st = d.depotStatus();
    } catch {
      st = undefined;
    }
    if (!st) return why('tool', `${notLocal}; game downloads are unavailable`);
    if (st.tool.state === 'error')
      return why(
        'tool',
        `${notLocal}; DepotDownloader is unavailable${st.tool.error ? `: ${st.tool.error}` : ''}`,
      );
    if (st.login.state !== 'remembered')
      return why('login', `${notLocal}; downloading build ${code} needs a Steam login (QR)`);
    const partial = dl.find((b) => b.scopes?.includes('core'));
    if (partial)
      return {
        build: undefined,
        need: {
          ...base,
          buildKey: partial.key,
          missing: 'map',
          reason: `build ${code} is downloaded without this map${q.worldId ? ` (${q.worldId})` : ''}`,
        },
      };
    return why('build', `${notLocal}; build ${code} can be downloaded`);
  };

  return { list, resolve };
}

export function registerBuilds(
  ctx: MainContext,
  opts: { identity?: () => Promise<InstallIdentity | undefined> } = {},
): void {
  const depot = () => {
    try {
      return ctx.use('depot');
    } catch {
      return undefined; // not registered (tests, early startup)
    }
  };
  ctx.provide(
    'builds',
    createBuildResolver({
      detect: () => ctx.use('install').detect(),
      identity: opts.identity,
      depotBuilds: () => depot()?.builds() ?? [],
      depotStatus: () => depot()?.status(),
    }),
  );
}
