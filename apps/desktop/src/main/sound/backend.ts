/**
 * Forge-backed sound backend (runs in the sound worker — koffi/Oodle never touch the main thread):
 * opens the install, builds/loads the media index (`<cacheDir>/sound/media-index.json`, shared with the sound job), converts media
 * with unit 15's codecs (PCM fallbacks in ./fallback) and answers Sound Lab catalog queries (events via
 * unit 16's `parseBank` / `resolveEvent`, names from `<cacheDir>/sound/wwnames.txt` when present).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildMediaIndex,
  type Forge,
  loadNames,
  type MediaIndex,
  type MediaIndexEntry,
  mediaLookup,
  openForge,
  parseBank,
  plugToPlayable,
  readMediaBytes,
  resolveEvent,
  type WwiseBank,
  wemToPlayable,
} from '@r6/forge';
import type { PlugInfo, SoundCatalogItem, SoundCatalogPage, SoundCatalogQuery } from '@r6/shared';
import { forgeCacheBytes } from './budget';
import { mediaUrl, pageItems, type TagMap } from './catalog';
import { pcmWemToWav, plugToWav } from './fallback';

export interface SoundBackendOptions {
  gameDir: string;
  /** Persistent forge index (built/refreshed by openForge when missing or stale). */
  indexPath: string;
  oodlePath?: string;
  /** Asset cache dir: the media index lives in `<cacheDir>/sound/`. */
  cacheDir: string;
}

export interface SoundMediaResult {
  mime: 'audio/ogg' | 'audio/wav';
  bytes: Uint8Array;
  /** Slice table when the media is a gunfire PLUG. */
  plug?: PlugInfo;
  /**
   * The source was cut short: unit 15's `PlayableAudio.truncated`, or (PCM fallbacks) fewer frames than
   * the index entry declares. Absent when complete.
   */
  truncated?: boolean;
}

export interface SoundStatus {
  ready: boolean;
  error?: string;
  stats?: MediaIndex['stats'];
  entries?: number;
}

/** What the r6snd:// handler and `sound:catalog` need (every method is structured-clone safe). */
export interface SoundBackend {
  media(id: number): Promise<SoundMediaResult | null>;
  plug(id: number): Promise<PlugInfo | null>;
  catalog(q: SoundCatalogQuery, tags: TagMap): Promise<SoundCatalogPage>;
  status(): Promise<SoundStatus>;
  close(): void;
}

export function backendKey(o: SoundBackendOptions): string {
  return [o.gameDir, o.indexPath, o.oodlePath ?? '', o.cacheDir].join('|');
}

export function mediaIndexPath(cacheDir: string): string {
  return path.join(cacheDir, 'sound', 'media-index.json');
}

type MediaLookup = ReturnType<typeof mediaLookup>;

interface State extends MediaLookup {
  forge: Forge;
  index: MediaIndex;
  bankName: Map<number, string>;
}

/** r6snd:// id → index entry: a Wwise media/source id first, else a soundmedia RIFF's hash32. */
export function resolveMedia(l: MediaLookup, id: number): MediaIndexEntry | undefined {
  return l.byId.get(id) ?? l.byHash.get(id);
}

/** `r` plus `truncated: true` when cut short (no key otherwise). */
function marked(r: SoundMediaResult, truncated: boolean | undefined): SoundMediaResult {
  return truncated ? { ...r, truncated: true } : r;
}

/** The PCM WEM fallback carries no flag: fewer frames than the index entry declares = truncated. */
const shortOf = (e: MediaIndexEntry, samples: number): boolean =>
  e.samples !== undefined && samples < e.samples;

/** Convert raw media bytes (RIFF WEM / PLUG) to something Chromium decodes. */
export async function toPlayable(e: MediaIndexEntry, raw: Uint8Array): Promise<SoundMediaResult | null> {
  if (e.kind === 'plug') {
    const r = await plugToPlayable(raw, e.id).catch(() => undefined);
    if (r) return marked({ mime: r.audio.mime, bytes: r.audio.bytes, plug: r.info }, r.audio.truncated);
    const f = plugToWav(raw, e.id);
    // plugToWav refuses a PLUG whose header sample count runs past its data chunk (no partial output)
    return f ? { mime: 'audio/wav', bytes: f.wav.bytes, plug: f.info } : null;
  }
  const r = await wemToPlayable(raw).catch(() => undefined);
  if (r) return marked({ mime: r.mime, bytes: r.bytes }, r.truncated);
  if (e.kind === 'pcm') {
    const w = pcmWemToWav(raw);
    return w ? marked({ mime: 'audio/wav', bytes: w.bytes }, shortOf(e, w.samples)) : null;
  }
  return null;
}

