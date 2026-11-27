/**
 * r6snd:// request handler (main process):
 *   media/<id>.ogg | media/<id>.wav   playable audio (the Content-Type tells the real format)
 *   plug/<id>.json                    PlugInfo slice table
 * Mock ids (`mockMediaWav` / `mockPlugInfo`, ≥ 900000) are always served from the synthetic tones;
 * everything else goes to the backend (sound worker). Converted bytes live in a byte-capped LRU;
 * Range requests are answered from it (`bytesResponse`). Concurrent requests share one conversion.
 */
import { mockMediaWav, mockPlugInfo, type PlugInfo } from '@r6/shared';
import { bytesResponse, CORS_HEADERS, notFound } from '../protocol/serveFile';
import type { SoundBackend } from './backend';
import { ByteLru, type CachedMedia } from './lru';

export const SND_PATH_RE = /^(media|plug)\/(\d{1,10})\.(wav|ogg|json)$/;

export interface SoundHandlerOptions {
  /** Real-data backend; undefined = mock-only (R6_MOCK). */
  backend?: Pick<SoundBackend, 'media' | 'plug'>;
  cacheBytes?: number;
  log?: (msg: string) => void;
}

export interface SoundHandler {
  (request: Request): Promise<Response>;
  cache: ByteLru<CachedMedia>;
}

const JSON_MIME = 'application/json';

function jsonBytes(v: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(v));
}

function unavailable(msg: string): Response {
  return new Response(msg, { status: 503, headers: { ...CORS_HEADERS, 'Retry-After': '5' } });
}

export function createSoundHandler(opts: SoundHandlerOptions = {}): SoundHandler {
  const cache = new ByteLru<CachedMedia>(opts.cacheBytes ?? 256 << 20);
  const inflight = new Map<string, Promise<CachedMedia | null>>();

  const fromBackend = (key: string, kind: 'media' | 'plug', id: number): Promise<CachedMedia | null> => {
    let p = inflight.get(key);
    if (p) return p;
    const backend = opts.backend as NonNullable<SoundHandlerOptions['backend']>;
    p = (async (): Promise<CachedMedia | null> => {
      if (kind === 'plug') {
        const info = await backend.plug(id);
        return info ? { mime: JSON_MIME, bytes: jsonBytes(info) } : null;
      }
      const r = await backend.media(id);
      if (!r) return null;
      if (r.plug) cache.set(`plug/${id}`, { mime: JSON_MIME, bytes: jsonBytes(r.plug) });
      return { mime: r.mime, bytes: r.bytes };
    })();
    inflight.set(key, p);
    const done = () => inflight.delete(key);
    p.then(done, done);
    return p;
  };

  const handle = (async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const rel = `${url.host}${url.pathname}`.replace(/\/+$/, '');
    const m = SND_PATH_RE.exec(rel);
    if (!m) return notFound(`bad r6snd path ${rel}`);
    const kind = m[1] as 'media' | 'plug';
    const ext = m[3];
    if ((kind === 'plug') !== (ext === 'json')) return notFound(`bad r6snd path ${rel}`);
    const id = Number(m[2]);
    if (id > 0xffffffff) return notFound(`bad media id ${m[2]}`);

    // synthetic mock media (both modes)
    if (kind === 'plug') {
      const info: PlugInfo | undefined = mockPlugInfo(id);
      if (info) return bytesResponse(jsonBytes(info), JSON_MIME, request);
    } else {
      const wav = mockMediaWav(id);
      if (wav) return bytesResponse(wav, 'audio/wav', request);
    }
    if (!opts.backend) return notFound(`${kind} ${id} unavailable`);

    // the cache key ignores the extension: one conversion per media id
    const key = `${kind}/${id}`;
    let hit = cache.get(key);
    if (!hit) {
      let r: CachedMedia | null;
      try {
        r = await fromBackend(key, kind, id);
      } catch (e) {
        opts.log?.(`r6snd ${rel}: ${e instanceof Error ? e.message : String(e)}`);
        return unavailable(`sound backend unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!r) return notFound(`${kind} ${id} unavailable`);
      cache.set(key, r);
      hit = r;
    }
    return bytesResponse(hit.bytes, hit.mime, request);
  }) as SoundHandler;
  handle.cache = cache;
  return handle;
}
