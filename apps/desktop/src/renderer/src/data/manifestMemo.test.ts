/**
 * Unit 98: `loadMapScene` memoizes the parsed manifest of the last map (a same-map reload skips the fetch and
 * the parse), checks the file's size and first bytes with a ranged read, and drops it when a map scene job
 * finishes.
 */
import { MOCK_WORLD_ID, mapSceneUrl } from '@r6/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Map<string, (p: unknown) => void>();
vi.mock('../bridge', () => ({
  invoke: vi.fn(async (ch: string) =>
    ch === 'assets:ensureMapScene'
      ? { worldId: MOCK_WORLD_ID, manifestUrl: mapSceneUrl(MOCK_WORLD_ID) }
      : null,
  ),
  on: (event: string, cb: (p: unknown) => void) => {
    listeners.set(event, cb);
    return () => listeners.delete(event);
  },
  isMockBridge: () => true,
}));

const { clearManifestMemo, loadMapScene } = await import('./index');

const BODY = '{"format":"r6-mapscene","worldId":"1","builtAt":"2026-12-09T05:03:05.385Z","n":1}';
let body = BODY;
/** The server ignores Range headers (answers 200 with the whole file). */
let noRanges = false;
const calls: string[] = [];

function respond(range: string | undefined) {
  const bytes = new TextEncoder().encode(body);
  const m = range && !noRanges ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
  const part = m ? bytes.subarray(Number(m[1]), Math.min(bytes.length, Number(m[2]) + 1)) : bytes;
  const headers: Record<string, string> = { 'content-length': String(part.byteLength) };
  if (m) headers['content-range'] = `bytes ${m[1]}-${Number(m[1]) + part.byteLength - 1}/${bytes.byteLength}`;
  return {
    ok: true,
    status: m ? 206 : 200,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    text: async () => new TextDecoder().decode(part),
  } as unknown as Response;
}

beforeEach(() => {
  clearManifestMemo();
  calls.length = 0;
  body = BODY;
  noRanges = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range;
      calls.push(range ? 'RANGE' : 'GET');
      return respond(range);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('loadMapScene manifest memo', () => {
  it('parses once; a reload of the same map only reads the first bytes', async () => {
    const a = await loadMapScene(MOCK_WORLD_ID, undefined);
    const b = await loadMapScene(MOCK_WORLD_ID, undefined);
    const c = await loadMapScene(MOCK_WORLD_ID, undefined);
    expect(b?.manifest).toBe(a?.manifest);
    expect(c?.manifest).toBe(a?.manifest);
    expect(calls).toEqual(['GET', 'RANGE', 'RANGE']);
  });

  it('a rebuild of the same size (another builtAt) is fetched again', async () => {
    const a = await loadMapScene(MOCK_WORLD_ID, undefined);
    body = BODY.replace('05:03:05.385Z', '06:41:17.002Z');
    const b = await loadMapScene(MOCK_WORLD_ID, undefined);
    expect(b?.manifest).not.toBe(a?.manifest);
    expect(b?.manifest.builtAt).toBe('2026-12-09T06:41:17.002Z');
    expect(calls).toEqual(['GET', 'RANGE', 'GET']);
  });

  it('a server without ranges: the answer to the check is the whole file, parsed', async () => {
    const a = await loadMapScene(MOCK_WORLD_ID, undefined);
    noRanges = true;
    body = BODY.replace('"n":1', '"n":3');
    const b = await loadMapScene(MOCK_WORLD_ID, undefined);
    expect((b?.manifest as unknown as { n: number } | undefined)?.n).toBe(3);
    expect(b?.manifest).not.toBe(a?.manifest);
    expect(calls).toEqual(['GET', 'RANGE']);
  });

  it('a manifest of another size is fetched again', async () => {
    const a = await loadMapScene(MOCK_WORLD_ID, undefined);
    body = '{"format":"r6-mapscene","worldId":"1","n":22}';
    const b = await loadMapScene(MOCK_WORLD_ID, undefined);
    expect(b?.manifest).not.toBe(a?.manifest);
    expect((b?.manifest as unknown as { n: number } | undefined)?.n).toBe(22);
    expect(calls).toEqual(['GET', 'RANGE', 'GET']);
  });

  it('a finished map scene job drops the memo', async () => {
    await loadMapScene(MOCK_WORLD_ID, undefined);
    listeners.get('assets:progress')?.({ kind: 'mapScene', state: 'done', jobId: 'j1' });
    await loadMapScene(MOCK_WORLD_ID, undefined);
    expect(calls).toEqual(['GET', 'GET']);
  });
});
