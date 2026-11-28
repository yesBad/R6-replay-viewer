import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type MediaIndex, type MediaIndexEntry, mediaLookup } from '@r6/forge';
import { MOCK_PLUG_ID, type PlugInfo, type SoundCatalogItem } from '@r6/shared';
import { describe, expect, it, vi } from 'vitest';
import { resolveMedia, type SoundBackend, type SoundMediaResult, toPlayable } from './backend';
import { decorate, mockCatalogItems, pageItems } from './catalog';
import { pcmWemToWav, plugToWav, wavFromS16 } from './fallback';
import { createSoundHandler, TRUNCATED_HEADER } from './handler';
import { ByteLru } from './lru';
import { resolveSoundOptions } from './paths';
import { createTagStore } from './tags';

const req = (url: string, init?: RequestInit) => new Request(url, init);

/** Parse a canonical WAV: format tag, channels, rate, bits, data bytes. */
function readWav(b: Uint8Array) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(...b.subarray(o, o + 4));
  expect(tag(0)).toBe('RIFF');
  expect(tag(8)).toBe('WAVE');
  expect(dv.getUint32(4, true)).toBe(b.length - 8);
  let p = 12;
  let fmt: { tag: number; channels: number; rate: number; bits: number } | undefined;
  let data: Uint8Array | undefined;
  while (p + 8 <= b.length) {
    const id = tag(p);
    const len = dv.getUint32(p + 4, true);
    if (id === 'fmt ')
      fmt = {
        tag: dv.getUint16(p + 8, true),
        channels: dv.getUint16(p + 10, true),
        rate: dv.getUint32(p + 12, true),
        bits: dv.getUint16(p + 22, true),
      };
    if (id === 'data') data = b.subarray(p + 8, p + 8 + len);
    p += 8 + len + (len & 1);
  }
  return { fmt, data };
}

function wwisePcm(channels: number, frames: number): Uint8Array {
  const pcm = new Uint8Array(frames * channels * 2);
  const pv = new DataView(pcm.buffer);
  for (let i = 0; i < frames * channels; i++) pv.setInt16(i * 2, (i * 37) % 20000, true);
  const fmtLen = 24;
  const out = new Uint8Array(12 + 8 + fmtLen + 8 + 16 + 8 + pcm.length);
  const dv = new DataView(out.buffer);
  const w = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
  };
  w(0, 'RIFF');
  dv.setUint32(4, out.length - 8, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  dv.setUint32(16, fmtLen, true);
  dv.setUint16(20, 0xfffe, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, 48000, true);
  dv.setUint32(28, 48000 * channels * 2, true);
  dv.setUint16(32, channels * 2, true);
  dv.setUint16(34, 16, true);
  dv.setUint16(36, 6, true);
  dv.setUint32(40, channels === 3 ? 0x7103 : 0x3102, true);
  let o = 12 + 8 + fmtLen;
  w(o, 'hash');
  dv.setUint32(o + 4, 16, true);
  o += 24;
  w(o, 'data');
  dv.setUint32(o + 4, pcm.length, true);
  out.set(pcm, o + 8);
  return out;
}

function gunfirePlug(channels: number, samples: number, slices: [number, number, number][], variant = 0x207) {
  const head = 60 + slices.length * 12 + 4;
  const pcmBytes = samples * channels * 2;
  const dataLen = head + pcmBytes;
  const out = new Uint8Array(8 + 24 + 8 + 8 + dataLen);
  const dv = new DataView(out.buffer);
  const w = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
  };
  w(0, 'PLUG');
  dv.setUint32(4, out.length - 8, true);
  w(8, 'hash');
  dv.setUint32(12, 16, true);
  w(32, 'junk');
  dv.setUint32(36, 0, true);
  w(40, 'data');
  dv.setUint32(44, dataLen, true);
  const b = 48;
  dv.setUint32(b, variant, true);
  dv.setUint32(b + 4, dataLen, true);
  dv.setUint32(b + 8, samples, true);
  dv.setUint32(b + 12, channels, true);
  dv.setUint32(b + 16, 48000, true);
  dv.setUint32(b + 56, slices.length, true);
  slices.forEach(([s, e, t], i) => {
    dv.setUint32(b + 60 + i * 12, s, true);
    dv.setUint32(b + 64 + i * 12, e, true);
    dv.setUint32(b + 68 + i * 12, t, true);
  });
  for (let i = 0; i < samples * channels; i++) dv.setInt16(b + head + i * 2, 1000 + (i % 7), true);
  return out;
}

