/**
 * Sound media index (sound.md §1, §7). OWNER: unit 14.
 *
 *  - soundbank forges: Wwise banks (class 0x82688E42, blob `BKHD…`) and in-memory media (class
 *    0x427411A3, blob = RIFF WEM or PLUG; header `wwiseId` == HIRC `sourceID`).
 *  - soundmedia forges: raw RIFF WEMs on 4 KiB pages (no ids); streamed/prefetch HIRC sources resolve
 *    through `cacheID` == first u32 of the WEM `hash` chunk.
 *  - Newest forge (file mtime) wins for duplicate banks, media ids and RIFF hashes.
 *
 * `media` holds one entry per id (the complete copy: a prefetch source maps to its stream RIFF, not the
 * in-memory head; a head no bank links resolves by its own hash32 when the declared sizes agree).
 * Soundmedia RIFFs no bank references are kept with `id = hash32`.
 *
 * Entry addressing (`readMediaBytes`):
 *  - `resourceUid !== '0'`: bytes `[offset, offset+length)` of that resource's payload in `forge`;
 *  - `resourceUid === '0'`: a raw file range `[offset, offset+length)` of the soundmedia forge `forge`.
 *
 * Persistence: pass `cachePath` — the app uses `<cacheDir>/sound/media-index.json` (JSON, the same file
 * the sound job writes with `JSON.stringify(index)`), the CLI a binary `*.bin`; the cache is reused while
 * the sound forges' names/sizes/mtimes (and MEDIA_INDEX_REVISION) are unchanged.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MediaIndex, MediaIndexEntry } from '../../contracts';
import { readAt, splitSubFiles } from '../../core/container';
import type { Forge } from '../../core/forge';
import { listForges } from '../../core/forgeIndex';
import { type BankSource, CLASS_BANK, CLASS_MEDIA, HIRC_MUSIC_TRACK, isCodecPlugin, skimBank } from './bank';
import { loadMediaIndex, type MediaIndexWithMeta, saveMediaIndex } from './cache';
import { parseMediaHeader, type WemInfo } from './riff';
import { readAssetHead, scanSoundMedia } from './scan';

export type { MediaIndexMeta, MediaIndexWithMeta } from './cache';

export const SOUNDBANK_FORGE_RE = /_soundbank(?:_[\w-]+)?\.forge$/i;
export const SOUNDMEDIA_FORGE_RE = /_soundmedia(?:_[\w-]+)?\.forge$/i;
/** Bump when the indexing rules change: part of the cache key, so old caches rebuild. */
export const MEDIA_INDEX_REVISION = 3;

export interface MediaIndexProgress {
  phase: 'cache' | 'banks' | 'soundmedia' | 'link' | 'done';
  done: number;
  total: number;
  forge?: string;
}

export interface BuildMediaIndexOptions {
  /** Persistent cache file; loaded when its forge key matches, (re)written after a build. */
  cachePath?: string;
  /** Ignore an existing cache. */
  force?: boolean;
  onProgress?: (p: MediaIndexProgress) => void;
  /** Every in-memory prefetch head and the entry its id resolved to (if any); forces a cold build. */
  onPrefetchHead?: (head: PrefetchHead, entry: MediaIndexEntry | undefined) => void;
  signal?: AbortSignal;
}

/** An in-memory media blob shorter than the RIFF size it declares (a Wwise prefetch head). */
export interface PrefetchHead {
  /** Wwise media id (== HIRC sourceID). */
  id: number;
  hash32?: number;
  /** Declared size of the whole file (8 + RIFF size field). */
  size: number;
  /** Blob offset in the resource payload. */
  offset: number;
  /** Bytes present. */
  length: number;
  forge: string;
  resourceUid: string;
}

/** Bank row with the extra fields this builder fills (structurally a `MediaIndex['banks']` row). */
export interface MediaIndexBank {
  id: number;
  uid: string;
  forge: string;
  name?: string;
  size: number;
  language: number;
  version: number;
  /** HIRC object count. */
  objects: number;
}

interface SoundForge {
  name: string;
  size: number;
  mtimeMs: number;
}

