/**
 * Depot domain (unit 75 — STUB, filled in by unit 75): downloaded game builds, the download queue and the
 * `depot:*` IPC. Until unit 75 lands every handler reports "nothing available" and downloads are refused.
 */

import type { DepotStatus, GameBuild } from '@r6/shared';
import type { MainContext } from '../context';
import type { DepotServiceApi } from './contracts';

export type { BuildResolverApi, DepotServiceApi, DepotToolApi } from './contracts';

function emptyStatus(): DepotStatus {
  return { tool: { state: 'missing' }, login: { state: 'none' }, builds: [], jobs: [] };
}

export function registerDepot(ctx: MainContext): void {
  const notYet = (): never => {
    throw new Error('game downloads are not available yet (unit 75)');
  };
  const service: DepotServiceApi = {
    status: emptyStatus,
    builds: (): GameBuild[] => [],
    build: () => undefined,
    download: async () => notYet(),
    waitFor: async () => notYet(),
    onBuildChanged: () => () => {},
  };
  ctx.provide('depot', service);
  ctx.handle('depot', {
    'depot:getStatus': () => emptyStatus(),
    'depot:installTool': () => ({ state: 'missing' as const }),
    'depot:setToolPath': () => ({ state: 'missing' as const }),
    'depot:login': () => ({ state: 'none' as const }),
    'depot:cancelLogin': () => {},
    'depot:logout': () => ({ state: 'none' as const }),
    'depot:download': () => notYet(),
    'depot:cancel': () => {},
    'depot:deleteBuild': () => {},
    'depot:resolveReplay': (q) => ({
      version: q.version,
      code: q.code,
      available: false,
      missing: 'build' as const,
      reason: 'not implemented (unit 75/76)',
    }),
  });
}