describe('PCM fallbacks', () => {
  it('rewrites Wwise PCM (0xFFFE, no GUID) as a canonical WAV', () => {
    const wem = wwisePcm(2, 480);
    const r = pcmWemToWav(wem);
    expect(r).toMatchObject({ channels: 2, rate: 48000, samples: 480 });
    const { fmt, data } = readWav(r?.bytes as Uint8Array);
    expect(fmt).toEqual({ tag: 1, channels: 2, rate: 48000, bits: 16 });
    expect(data).toEqual(wem.subarray(wem.length - 480 * 4));
  });

  it('uses WAVE_FORMAT_EXTENSIBLE with the Wwise channel mask for > 2 channels', () => {
    const r = pcmWemToWav(wwisePcm(3, 100));
    const b = r?.bytes as Uint8Array;
    const { fmt } = readWav(b);
    expect(fmt?.tag).toBe(0xfffe);
    expect(fmt?.channels).toBe(3);
    expect(new DataView(b.buffer).getUint32(40, true)).toBe(7);
  });

  it('converts gunfire PLUG to WAV + slices; rejects other PLUG variants', () => {
    const plug = gunfirePlug(1, 300, [
      [0, 100, 0],
      [100, 200, 1],
      [200, 300, 2],
    ]);
    const r = plugToWav(plug, 42);
    expect(r?.info).toEqual({
      mediaId: 42,
      channels: 1,
      rate: 48000,
      samples: 300,
      slices: [
        { start: 0, end: 100, kind: 'shot' },
        { start: 100, end: 200, kind: 'shot' },
        { start: 200, end: 300, kind: 'tail' },
      ],
    });
    const { fmt, data } = readWav(r?.wav.bytes as Uint8Array);
    expect(fmt).toEqual({ tag: 1, channels: 1, rate: 48000, bits: 16 });
    expect(data?.length).toBe(600);
    expect(new DataView((data as Uint8Array).buffer, (data as Uint8Array).byteOffset).getInt16(0, true)).toBe(
      1000,
    );
    expect(plugToWav(gunfirePlug(1, 10, [], 0x20400), 1)).toBeUndefined();
    expect(pcmWemToWav(new Uint8Array(8))).toBeUndefined();
  });

  it('pads odd PCM payloads', () => {
    const b = wavFromS16(new Uint8Array(3), 1, 8000);
    expect(b.length % 2).toBe(0);
  });

  it('skips the RIFF pad byte after an odd-sized chunk', () => {
    const src = wwisePcm(1, 10);
    const fmtEnd = 12 + 8 + 24;
    const odd = Uint8Array.from([0x6f, 0x64, 0x64, 0x20, 3, 0, 0, 0, 1, 2, 3, 0]); // 'odd ' len 3 + pad
    const wem = new Uint8Array(src.length + odd.length);
    wem.set(src.subarray(0, fmtEnd));
    wem.set(odd, fmtEnd);
    wem.set(src.subarray(fmtEnd), fmtEnd + odd.length);
    new DataView(wem.buffer).setUint32(4, wem.length - 8, true);
    expect(pcmWemToWav(wem)?.samples).toBe(10);
  });
});

describe('ByteLru', () => {
  it('evicts least recently used items over the byte cap', () => {
    const lru = new ByteLru<{ bytes: Uint8Array }>(10, 8);
    lru.set('a', { bytes: new Uint8Array(4) });
    lru.set('b', { bytes: new Uint8Array(4) });
    lru.get('a');
    lru.set('c', { bytes: new Uint8Array(4) });
    expect(lru.get('b')).toBeUndefined();
    expect(lru.get('a')).toBeDefined();
    lru.set('big', { bytes: new Uint8Array(9) });
    expect(lru.get('big')).toBeUndefined();
    expect(lru.bytes).toBe(8);
  });
});

