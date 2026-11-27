/**
 * Real-media probe for the `wem` CLI and the R6_REAL tests (Node only). NOT the media index — that
 * is unit 14 (`sound/media`). This only finds sample inputs:
 *  - soundmedia forges: raw RIFF WEMs on 4 KiB boundaries (sound.md §1.1), read straight from disk;
 *  - soundbank forges: in-memory media resources (class 0x427411A3: RIFF WEM or PLUG, §1.2) through the
 *    persistent ForgeIndex + ForgeReader.
 * Read-only: never writes to the game folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Forge } from '../../core/forge';
import { IN_MEMORY_MEDIA_CLASS, parseMediaPayload } from './index';
import { isPlug } from './plug';
import { parseWem, WAVE_FORMAT_EXTENSIBLE, WAVE_FORMAT_PCM, WAVE_FORMAT_WWISE_VORBIS } from './riff';

const PAGE = 4096;

export interface SoundmediaRiff {
  forge: string;
  offset: number;
  length: number;
  /** First bytes of the RIFF (≤ 4 KiB) — enough for the header. */
  head: Uint8Array;
}

export function soundmediaForges(gameDir: string): string[] {
  return fs
    .readdirSync(gameDir)
    .filter((f) => /_soundmedia(_[a-z]{2}-[a-z]{2})?\.forge$/i.test(f))
    .sort();
}

/** Every RIFF on a 4 KiB boundary of the soundmedia forges. */
export function* scanSoundmediaRiffs(
  gameDir: string,
  forges = soundmediaForges(gameDir),
): Generator<SoundmediaRiff> {
  const buf = new Uint8Array(1 << 24);
  const dv = new DataView(buf.buffer);
  for (const name of forges) {
    const fd = fs.openSync(path.join(gameDir, name), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      for (let base = 0; base < size; base += buf.length) {
        const got = fs.readSync(fd, buf, 0, buf.length, base);
        for (let o = 0; o + 12 <= got; o += PAGE) {
          if (dv.getUint32(o, false) !== 0x52494646) continue;
          const length = dv.getUint32(o + 4, true) + 8;
          let head: Uint8Array = buf.slice(o, Math.min(got, o + PAGE));
          if (head.length < Math.min(PAGE, length) && base + o + head.length < size)
            head = readRange(fd, base + o, PAGE);
          yield { forge: name, offset: base + o, length: Math.min(length, size - (base + o)), head };
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

function readRange(fd: number, offset: number, length: number): Uint8Array {
  const b = new Uint8Array(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, b, got, length - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? b : b.subarray(0, got);
}

/** Read `length` bytes of a forge file (read-only). */
export function readForgeRange(gameDir: string, forge: string, offset: number, length: number): Uint8Array {
  const fd = fs.openSync(path.join(gameDir, forge), 'r');
  try {
    return readRange(fd, offset, length);
  } finally {
    fs.closeSync(fd);
  }
}

export interface InMemoryMedia {
  forge: string;
  uid: bigint;
  /** ForgeIndex entry (re-read with `readInMemoryMedia`). */
  entry: number;
  /** Wwise media id (== sound sourceID). */
  id: number;
  /** RIFF WEM or PLUG bytes. */
  blob: Uint8Array;
}

/** In-memory media resources of the soundbank forges (optionally filtered by forge name). */
export function* scanInMemoryMedia(
  forge: Forge,
  filter?: (forgeName: string) => boolean,
): Generator<InMemoryMedia> {
  const idx = forge.index;
  for (let fi = 0; fi < idx.forges.length; fi++) {
    const name = idx.forges[fi].name;
    if (!/_soundbank/i.test(name) || (filter && !filter(name))) continue;
    for (const e of idx.entriesOfForge(fi)) {
      const uid = idx.uidAt(e);
      let r: ReturnType<Forge['reader']['read']>;
      try {
        r = forge.reader.read(uid, idx.location(e));
      } catch {
        continue;
      }
      const m = r?.kind === IN_MEMORY_MEDIA_CLASS ? parseMediaPayload(r.payload) : undefined;
      if (m) yield { forge: name, uid, entry: e, id: m.mediaId, blob: m.blob };
    }
  }
}

/** Re-read one in-memory media blob by ForgeIndex entry (a private copy). */
export function readInMemoryMedia(forge: Forge, entry: number): Uint8Array | undefined {
  const r = forge.reader.read(forge.index.uidAt(entry), forge.index.location(entry));
  const m = r?.kind === IN_MEMORY_MEDIA_CLASS ? parseMediaPayload(r.payload) : undefined;
  return m?.blob.slice();
}

/** A short format key for stratified sampling, e.g. `vorbis/2ch/48000` or `pcm/3ch/48000/smpl`. */
export function mediaKey(head: Uint8Array): string {
  if (isPlug(head)) return 'plug';
  const info = parseWem(head);
  if (!info?.fmt) return 'unknown';
  const f = info.fmt;
  const codec =
    f.tag === WAVE_FORMAT_WWISE_VORBIS
      ? 'vorbis'
      : f.tag === WAVE_FORMAT_EXTENSIBLE || f.tag === WAVE_FORMAT_PCM
        ? 'pcm'
        : `0x${f.tag.toString(16)}`;
  const extra = info.chunks.some((c) => c.id === 'smpl') ? '/smpl' : '';
  return `${codec}/${f.channels}ch/${f.rate}${extra}`;
}

/** Pick up to `perKey` items per key, evenly spread over each key's occurrences. */
export function stratify<T>(items: T[], keyOf: (t: T) => string, perKey: number): T[] {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const k = keyOf(it);
    const g = groups.get(k);
    if (g) g.push(it);
    else groups.set(k, [it]);
  }
  const out: T[] = [];
  for (const g of groups.values()) {
    const n = Math.min(perKey, g.length);
    for (let i = 0; i < n; i++) out.push(g[Math.floor(((i + 0.5) * g.length) / n)]);
  }
  return out;
}
