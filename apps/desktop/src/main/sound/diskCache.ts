/**
 * Persistent cache of converted sound media (unit 95). Without it every app start converts the same WEMs
 * again (Wwise Vorbis → Ogg, PCM / PLUG → WAV in the sound worker, after the media index is loaded); with
 * it a converted file is one read away.
 *
 * Layout: `<root>/<build>-d<DECODER_VERSION>/<kind>-<id>[.t].<ogg|wav|json>` with root
 * `<assetCache>/sound/decoded` (so the Sound cache size and "clear sound cache" include it).
 *   build            install fingerprint (forge names, sizes, mtimes): a game patch starts a new folder
 *   DECODER_VERSION  bump whenever unit 15's codecs or ./fallback change their output
 *   .t               the source was cut short (`X-R6-Truncated` survives the cache)
 * Folders of another build / decoder version are removed when the cache opens a scope. The size cap is
 * enforced with LRU eviction (access order within a session; across sessions the file mtime, refreshed
 * on a hit at most once a minute per entry). Writes are atomic (temp file + rename); unreadable, empty or foreign
 * files are misses, never errors.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { SOUND_DISK_BYTES } from './budget';

/** Bump when the converted bytes for the same source change (codecs, fallbacks, container). */
export const DECODER_VERSION = 1;

export type DiskKind = 'media' | 'plug';

/** Where entries live: the cache root and the build they were converted from. */
export interface DiskScope {
  root: string;
  build: string;
}

export interface DiskSound {
  mime: string;
  bytes: Uint8Array;
  truncated?: boolean;
}

export interface DiskCacheStats {
  entries: number;
  bytes: number;
  maxBytes: number;
  hits: number;
  misses: number;
  writes: number;
  evicted: number;
  errors: number;
}

const MIME_EXT: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'application/json': 'json',
};
const EXT_MIME: Record<string, string> = { ogg: 'audio/ogg', wav: 'audio/wav', json: 'application/json' };
const FILE_RE = /^(media|plug)-(\d{1,10})(\.t)?\.(ogg|wav|json)$/;
/** A hit refreshes the file's mtime (cross-session recency) at most this often per entry. */
const TOUCH_MS = 60_000;

/** Folder of one build + decoder version (the build string is reduced to file-name-safe characters). */
export function scopeDir(scope: DiskScope): string {
  const safe = scope.build.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'build';
  return path.join(scope.root, `${safe}-d${DECODER_VERSION}`);
}

/** File name of an entry; undefined for a MIME type the cache does not store. */
export function entryFile(kind: DiskKind, id: number, mime: string, truncated?: boolean): string | undefined {
  const ext = MIME_EXT[mime];
  if (!ext || !Number.isInteger(id) || id < 0) return undefined;
  return `${kind}-${id}${truncated ? '.t' : ''}.${ext}`;
}

/** Inverse of entryFile; undefined for anything else in the folder. */
export function parseEntryFile(name: string): { key: string; mime: string; truncated: boolean } | undefined {
  const m = FILE_RE.exec(name);
  if (!m) return undefined;
  return { key: `${m[1]}-${m[2]}`, mime: EXT_MIME[m[4]], truncated: !!m[3] };
}

/**
 * The sound worker keeps the forge / media index it opened for the whole session, so after a game patch
 * while the app runs its conversions belong to neither build. The first build seen per install + cache
 * dir is pinned; a different one turns the disk cache off until the next start.
 */
export class BuildPin {
  private pin: { key: string; build: string } | undefined;

  accepts(key: string, build: string): boolean {
    if (this.pin?.key !== key) this.pin = { key, build };
    return this.pin.build === build;
  }
}

interface Entry {
  file: string;
  size: number;
  /** Date.now() when the file's mtime was last set (written / touched); 0 = from an earlier session. */
  touchedAt: number;
}

export class SoundDiskCache {
  /** key `<kind>-<id>` → entry; Map order = recency (oldest first). */
  private entries = new Map<string, Entry>();
  private total = 0;
  private dir: string | undefined;
  private opening: Promise<void> | undefined;
  private seq = 0;
  private counters = { hits: 0, misses: 0, writes: 0, evicted: 0, errors: 0 };
  /** Writes, touches and removals not awaited by the caller (`idle`). */
  private background = new Set<Promise<unknown>>();

  constructor(
    readonly maxBytes = SOUND_DISK_BYTES,
    private readonly log?: (msg: string) => void,
  ) {}

  async get(scope: DiskScope, kind: DiskKind, id: number): Promise<DiskSound | null> {
    const dir = scopeDir(scope);
    await this.open(scope);
    const key = `${kind}-${id}`;
    const e = this.dir === dir ? this.entries.get(key) : undefined;
    if (!e) {
      this.counters.misses++;
      return null;
    }
    let buf: Buffer;
    try {
      buf = await fsp.readFile(e.file);
    } catch {
      buf = Buffer.alloc(0);
    }
    const parsed = parseEntryFile(path.basename(e.file));
    if (!buf.length || !parsed || this.dir !== dir) {
      this.drop(key, e);
      this.counters.misses++;
      return null;
    }
    if (this.entries.get(key) === e) {
      this.entries.delete(key);
      this.entries.set(key, e);
      this.total += buf.length - e.size;
      e.size = buf.length;
    }
    const now = Date.now();
    if (now - e.touchedAt >= TOUCH_MS) {
      e.touchedAt = now;
      const d = new Date(now);
      this.later(fsp.utimes(e.file, d, d));
    }
    this.counters.hits++;
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    return parsed.truncated ? { mime: parsed.mime, bytes, truncated: true } : { mime: parsed.mime, bytes };
  }