describe('r6snd handler', () => {
  it('serves mock media with Range support and 404s unknown ids without a backend', async () => {
    const h = createSoundHandler();
    const r = await h(req('r6snd://media/900001.wav'));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('audio/wav');
    const all = new Uint8Array(await r.arrayBuffer());
    expect(String.fromCharCode(...all.subarray(0, 4))).toBe('RIFF');
    const part = await h(req('r6snd://media/900001.wav', { headers: { Range: 'bytes=4-11' } }));
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 4-11/${all.length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(all.subarray(4, 12));
    const plug = await h(req(`r6snd://plug/${MOCK_PLUG_ID}.json`));
    const info = (await plug.json()) as PlugInfo;
    expect(info.slices.length).toBeGreaterThan(1);
    expect((await h(req('r6snd://media/123.wav'))).status).toBe(404);
    expect((await h(req('r6snd://media/abc.wav'))).status).toBe(404);
    expect((await h(req('r6snd://plug/900100.wav'))).status).toBe(404);
    expect((await h(req('r6snd://media/900001.json'))).status).toBe(404);
    expect((await h(req('r6snd://media/99999999999.wav'))).status).toBe(404);
  });

  it('caches backend conversions, shares in-flight work and maps failures', async () => {
    const ogg = new Uint8Array([79, 103, 103, 83, 1, 2, 3, 4]);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const media = vi.fn(async (id: number): Promise<SoundMediaResult | null> => {
      await gate;
      if (id === 42) return { mime: 'audio/ogg', bytes: ogg };
      if (id === 43)
        return {
          mime: 'audio/wav',
          bytes: new Uint8Array(4),
          plug: { mediaId: 43, channels: 1, rate: 48000, samples: 4, slices: [] },
        };
      if (id === 44) throw new Error('no oodle');
      return null;
    });
    const plug = vi.fn(async () => null);
    const backend: Pick<SoundBackend, 'media' | 'plug'> = { media, plug };
    const h = createSoundHandler({ backend, log: () => {} });
    const p1 = h(req('r6snd://media/42.ogg'));
    const p2 = h(req('r6snd://media/42.ogg', { headers: { Range: 'bytes=0-3' } }));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('content-type')).toBe('audio/ogg');
    expect(new Uint8Array(await r1.arrayBuffer())).toEqual(ogg);
    expect(r2.status).toBe(206);
    expect(media).toHaveBeenCalledTimes(1);
    // cached; the extension does not matter (content-type tells the format)
    expect((await h(req('r6snd://media/42.wav'))).headers.get('content-type')).toBe('audio/ogg');
    expect(media).toHaveBeenCalledTimes(1);
    // PLUG media also fills plug/<id>.json
    expect((await h(req('r6snd://media/43.wav'))).status).toBe(200);
    const pj = await h(req('r6snd://plug/43.json'));
    expect(((await pj.json()) as PlugInfo).mediaId).toBe(43);
    expect(plug).not.toHaveBeenCalled();
    expect((await h(req('r6snd://media/44.ogg'))).status).toBe(503);
    expect((await h(req('r6snd://media/45.ogg'))).status).toBe(404);
    expect((await h(req('r6snd://plug/46.json'))).status).toBe(404);
    expect(h.cache.size).toBe(3); // media/42, media/43, plug/43
  });

  it('marks truncated media with X-R6-Truncated (also on cache hits and Range) and logs it once', async () => {
    const media = vi.fn(
      async (id: number): Promise<SoundMediaResult | null> =>
        id === 7
          ? { mime: 'audio/ogg', bytes: new Uint8Array(16), truncated: true }
          : { mime: 'audio/wav', bytes: new Uint8Array(16) },
    );
    const logs: string[] = [];
    const h = createSoundHandler({
      backend: { media, plug: async () => null },
      cacheBytes: 64,
      log: (m) => logs.push(m),
    });
    const r = await h(req('r6snd://media/7.ogg'));
    expect(r.status).toBe(200);
    expect(r.headers.get(TRUNCATED_HEADER)).toBe('1');
    expect(r.headers.get('access-control-expose-headers')).toContain(TRUNCATED_HEADER);
    const part = await h(req('r6snd://media/7.ogg', { headers: { Range: 'bytes=0-3' } }));
    expect(part.status).toBe(206);
    expect(part.headers.get(TRUNCATED_HEADER)).toBe('1');
    expect(media).toHaveBeenCalledTimes(1);
    const ok = await h(req('r6snd://media/8.wav'));
    expect(ok.headers.get(TRUNCATED_HEADER)).toBeNull();
    expect(ok.headers.get('access-control-expose-headers')).toContain(TRUNCATED_HEADER);
    // evicted (16-byte items, 64-byte cap → 16 per item) and converted again: still one log line
    h.cache.clear();
    expect((await h(req('r6snd://media/7.ogg'))).headers.get(TRUNCATED_HEADER)).toBe('1');
    expect(media).toHaveBeenCalledTimes(3);
    expect(logs.filter((l) => l.includes('7') && l.includes('truncated'))).toHaveLength(1);
    // mock media never carries the header
    expect((await h(req('r6snd://media/900001.wav'))).headers.get(TRUNCATED_HEADER)).toBeNull();
  });
});

