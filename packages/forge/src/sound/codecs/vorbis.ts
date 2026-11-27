/**
 * Wwise Vorbis WEM → Ogg Vorbis (sound.md §2.1, §2.4).
 *
 * The bitstream rewrite (stripped setup → full setup with the external aoTuV 6.03 codebook library,
 * modified audio packets → standard packets with window flags, Ogg paging + CRC) is done by
 * `ww2ogg-ts` 0.2.0 (BSD-3-Clause; © ww2ogg-ts contributors, © 2010-2016 Adam Gashlin (hcs), © Xiph.Org
 * Foundation), a TypeScript port of hcs64/ww2ogg. Verified on the real install: with the aoTuV set
 * every sampled stream decodes without a single "Overread" in FFmpeg; the "standard" set does not.
 *
 * Around it we add what real game files need:
 *  - a sanitising pass that rebuilds a minimal RIFF (`fmt ` [+ `vorb`] + `data`), drops `smpl`/`cue `/
 *    `LIST`/`akd `/`junk`, cuts the data at the last complete packet (truncated files) and removes
 *    zero-length packets (they would make the mode-bit rewrite read the next packet's header);
 *  - sample-accurate length: ww2ogg-ts recomputes granules from block sizes, which overshoots the
 *    Wwise sample count by < 1 block; we end-trim the last page to `vorb.sampleCount` so decoders
 *    (FFmpeg / Chromium) output exactly that many frames.
 */
import { convertWwiseRiffToOgg, getPackedCodebooks, InvalidId, ParseError } from 'ww2ogg-ts';
import { view } from '../../core/bytes';
import { trimOggToSamples } from './ogg';
import type { WemInfo } from './riff';

export interface VorbisResult {
  ogg: Uint8Array;
  /** Frames the Ogg decodes to (== Wwise sample count unless the source was truncated). */
  samples: number;
  /** Audio packets kept / dropped. */
  packets: number;
  droppedPackets: number;
  /** The source data ended inside a packet (or a header was cut). */
  truncated: boolean;
}

interface Sanitised {
  wem: Uint8Array;
  packets: number;
  dropped: number;
  truncated: boolean;
}

/** A RIFF chunk without the even-size pad byte: Wwise never pads and ww2ogg's chunk walk rejects it. */
function chunk(id: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, payload.length, true);
  out.set(payload, 8);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Rebuild a minimal, self-consistent Wwise RIFF that ww2ogg-ts accepts. */
export function sanitiseVorbisWem(b: Uint8Array, info: WemInfo): Sanitised | { error: string } {
  const { fmt, vorb, data } = info;
  if (!fmt || !vorb || !data) return { error: 'missing fmt/vorb/data' };
  const fmtChunk = info.chunks.find((c) => c.id === 'fmt ');
  if (!fmtChunk || fmtChunk.avail < fmtChunk.size) return { error: 'fmt truncated' };
  if (fmt.channels < 1 || fmt.channels > 255) return { error: `bad channel count ${fmt.channels}` };
  if (fmt.rate < 1000 || fmt.rate > 384000) return { error: `bad sample rate ${fmt.rate}` };
  const dv = view(b);
  const hs = vorb.packetHeaderSize;
  const size = data.size;
  const base = data.offset;
  const readSize = (rel: number) =>
    hs === 8 ? dv.getUint32(base + rel, true) : dv.getUint16(base + rel, true);
  // Header packets: one setup packet (2/6-byte headers) or the id/comment/setup triad (8-byte).
  let at = vorb.setupOffset;
  for (let i = 0; i < (hs === 8 ? 3 : 1); i++) {
    if (at + hs > size) return { error: 'setup packet truncated' };
    at += hs + readSize(at);
    if (at > size) return { error: 'setup packet truncated' };
  }
  if (vorb.audioOffset < at || vorb.audioOffset > size) return { error: 'bad first audio packet offset' };
  // Audio packets.
  const keep: [number, number][] = [];
  let truncated = info.truncated && data.declared > data.size;
  let dropped = 0;
  let pos = vorb.audioOffset;
  while (pos + hs <= size) {
    const n = readSize(pos);
    const end = pos + hs + n;
    if (end > size) {
      truncated = true;
      break;
    }
    if (n === 0) dropped++;
    else keep.push([pos, end]);
    pos = end;
  }
  if (pos < size) truncated = true; // a partial packet header (or trailing bytes) after the last packet
  if (!keep.length) return { error: 'no audio packets' };
  // Data: original prefix (seek table + setup) + kept packets (contiguous unless packets were dropped).
  const dataPayload =
    dropped === 0
      ? b.subarray(base, base + keep[keep.length - 1][1])
      : concat([
          b.subarray(base, base + vorb.audioOffset),
          ...keep.map(([s, e]) => b.subarray(base + s, base + e)),
        ]);
  const chunks: Uint8Array[] = [chunk('fmt ', b.subarray(fmtChunk.offset, fmtChunk.offset + fmtChunk.size))];
  const vorbChunk = info.chunks.find((c) => c.id === 'vorb');
  if (vorbChunk) {
    if (vorbChunk.avail < vorbChunk.size) return { error: 'vorb truncated' };
    chunks.push(chunk('vorb', b.subarray(vorbChunk.offset, vorbChunk.offset + vorbChunk.size)));
  }
  chunks.push(chunk('data', dataPayload));
  const body = concat(chunks);
  const wem = new Uint8Array(12 + body.length);
  wem.set([0x52, 0x49, 0x46, 0x46], 0);
  new DataView(wem.buffer).setUint32(4, 4 + body.length, true);
  wem.set([0x57, 0x41, 0x56, 0x45], 8);
  wem.set(body, 12);
  return { wem, packets: keep.length, dropped, truncated };
}

