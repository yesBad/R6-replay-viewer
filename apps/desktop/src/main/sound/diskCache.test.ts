import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PlugInfo } from '@r6/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SoundBackend, SoundMediaResult } from './backend';
import { forgeCacheBytes, soundMemoryBytes } from './budget';
import {
  BuildPin,
  DECODER_VERSION,
  type DiskScope,
  entryFile,
  parseEntryFile,
  SoundDiskCache,
  scopeDir,
} from './diskCache';
import { createSoundHandler, TRUNCATED_HEADER } from './handler';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

let root: string;
let caches: SoundDiskCache[] = [];
/** A cache whose fire-and-forget writes / touches the teardown waits for (Windows: no EBUSY on rm). */
const mk = (max: number, log?: (m: string) => void) => {
  const c = new SoundDiskCache(max, log);
  caches.push(c);
  return c;
};
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-snd-disk-'));
});
afterEach(async () => {
  await Promise.all(caches.map((c) => c.idle()));
  caches = [];
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);
const scopeOf = (build = 'fp-1'): DiskScope => ({ root, build });
const files = (s: DiskScope) => (fs.existsSync(scopeDir(s)) ? fs.readdirSync(scopeDir(s)).sort() : []);

describe('sound budgets (unit 95)', () => {
  it('scale the converted-media and forge payload caps with RAM', () => {
    expect(soundMemoryBytes(4 * GB)).toBe(64 * MB);
    expect(soundMemoryBytes(8 * GB)).toBe(128 * MB);
    expect(soundMemoryBytes(32 * GB)).toBe(256 * MB);
    expect(soundMemoryBytes(Number.NaN)).toBe(256 * MB);
    expect(forgeCacheBytes(8 * GB)).toBe(48 * MB);
    expect(forgeCacheBytes(64 * GB)).toBe(96 * MB);
  });
});

describe('sound disk cache keys (unit 95)', () => {
  it('files entries by build + decoder version, kind, id, format and truncation', () => {
    const d = scopeDir({ root, build: '12-abcdef01' });
    expect(path.basename(d)).toBe(`12-abcdef01-d${DECODER_VERSION}`);
    // anything unsafe in a build string never reaches the file system as a path
    expect(path.dirname(scopeDir({ root, build: '../x/y' }))).toBe(root);
    expect(entryFile('media', 42, 'audio/ogg')).toBe('media-42.ogg');
    expect(entryFile('media', 42, 'audio/wav', true)).toBe('media-42.t.wav');
    expect(entryFile('plug', 9, 'application/json')).toBe('plug-9.json');
    expect(entryFile('media', 1, 'text/html')).toBeUndefined();
    expect(entryFile('media', -1, 'audio/ogg')).toBeUndefined();
    expect(parseEntryFile('media-42.t.wav')).toEqual({ key: 'media-42', mime: 'audio/wav', truncated: true });
    expect(parseEntryFile('plug-9.json')).toEqual({
      key: 'plug-9',
      mime: 'application/json',
      truncated: false,
    });
    expect(parseEntryFile('media-42.ogg.123.1.tmp')).toBeUndefined();
    expect(parseEntryFile('notes.txt')).toBeUndefined();
  });
});

describe('BuildPin (unit 95)', () => {
  it('pins the first build per install + cache dir; another build turns the disk cache off', () => {
    const pin = new BuildPin();
    expect(pin.accepts('game|cache', 'A')).toBe(true);
    expect(pin.accepts('game|cache', 'A')).toBe(true);
    // a patch while the app runs: the sound worker still serves the old index
    expect(pin.accepts('game|cache', 'B')).toBe(false);
    // another install / cache dir: the worker opens a new backend
    expect(pin.accepts('game2|cache', 'B')).toBe(true);
  });
});

describe('SoundDiskCache (unit 95)', () => {
  it('round-trips bytes, format and the truncation flag across instances (app restarts)', async () => {
    const s = scopeOf();
    const a = mk(MB);
    expect(await a.get(s, 'media', 1)).toBeNull();
    await a.set(s, 'media', 1, { mime: 'audio/ogg', bytes: bytes(100, 1) });
    await a.set(s, 'media', 2, { mime: 'audio/wav', bytes: bytes(50, 2), truncated: true });
    await a.set(s, 'plug', 2, { mime: 'application/json', bytes: new TextEncoder().encode('{"a":1}') });
    expect(files(s)).toEqual(['media-1.ogg', 'media-2.t.wav', 'plug-2.json']);
    const b = mk(MB);
    const m1 = await b.get(s, 'media', 1);
    expect(m1?.mime).toBe('audio/ogg');
    expect(m1?.bytes).toEqual(bytes(100, 1));
    expect(m1?.truncated).toBeUndefined();
    const m2 = await b.get(s, 'media', 2);
    expect(m2).toMatchObject({ mime: 'audio/wav', truncated: true });
    expect(new TextDecoder().decode((await b.get(s, 'plug', 2))?.bytes)).toBe('{"a":1}');
    expect(await b.get(s, 'plug', 1)).toBeNull();
    expect(b.stats()).toMatchObject({ entries: 3, bytes: 157, hits: 3, misses: 1 });
  });

  it('evicts least recently used entries over the cap (recency survives a restart via mtime)', async () => {
    const s = scopeOf();
    const a = mk(1000);
    for (let i = 1; i <= 4; i++) {
      await a.set(s, 'media', i, { mime: 'audio/ogg', bytes: bytes(240) });
      // written in an earlier session, oldest first
      const t = new Date(Date.now() - (10 - i) * 60_000);
      fs.utimesSync(path.join(scopeDir(s), `media-${i}.ogg`), t, t);
    }
    expect(a.stats().bytes).toBe(960);
    // next session: 1 is used first (its mtime is refreshed), then 5 is written
    const b = mk(1000);
    expect(await b.get(s, 'media', 1)).not.toBeNull();
    await b.set(s, 'media', 5, { mime: 'audio/ogg', bytes: bytes(240) });
    // 1200 > 1000 → down to ≤ 900: the two least recently used go (2, 3)
    await vi.waitFor(() => expect(files(s)).toEqual(['media-1.ogg', 'media-4.ogg', 'media-5.ogg']));
    expect(b.stats()).toMatchObject({ entries: 3, bytes: 720, evicted: 2 });
    // another session with a smaller cap: by mtime 4 is the oldest now (1 was touched on its hit)
    const c = mk(600); // 720 > 600 → down to ≤ 540: only 4 goes
    expect(await c.get(s, 'media', 5)).not.toBeNull();
    await vi.waitFor(() => expect(files(s)).toEqual(['media-1.ogg', 'media-5.ogg']));
    expect(c.stats().entries).toBe(2);
  });

  it('removes folders of another build or decoder version and leftover temp files', async () => {
    const old = scopeOf('fp-old');
    const a = mk(MB);
    await a.set(old, 'media', 1, { mime: 'audio/ogg', bytes: bytes(10) });
    fs.mkdirSync(path.join(root, `fp-new-d${DECODER_VERSION - 1}`));
    const cur = scopeOf('fp-new');
    fs.mkdirSync(scopeDir(cur), { recursive: true });
    fs.writeFileSync(path.join(scopeDir(cur), 'media-3.ogg.99.1.tmp'), 'partial');
    fs.writeFileSync(path.join(scopeDir(cur), 'media-4.ogg'), ''); // empty: never served
    const logs: string[] = [];
    const b = mk(MB, (m) => logs.push(m));
    expect(await b.get(cur, 'media', 1)).toBeNull(); // the old build's conversion is not this build's
    expect(await b.get(cur, 'media', 4)).toBeNull();
    expect(fs.readdirSync(root)).toEqual([path.basename(scopeDir(cur))]);
    expect(files(cur)).toEqual(['media-4.ogg']);
    expect(logs.filter((l) => l.includes('removed'))).toHaveLength(2);
  });

  it('treats a vanished or emptied file as a miss and forgets it', async () => {
    const s = scopeOf();
    const a = mk(MB);
    await a.set(s, 'media', 1, { mime: 'audio/ogg', bytes: bytes(10) });
    fs.rmSync(path.join(scopeDir(s), 'media-1.ogg'));
    expect(await a.get(s, 'media', 1)).toBeNull();
    expect(a.stats()).toMatchObject({ entries: 0, bytes: 0 });
    // oversized items (> a quarter of the cap) and unknown formats are not stored
    await a.set(s, 'media', 2, { mime: 'audio/ogg', bytes: bytes(MB) });
    await a.set(s, 'media', 3, { mime: 'audio/mpeg', bytes: bytes(10) });
    expect(files(s)).toEqual([]);
  });
});

describe('r6snd handler + disk cache (unit 95)', () => {
  const ogg = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]);
  const plugInfo: PlugInfo = {
    mediaId: 5,
    rate: 48000,
    channels: 1,
    samples: 10,
    slices: [{ start: 0, end: 10, kind: 'shot' }],
  };

  it('writes conversions (and PLUG slice tables) to disk; a restarted handler serves them without the backend', async () => {
    const s = scopeOf('fp-1');
    const media = vi.fn(
      async (id: number): Promise<SoundMediaResult | null> =>
        id === 5
          ? { mime: 'audio/wav', bytes: ogg, plug: plugInfo }
          : id === 6
            ? { mime: 'audio/ogg', bytes: ogg, truncated: true }
            : { mime: 'audio/ogg', bytes: ogg },
    );
    const backend: Pick<SoundBackend, 'media' | 'plug'> = { media, plug: async () => null };
    const cache = mk(MB);
    const h1 = createSoundHandler({ backend, log: () => {}, disk: { cache, scope: async () => s } });
    for (const id of [4, 5, 6]) expect((await h1(new Request(`r6snd://media/${id}.ogg`))).status).toBe(200);
    expect(media).toHaveBeenCalledTimes(3);
    await vi.waitFor(() =>
      expect(files(s)).toEqual(['media-4.ogg', 'media-5.wav', 'media-6.t.ogg', 'plug-5.json']),
    );

    // second app start: fresh memory LRU, fresh index, backend never asked
    const media2 = vi.fn(async (): Promise<SoundMediaResult | null> => null);
    const plug2 = vi.fn(async () => null);
    const logs: string[] = [];
    const h2 = createSoundHandler({
      backend: { media: media2, plug: plug2 },
      log: (m) => logs.push(m),
      disk: { cache: mk(MB), scope: async () => s },
    });
    const r4 = await h2(new Request('r6snd://media/4.ogg'));
    expect(r4.headers.get('content-type')).toBe('audio/ogg');
    expect(new Uint8Array(await r4.arrayBuffer())).toEqual(ogg);
    expect((await h2(new Request('r6snd://media/5.wav'))).headers.get('content-type')).toBe('audio/wav');
    const r6 = await h2(new Request('r6snd://media/6.ogg', { headers: { Range: 'bytes=0-3' } }));
    expect(r6.status).toBe(206);
    expect(r6.headers.get(TRUNCATED_HEADER)).toBe('1');
    expect(logs.filter((l) => l.includes('truncated'))).toHaveLength(1);
    const p5 = await h2(new Request('r6snd://plug/5.json'));
    expect(await p5.json()).toEqual(plugInfo);
    expect(media2).not.toHaveBeenCalled();
    expect(plug2).not.toHaveBeenCalled();
  });

  it('skips the disk without a scope (no install) and keeps 503 / 404 semantics', async () => {
    const cache = mk(MB);
    const get = vi.spyOn(cache, 'get');
    const h = createSoundHandler({
      backend: {
        media: async (id) => {
          if (id === 1) throw new Error('index building');
          return null;
        },
        plug: async () => null,
      },
      log: () => {},
      disk: { cache, scope: async () => undefined },
    });
    expect((await h(new Request('r6snd://media/1.ogg'))).status).toBe(503);
    expect((await h(new Request('r6snd://media/2.ogg'))).status).toBe(404);
    expect(get).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
