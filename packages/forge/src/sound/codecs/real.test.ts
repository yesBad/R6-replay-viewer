/**
 * Real-data codec tests (R6_REAL=1; read-only on the install). Samples Wwise Vorbis / PCM WEMs from
 * the soundmedia forges and in-memory media, converts each and validates the output structurally
 * (Ogg CRC + granules == Wwise sample count, WAV frame counts), and checks the AK-12 gunfire PLUG.
 * Chromium decoding of the outputs is covered by apps/desktop/e2e/15-audio-codecs.spec.ts.
 */
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../../core/forge';
import { convertPlug, convertWem } from './index';
import { oggPackets, oggPageCrcOk, parseOggPages } from './ogg';
import {
  mediaKey,
  readForgeRange,
  readInMemoryMedia,
  scanInMemoryMedia,
  scanSoundmediaRiffs,
  stratify,
} from './probe';
import { parseWem } from './riff';
import { readWavHeader } from './wav';

const env = testEnv();
const AK12_NPC_PLUG = 0x2b14f8df;

interface Sample {
  key: string;
  bytes: Uint8Array;
}

function checkOutput(s: Sample): { codec?: string } {
  const r = convertWem(s.bytes);
  expect(r.error, s.key).toBeUndefined();
  const a = r.audio;
  if (!a) return {};
  const info = parseWem(s.bytes);
  expect(a.channels).toBe(info?.fmt?.channels);
  expect(a.rate).toBe(info?.fmt?.rate);
  if (a.mime === 'audio/ogg') {
    const pages = parseOggPages(a.bytes);
    let used = 0;
    let prev = 0;
    for (const p of pages) {
      expect(oggPageCrcOk(a.bytes, p), s.key).toBe(true);
      expect(p.granule).toBeGreaterThanOrEqual(prev);
      prev = p.granule;
      used += p.length;
    }
    expect(used).toBe(a.bytes.length);
    const packets = oggPackets(a.bytes, pages);
    expect(packets.slice(0, 3).map((p) => p.data[0])).toEqual([1, 3, 5]);
    expect(packets[0].data[11]).toBe(a.channels);
    const last = pages[pages.length - 1];
    expect(last.flags & 4).toBe(4);
    expect(last.granule).toBe(a.samples);
    // Sample-accurate: exactly the Wwise sample count unless the source is a truncated prefetch head.
    if (!a.truncated) expect(a.samples, s.key).toBe(info?.vorb?.sampleCount);
    else expect(a.samples).toBeLessThanOrEqual(info?.vorb?.sampleCount ?? 0);
  } else {
    const h = readWavHeader(a.bytes);
    expect(h?.frames).toBe(a.samples);
    const blockAlign = ((info?.fmt?.bitsPerSample ?? 16) / 8) * (info?.fmt?.channels ?? 1);
    if (!a.truncated) expect(a.samples).toBe(Math.floor((info?.data?.size ?? 0) / blockAlign));
  }
  return { codec: a.codec };
}

describe.runIf(env.real)('audio codecs on real media', () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it('converts a stratified sample of soundmedia WEMs (Vorbis + PCM)', () => {
    const all: { key: string; forge: string; offset: number; length: number }[] = [];
    for (const r of scanSoundmediaRiffs(env.gameDir))
      if (r.length < 4_000_000)
        all.push({ key: mediaKey(r.head), forge: r.forge, offset: r.offset, length: r.length });
    expect(all.length).toBeGreaterThan(45_000); // sound.md: 47,847 RIFFs
    const picked = stratify(all, (c) => c.key, 3);
    const codecs = new Map<string, number>();
    for (const c of picked) {
      const { codec } = checkOutput({
        key: `${c.key} ${c.forge}@${c.offset}`,
        bytes: readForgeRange(env.gameDir, c.forge, c.offset, c.length),
      });
      if (codec) codecs.set(codec, (codecs.get(codec) ?? 0) + 1);
    }
    expect(codecs.get('vorbis') ?? 0).toBeGreaterThanOrEqual(30);
    expect(codecs.get('pcm') ?? 0).toBeGreaterThanOrEqual(5);
  });

  it('converts a stratified sample of in-memory WEMs (mono/stereo/3/4/6 ch, PCM, prefetch heads)', () => {
    const all: { key: string; entry: number }[] = [];
    for (const m of scanInMemoryMedia(forge)) {
      const head = parseWem(m.blob);
      const prefetch = head && head.riffSize > m.blob.length ? '/prefetch' : '';
      all.push({ key: `${mediaKey(m.blob)}${prefetch}`, entry: m.entry });
    }
    expect(all.length).toBeGreaterThan(50_000); // sound.md: 56,399 in-memory media assets
    let n = 0;
    for (const c of stratify(
      all.filter((x) => x.key !== 'plug'),
      (x) => x.key,
      2,
    )) {
      const bytes = readInMemoryMedia(forge, c.entry);
      if (!bytes) continue;
      checkOutput({ key: c.key, bytes });
      n++;
    }
    expect(n).toBeGreaterThanOrEqual(20);
  });

  it('AK-12 NPC PLUG → 28 shots + 1 tail', () => {
    let blob: Uint8Array | undefined;
    for (const m of scanInMemoryMedia(forge, (f) => /set02/.test(f)))
      if (m.id === AK12_NPC_PLUG) {
        blob = m.blob.slice();
        break;
      }
    expect(blob).toBeDefined();
    const r = convertPlug(blob as Uint8Array, AK12_NPC_PLUG);
    expect(r.error).toBeUndefined();
    const info = r.info;
    expect(info).toMatchObject({ mediaId: AK12_NPC_PLUG, channels: 1, rate: 48000, samples: 189067 });
    const shots = info?.slices.filter((s) => s.kind === 'shot') ?? [];
    const tails = info?.slices.filter((s) => s.kind === 'tail') ?? [];
    expect(shots).toHaveLength(28);
    expect(tails).toHaveLength(1);
    expect(shots[0]).toEqual({ start: 43, end: 3080, kind: 'shot' });
    expect(shots[1]).toEqual({ start: 3080, end: 6280, kind: 'shot' });
    expect(tails[0]).toEqual({ start: 94585, end: 189067, kind: 'tail' });
    // ~70 ms per shot (≈ 850 RPM); the full table spans 3,140–3,520 samples (sound.md quoted a subset).
    const spans = shots.slice(1).map((s) => s.end - s.start);
    expect(Math.min(...spans)).toBeGreaterThanOrEqual(3100);
    expect(Math.max(...spans)).toBeLessThanOrEqual(3550);
    const mean = spans.reduce((a, b) => a + b, 0) / spans.length / 48000;
    expect(mean).toBeGreaterThan(0.066);
    expect(mean).toBeLessThan(0.074);
    expect(readWavHeader(r.audio?.bytes as Uint8Array)).toMatchObject({
      channels: 1,
      rate: 48000,
      frames: 189067,
    });
  });
});
