import { describe, expect, it } from 'vitest';
import { convertPlug, convertWem, plugToPlayable, unwrapMediaPayload, wemToPlayable } from './index';
import { parsePlug } from './plug';
import { channelMaskOf, parseWem } from './riff';
import { placeholderPlug, riff, riffChunk, synthPcmWem, synthPlug, synthVorbisWem } from './synthetic';
import { encodeWavBytes, readWavHeader } from './wav';

describe('RIFF/WEM parsing', () => {
  it('reads chunks, fmt, hash32 and the Wwise channel config', () => {
    const { wem } = synthPcmWem({ channels: 2, frames: 10, channelConfig: 0x3102 });
    const info = parseWem(wem);
    expect(info?.chunks.map((c) => c.id)).toEqual(['fmt ', 'hash', 'junk', 'data']);
    expect(info?.fmt).toMatchObject({
      tag: 0xfffe,
      channels: 2,
      rate: 48000,
      bitsPerSample: 16,
      channelConfig: 0x3102,
    });
    expect(info?.hash32).toBe(0xabababab);
    expect(info?.data).toMatchObject({ size: 40, declared: 40 });
    expect(info?.truncated).toBe(false);
  });

  it('flags truncation and clamps sizes to the bytes present', () => {
    const { wem } = synthPcmWem({ channels: 1, frames: 100, declaredData: 1000 });
    const info = parseWem(wem);
    expect(info?.truncated).toBe(true);
    expect(info?.data).toMatchObject({ size: 200, declared: 1000 });
  });

  it('tolerates RIFF pad bytes after odd chunks', () => {
    const odd = riffChunk('junk', new Uint8Array(3));
    const padded = new Uint8Array(odd.length + 1);
    padded.set(odd);
    const fmt = riffChunk('fmt ', Uint8Array.of(1, 0, 1, 0, 0x44, 0xac, 0, 0, 0x88, 0x58, 1, 0, 2, 0, 16, 0));
    const b = riff([fmt, padded, riffChunk('data', new Uint8Array(8))]);
    expect(parseWem(b)?.chunks.map((c) => c.id)).toEqual(['fmt ', 'junk', 'data']);
  });

  it('rejects non-RIFF input', () => {
    expect(parseWem(new Uint8Array(4))).toBeUndefined();
    expect(parseWem(new TextEncoder().encode('RIFF\0\0\0\0AVI LIST'))).toBeUndefined();
  });

  it('derives speaker masks from AkChannelConfig', () => {
    expect(channelMaskOf(1, 0x4101)).toBe(0x4);
    expect(channelMaskOf(2, 0x3102)).toBe(0x3);
    expect(channelMaskOf(3, 0x7103)).toBe(0x7);
    expect(channelMaskOf(4, 0x603104)).toBe(0x603);
    expect(channelMaskOf(6, 0x60f106)).toBe(0x60f);
    expect(channelMaskOf(3)).toBe(0x7); // default
    expect(channelMaskOf(2, 0x0002)).toBe(0x3); // anonymous config → default
  });
});

describe('WAV writer', () => {
  it('writes PCM for mono/stereo and EXTENSIBLE for more channels, whole frames only', () => {
    const pcm = Uint8Array.from({ length: 4 * 3 + 1 }, (_, i) => i);
    const s = encodeWavBytes(pcm, { channels: 2, rate: 44100, bitsPerSample: 16 });
    expect(s.frames).toBe(3);
    expect(readWavHeader(s.bytes)).toMatchObject({ tag: 1, channels: 2, rate: 44100, bits: 16, frames: 3 });
    const m = encodeWavBytes(new Uint8Array(6 * 5), {
      channels: 3,
      rate: 48000,
      bitsPerSample: 16,
      channelMask: 7,
    });
    const h = readWavHeader(m.bytes);
    expect(h).toMatchObject({ tag: 0xfffe, channels: 3, frames: 5 });
    const dv = new DataView(m.bytes.buffer);
    expect(dv.getUint32(40, true)).toBe(7); // channel mask
    expect(dv.getUint16(44, true)).toBe(1); // SubFormat PCM
    const t = encodeWavBytes(new Uint8Array(3 * 4), { channels: 1, rate: 48000, bitsPerSample: 24 });
    expect(readWavHeader(t.bytes)).toMatchObject({ bits: 24, frames: 4 });
  });
});

