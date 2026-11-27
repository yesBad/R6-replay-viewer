/**
 * Custom schemes (FROZEN):
 *   r6asset://cache/<path>   files under the asset cache dir
 *   r6asset://game/<path>    allow-listed files in the game install (videos/**.webm only, read-only)
 *   r6snd://…                delegated to the sound service (unit 14; mock in R6_MOCK)
 */

import { R6ASSET_SCHEME, R6SND_SCHEME } from '@r6/shared';
import { protocol } from 'electron';
import type { MainContext } from '../context';
import { CORS_HEADERS, notFound, safeJoin, serveFile } from './serveFile';

/** Must run before app 'ready'. */
export function registerSchemesAsPrivileged(): void {
  const privileges = { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true };
  protocol.registerSchemesAsPrivileged([
    { scheme: R6ASSET_SCHEME, privileges },
    { scheme: R6SND_SCHEME, privileges },
  ]);
}

const GAME_ALLOW = /^videos\/.+\.(webm|mp4)$/i;

export function registerProtocolHandlers(ctx: MainContext): void {
  protocol.handle(R6ASSET_SCHEME, async (request) => {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url);
    const rel = url.pathname.replace(/^\/+/, '');
    if (url.host === 'cache') {
      const file = safeJoin(ctx.paths.cacheDir(), rel);
      return file ? serveFile(request, file) : notFound('bad path');
    }
    if (url.host === 'game') {
      const relDecoded = decodeURIComponent(rel);
      if (!GAME_ALLOW.test(relDecoded)) return notFound('not allowed');
      const gameDir = ctx.use('settings').get().core.gameDir ?? (await ctx.use('install').detect()).gameDir;
      if (!gameDir) return notFound('no game dir');
      const file = safeJoin(gameDir, rel);
      return file ? serveFile(request, file) : notFound('bad path');
    }
    return notFound(`unknown host ${url.host}`);
  });
  protocol.handle(R6SND_SCHEME, async (request) => {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    try {
      return await ctx.use('sound').handle(request);
    } catch (e) {
      ctx.log('r6snd', String(e));
      return new Response(String(e), { status: 500, headers: CORS_HEADERS });
    }
  });
}