export function createForgeBackend(
  opts: SoundBackendOptions,
  log: (msg: string) => void = () => {},
): SoundBackend {
  let state: Promise<State> | undefined;
  let failedAt = 0;
  let lastError: string | undefined;
  let mediaItems: SoundCatalogItem[] | undefined;
  let bankItems: SoundCatalogItem[] | undefined;
  let names: Map<number, string> | undefined;
  const parsed = new Map<number, WwiseBank | null>();

  const ready = (): Promise<State> => {
    if (state) return state;
    if (Date.now() - failedAt < 10_000 && lastError) return Promise.reject(new Error(lastError));
    state = (async () => {
      const t0 = performance.now();
      const forge = await openForge({
        gameDir: opts.gameDir,
        indexPath: opts.indexPath,
        oodlePath: opts.oodlePath,
        // payload LRU, scaled with RAM (unit 95)
        cacheBytes: forgeCacheBytes(os.totalmem()),
      });
      const index = await buildMediaIndex(forge, { cachePath: mediaIndexPath(opts.cacheDir) });
      // forge's shared lookup: a repeated id prefers its non-inmemory (complete) copy; hash32 = first entry
      const { byId, byHash } = mediaLookup(index);
      const bankName = new Map<number, string>();
      for (const b of index.banks) if (b.name && !bankName.has(b.id)) bankName.set(b.id, b.name);
      log(
        `media index: ${index.stats.banks} banks, ${index.media.length} media (${index.stats.streamedResolved}/${index.stats.streamedTotal} streamed) in ${Math.round(performance.now() - t0)} ms`,
      );
      return { forge, index, byId, byHash, bankName };
    })();
    state.catch((e) => {
      lastError = e instanceof Error ? e.message : String(e);
      failedAt = Date.now();
      state = undefined;
      log(`sound backend unavailable: ${lastError}`);
    });
    return state;
  };

  const wwnames = (s: State): Map<number, string> => {
    if (names) return names;
    names = new Map();
    const file = path.join(opts.cacheDir, 'sound', 'wwnames.txt');
    try {
      if (fs.existsSync(file)) names = loadNames(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      log(`wwnames unreadable: ${String(e)}`);
    }
    for (const [id, n] of names) if (!s.bankName.has(id)) s.bankName.set(id, n);
    return names;
  };

  const bankBlob = (s: State, b: MediaIndex['banks'][number]): Uint8Array | undefined => {
    const uid = BigInt(b.uid);
    const loc = s.forge.index.locations(uid).find((l) => l.forgeName === b.forge);
    const r = s.forge.reader.read(uid, loc ?? s.forge.reader.locate(uid));
    // copy: parsed banks outlive the reader's asset LRU (all banks together are ~25 MB)
    return r && r.payload.length >= 16 + b.size ? r.payload.slice(16, 16 + b.size) : undefined;
  };

  const parsedBank = (s: State, b: MediaIndex['banks'][number]): WwiseBank | null => {
    let p = parsed.get(b.id);
    if (p === undefined) {
      const blob = bankBlob(s, b);
      try {
        p = (blob && parseBank(blob)) || null;
      } catch (e) {
        log(`parseBank ${b.id}: ${String(e)}`);
        p = null;
      }
      parsed.set(b.id, p);
    }
    return p;
  };

  const durationOf = (e: MediaIndexEntry | undefined): number | undefined =>
    e?.samples && e.rate ? e.samples / e.rate : undefined;

  const catalogItems = (s: State, q: SoundCatalogQuery): SoundCatalogItem[] => {
    const nm = wwnames(s);
    if (q.kind === 'banks') {
      if (!bankItems) {
        const leaves = new Map<number, number>();
        for (const e of s.index.media)
          if (e.bankId !== undefined) leaves.set(e.bankId, (leaves.get(e.bankId) ?? 0) + 1);
        const seen = new Set<number>();
        bankItems = [];
        for (const b of s.index.banks) {
          if (seen.has(b.id)) continue;
          seen.add(b.id);
          bankItems.push({
            id: b.id,
            kind: 'bank',
            name: s.bankName.get(b.id),
            leafCount: leaves.get(b.id) ?? 0,
          });
        }
      }
      return bankItems;
    }
    if (q.kind === 'media') {
      mediaItems ??= s.index.media.map((e) => ({
        id: e.id,
        kind: 'media',
        bankId: e.bankId,
        bankName: e.bankId !== undefined ? s.bankName.get(e.bankId) : undefined,
        durationSec: durationOf(e),
        channels: e.channels,
        tags: [e.kind, e.source],
        previewUrl: mediaUrl(e.id, e.kind),
      }));
      return mediaItems;
    }
    const out: SoundCatalogItem[] = [];
    const seenBank = new Set<number>(); // one row per bank id (language variants share the parse)
    const seenEvent = new Set<number>();
    for (const b of s.index.banks) {
      if ((q.bankId !== undefined && b.id !== q.bankId) || seenBank.has(b.id)) continue;
      seenBank.add(b.id);
      const wb = parsedBank(s, b);
      for (const ev of wb?.events ?? []) {
        if (seenEvent.has(ev)) continue;
        seenEvent.add(ev);
        out.push({ id: ev, kind: 'event', name: nm.get(ev), bankId: b.id, bankName: s.bankName.get(b.id) });
      }
    }
    return out;
  };

  /** Every bank parsed (cached): events may resolve through objects/media of other banks. */
  let allBanks: Map<number, WwiseBank> | undefined;
  const parsedBanks = (s: State): Map<number, WwiseBank> => {
    if (allBanks) return allBanks;
    const m = new Map<number, WwiseBank>();
    for (const b of s.index.banks) {
      if (m.has(b.id)) continue;
      const wb = parsedBank(s, b);
      if (wb) m.set(b.id, wb);
    }
    allBanks = m;
    return m;
  };

  /** Fill leaf count / duration / preview for the events of one page (unit 16's resolver). */
  const enrichEvents = (s: State, items: SoundCatalogItem[]): SoundCatalogItem[] => {
    if (!items.length) return items;
    const banks = parsedBanks(s);
    return items.map((it) => {
      let voices: ReturnType<typeof resolveEvent> = [];
      try {
        voices = resolveEvent(banks, it.id);
      } catch {
        voices = [];
      }
      if (!voices.length) return it;
      const entries = voices.map((v) => s.byId.get(v.mediaId));
      const first = entries.find((e) => e);
      const durs = voices.map((v, i) => (durationOf(entries[i]) ?? 0) + v.delayMs / 1000);
      return {
        ...it,
        leafCount: voices.length,
        durationSec: Math.max(0, ...durs) || undefined,
        channels: first?.channels,
        previewUrl: first ? mediaUrl(first.id, first.kind) : undefined,
      };
    });
  };

  return {
    async media(id) {
      const s = await ready();
      const e = resolveMedia(s, id);
      if (!e) return null;
      const raw = readMediaBytes(s.forge, e);
      if (!raw) return null;
      return toPlayable(e, raw);
    },
    async plug(id) {
      const s = await ready();
      const e = resolveMedia(s, id);
      if (e?.kind !== 'plug') return null;
      const raw = readMediaBytes(s.forge, e);
      const r = raw ? await toPlayable(e, raw) : null;
      return r?.plug ?? null;
    },
    async catalog(q, tags) {
      const s = await ready();
      const page = pageItems(catalogItems(s, q), q, tags);
      return q.kind === 'events' ? { ...page, items: enrichEvents(s, page.items) } : page;
    },
    async status() {
      try {
        const s = await ready();
        return { ready: true, stats: s.index.stats, entries: s.index.media.length };
      } catch (e) {
        return { ready: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
    close() {
      void state?.then((s) => s.forge.close()).catch(() => undefined);
      state = undefined;
    },
  };
}
