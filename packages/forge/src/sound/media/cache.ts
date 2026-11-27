/**
 * Persistent media-index cache, two formats chosen by file extension:
 *  - `*.json`: the MediaIndex as JSON (+ `key`/`extra`/`timings`); the app's shared location is
 *    `<cache>/sound/media-index.json` (~24 MB for the full install, ~60 ms to load under Bun);
 *  - otherwise "R6MI" v1 = 16-byte header + JSON meta (banks, stats, forge key) + fixed 48-byte entry
 *    records (~5 MB, ~20 ms) — used by the CLI.
 * The cache is valid while `key` (index revision + sound forge names/sizes/mtimes) matches the install.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MediaIndex, MediaIndexEntry } from '../../contracts';

const MAGIC = 0x494d3652; // "R6MI"
export const MEDIA_CACHE_VERSION = 1;
const REC = 48;

const KINDS: MediaIndexEntry['kind'][] = ['vorbis', 'pcm', 'plug'];
const SOURCES: MediaIndexEntry['source'][] = ['inmemory', 'prefetch', 'stream'];

const F_HASH = 1;
const F_SAMPLES = 2;
const F_BANK = 4;

/** Extra (non-contract) fields carried by indexes built here. */
export interface MediaIndexMeta {
  /** Cache key: `name:size:mtimeMs` of every sound forge, newest first. */
  key?: string;
  /** Wall-clock build/load times (ms). */
  timings?: Record<string, number>;
  /** Extended counters (see buildMediaIndex). */
  extra?: Record<string, number>;
}

export type MediaIndexWithMeta = MediaIndex & MediaIndexMeta;

export function serializeMediaIndex(idx: MediaIndexWithMeta): Uint8Array {
  const forges: string[] = [];
  const forgeNo = new Map<string, number>();
  const fno = (n: string): number => {
    let i = forgeNo.get(n);
    if (i === undefined) {
      i = forges.length;
      forges.push(n);
      forgeNo.set(n, i);
    }
    return i;
  };
  const n = idx.media.length;
  const recs = new Uint8Array(n * REC);
  const dv = new DataView(recs.buffer);
  idx.media.forEach((e, i) => {
    const o = i * REC;
    dv.setUint32(o, e.id >>> 0, true);
    dv.setUint32(o + 4, (e.hash32 ?? 0) >>> 0, true);
    dv.setUint32(o + 8, e.rate >>> 0, true);
    dv.setUint32(o + 12, (e.samples ?? 0) >>> 0, true);
    dv.setUint32(o + 16, (e.bankId ?? 0) >>> 0, true);
    dv.setUint32(o + 20, e.length >>> 0, true);
    dv.setFloat64(o + 24, e.offset, true);
    dv.setBigUint64(o + 32, BigInt(e.resourceUid || '0'), true);
    dv.setUint16(o + 40, fno(e.forge), true);
    dv.setUint16(o + 42, e.channels, true);
    dv.setUint8(o + 44, Math.max(0, KINDS.indexOf(e.kind)));
    dv.setUint8(o + 45, Math.max(0, SOURCES.indexOf(e.source)));
    dv.setUint8(
      o + 46,
      (e.hash32 !== undefined ? F_HASH : 0) |
        (e.samples !== undefined ? F_SAMPLES : 0) |
        (e.bankId !== undefined ? F_BANK : 0),
    );
  });
  const meta = new TextEncoder().encode(
    JSON.stringify({
      version: idx.version,
      builtAt: idx.builtAt,
      banks: idx.banks,
      stats: idx.stats,
      key: idx.key,
      extra: idx.extra,
      timings: idx.timings,
      forges,
    }),
  );
  const head = 16;
  const metaEnd = head + meta.length;
  const recAt = Math.ceil(metaEnd / 8) * 8;
  const out = new Uint8Array(recAt + recs.length);
  const hv = new DataView(out.buffer);
  hv.setUint32(0, MAGIC, true);
  hv.setUint32(4, MEDIA_CACHE_VERSION, true);
  hv.setUint32(8, meta.length, true);
  hv.setUint32(12, n, true);
  out.set(meta, head);
  out.set(recs, recAt);
  return out;
}

export function deserializeMediaIndex(buf: Uint8Array): MediaIndexWithMeta {
  const hv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 16 || hv.getUint32(0, true) !== MAGIC) throw new Error('not a media index cache');
  const ver = hv.getUint32(4, true);
  if (ver !== MEDIA_CACHE_VERSION) throw new Error(`media index cache v${ver} != v${MEDIA_CACHE_VERSION}`);
  const metaLen = hv.getUint32(8, true);
  const n = hv.getUint32(12, true);
  const meta = JSON.parse(new TextDecoder().decode(buf.subarray(16, 16 + metaLen))) as MediaIndexWithMeta & {
    forges: string[];
  };
  const recAt = Math.ceil((16 + metaLen) / 8) * 8;
  if (recAt + n * REC > buf.length) throw new Error('media index cache truncated');
  const media: MediaIndexEntry[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const o = recAt + i * REC;
    const flags = hv.getUint8(o + 46);
    const e: MediaIndexEntry = {
      id: hv.getUint32(o, true),
      kind: KINDS[hv.getUint8(o + 44)] ?? 'vorbis',
      source: SOURCES[hv.getUint8(o + 45)] ?? 'inmemory',
      forge: meta.forges[hv.getUint16(o + 40, true)] ?? '',
      resourceUid: hv.getBigUint64(o + 32, true).toString(),
      offset: hv.getFloat64(o + 24, true),
      length: hv.getUint32(o + 20, true),
      channels: hv.getUint16(o + 42, true),
      rate: hv.getUint32(o + 8, true),
    };
    if (flags & F_HASH) e.hash32 = hv.getUint32(o + 4, true);
    if (flags & F_SAMPLES) e.samples = hv.getUint32(o + 12, true);
    if (flags & F_BANK) e.bankId = hv.getUint32(o + 16, true);
    media[i] = e;
  }
  return {
    version: 1,
    builtAt: meta.builtAt,
    banks: meta.banks,
    media,
    stats: meta.stats,
    key: meta.key,
    extra: meta.extra,
    timings: meta.timings,
  };
}

const isJson = (file: string) => file.toLowerCase().endsWith('.json');

/**
 * Write the cache atomically. `*.json` writes plain JSON (the shared `<cache>/sound/media-index.json`
 * the asset service's sound job also rewrites); any other extension writes the binary "R6MI" format.
 */
export function saveMediaIndex(idx: MediaIndexWithMeta, file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, isJson(file) ? JSON.stringify(idx) : serializeMediaIndex(idx));
  fs.renameSync(tmp, file);
}

/** Read either cache format (by extension); undefined when missing, unreadable or malformed. */
export function loadMediaIndex(file: string): MediaIndexWithMeta | undefined {
  try {
    const b = fs.readFileSync(file);
    if (!isJson(file)) return deserializeMediaIndex(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
    const j = JSON.parse(b.toString('utf8')) as MediaIndexWithMeta;
    const ok =
      j &&
      j.version === 1 &&
      Array.isArray(j.media) &&
      Array.isArray(j.banks) &&
      typeof j.stats === 'object' &&
      j.stats !== null;
    return ok ? j : undefined;
  } catch {
    return undefined;
  }
}