/** Sound forges of the install, newest first (mtime desc, then name). */
export function soundForges(gameDir: string): { banks: SoundForge[]; media: SoundForge[]; key: string } {
  const all: SoundForge[] = [];
  for (const name of listForges(gameDir)) {
    if (!SOUNDBANK_FORGE_RE.test(name) && !SOUNDMEDIA_FORGE_RE.test(name)) continue;
    const st = fs.statSync(path.join(gameDir, name));
    all.push({ name, size: st.size, mtimeMs: st.mtimeMs });
  }
  all.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    banks: all.filter((f) => SOUNDBANK_FORGE_RE.test(f.name)),
    media: all.filter((f) => SOUNDMEDIA_FORGE_RE.test(f.name)),
    key: [`r${MEDIA_INDEX_REVISION}`, ...all.map((f) => `${f.name}:${f.size}:${Math.round(f.mtimeMs)}`)].join(
      '|',
    ),
  };
}

interface MemMedia {
  id: number;
  uid: bigint;
  forge: string;
  /** Blob bytes available (payload offset 16). */
  length: number;
  info: WemInfo;
}

interface RiffMedia {
  forge: string;
  offset: number;
  info: WemInfo;
}

/** Bytes of the asset data we decompress to read a media/bank header. */
const HEAD_WANT = 64 * 1024;
/** Payload header of bank/media resources: u32 classId, u32 wwiseId, u32 0, u32 blobLen. */
const BLOB_AT = 16;

function memEntry(m: MemMedia, id: number, bankId: number | undefined): MediaIndexEntry {
  const length = Math.min(m.length, m.info.size);
  const e: MediaIndexEntry = {
    id,
    kind: m.info.kind,
    source: 'inmemory',
    forge: m.forge,
    resourceUid: m.uid.toString(),
    offset: BLOB_AT,
    length,
    channels: m.info.channels,
    rate: m.info.rate,
  };
  if (m.info.hash32 !== undefined) e.hash32 = m.info.hash32;
  if (m.info.samples !== undefined) e.samples = m.info.samples;
  if (bankId !== undefined) e.bankId = bankId;
  return e;
}

function riffEntry(
  r: RiffMedia,
  id: number,
  source: MediaIndexEntry['source'],
  bankId: number | undefined,
): MediaIndexEntry {
  const e: MediaIndexEntry = {
    id,
    kind: r.info.kind,
    source,
    forge: r.forge,
    resourceUid: '0',
    offset: r.offset,
    length: r.info.size,
    channels: r.info.channels,
    rate: r.info.rate,
  };
  if (r.info.hash32 !== undefined) e.hash32 = r.info.hash32;
  if (r.info.samples !== undefined) e.samples = r.info.samples;
  if (bankId !== undefined) e.bankId = bankId;
  return e;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('aborted');
}

