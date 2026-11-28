/**
 * Real-install check (R6_REAL=1): the r6snd:// handler serves real PCM WEM and gunfire PLUG media as
 * WAV (through the forge backend in-process; the app runs it in the sound worker). Writes only to %TEMP%.
 */
import path from 'node:path';
import { buildMediaIndex, type MediaIndexEntry, openForge } from '@r6/forge';
import type { PlugInfo } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createForgeBackend, mediaIndexPath, type SoundBackend } from './backend';
import { createSoundHandler, TRUNCATED_HEADER } from './handler';

const env = testEnv();
const run = env.real && env.hasOodle && env.hasForgeIndex;

function wavStats(b: Uint8Array) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  expect(String.fromCharCode(...b.subarray(0, 4))).toBe('RIFF');
  let p = 12;
  let channels = 0;
  let data: Uint8Array | undefined;
  while (p + 8 <= b.length) {
    const id = String.fromCharCode(...b.subarray(p, p + 4));
    const len = dv.getUint32(p + 4, true);
    if (id === 'fmt ') channels = dv.getUint16(p + 10, true);
    if (id === 'data') data = b.subarray(p + 8, p + 8 + len);
    p += 8 + len + (len & 1);
  }
  const d = data as Uint8Array;
  const dd = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let sum = 0;
  for (let i = 0; i + 2 <= d.length; i += 2) sum += (dd.getInt16(i, true) / 32768) ** 2;
  return {
    channels,
    frames: d.length / 2 / Math.max(1, channels),
    rms: Math.sqrt(sum / Math.max(1, d.length / 2)),
  };
}

/** Decoded frame count of an Ogg stream: the granule position of its last page. */
function oggFrames(b: Uint8Array): number {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  let granule = -1;
  while (p + 27 <= b.length && String.fromCharCode(...b.subarray(p, p + 4)) === 'OggS') {
    const g = dv.getBigInt64(p + 6, true);
    if (g >= 0n) granule = Number(g);
    const segs = b[p + 26];
    let body = 0;
    for (let i = 0; i < segs; i++) body += b[p + 27 + i];
    p += 27 + segs + body;
  }
  expect(p, 'Ogg pages cover the whole file').toBe(b.length);
  return granule;
}

