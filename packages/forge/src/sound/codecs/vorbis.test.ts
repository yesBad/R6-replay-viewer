import { describe, expect, it } from 'vitest';
import { convertWem } from './index';
import { oggCrc, oggPackets, oggPageCrcOk, parseOggPages, trimOggToSamples } from './ogg';
import { parseWem } from './riff';
import { audioFirstByte, BitReader, synthVorbisWem } from './synthetic';
import { sanitiseVorbisWem, vorbisDecodedChannelMap, wwiseVorbisToOgg } from './vorbis';

const BS = [256, 2048];

/** Expected granule after each packet (Vorbis: first packet emits nothing). */
function granules(modes: number[]): number[] {
  let g = 0;
  return modes.map((m, i) => {
    if (i > 0) g += (BS[modes[i - 1]] + BS[m]) / 4;
    return g;
  });
}

function audioPackets(ogg: Uint8Array) {
  const pages = parseOggPages(ogg);
  const packets = oggPackets(ogg, pages);
  return { pages, packets, audio: packets.slice(3) };
}

/** Hand-built Ogg page (for trim edge cases ww2ogg-ts never produces). */
function page(seq: number, granule: number, segments: number[], flags = 0): Uint8Array {
  const body = segments.reduce((n, s) => n + s, 0);
  const p = new Uint8Array(27 + segments.length + body);
  const dv = new DataView(p.buffer);
  p.set([0x4f, 0x67, 0x67, 0x53], 0);
  p[5] = flags;
  if (granule < 0) dv.setBigInt64(6, -1n, true);
  else dv.setBigUint64(6, BigInt(granule), true);
  dv.setUint32(14, 1, true);
  dv.setUint32(18, seq, true);
  p[26] = segments.length;
  p.set(segments, 27);
  for (let i = 0; i < body; i++) p[27 + segments.length + i] = (seq * 31 + i) & 0xff;
  dv.setUint32(22, oggCrc(p), true);
  return p;
}

function stream(pages: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of pages) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

describe('ogg helpers', () => {
  it('uses the Ogg CRC-32 (poly 0x04C11DB7, init 0, no reflection)', () => {
    const check = new TextEncoder().encode('123456789');
    expect(oggCrc(check)).toBe(0x89a1897f);
  });

  const headers = [page(0, 0, [30], 2), page(1, 0, [40]), page(2, 0, [255, 10])];

  it('drops a packet left dangling on the cut page', () => {
    // Page 4 completes a packet at granule 300, then starts one that continues on page 5.
    const s = stream([
      ...headers,
      page(3, 100, [20]),
      page(4, 300, [25, 255]),
      page(5, -1, [255]),
      page(6, 500, [9], 4),
    ]);
    const t = trimOggToSamples(s, 250);
    const pages = parseOggPages(t.bytes);
    expect(pages).toHaveLength(5);
    const last = pages[4];
    expect([...last.segments]).toEqual([25]);
    expect(last.granule).toBe(250);
    expect(last.flags & 4).toBe(4);
    expect(oggPageCrcOk(t.bytes, last)).toBe(true);
    expect(t.bytes.length).toBe(last.offset + last.length);
    expect(oggPackets(t.bytes).map((p) => p.data.length)).toEqual([30, 40, 265, 20, 25]);
  });

  it('reports the last real granule when the stream ends on a continuation page', () => {
    const s = stream([...headers, page(3, 100, [20]), page(4, 300, [25, 255]), page(5, -1, [255])]);
    expect(trimOggToSamples(s, 10_000)).toMatchObject({ bytes: s, granule: 300 });
  });
});