describe('sound backend media resolution', () => {
  const entry = (e: Partial<MediaIndexEntry> & Pick<MediaIndexEntry, 'id' | 'source'>): MediaIndexEntry => ({
    kind: 'vorbis',
    forge: 'x.forge',
    resourceUid: '0',
    offset: 0,
    length: 100,
    channels: 1,
    rate: 48000,
    ...e,
  });
  const index = (media: MediaIndexEntry[]): MediaIndex => ({
    version: 1,
    builtAt: '',
    banks: [],
    media,
    stats: { banks: 0, inMemory: 0, riff: 0, streamedResolved: 0, streamedTotal: 0 },
  });

  it('prefers the complete (non-inmemory) copy of a repeated id, in either order', () => {
    const head = entry({ id: 5, source: 'inmemory', length: 8192, samples: 1000 });
    const full = entry({ id: 5, source: 'prefetch', length: 90_000, samples: 48000, hash32: 0xabc });
    for (const media of [
      [head, full],
      [full, head],
    ])
      expect(resolveMedia(mediaLookup(index(media)), 5)).toBe(full);
  });

  it('falls back to hash32 (first entry wins) and misses cleanly', () => {
    const a = entry({ id: 1, source: 'stream', hash32: 0x77 });
    const b = entry({ id: 2, source: 'stream', hash32: 0x77 });
    const l = mediaLookup(index([a, b]));
    expect(resolveMedia(l, 0x77)).toBe(a);
    expect(resolveMedia(l, 2)).toBe(b);
    expect(resolveMedia(l, 3)).toBeUndefined();
  });

  it('carries truncation through toPlayable (PCM fallback: fewer frames than the index declares)', async () => {
    // PCM RIFF whose data chunk declares 400 bytes but holds 200 (unit 15's codec or the fallback)
    const pcm = new Uint8Array(200).fill(1);
    const full = wavFromS16(pcm, 1, 48000);
    const dv = new DataView(full.buffer);
    const dataLenAt = full.length - pcm.length - 4;
    dv.setUint32(dataLenAt, 400, true);
    const e = entry({ id: 9, source: 'stream', kind: 'pcm', samples: 200 });
    const r = await toPlayable(e, full);
    expect(r?.mime).toBe('audio/wav');
    expect(r?.truncated).toBe(true);
    const complete = await toPlayable({ ...e, samples: 100 }, wavFromS16(pcm, 1, 48000));
    expect(complete?.truncated).toBeUndefined();
  });
});

