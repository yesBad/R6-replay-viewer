/**
 * Sound domain + r6snd:// handler. OWNER: unit 14 (media index, Ogg/WAV/PLUG serving, catalog for the
 * Sound Lab (with unit 17), tag overrides).
 * SCAFFOLD: serves the synthetic mock media (`media/<id>.wav`, `plug/<id>.json`) — used in R6_MOCK and
 * as the fallback for mock ids (≥ 900000) in real mode.
 */
import { mockMediaWav, mockPlugInfo } from '@r6/shared';
import type { MainContext } from '../context';
import { bytesResponse, CORS_HEADERS, notFound } from '../protocol/serveFile';

export function registerSound(ctx: MainContext): void {
  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const rel = `${url.host}${url.pathname}`;
    const m = /^(media|plug)\/(\d+)\.(wav|ogg|json)$/.exec(rel);
    if (!m) return notFound(`bad r6snd path ${rel}`);
    const id = Number(m[2]);
    if (m[1] === 'plug') {
      const info = mockPlugInfo(id);
      return info
        ? new Response(JSON.stringify(info), {
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
          })
        : notFound();
    }
    const wav = mockMediaWav(id);
    return wav ? bytesResponse(wav, 'audio/wav', request) : notFound(`media ${id} unavailable`);
  };
  ctx.provide('sound', { handle });
  ctx.handle('sound', {
    'sound:catalog': () => ({ items: [], total: 0 }),
    'sound:saveTags': () => undefined,
  });
}
