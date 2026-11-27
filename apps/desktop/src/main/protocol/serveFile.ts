/**
 * Serve a local file as a fetch Response with CORS and HTTP Range (206) support (FROZEN helper).
 * Used by the r6asset:// and r6snd:// handlers. Never serves outside an allowed root (`safeJoin`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

const MIME: Record<string, string> = {
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
};

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
};

export function mimeOf(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** Resolve `rel` under `root`; undefined if it escapes the root. */
export function safeJoin(root: string, rel: string): string | undefined {
  const decoded = rel
    .split('/')
    .map((s) => decodeURIComponent(s))
    .join(path.sep);
  const full = path.resolve(root, decoded.replace(/^[\\/]+/, ''));
  const r = path.resolve(root);
  if (full !== r && !full.startsWith(r + path.sep)) return undefined;
  return full;
}

export function notFound(msg = 'not found'): Response {
  return new Response(msg, { status: 404, headers: CORS_HEADERS });
}

export function bytesResponse(bytes: Uint8Array, contentType: string, request?: Request): Response {
  const total = bytes.length;
  const range = parseRange(request?.headers.get('range') ?? null, total);
  if (range) {
    return new Response(bytes.slice(range.start, range.end + 1) as Uint8Array<ArrayBuffer>, {
      status: 206,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': contentType,
        'Content-Length': String(range.end - range.start + 1),
        'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
        'Accept-Ranges': 'bytes',
      },
    });
  }
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': contentType,
      'Content-Length': String(total),
      'Accept-Ranges': 'bytes',
    },
  });
}

function parseRange(h: string | null, total: number): { start: number; end: number } | undefined {
  if (!h) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m) return undefined;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    start = Math.max(0, total - n);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? total - 1 : Math.min(total - 1, Number(m[2]));
  }
  if (!(start >= 0 && start <= end && end < total)) return undefined;
  return { start, end };
}

export async function serveFile(
  request: Request,
  file: string,
  contentType = mimeOf(file),
): Promise<Response> {
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
    if (!st.isFile()) return notFound();
  } catch {
    return notFound();
  }
  const total = st.size;
  const range = parseRange(request.headers.get('range'), total);
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
  };
  if (range) {
    headers['Content-Length'] = String(range.end - range.start + 1);
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${total}`;
    const stream = fs.createReadStream(file, { start: range.start, end: range.end });
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status: 206, headers });
  }
  headers['Content-Length'] = String(total);
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  const stream = fs.createReadStream(file);
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status: 200, headers });
}
