/**
 * Lightweight media metadata read from the fetched bytes before decoding (unit 29): native sample
 * rate / channel count and loop points in frames. WAV: `fmt ` + `smpl` chunks (loop end inclusive in
 * the RIFF spec → exclusive here). Ogg Vorbis: identification header + `LOOPSTART=`/`LOOPEND=`/
 * `LOOPLENGTH=` comments. decodeAudioData drops both, and resamples to the context rate, so loop
 * points are converted to seconds with the *native* rate.
 */

export interface MediaMeta {
  container: 'wav' | 'ogg' | 'unknown';
  rate?: number;
  channels?: number;
  /** Loop range in native frames [start, end). */
  loopStart?: number;
  loopEnd?: number;
}

function tag(dv: DataView, o: number): string {
  return String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
}

function parseWav(dv: DataView): MediaMeta {
  const meta: MediaMeta = { container: 'wav' };
  let o = 12;
  while (o + 8 <= dv.byteLength) {
    const id = tag(dv, o);
    const size = dv.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ' && body + 8 <= dv.byteLength) {
      meta.channels = dv.getUint16(body + 2, true);
      meta.rate = dv.getUint32(body + 4, true);
    } else if (id === 'smpl' && body + 36 <= dv.byteLength) {
      const loops = dv.getUint32(body + 28, true);
      if (loops > 0 && body + 36 + 24 <= dv.byteLength) {
        const start = dv.getUint32(body + 36 + 8, true);
        const end = dv.getUint32(body + 36 + 12, true);
        if (end > start) {
          meta.loopStart = start;
          meta.loopEnd = end + 1;
        }
      }
    }
    // `smpl` often follows `data`: skip over the samples instead of stopping there
    o = body + size + (size & 1);
  }
  return meta;
}

function parseOgg(bytes: Uint8Array): MediaMeta {
  const meta: MediaMeta = { container: 'ogg' };
  const n = Math.min(bytes.length, 65536);
  // identification header: 0x01 'vorbis' u32 version, u8 channels, u32 rate
  for (let i = 0; i + 16 <= n; i++) {
    if (
      bytes[i] === 1 &&
      bytes[i + 1] === 0x76 &&
      bytes[i + 2] === 0x6f &&
      bytes[i + 3] === 0x72 &&
      bytes[i + 4] === 0x62 &&
      bytes[i + 5] === 0x69 &&
      bytes[i + 6] === 0x73
    ) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + i);
      meta.channels = dv.getUint8(11);
      meta.rate = dv.getUint32(12, true);
      break;
    }
  }
  let text = '';
  for (let i = 0; i < n; i++) {
    const c = bytes[i];
    text += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : ' ';
  }
  const num = (re: RegExp) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const start = num(/LOOP_?START=(\d+)/i);
  const end = num(/LOOP_?END=(\d+)/i);
  const len = num(/LOOP_?LENGTH=(\d+)/i);
  if (start !== undefined) {
    const e = end ?? (len !== undefined ? start + len : undefined);
    if (e !== undefined && e > start) {
      meta.loopStart = start;
      meta.loopEnd = e;
    }
  }
  return meta;
}

export function parseMediaMeta(ab: ArrayBuffer): MediaMeta {
  if (ab.byteLength < 12) return { container: 'unknown' };
  const dv = new DataView(ab);
  const head = tag(dv, 0);
  if (head === 'RIFF' && tag(dv, 8) === 'WAVE') return parseWav(dv);
  if (head === 'OggS') return parseOgg(new Uint8Array(ab));
  return { container: 'unknown' };
}
