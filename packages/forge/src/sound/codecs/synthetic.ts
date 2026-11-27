/**
 * Test-only builders for synthetic Wwise media (no game data): a minimal Wwise Vorbis WEM with a
 * stripped setup packet and "modified" audio packets, Wwise PCM WEMs and gunfire PLUG resources.
 */

/** LSB-first bit writer (Vorbis bit packing). */
export class BitWriter {
  private bytes: number[] = [];
  private bit = 0;

  write(value: number, bits: number): this {
    for (let i = 0; i < bits; i++) {
      if (this.bit === 0) this.bytes.push(0);
      if (Math.floor(value / 2 ** i) % 2) this.bytes[this.bytes.length - 1] |= 1 << this.bit;
      this.bit = (this.bit + 1) & 7;
    }
    return this;
  }

  get bitLength(): number {
    return (this.bytes.length - (this.bit ? 1 : 0)) * 8 + this.bit;
  }

  toBytes(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** LSB-first bit reader. */
export class BitReader {
  private pos = 0;
  constructor(private readonly b: Uint8Array) {}
  read(bits: number): number {
    let v = 0;
    for (let i = 0; i < bits; i++, this.pos++) {
      const byte = this.b[this.pos >> 3] ?? 0;
      if ((byte >> (this.pos & 7)) & 1) v += 2 ** i;
    }
    return v;
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function u16(v: number): Uint8Array {
  return Uint8Array.of(v & 0xff, (v >> 8) & 0xff);
}

export function riffChunk(id: string, payload: Uint8Array, declared = payload.length): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, declared, true);
  out.set(payload, 8);
  return out;
}

export function riff(chunks: Uint8Array[], declaredBody?: number): Uint8Array {
  const body = concat(chunks);
  const out = new Uint8Array(12 + body.length);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  new DataView(out.buffer).setUint32(4, (declaredBody ?? body.length) + 4, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8);
  out.set(body, 12);
  return out;
}

/**
 * Stripped Wwise setup packet (ww2ogg read order): 1 external codebook, 1 floor1, 1 residue, 1 mapping
 * and 2 modes (0 = short, 1 = long).
 */
export function strippedSetup(codebookId = 0): Uint8Array {
  const w = new BitWriter();
  w.write(0, 8); // codebook count - 1
  w.write(codebookId, 10);
  w.write(0, 6); // floor count - 1
  w.write(1, 5); // partitions
  w.write(0, 4); // partition 0 class
  w.write(0, 3).write(0, 2).write(0, 8); // class 0: dims-1, subclasses, subclass book + 1
  w.write(1, 2).write(4, 4); // multiplier - 1, rangebits
  w.write(9, 4); // x value
  w.write(0, 6); // residue count - 1
  w.write(2, 2).write(0, 24).write(256, 24).write(31, 24).write(0, 6).write(0, 8); // residue 2
  w.write(0, 3).write(0, 1); // cascade
  w.write(0, 6); // mapping count - 1
  w.write(0, 1).write(0, 1).write(0, 2); // no submaps, no coupling, reserved
  w.write(0, 8).write(0, 8).write(0, 8); // time, floor, residue
  w.write(1, 6); // mode count - 1
  w.write(0, 1).write(0, 8); // mode 0: short
  w.write(1, 1).write(0, 8); // mode 1: long
  return w.toBytes();
}

export interface SynthVorbisOptions {
  channels?: number;
  rate?: number;
  sampleCount: number;
  /** Mode per audio packet (0 = short 256, 1 = long 2048). */
  modes: number[];
  /** Payload bytes per audio packet (≥ 1). */
  packetBytes?: number;
  /** Extra raw bytes appended to `data` (e.g. a partial packet). */
  tail?: Uint8Array;
  /** Declared data size override (truncation tests). */
  declaredData?: number;
  /** Insert a zero-length packet before audio packet `zeroAt`. */
  zeroAt?: number;
  /** Add a `smpl` loop (inclusive end, as stored). */
  loop?: { start: number; endInclusive: number };
  seekTableBytes?: number;
}

/** First payload byte of audio packet `i` with mode `m` (mode bit in bit 0, a marker above). */
export function audioFirstByte(i: number, m: number): number {
  return (m & 1) | (((i * 37 + 5) & 0x7f) << 1);
}

export function synthVorbisWem(o: SynthVorbisOptions): Uint8Array {
  const channels = o.channels ?? 1;
  const rate = o.rate ?? 48000;
  const setup = strippedSetup();
  const seek = new Uint8Array(o.seekTableBytes ?? 0);
  const setupOffset = seek.length;
  const audioOffset = setupOffset + 2 + setup.length;
  const packets: Uint8Array[] = [];
  o.modes.forEach((m, i) => {
    if (o.zeroAt === i) packets.push(u16(0));
    const n = o.packetBytes ?? 6;
    const p = new Uint8Array(n);
    p[0] = audioFirstByte(i, m);
    for (let k = 1; k < n; k++) p[k] = (i * 11 + k * 3) & 0xff;
    packets.push(concat([u16(n), p]));
  });
  const data = concat([seek, u16(setup.length), setup, ...packets, o.tail ?? new Uint8Array(0)]);
  const fmt = new Uint8Array(0x42);
  const dv = new DataView(fmt.buffer);
  dv.setUint16(0, 0xffff, true);
  dv.setUint16(2, channels, true);
  dv.setUint32(4, rate, true);
  dv.setUint32(8, 8000, true);
  dv.setUint16(0x10, 0x30, true);
  dv.setUint32(0x14, channels === 1 ? 0x4101 : channels === 2 ? 0x3102 : 0, true);
  const v = 0x18;
  dv.setUint32(v + 0x00, o.sampleCount, true);
  dv.setUint32(v + 0x04, 0xcb, true);
  dv.setUint32(v + 0x10, setupOffset, true);
  dv.setUint32(v + 0x14, audioOffset, true);
  dv.setUint32(v + 0x24, 0x18cb69ec, true);
  fmt[v + 0x28] = 8;
  fmt[v + 0x29] = 11;
  const chunks = [
    riffChunk('fmt ', fmt),
    riffChunk(
      'hash',
      Uint8Array.from({ length: 16 }, (_, i) => i + 1),
    ),
  ];
  if (o.loop) {
    const smpl = new Uint8Array(0x24 + 24);
    const sdv = new DataView(smpl.buffer);
    sdv.setUint32(0x1c, 1, true);
    sdv.setUint32(0x24 + 8, o.loop.start, true);
    sdv.setUint32(0x24 + 12, o.loop.endInclusive, true);
    chunks.push(riffChunk('smpl', smpl));
  }
  chunks.push(riffChunk('data', data, o.declaredData ?? data.length));
  const declaredBody =
    o.declaredData !== undefined
      ? chunks.reduce((n, c) => n + c.length, 0) - data.length + o.declaredData
      : undefined;
  return riff(chunks, declaredBody);
}

export interface SynthPcmOptions {
  tag?: number;
  channels: number;
  rate?: number;
  bits?: number;
  frames: number;
  extraBytes?: number;
  declaredData?: number;
  channelConfig?: number;
}

/** Wwise-style PCM WEM (tag 0xFFFE with cbSize 6 + AkChannelConfig, or plain tag 1). */
export function synthPcmWem(o: SynthPcmOptions): { wem: Uint8Array; pcm: Uint8Array } {
  const tag = o.tag ?? 0xfffe;
  const bits = o.bits ?? 16;
  const ba = (bits / 8) * o.channels;
  const rate = o.rate ?? 48000;
  const pcm = Uint8Array.from({ length: o.frames * ba + (o.extraBytes ?? 0) }, (_, i) => (i * 7 + 3) & 0xff);
  const fmt = new Uint8Array(tag === 0xfffe ? 0x18 : 0x10);
  const dv = new DataView(fmt.buffer);
  dv.setUint16(0, tag, true);
  dv.setUint16(2, o.channels, true);
  dv.setUint32(4, rate, true);
  dv.setUint32(8, rate * ba, true);
  dv.setUint16(12, ba, true);
  dv.setUint16(14, bits, true);
  if (tag === 0xfffe) {
    dv.setUint16(16, 6, true);
    dv.setUint32(0x14, o.channelConfig ?? 0, true);
  }
  const wem = riff([
    riffChunk('fmt ', fmt),
    riffChunk('hash', new Uint8Array(16).fill(0xab)),
    riffChunk('junk', new Uint8Array(3)),
    riffChunk('data', pcm, o.declaredData ?? pcm.length),
  ]);
  return { wem, pcm };
}

export interface SynthPlugOptions {
  channels: number;
  samples: number;
  sampleFormat?: 0 | 2;
  slices: [number, number, number][];
  envelope?: [number, number, number][];
  /** Drop this many bytes from the end (truncation). */
  cut?: number;
}

export function synthPlug(o: SynthPlugOptions): { plug: Uint8Array; pcm: Uint8Array } {
  const bps = o.sampleFormat === 2 ? 3 : 2;
  const env = o.envelope ?? [];
  const headerLen = 0x3c + o.slices.length * 12 + 4 + env.length * 12;
  const pcm = Uint8Array.from({ length: o.samples * o.channels * bps }, (_, i) => (i * 13 + 1) & 0xff);
  const d = new Uint8Array(headerLen + pcm.length);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, 0x207, true);
  dv.setUint32(4, d.length, true);
  dv.setUint32(8, o.samples, true);
  dv.setUint32(0x0c, o.channels, true);
  dv.setUint32(0x10, 48000, true);
  dv.setUint32(0x14, o.sampleFormat ?? 0, true);
  dv.setUint32(0x18, 2, true);
  for (let i = 0; i < 7; i++) dv.setInt32(0x1c + i * 4, -1, true);
  dv.setUint32(0x38, o.slices.length, true);
  o.slices.forEach(([s, e, t], i) => {
    dv.setUint32(0x3c + i * 12, s, true);
    dv.setUint32(0x3c + i * 12 + 4, e, true);
    dv.setUint32(0x3c + i * 12 + 8, t, true);
  });
  const eo = 0x3c + o.slices.length * 12;
  dv.setUint32(eo, env.length, true);
  env.forEach(([at, db, curve], i) => {
    dv.setUint32(eo + 4 + i * 12, at, true);
    dv.setFloat32(eo + 8 + i * 12, db, true);
    dv.setFloat32(eo + 12 + i * 12, curve, true);
  });
  d.set(pcm, headerLen);
  const chunks = concat([
    riffChunk('hash', new Uint8Array(16).fill(7)),
    riffChunk('junk', new Uint8Array(0)),
    riffChunk('data', d),
  ]);
  let plug = concat([Uint8Array.of(0x50, 0x4c, 0x55, 0x47), new Uint8Array(4), chunks]);
  new DataView(plug.buffer).setUint32(4, plug.length - 8, true);
  if (o.cut) plug = plug.subarray(0, plug.length - o.cut);
  return { plug, pcm };
}

/** The 92-byte placeholder PLUG (empty 8-bit WAV in `data`). */
export function placeholderPlug(): Uint8Array {
  const wav = riff([
    riffChunk('fmt ', Uint8Array.of(1, 0, 1, 0, 0x80, 0xbb, 0, 0, 0x80, 0xbb, 0, 0, 1, 0, 8, 0)),
    riffChunk('data', new Uint8Array(0)),
  ]);
  const chunks = concat([
    riffChunk('hash', new Uint8Array(16)),
    riffChunk('junk', new Uint8Array(0)),
    riffChunk('data', wav),
  ]);
  const plug = concat([Uint8Array.of(0x50, 0x4c, 0x55, 0x47), new Uint8Array(4), chunks]);
  new DataView(plug.buffer).setUint32(4, plug.length - 8, true);
  return plug;
}