describe('sound catalog + tags', () => {
  const items: SoundCatalogItem[] = [
    { id: 10, kind: 'media', bankId: 1, bankName: 'BNK_A', durationSec: 1 },
    { id: 0xabc, kind: 'media', bankId: 2, bankName: 'BNK_B' },
    { id: 12, kind: 'media', bankId: 1, bankName: 'BNK_A' },
  ];

  it('filters by bank, tokens and hex ids; pages', () => {
    expect(pageItems(items, { kind: 'media', offset: 0, limit: 10 }, {}).total).toBe(3);
    expect(
      pageItems(items, { kind: 'media', bankId: 1, offset: 0, limit: 10 }, {}).items.map((i) => i.id),
    ).toEqual([10, 12]);
    expect(pageItems(items, { kind: 'media', search: '0xabc', offset: 0, limit: 10 }, {}).items[0].id).toBe(
      0xabc,
    );
    expect(pageItems(items, { kind: 'media', search: 'bnk_a 12', offset: 0, limit: 10 }, {}).total).toBe(1);
    const p = pageItems(items, { kind: 'media', offset: 1, limit: 1 }, {});
    expect(p).toMatchObject({ total: 3, items: [{ id: 0xabc }] });
    const tags = { 'media:12': { category: 'footstep.walk' as const, note: 'concrete', weaponKey: 'r4c' } };
    const t = pageItems(items, { kind: 'media', search: 'concrete', offset: 0, limit: 10 }, tags);
    expect(t.items).toEqual([decorate(items[2], tags)]);
    expect(t.items[0]).toMatchObject({ category: 'footstep.walk', tags: ['weapon:r4c', 'concrete'] });
  });

  it('serves a mock catalog of banks, events and media', () => {
    expect(mockCatalogItems('banks')).toHaveLength(1);
    const media = mockCatalogItems('media');
    expect(media.find((m) => m.id === 900001)?.previewUrl).toBe('r6snd://media/900001.wav');
    expect(media.find((m) => m.id === MOCK_PLUG_ID)).toBeDefined();
    const events = mockCatalogItems('events');
    expect(events.length).toBeGreaterThan(10);
    expect(events.every((e) => e.previewUrl?.startsWith('r6snd://media/'))).toBe(true);
    expect(events.some((e) => e.category)).toBe(true);
  });

  it('persists tag patches to userData and reloads them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-tags-'));
    try {
      const file = path.join(dir, 'sound-tags.json');
      const a = createTagStore(file);
      a.apply({
        tags: { 'event:1': { category: 'kill.confirm', note: 'x' }, 'media:2': { weaponKey: 'ak12' } },
      });
      a.apply({ tags: { 'media:2': null, 'bank:3': { note: '' } } });
      const b = createTagStore(file);
      expect(b.all()).toEqual({ 'event:1': { category: 'kill.confirm', note: 'x' } });
      expect(() => b.apply({ tags: { 'nope:1': null } })).toThrow();
      expect(() => b.apply({ tags: { '../x': null } })).toThrow();
      // a rejected patch changes nothing (memory or disk)
      expect(() => b.apply({ tags: { 'event:5': { note: 'y' }, bogus: null } })).toThrow();
      expect(b.all()['event:5']).toBeUndefined();
      expect(createTagStore(file).all()['event:5']).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sound paths (optional asset service)', () => {
  const settings = (oodlePath = '') => ({ get: () => ({ assets: { oodlePath } }) });
  /** A MainContext slice whose `use` knows only the given services (like ctx.use: throws otherwise). */
  const ctxWith = (services: Record<string, unknown>) =>
    ({
      paths: { cacheDir: () => 'C:/fallback-cache' },
      use: (name: string) => {
        if (!(name in services)) throw new Error(`main service '${name}' not registered`);
        return services[name];
      },
    }) as unknown as Parameters<typeof resolveSoundOptions>[0];
  const fallbackIndex = path.join('C:/fallback-cache', 'index', 'forge-index.bin');

  it('falls back to ctx paths, R6_FORGE_INDEX and settings without an asset service', async () => {
    const ctx = ctxWith({ settings: settings('D:/oodle.dll') });
    expect(await resolveSoundOptions(ctx, 'G:/siege', { env: {} })).toEqual({
      gameDir: 'G:/siege',
      cacheDir: 'C:/fallback-cache',
      indexPath: fallbackIndex,
      oodlePath: 'D:/oodle.dll',
    });
    const dev = await resolveSoundOptions(ctx, 'G:/siege', { env: { R6_FORGE_INDEX: 'F:/dev-index.bin' } });
    expect(dev.indexPath).toBe('F:/dev-index.bin');
    expect((await resolveSoundOptions(ctxWith({}), 'G:/siege', { env: {} })).oodlePath).toBeUndefined();
  });

  it('prefers the asset service (methods keep their this) and tolerates broken members', async () => {
    class FakeAssetService {
      root = 'C:/svc-cache';
      cacheDir() {
        return this.root;
      }
      indexPath() {
        return `${this.root}/index/forge-index.bin`;
      }
      async resolveOodle() {
        return { ok: true, path: 'E:/game/oo2core_9_win64.dll' };
      }
    }
    const ctx = ctxWith({ assetService: new FakeAssetService(), settings: settings('D:/oodle.dll') });
    expect(await resolveSoundOptions(ctx, 'G:/siege', { env: {} })).toEqual({
      gameDir: 'G:/siege',
      cacheDir: 'C:/svc-cache',
      indexPath: 'C:/svc-cache/index/forge-index.bin',
      oodlePath: 'E:/game/oo2core_9_win64.dll',
    });
    // the dev index is used until the service has seeded its own copy
    const env = { R6_FORGE_INDEX: 'F:/dev-index.bin' };
    const unseeded = await resolveSoundOptions(ctx, 'G:/siege', { env, exists: () => false });
    expect(unseeded.indexPath).toBe('F:/dev-index.bin');
    const seeded = await resolveSoundOptions(ctx, 'G:/siege', { env, exists: () => true });
    expect(seeded.indexPath).toBe('C:/svc-cache/index/forge-index.bin');
    // Oodle not found by the service → configured path; throwing / missing members → fallbacks
    const broken = {
      cacheDir: () => {
        throw new Error('boom');
      },
      resolveOodle: async () => ({ ok: false, error: 'no DLL' }),
    };
    const ctxBroken = ctxWith({ assetService: broken, settings: settings('D:/oodle.dll') });
    expect(await resolveSoundOptions(ctxBroken, 'G:/x', { env: {} })).toEqual({
      gameDir: 'G:/x',
      cacheDir: 'C:/fallback-cache',
      indexPath: fallbackIndex,
      oodlePath: 'D:/oodle.dll',
    });
    const rejecting = { resolveOodle: () => Promise.reject(new Error('worker died')) };
    const r = await resolveSoundOptions(ctxWith({ assetService: rejecting }), 'G:/x', { env: {} });
    expect(r.oodlePath).toBeUndefined();
  });
});