/** Build (or load from `opts.cachePath`) the media index of every sound forge in the install. */
export async function buildMediaIndex(forge: Forge, opts: BuildMediaIndexOptions = {}): Promise<MediaIndex> {
  const t0 = performance.now();
  const sf = soundForges(forge.gameDir);
  // onPrefetchHead needs the build itself, so it bypasses the cache (the rebuilt index is still saved)
  if (opts.cachePath && !opts.force && !opts.onPrefetchHead) {
    opts.onProgress?.({ phase: 'cache', done: 0, total: 1 });
    const cached = loadMediaIndex(opts.cachePath);
    if (cached && cached.key === sf.key) {
      cached.timings = { ...cached.timings, load: Math.round(performance.now() - t0) };
      opts.onProgress?.({ phase: 'done', done: 1, total: 1 });
      return cached;
    }
  }
  const idx = forge.index;
  const timings: Record<string, number> = {};

  // ── soundbank forges: banks + in-memory media ──
  const forgeNo = new Map<number, number>(); // forge index → rank (0 = newest)
  sf.banks.forEach((f, rank) => {
    const fi = idx.forgeIndexOf(f.name);
    if (fi >= 0) forgeNo.set(fi, rank);
  });
  const assetsByRank: number[][] = sf.banks.map(() => []);
  {
    const { entryAsset, assetForge } = idx.d;
    const seen = new Set<number>();
    for (let i = 0; i < entryAsset.length; i++) {
      const a = entryAsset[i];
      const rank = forgeNo.get(assetForge[a]);
      if (rank === undefined || seen.has(a)) continue;
      seen.add(a);
      assetsByRank[rank].push(a);
    }
    for (const list of assetsByRank) list.sort((x, y) => idx.d.assetPage[x] - idx.d.assetPage[y]);
  }

  const banks = new Map<string, MediaIndexBank & { sources: BankSource[] }>();
  const bankNames = new Map<number, string>();
  const mem = new Map<number, MemMedia>();
  const memByHash = new Map<number, MemMedia>();
  const extra: Record<string, number> = {
    bankAssets: 0,
    mediaAssets: 0,
    otherAssets: 0,
    rejectedMedia: 0,
    prefetchHeads: 0,
  };
  const totalAssets = assetsByRank.reduce((s, l) => s + l.length, 0);
  let doneAssets = 0;
  for (let rank = 0; rank < sf.banks.length; rank++) {
    const f = sf.banks[rank];
    const list = assetsByRank[rank];
    if (!list.length) continue;
    const fd = fs.openSync(path.join(forge.gameDir, f.name), 'r');
    try {
      for (const asset of list) {
        checkAbort(opts.signal);
        const offset = idx.d.assetPage[asset] * 4096;
        let head = readAssetHeadSafe(fd, offset, forge, HEAD_WANT);
        if (!head) continue;
        let subs = splitSubFiles(head.data, head.toc);
        const needFull = (): boolean => {
          if (head?.complete) return false;
          if (subs.length < (head?.toc.length ?? 0)) return true;
          return subs.some((s) => s.payload.length >= 4 && readU32(s.payload, 0) === CLASS_BANK);
        };
        if (needFull()) {
          head = readAssetHeadSafe(fd, offset, forge, Number.POSITIVE_INFINITY);
          if (!head) continue;
          subs = splitSubFiles(head.data, head.toc);
        }
        for (const s of subs) {
          if (s.payload.length < BLOB_AT) continue;
          const cls = readU32(s.payload, 0);
          const wwiseId = readU32(s.payload, 4);
          const blobLen = readU32(s.payload, 12);
          if (cls === CLASS_BANK) {
            extra.bankAssets++;
            const blob = s.payload.subarray(BLOB_AT, BLOB_AT + blobLen);
            const b = skimBank(blob);
            if (!b) continue;
            for (const [k, v] of b.names) if (!bankNames.has(k)) bankNames.set(k, v);
            const key = `${b.bankId}:${b.language}`;
            if (banks.has(key)) continue; // newer copy already indexed
            banks.set(key, {
              id: b.bankId || wwiseId,
              uid: s.uid.toString(),
              forge: f.name,
              size: blobLen,
              language: b.language,
              version: b.version,
              objects: b.objects,
              sources: b.sources,
            });
          } else if (cls === CLASS_MEDIA) {
            extra.mediaAssets++;
            if (mem.has(wwiseId)) continue;
            let blob = s.payload.subarray(BLOB_AT, BLOB_AT + blobLen);
            let info = parseMediaHeader(blob);
            if (info === 'truncated' && !head.complete) {
              const full = readAssetHeadSafe(fd, offset, forge, Number.POSITIVE_INFINITY);
              const fs2 = full ? splitSubFiles(full.data, full.toc).find((x) => x.uid === s.uid) : undefined;
              if (fs2) {
                blob = fs2.payload.subarray(BLOB_AT, BLOB_AT + blobLen);
                info = parseMediaHeader(blob);
              }
            }
            if (typeof info === 'string') {
              extra.rejectedMedia++;
              continue;
            }
            if (info.size > blobLen) extra.prefetchHeads++;
            const m: MemMedia = { id: wwiseId, uid: s.uid, forge: f.name, length: blobLen, info };
            mem.set(wwiseId, m);
            if (info.hash32 !== undefined) {
              // newest copy per hash, but a complete copy beats a prefetch head
              const cur = memByHash.get(info.hash32);
              if (!cur || (cur.length < cur.info.size && blobLen >= info.size)) memByHash.set(info.hash32, m);
            }
          } else extra.otherAssets++;
        }
        doneAssets++;
        if ((doneAssets & 1023) === 0)
          opts.onProgress?.({ phase: 'banks', done: doneAssets, total: totalAssets, forge: f.name });
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  timings.banks = Math.round(performance.now() - t0);

  // ── soundmedia forges: raw RIFFs keyed by hash32 ──
  const t1 = performance.now();
  const riffs = new Map<number, RiffMedia>();
  extra.riffNoHash = 0;
  extra.riffRejected = 0;
  extra.soundmediaBytesRead = 0;
  let riffCount = 0;
  sf.media.forEach((f, i) => {
    checkAbort(opts.signal);
    opts.onProgress?.({ phase: 'soundmedia', done: i, total: sf.media.length, forge: f.name });
    const st = scanSoundMedia(
      path.join(forge.gameDir, f.name),
      (m) => {
        const h = m.info.hash32;
        if (h === undefined) {
          extra.riffNoHash++;
          return;
        }
        if (!riffs.has(h)) riffs.set(h, { forge: f.name, offset: m.offset, info: m.info });
      },
      opts.signal,
    );
    riffCount += st.riffs + st.plugs;
    extra.riffRejected += st.rejected;
    extra.soundmediaBytesRead += st.bytesRead;
  });
  timings.soundmedia = Math.round(performance.now() - t1);

  // ── link HIRC sources → media ──
  const t2 = performance.now();
  opts.onProgress?.({ phase: 'link', done: 0, total: 1 });
  const bankList = [...banks.values()];
  const entries = new Map<number, MediaIndexEntry>();
  const sourceBank = new Map<number, number>();
  const streamed = new Map<number, BankSource>();
  const inMemSources = new Map<number, BankSource>();
  const referencedHashes = new Set<number>();
  /** The in-memory copy when it holds the whole file (not just a prefetch head). */
  const complete = (m: MemMedia | undefined): MemMedia | undefined =>
    m && m.length >= m.info.size ? m : undefined;
  for (const b of bankList) {
    for (const s of b.sources) {
      if (!isCodecPlugin(s.pluginId)) continue;
      if (!sourceBank.has(s.sourceId)) sourceBank.set(s.sourceId, b.id);
      // any source's cacheID marks that RIFF as reachable through a sourceID (no hash-id duplicate)
      if (s.cacheId) referencedHashes.add(s.cacheId);
      if (s.streamType === 'inmemory') {
        if (!inMemSources.has(s.sourceId)) inMemSources.set(s.sourceId, s);
      } else if (!streamed.has(s.sourceId)) streamed.set(s.sourceId, s);
    }
  }
  let streamedResolved = 0;
  extra.streamTotal = 0;
  extra.streamResolved = 0;
  extra.prefetchTotal = 0;
  extra.prefetchResolved = 0;
  extra.streamResolvedInMemory = 0;
  extra.musicTrackStreamed = 0;
  extra.prefetchLinked = 0;
  extra.prefetchSizeMismatch = 0;
  extra.prefetchHashMismatch = 0;
  for (const s of streamed.values()) {
    const isPrefetch = s.streamType === 'prefetch';
    if (isPrefetch) extra.prefetchTotal++;
    else extra.streamTotal++;
    if (s.objectType === HIRC_MUSIC_TRACK) extra.musicTrackStreamed++;
    const r = riffs.get(s.cacheId);
    const head = mem.get(s.sourceId);
    if (r && head && !complete(head)) {
      // the full file of a prefetch head has the same hash32 and declared RIFF size (unit 15). On a
      // mismatch the bank's cacheID still wins: the RIFF is a complete file on its own (0 on real data).
      if (head.info.hash32 !== s.cacheId) extra.prefetchHashMismatch++;
      else if (r.info.size === head.info.size) extra.prefetchLinked++;
      else extra.prefetchSizeMismatch++;
    }
    let e: MediaIndexEntry | undefined;
    if (r) e = riffEntry(r, s.sourceId, s.streamType, sourceBank.get(s.sourceId));
    else {
      // a complete in-memory copy with the same hash (or id) also plays
      const m = complete(memByHash.get(s.cacheId)) ?? complete(mem.get(s.sourceId));
      if (m) {
        e = memEntry(m, s.sourceId, sourceBank.get(s.sourceId));
        extra.streamResolvedInMemory++;
      }
    }
    if (!e) continue;
    streamedResolved++;
    if (isPrefetch) extra.prefetchResolved++;
    else extra.streamResolved++;
    entries.set(s.sourceId, e);
  }
  extra.prefetchHeadsByHash = 0;
  for (const m of mem.values()) {
    if (entries.has(m.id)) continue; // complete stream copy wins over a prefetch head
    if (!complete(m)) {
      // a truncated head alone does not play. One no bank source links (its sourceID left the current
      // banks) resolves to its full file by its own hash32, only when the declared sizes agree.
      if (sourceBank.has(m.id)) continue;
      const r = m.info.hash32 !== undefined ? riffs.get(m.info.hash32) : undefined;
      if (r && r.info.size === m.info.size) {
        entries.set(m.id, riffEntry(r, m.id, 'prefetch', undefined));
        extra.prefetchHeadsByHash++;
      }
      continue;
    }
    entries.set(m.id, memEntry(m, m.id, sourceBank.get(m.id)));
  }
  extra.inMemorySources = inMemSources.size;
  extra.inMemorySourcesResolved = 0;
  extra.inMemorySourcesByHash = 0;
  for (const s of inMemSources.values()) {
    if (entries.has(s.sourceId)) {
      extra.inMemorySourcesResolved++;
      continue;
    }
    const m = complete(memByHash.get(s.cacheId));
    const r = m ? undefined : riffs.get(s.cacheId);
    if (m) entries.set(s.sourceId, memEntry(m, s.sourceId, sourceBank.get(s.sourceId)));
    else if (r) entries.set(s.sourceId, riffEntry(r, s.sourceId, 'stream', sourceBank.get(s.sourceId)));
    else continue;
    extra.inMemorySourcesResolved++;
    extra.inMemorySourcesByHash++;
  }
  extra.unreferencedRiffs = 0;
  for (const [h, r] of riffs) {
    if (referencedHashes.has(h)) continue;
    extra.unreferencedRiffs++;
    if (!entries.has(h)) entries.set(h, riffEntry(r, h, 'stream', undefined));
  }
  extra.prefetchHeadsUnresolved = 0;
  for (const m of mem.values()) {
    if (complete(m)) continue;
    const e = entries.get(m.id);
    if (!e) extra.prefetchHeadsUnresolved++;
    if (!opts.onPrefetchHead) continue;
    const h: PrefetchHead = {
      id: m.id,
      size: m.info.size,
      offset: BLOB_AT,
      length: m.length,
      forge: m.forge,
      resourceUid: m.uid.toString(),
    };
    if (m.info.hash32 !== undefined) h.hash32 = m.info.hash32;
    opts.onPrefetchHead(h, e);
  }
  const media = [...entries.values()].sort((a, b) => a.id - b.id);
  for (const e of media) extra[`kind_${e.kind}`] = (extra[`kind_${e.kind}`] ?? 0) + 1;
  extra.bankForges = sf.banks.length;
  extra.mediaForges = sf.media.length;
  extra.riffUnique = riffs.size;
  extra.entries = media.length;
  timings.link = Math.round(performance.now() - t2);
  timings.total = Math.round(performance.now() - t0);

  const bankRows: MediaIndexBank[] = bankList
    .map(({ sources: _s, ...b }) => {
      const name = bankNames.get(b.id);
      return name ? { ...b, name } : b;
    })
    .sort((a, b) => a.id - b.id || a.language - b.language);
  const out: MediaIndexWithMeta = {
    version: 1,
    builtAt: new Date().toISOString(),
    banks: bankRows,
    media,
    stats: {
      banks: bankRows.length,
      inMemory: mem.size,
      riff: riffCount,
      streamedResolved,
      streamedTotal: streamed.size,
    },
    key: sf.key,
    extra,
    timings,
  };
  if (opts.cachePath) saveMediaIndex(out, opts.cachePath);
  opts.onProgress?.({ phase: 'done', done: 1, total: 1 });
  return out;
}

function readU32(b: Uint8Array, at: number): number {
  return (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
}

function readAssetHeadSafe(fd: number, offset: number, forge: Forge, want: number) {
  try {
    return readAssetHead(fd, offset, forge.oodle, want);
  } catch {
    return undefined;
  }
}

/** Raw media bytes (RIFF WEM / PLUG blob) for an index entry. */
export function readMediaBytes(forge: Forge, e: MediaIndexEntry): Uint8Array | undefined {
  if (!e.resourceUid || e.resourceUid === '0') {
    let fd: number;
    try {
      fd = fs.openSync(path.join(forge.gameDir, e.forge), 'r');
    } catch {
      return undefined;
    }
    try {
      const b = readAt(fd, e.offset, e.length);
      return b.length === e.length ? b : undefined;
    } finally {
      fs.closeSync(fd);
    }
  }
  const uid = BigInt(e.resourceUid);
  const loc = forge.index.locations(uid).find((l) => l.forgeName === e.forge);
  const r = forge.reader.read(uid, loc ?? forge.reader.locate(uid));
  if (!r || e.offset + e.length > r.payload.length) return undefined;
  return r.payload.subarray(e.offset, e.offset + e.length);
}

/** id → entry and hash32 → entry lookups over an index (ids are unique in indexes built here). */
export function mediaLookup(index: MediaIndex): {
  byId: Map<number, MediaIndexEntry>;
  byHash: Map<number, MediaIndexEntry>;
} {
  const byId = new Map<number, MediaIndexEntry>();
  const byHash = new Map<number, MediaIndexEntry>();
  for (const e of index.media) {
    const cur = byId.get(e.id);
    // prefer a complete (non-inmemory) copy for duplicated ids from foreign indexes
    if (!cur || (cur.source === 'inmemory' && e.source !== 'inmemory')) byId.set(e.id, e);
    if (e.hash32 !== undefined && !byHash.has(e.hash32)) byHash.set(e.hash32, e);
  }
  return { byId, byHash };
}
