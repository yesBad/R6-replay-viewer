/**
 * Ogg page helpers (RFC 3533): CRC-32 (poly 0x04C11DB7, no reflection), page walking, packet
 * reassembly and end trimming via the last page's granule position. Browser-safe.
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

export function oggCrc(b: Uint8Array, start = 0, end = b.length): number {
  let crc = 0;
  for (let i = start; i < end; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

export const OGG_CONTINUED = 1;
export const OGG_BOS = 2;
export const OGG_EOS = 4;

export interface OggPage {
  offset: number;
  /** Total page bytes (header + lacing + body). */
  length: number;
  flags: number;
  /** Granule position (-1 = none). */
  granule: number;
  serial: number;
  seq: number;
  crc: number;
  segments: Uint8Array;
  bodyOffset: number;
  bodyLength: number;
}

/** Walk Ogg pages; stops at the first malformed/truncated page. */
export function parseOggPages(b: Uint8Array): OggPage[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const pages: OggPage[] = [];
  let at = 0;
  while (at + 27 <= b.length) {
    if (dv.getUint32(at, false) !== 0x4f676753) break; // 'OggS'
    const nseg = b[at + 26];
    if (at + 27 + nseg > b.length) break;
    const segments = b.subarray(at + 27, at + 27 + nseg);
    let body = 0;
    for (const s of segments) body += s;
    const length = 27 + nseg + body;
    if (at + length > b.length) break;
    const lo = dv.getUint32(at + 6, true);
    const hi = dv.getInt32(at + 10, true);
    pages.push({
      offset: at,
      length,
      flags: b[at + 5],
      granule: hi === -1 && lo === 0xffffffff ? -1 : hi * 0x100000000 + lo,
      serial: dv.getUint32(at + 14, true),
      seq: dv.getUint32(at + 18, true),
      crc: dv.getUint32(at + 22, true),
      segments,
      bodyOffset: at + 27 + nseg,
      bodyLength: body,
    });
    at += length;
  }
  return pages;
}

/** True when the stored CRC of `page` matches its bytes. */
export function oggPageCrcOk(b: Uint8Array, page: OggPage): boolean {
  const copy = Uint8Array.prototype.slice.call(b, page.offset, page.offset + page.length);
  copy[22] = copy[23] = copy[24] = copy[25] = 0;
  return oggCrc(copy) === page.crc;
}

function writePageCrc(b: Uint8Array, page: OggPage): void {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  dv.setUint32(page.offset + 22, 0, true);
  dv.setUint32(page.offset + 22, oggCrc(b, page.offset, page.offset + page.length), true);
}

function setGranule(b: Uint8Array, page: OggPage, granule: number): void {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  dv.setUint32(page.offset + 6, granule % 0x100000000, true);
  dv.setUint32(page.offset + 10, Math.floor(granule / 0x100000000), true);
  page.granule = granule;
}

/** Reassemble the packets of a single logical stream, with the index of the page each one ends on. */
export function oggPackets(b: Uint8Array, pages = parseOggPages(b)): { data: Uint8Array; page: number }[] {
  const out: { data: Uint8Array; page: number }[] = [];
  let parts: Uint8Array[] = [];
  pages.forEach((p, pi) => {
    let at = p.bodyOffset;
    for (const s of p.segments) {
      parts.push(b.subarray(at, at + s));
      at += s;
      if (s < 255) {
        const len = parts.reduce((n, x) => n + x.length, 0);
        const data = new Uint8Array(len);
        let o = 0;
        for (const x of parts) {
          data.set(x, o);
          o += x.length;
        }
        out.push({ data, page: pi });
        parts = [];
      }
    }
  });
  return out;
}

/**
 * End-trim a Vorbis stream to exactly `samples` frames: the first audio page whose granule reaches
 * `samples` becomes the last page (granule = samples, EOS flag), later pages are dropped. Header pages
 * (the pages carrying the first 3 packets) are never touched. Returns the (possibly shorter) bytes
 * and the resulting final granule. No-op when the stream is already ≤ `samples`.
 */
export function trimOggToSamples(b: Uint8Array, samples: number): { bytes: Uint8Array; granule: number } {
  const pages = parseOggPages(b);
  if (!pages.length) return { bytes: b, granule: 0 };
  // Header pages: until 3 packets have completed.
  let packets = 0;
  let firstAudio = pages.length;
  for (let i = 0; i < pages.length; i++) {
    if (packets >= 3) {
      firstAudio = i;
      break;
    }
    for (const s of pages[i].segments) if (s < 255) packets++;
  }
  let cut = -1;
  let lastGranule = 0;
  for (let i = firstAudio; i < pages.length; i++) {
    if (pages[i].granule === -1) continue; // no packet completes on this page
    lastGranule = pages[i].granule;
    if (pages[i].granule >= samples) {
      cut = i;
      break;
    }
  }
  if (cut < 0 || samples <= 0) return { bytes: b, granule: lastGranule };
  const page = pages[cut];
  // A packet left dangling at the end of the cut page (lacing 255) would continue on a dropped page:
  // keep only the segments up to the last completed packet.
  let keepSegs = page.segments.length;
  while (keepSegs > 0 && page.segments[keepSegs - 1] === 255) keepSegs--;
  const dropBytes = page.segments.subarray(keepSegs).reduce((n, s) => n + s, 0);
  const keepBody = page.bodyLength - dropBytes;
  const out = new Uint8Array(page.offset + 27 + keepSegs + keepBody);
  out.set(b.subarray(0, page.offset + 27 + keepSegs), 0);
  out.set(b.subarray(page.bodyOffset, page.bodyOffset + keepBody), page.offset + 27 + keepSegs);
  out[page.offset + 26] = keepSegs;
  const trimmed: OggPage = { ...page, length: 27 + keepSegs + keepBody };
  setGranule(out, trimmed, samples);
  out[page.offset + 5] |= OGG_EOS;
  writePageCrc(out, trimmed);
  return { bytes: out, granule: samples };
}