describe.runIf(run)('r6snd handler (real install)', () => {
  const cacheDir = path.join(scratchDir('14'), 'app-cache');
  let backend: SoundBackend;
  let pcm: MediaIndexEntry[] = [];
  let vorbis: MediaIndexEntry | undefined;
  let prefetch: MediaIndexEntry[] = [];

  beforeAll(async () => {
    // pick real ids from the same media index the backend will load
    const forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
    });
    const idx = await buildMediaIndex(forge, { cachePath: mediaIndexPath(cacheDir) });
    pcm = idx.media.filter((e) => e.kind === 'pcm' && (e.samples ?? 0) > 1000).slice(0, 6);
    pcm.push(...idx.media.filter((e) => e.kind === 'pcm' && e.channels === 3).slice(0, 2));
    vorbis = idx.media.find((e) => e.kind === 'vorbis' && e.source === 'stream');
    // prefetch sources (the bank holds only a head): Vorbis and PCM, the longest up to 20 s
    const sec = (e: MediaIndexEntry) => (e.samples ?? 0) / e.rate;
    const pre = idx.media
      .filter((e) => e.source === 'prefetch' && e.kind !== 'plug' && sec(e) > 1 && sec(e) <= 20)
      .sort((a, b) => sec(b) - sec(a));
    prefetch = [
      ...pre.filter((e) => e.kind === 'vorbis').slice(0, 3),
      ...pre.filter((e) => e.kind === 'pcm').slice(0, 2),
    ];
    forge.close();
    backend = createForgeBackend({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      cacheDir,
    });
  }, 300_000);

  afterAll(() => backend?.close());

  it('reports a ready backend with the research counts', async () => {
    const st = await backend.status();
    expect(st.ready).toBe(true);
    expect(st.stats).toMatchObject({ banks: 654, inMemory: 55501, riff: 47847 });
  });

  it('serves real PCM media as decodable WAV (with Range)', async () => {
    const h = createSoundHandler({ backend });
    expect(pcm.length).toBeGreaterThan(4);
    for (const e of pcm) {
      const r = await h(new Request(`r6snd://media/${e.id}.wav`));
      expect(r.status, `media ${e.id}`).toBe(200);
      expect(r.headers.get('content-type')).toBe('audio/wav');
      const b = new Uint8Array(await r.arrayBuffer());
      const s = wavStats(b);
      expect(s.channels).toBe(e.channels);
      expect(s.frames).toBe(e.samples);
      expect(Number.isFinite(s.rms)).toBe(true);
      expect(s.rms).toBeGreaterThan(0);
      const part = await h(new Request(`r6snd://media/${e.id}.wav`, { headers: { Range: 'bytes=0-99' } }));
      expect(part.status).toBe(206);
      expect(new Uint8Array(await part.arrayBuffer())).toEqual(b.subarray(0, 100));
    }
  });

  it('serves the AK-12 gunfire PLUG as WAV + slice table (sound.md §2.3)', async () => {
    const h = createSoundHandler({ backend });
    const id = 0x2b14f8df;
    const info = (await (await h(new Request(`r6snd://plug/${id}.json`))).json()) as PlugInfo;
    expect(info).toMatchObject({ mediaId: id, channels: 1, rate: 48000, samples: 189067 });
    expect(info.slices.filter((s) => s.kind === 'shot').length).toBe(28);
    expect(info.slices.at(-1)?.kind).toBe('tail');
    const wav = await h(new Request(`r6snd://media/${id}.wav`));
    expect(wav.status).toBe(200);
    const s = wavStats(new Uint8Array(await wav.arrayBuffer()));
    expect(s.frames).toBe(189067);
    expect(s.rms).toBeGreaterThan(0);
  });

  it('serves Vorbis through unit 15 when available (404 while its codec is a stub)', async () => {
    const h = createSoundHandler({ backend });
    const r = await h(new Request(`r6snd://media/${vorbis?.id}.ogg`));
    expect([200, 404]).toContain(r.status);
    if (r.status === 200) expect(r.headers.get('content-type')).toBe('audio/ogg');
  });

  it('serves prefetch sources as the full stream file, not the in-memory head', async () => {
    const h = createSoundHandler({ backend });
    expect(prefetch.length).toBeGreaterThan(2);
    for (const e of prefetch) {
      // the index maps a prefetch source to its soundmedia RIFF (resourceUid 0), never the bank's head
      expect(e.resourceUid, `media ${e.id}`).toBe('0');
      const r = await backend.media(e.id);
      expect(r, `media ${e.id}`).not.toBeNull();
      expect(r?.truncated, `media ${e.id}`).toBeUndefined();
      const frames = r?.mime === 'audio/ogg' ? oggFrames(r.bytes) : wavStats(r?.bytes as Uint8Array).frames;
      // Vorbis: the last granule = decoded frames (unit 15 trims to the RIFF's sample count)
      expect(Math.abs(frames - (e.samples as number)), `media ${e.id}`).toBeLessThanOrEqual(1);
      const res = await h(new Request(`r6snd://media/${e.id}.${r?.mime === 'audio/ogg' ? 'ogg' : 'wav'}`));
      expect(res.status).toBe(200);
      expect(res.headers.get(TRUNCATED_HEADER)).toBeNull();
    }
  });

  it('pages the real catalog', async () => {
    const banks = await backend.catalog({ kind: 'banks', offset: 0, limit: 20 }, {});
    expect(banks.total).toBe(654);
    expect(banks.items).toHaveLength(20);
    const bankId = banks.items.find((b) => (b.leafCount ?? 0) > 0)?.id;
    const media = await backend.catalog({ kind: 'media', bankId, offset: 0, limit: 50 }, {});
    expect(media.total).toBeGreaterThan(0);
    expect(media.items.every((m) => m.bankId === bankId && m.previewUrl?.startsWith('r6snd://media/'))).toBe(
      true,
    );
    const plug = await backend.catalog({ kind: 'media', search: 'plug', offset: 0, limit: 1000 }, {});
    expect(plug.total).toBe(515);
  });
});