  /** Store a conversion (callers may not await it: `idle` does). */
  set(scope: DiskScope, kind: DiskKind, id: number, v: DiskSound): Promise<void> {
    return this.later(this.write(scope, kind, id, v));
  }

  /** Resolves once no write, touch or removal is in flight. */
  async idle(): Promise<void> {
    while (this.background.size) await Promise.all([...this.background]);
  }

  private later<T>(p: Promise<T>): Promise<T | undefined> {
    const q = p.catch(() => undefined);
    this.background.add(q);
    void q.then(() => this.background.delete(q));
    return q;
  }

  private remove(file: string) {
    this.later(fsp.rm(file, { force: true }));
  }

  private async write(scope: DiskScope, kind: DiskKind, id: number, v: DiskSound): Promise<void> {
    const name = entryFile(kind, id, v.mime, v.truncated);
    if (!name || !v.bytes.length || v.bytes.length > this.maxBytes / 4) return;
    const dir = scopeDir(scope);
    await this.open(scope);
    if (this.dir !== dir) return;
    const file = path.join(dir, name);
    const tmp = `${file}.${process.pid}.${++this.seq}.tmp`;
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(tmp, v.bytes);
      await fsp.rename(tmp, file);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      if (this.counters.errors++ === 0)
        this.log?.(`sound disk cache: write failed (${err instanceof Error ? err.message : String(err)})`);
      return;
    }
    if (this.dir !== dir) return;
    const key = `${kind}-${id}`;
    const old = this.entries.get(key);
    if (old) {
      this.entries.delete(key);
      this.total -= old.size;
      if (old.file !== file) this.remove(old.file);
    }
    this.entries.set(key, { file, size: v.bytes.length, touchedAt: Date.now() });
    this.total += v.bytes.length;
    this.counters.writes++;
    this.evict();
  }

  stats(): DiskCacheStats {
    return { entries: this.entries.size, bytes: this.total, maxBytes: this.maxBytes, ...this.counters };
  }

  /** Index the scope's folder once (oldest first); other build / decoder folders under the root go. */
  private open(scope: DiskScope): Promise<void> {
    const dir = scopeDir(scope);
    if (this.dir === dir && this.opening) return this.opening;
    this.dir = dir;
    this.entries = new Map();
    this.total = 0;
    this.opening = this.scan(scope.root, dir);
    return this.opening;
  }

  private async scan(root: string, dir: string): Promise<void> {
    try {
      for (const d of await fsp.readdir(root, { withFileTypes: true })) {
        const p = path.join(root, d.name);
        if (d.isDirectory() && p !== dir) {
          await fsp.rm(p, { recursive: true, force: true }).catch(() => undefined);
          this.log?.(`sound disk cache: removed ${d.name} (another build or decoder version)`);
        }
      }
    } catch {
      return; // no root yet: nothing cached
    }
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    const found: { key: string; file: string; size: number; mtime: number }[] = [];
    await Promise.all(
      names.map(async (n) => {
        const file = path.join(dir, n);
        const parsed = parseEntryFile(n);
        if (!parsed) {
          // an interrupted write
          if (n.endsWith('.tmp')) await fsp.rm(file, { force: true }).catch(() => undefined);
          return;
        }
        try {
          const st = await fsp.stat(file);
          if (st.isFile() && st.size > 0)
            found.push({ key: parsed.key, file, size: st.size, mtime: st.mtimeMs });
        } catch {
          /* vanished */
        }
      }),
    );
    if (this.dir !== dir) return;
    found.sort((a, b) => a.mtime - b.mtime);
    for (const f of found) {
      const old = this.entries.get(f.key);
      if (old) {
        // the same media under another name (truncation flag changed): keep the newest
        this.entries.delete(f.key);
        this.total -= old.size;
        this.remove(old.file);
      }
      this.entries.set(f.key, { file: f.file, size: f.size, touchedAt: 0 });
      this.total += f.size;
    }
    this.evict();
  }

  private drop(key: string, e: Entry) {
    if (this.entries.get(key) !== e) return;
    this.entries.delete(key);
    this.total -= e.size;
    this.remove(e.file);
  }

  /** Over the cap: remove least recently used entries down to 90 % of it. */
  private evict() {
    if (this.total <= this.maxBytes) return;
    const low = this.maxBytes * 0.9;
    for (const [key, e] of this.entries) {
      if (this.total <= low) break;
      this.entries.delete(key);
      this.total -= e.size;
      this.counters.evicted++;
      this.remove(e.file);
    }
  }
}