describe('PCM WEM → WAV', () => {
  it('rewrites Wwise 0xFFFE (no SubFormat GUID) as plain PCM', async () => {
    const { wem, pcm } = synthPcmWem({ channels: 2, frames: 100, extraBytes: 1, channelConfig: 0x3102 });
    const a = await wemToPlayable(wem);
    expect(a).toMatchObject({
      mime: 'audio/wav',
      channels: 2,
      rate: 48000,
      samples: 100,
      codec: 'pcm',
      channelMask: 3,
    });
    const h = readWavHeader(a?.bytes as Uint8Array);
    expect(h).toMatchObject({ tag: 1, frames: 100 });
    expect(a?.bytes.subarray(h?.dataOffset, (h?.dataOffset ?? 0) + 400)).toEqual(pcm.subarray(0, 400));
  });

  it('keeps 3-channel layouts via WAVE_FORMAT_EXTENSIBLE', async () => {
    const { wem } = synthPcmWem({ channels: 3, frames: 50, channelConfig: 0x7103 });
    const a = await wemToPlayable(wem);
    expect(a).toMatchObject({ channels: 3, samples: 50, channelMask: 7 });
    expect(readWavHeader(a?.bytes as Uint8Array)?.tag).toBe(0xfffe);
  });

  it('recovers truncated PCM and handles mono 44.1 kHz / tag 1', async () => {
    const t = convertWem(synthPcmWem({ channels: 1, frames: 77, declaredData: 5000, rate: 44100 }).wem);
    expect(t.audio).toMatchObject({ samples: 77, rate: 44100, truncated: true });
    const p = convertWem(synthPcmWem({ tag: 1, channels: 1, frames: 10 }).wem);
    expect(p.audio?.samples).toBe(10);
  });

  it('returns undefined (with a reason) for empty, unknown or corrupt input', async () => {
    expect(await wemToPlayable(synthPcmWem({ tag: 1, channels: 1, bits: 8, frames: 0 }).wem)).toBeUndefined();
    expect(convertWem(synthPcmWem({ tag: 2, channels: 1, frames: 10 }).wem).error).toMatch(
      /unsupported codec 0x2/,
    );
    expect(convertWem(new Uint8Array(0)).error).toMatch(/not a RIFF/);
    expect(convertWem(Uint8Array.from({ length: 64 }, (_, i) => i)).audio).toBeUndefined();
    const { wem } = synthPcmWem({ channels: 2, frames: 10 });
    for (let n = 0; n < wem.length; n += 7) expect(() => convertWem(wem.subarray(0, n))).not.toThrow();
    const v = synthVorbisWem({ sampleCount: 3000, modes: [0, 1, 1, 0] });
    for (let n = 0; n < v.length; n += 3) {
      const r = convertWem(v.subarray(0, n));
      if (r.audio) expect(r.audio.samples).toBeGreaterThan(0);
    }
  });

  it('unwraps the in-memory media payload header', async () => {
    const { wem } = synthPcmWem({ channels: 1, frames: 20 });
    const wrapped = new Uint8Array(16 + wem.length);
    const dv = new DataView(wrapped.buffer);
    dv.setUint32(0, 0x427411a3, true);
    dv.setUint32(4, 0x1234, true);
    dv.setUint32(12, wem.length, true);
    wrapped.set(wem, 16);
    expect(unwrapMediaPayload(wrapped)).toEqual(wem);
    expect((await wemToPlayable(wrapped))?.samples).toBe(20);
  });
});

describe('PLUG (gunfire plugin 0x03200802)', () => {
  const slices: [number, number, number][] = [
    [43, 3080, 1],
    [3080, 6280, 1],
    [6280, 9560, 1],
    [9560, 20000, 2],
  ];

  it('parses the slice table and wraps the PCM as WAV', async () => {
    const { plug, pcm } = synthPlug({ channels: 1, samples: 20000, slices });
    const r = await plugToPlayable(plug, 0x2b14f8df);
    expect(r?.info).toMatchObject({
      mediaId: 0x2b14f8df,
      channels: 1,
      rate: 48000,
      samples: 20000,
      bitsPerSample: 16,
    });
    expect(r?.info.slices).toEqual([
      { start: 43, end: 3080, kind: 'shot' },
      { start: 3080, end: 6280, kind: 'shot' },
      { start: 6280, end: 9560, kind: 'shot' },
      { start: 9560, end: 20000, kind: 'tail' },
    ]);
    expect(r?.audio).toMatchObject({ mime: 'audio/wav', samples: 20000, codec: 'plug' });
    const h = readWavHeader(r?.audio.bytes as Uint8Array);
    expect(r?.audio.bytes.subarray(h?.dataOffset)).toEqual(pcm);
  });

  it('handles 3-channel Player PLUGs with an envelope and 24-bit PCM', () => {
    const { plug } = synthPlug({
      channels: 3,
      samples: 1000,
      sampleFormat: 2,
      slices: [
        [0, 400, 1],
        [400, 1000, 2],
      ],
      envelope: [
        [0, 0, 1],
        [400, 0, 1],
        [600, -96, 0.25],
        [1000, -96, 1],
      ],
    });
    const r = convertPlug(plug, 1);
    expect(r.info).toMatchObject({ channels: 3, bitsPerSample: 24, samples: 1000 });
    expect(r.info?.envelope[2]).toEqual({ at: 600, db: -96, curve: 0.25 });
    expect(readWavHeader(r.audio?.bytes as Uint8Array)).toMatchObject({
      tag: 0xfffe,
      channels: 3,
      bits: 24,
      frames: 1000,
    });
  });

  it('clamps truncated PCM and slices', () => {
    const { plug } = synthPlug({ channels: 1, samples: 20000, slices, cut: 20000 });
    const r = convertPlug(plug, 1);
    expect(r.info?.samples).toBe(10000);
    expect(r.info?.truncated).toBe(true);
    expect(r.info?.slices.at(-1)).toEqual({ start: 9560, end: 10000, kind: 'tail' });
  });

  it('rejects placeholders, other plugins and garbage', async () => {
    expect(await plugToPlayable(placeholderPlug(), 1)).toBeUndefined();
    expect(convertPlug(placeholderPlug(), 1)).toMatchObject({ placeholder: true });
    const { plug } = synthPlug({ channels: 1, samples: 10, slices: [[0, 10, 1]] });
    const other = plug.slice();
    new DataView(other.buffer).setUint32(48, 0x20400, true);
    expect(convertPlug(other, 1).error).toMatch(/version 0x20400/);
    expect(parsePlug(new Uint8Array(3), 1)).toMatchObject({ error: 'not a PLUG' });
    for (let n = 0; n < plug.length; n += 5) expect(() => convertPlug(plug.subarray(0, n), 1)).not.toThrow();
  });

  it('wemToPlayable also accepts PLUG bytes', async () => {
    const { plug } = synthPlug({ channels: 1, samples: 100, slices: [[0, 100, 1]] });
    expect((await wemToPlayable(plug))?.samples).toBe(100);
  });
});
