/**
 * Which game build serves a replay (unit 76 — STUB, filled in by unit 76). Until then: the detected install
 * serves every replay, and nothing is reported missing. Convention: the detected install's build key is `live`.
 */

import type { GameBuild, ReplayBuildNeed, ReplayBuildQuery } from '@r6/shared';
import type { MainContext } from '../context';
import type { BuildResolverApi } from '../depot/contracts';

export function registerBuilds(ctx: MainContext): void {
  const live = async (): Promise<GameBuild | undefined> => {
    const info = await ctx.use('install').detect();
    if (!info.exists || !info.gameDir) return undefined;
    return {
      key: 'live',
      label: 'Game install',
      source: info.source === 'steam' ? 'steam' : 'settings',
      gameDir: info.gameDir,
      season: info.season,
      buildId: info.buildId,
      complete: true,
    };
  };
  const api: BuildResolverApi = {
    list: async () => {
      const b = await live();
      return b ? [b] : [];
    },
    resolve: async (q: ReplayBuildQuery) => {
      const build = await live();
      const need: ReplayBuildNeed = build
        ? { version: q.version, code: q.code, available: true, buildKey: build.key }
        : { version: q.version, code: q.code, available: false, missing: 'build', reason: 'game not found' };
      return { build, need };
    },
  };
  ctx.provide('builds', api);
}
