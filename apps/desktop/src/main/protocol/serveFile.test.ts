import { describe, expect, it } from 'vitest';
import { bytesResponse, mimeOf, safeJoin } from './serveFile';

describe('serveFile helpers', () => {
  it('rejects path traversal', () => {
    expect(safeJoin('C:/cache', '../secret.txt')).toBeUndefined();
    expect(safeJoin('C:/cache', 'a/../../x')).toBeUndefined();
    expect(safeJoin('C:/cache', 'mapscene/1/manifest.json')).toBeDefined();
  });

  it('maps mime types', () => {
    expect(mimeOf('a.json')).toContain('json');
    expect(mimeOf('a.png')).toBe('image/png');
  });

  it('serves byte ranges', async () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const req = new Request('r6asset://cache/x.bin', { headers: { Range: 'bytes=2-5' } });
    const res = bytesResponse(bytes, 'application/octet-stream', req);
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe('bytes 2-5/10');
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([2, 3, 4, 5]);
    const full = bytesResponse(bytes, 'application/octet-stream', new Request('r6asset://cache/x.bin'));
    expect(full.status).toBe(200);
  });
});