let aotuv: Uint8Array | undefined;
function codebooks(): Uint8Array {
  aotuv ??= getPackedCodebooks('aoTuV_603');
  return aotuv;
}

function runWw2ogg(wem: Uint8Array): Uint8Array {
  try {
    return convertWwiseRiffToOgg(wem, { codebooks: codebooks(), codebooksName: 'aoTuV_603' }).ogg;
  } catch (e) {
    // Not an external-codebook stream: try the inline / full-setup variants before giving up.
    if (!(e instanceof InvalidId) && !(e instanceof ParseError && /codebook|full-setup/.test(e.message)))
      throw e;
    try {
      return convertWwiseRiffToOgg(wem, { inlineCodebooks: true }).ogg;
    } catch {
      return convertWwiseRiffToOgg(wem, { fullSetup: true }).ogg;
    }
  }
}

/** Convert a parsed Wwise Vorbis WEM. Throws `Error` with a reason on failure. */
export function wwiseVorbisToOgg(b: Uint8Array, info: WemInfo): VorbisResult {
  const s = sanitiseVorbisWem(b, info);
  if ('error' in s) throw new Error(s.error);
  const raw = runWw2ogg(s.wem);
  // ww2ogg-ts returns a Node Buffer; copy into a plain Uint8Array (structured-clone friendly).
  const ogg = new Uint8Array(raw.length);
  ogg.set(raw);
  const target = info.vorb?.sampleCount ?? 0;
  const trimmed = trimOggToSamples(ogg, target);
  return {
    ogg: trimmed.bytes,
    samples: trimmed.granule,
    packets: s.packets,
    droppedPackets: s.dropped,
    truncated: s.truncated,
  };
}

/**
 * Chromium decodes Ogg Vorbis with FFmpeg, which assumes Vorbis channel order and permutes the planes
 * to its native order (`ff_vorbis_channel_layout_offsets`: output plane i ← Vorbis channel
 * OFFSETS[n][i]). Wwise streams carry WAVE-order channels (sound.md §2.2), so the decoded
 * AudioBuffer channel holding WAVE-order channel k is `map[k]` below. Identity for 1, 2, 4 channels.
 */
const FFMPEG_VORBIS_OFFSETS: number[][] = [
  [0],
  [0, 1],
  [0, 2, 1],
  [0, 1, 2, 3],
  [0, 2, 1, 3, 4],
  [0, 2, 1, 5, 3, 4],
  [0, 2, 1, 6, 5, 3, 4],
  [0, 2, 1, 7, 5, 6, 3, 4],
];

export function vorbisDecodedChannelMap(channels: number): number[] | undefined {
  const off = FFMPEG_VORBIS_OFFSETS[channels - 1];
  if (!off) return undefined;
  const map = new Array<number>(channels);
  off.forEach((src, plane) => {
    map[src] = plane;
  });
  return map.every((v, i) => v === i) ? undefined : map;
}