describe('Wwise Vorbis → Ogg (synthetic packets)', () => {
  const modes = [0, 1, 1, 0, 1];
  const g = granules(modes); // 0, 576, 1600, 2176, 2752

  it('rebuilds headers, re-frames modified packets and computes granules', () => {
    const wem = synthVorbisWem({ sampleCount: g[4], modes, seekTableBytes: 8 });
    const info = parseWem(wem);
    expect(info?.vorb).toMatchObject({
      sampleCount: 2752,
      blocksize0Pow: 8,
      blocksize1Pow: 11,
      packetHeaderSize: 2,
    });
    const r = wwiseVorbisToOgg(wem, info as NonNullable<typeof info>);
    expect(r.samples).toBe(2752);
    expect(r.packets).toBe(5);
    const { pages, packets, audio } = audioPackets(r.ogg);
    for (const p of pages) expect(oggPageCrcOk(r.ogg, p)).toBe(true);
    expect(pages[0].flags & 2).toBe(2); // BOS
    expect(pages[pages.length - 1].flags & 4).toBe(4); // EOS

    // Identification header.
    const id = packets[0].data;
    expect(id[0]).toBe(1);
    expect(new TextDecoder().decode(id.subarray(1, 7))).toBe('vorbis');
    const idv = new DataView(id.buffer, id.byteOffset);
    expect(id[11]).toBe(1); // channels
    expect(idv.getUint32(12, true)).toBe(48000);
    expect(id[28]).toBe(0xb8); // blocksize 2^8 | 2^11 << 4
    expect(id[29] & 1).toBe(1); // framing
    // Comment + setup headers.
    expect(packets[1].data[0]).toBe(3);
    const setup = packets[2].data;
    expect(setup[0]).toBe(5);
    expect(new TextDecoder().decode(setup.subarray(1, 7))).toBe('vorbis');
    expect(setup[7]).toBe(0); // 1 codebook
    expect([...setup.subarray(8, 11)]).toEqual([0x42, 0x43, 0x56]); // 'BCV' sync of the expanded codebook

    // Audio packets: type bit 0, mode bit, window flags for long blocks, then the original bits.
    expect(audio).toHaveLength(5);
    audio.forEach((p, i) => {
      const br = new BitReader(p.data);
      expect(br.read(1)).toBe(0);
      expect(br.read(1)).toBe(modes[i]);
      if (modes[i]) {
        expect(br.read(1)).toBe(i > 0 ? modes[i - 1] : 0); // previous window
        expect(br.read(1)).toBe(i + 1 < modes.length ? modes[i + 1] : 0); // next window
      }
      expect(br.read(7)).toBe(audioFirstByte(i, modes[i]) >> 1);
      for (let k = 1; k < 6; k++) expect(br.read(8)).toBe((i * 11 + k * 3) & 0xff);
    });
    // One audio packet per page; granule per page as computed.
    expect(audio.map((p) => pages[p.page].granule)).toEqual(g);
  });

  it('end-trims to the Wwise sample count (sample-accurate length)', () => {
    const wem = synthVorbisWem({ sampleCount: 2500, modes });
    const r = convertWem(wem);
    expect(r.audio).toMatchObject({
      mime: 'audio/ogg',
      channels: 1,
      rate: 48000,
      samples: 2500,
      codec: 'vorbis',
    });
    const { pages, audio } = audioPackets(r.audio?.bytes as Uint8Array);
    expect(audio).toHaveLength(5);
    expect(pages[pages.length - 1].granule).toBe(2500);
    expect(pages[pages.length - 1].flags & 4).toBe(4);
    for (const p of pages) expect(oggPageCrcOk(r.audio?.bytes as Uint8Array, p)).toBe(true);
  });

  it('drops pages that start after the end', () => {
    const wem = synthVorbisWem({ sampleCount: 2000, modes });
    const r = convertWem(wem);
    const { pages, audio } = audioPackets(r.audio?.bytes as Uint8Array);
    expect(audio).toHaveLength(4);
    expect(pages[pages.length - 1].granule).toBe(2000);
    expect(r.audio?.samples).toBe(2000);
  });

  it('recovers truncated files up to the last complete packet', () => {
    // A partial packet: header says 40 bytes, only 7 present; the data chunk claims more.
    const tail = Uint8Array.of(40, 0, 1, 2, 3, 4, 5, 6, 7);
    const full = synthVorbisWem({ sampleCount: 9999, modes, tail });
    const wem = synthVorbisWem({ sampleCount: 9999, modes, tail, declaredData: 4000 });
    expect(parseWem(wem)?.truncated).toBe(true);
    for (const w of [full, wem]) {
      const r = convertWem(w);
      expect(r.audio?.samples).toBe(g[4]);
      expect(r.audio?.truncated).toBe(true);
      expect(audioPackets(r.audio?.bytes as Uint8Array).audio).toHaveLength(5);
    }
    // Cut inside the setup packet → unsupported, never a throw.
    expect(convertWem(wem.subarray(0, 140)).audio).toBeUndefined();
    expect(convertWem(wem.subarray(0, 140)).error).toMatch(/setup|truncated/);
  });

  it('drops zero-length packets and keeps window flags consistent', () => {
    const wem = synthVorbisWem({ sampleCount: g[4], modes, zeroAt: 2 });
    const info = parseWem(wem);
    const s = sanitiseVorbisWem(wem, info as NonNullable<typeof info>);
    expect('error' in s ? s.error : s.dropped).toBe(1);
    const r = convertWem(wem);
    const { audio } = audioPackets(r.audio?.bytes as Uint8Array);
    expect(audio).toHaveLength(5);
    const br = new BitReader(audio[1].data);
    expect([br.read(1), br.read(1), br.read(1), br.read(1)]).toEqual([0, 1, 0, 1]);
  });

  it('reports smpl loops and stereo layout', () => {
    const wem = synthVorbisWem({
      sampleCount: g[4],
      modes,
      channels: 2,
      loop: { start: 100, endInclusive: 1999 },
    });
    const r = convertWem(wem);
    expect(r.audio).toMatchObject({ channels: 2, channelMask: 0x3, loop: { start: 100, end: 2000 } });
    expect(r.audio?.channelMap).toBeUndefined();
  });

  it('maps FFmpeg-decoded planes back to WAVE channel order', () => {
    expect(vorbisDecodedChannelMap(1)).toBeUndefined();
    expect(vorbisDecodedChannelMap(2)).toBeUndefined();
    expect(vorbisDecodedChannelMap(4)).toBeUndefined();
    expect(vorbisDecodedChannelMap(3)).toEqual([0, 2, 1]);
    expect(vorbisDecodedChannelMap(6)).toEqual([0, 2, 1, 4, 5, 3]);
  });

  it('trimOggToSamples is a no-op when the stream is shorter', () => {
    const wem = synthVorbisWem({ sampleCount: 99999, modes });
    const r = convertWem(wem);
    const t = trimOggToSamples(r.audio?.bytes as Uint8Array, 99999);
    expect(t.granule).toBe(g[4]);
    expect(t.bytes.length).toBe(r.audio?.bytes.length);
  });
});
