/**
 * On-disk library cache `<userData>/cache/library-summaries.json`:
 *   entries[normPath(folder)] = { sig, summary, stats: { [recName]: { sig, stats } } }
 * A summary is valid while the folder's `.rec` set (name + size + mtime) is unchanged; per-round stats
 * (from parsed rounds) are valid while that file's size + mtime are unchanged. The whole file is
 * dropped when the cache version or the app build id changes (parser / game-data updates).
 */
import fs from 'node:fs';
import type { MatchSummary, RoundStats } from '@r6/shared';
import { CoalescingWriter } from '../settings/atomicWrite';
import { normPath } from './folders';

/** 2: summaries carry `season`, `code` and `format` (phase 5, unit 76). */
export const SUMMARY_CACHE_VERSION = 2;

interface Entry {
  sig: string;
  summary: MatchSummary;
  stats?: Record<string, { sig: string; stats: RoundStats }>;
}

interface CacheFile {
  version: number;
  buildId: string;
  entries: Record<string, Entry>;
}

export class SummaryCache {
  private entries: Record<string, Entry> = {};
  private readonly writer: CoalescingWriter | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;

  constructor(
    readonly file: string | undefined,
    private readonly buildId: string,
    private readonly log: (msg: string) => void = () => undefined,
  ) {
    if (file)
      this.writer = new CoalescingWriter(
        file,
        () =>
          JSON.stringify({
            version: SUMMARY_CACHE_VERSION,
            buildId,
            entries: this.entries,
          } satisfies CacheFile),
        (e) => this.log(`summary cache write failed: ${String(e)}`),
      );
    this.load();
  }

  private load(): void {
    if (!this.file) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<CacheFile>;
      if (j.version === SUMMARY_CACHE_VERSION && j.buildId === this.buildId && j.entries)
        this.entries = j.entries;
    } catch {
      /* missing or corrupt → start empty */
    }
  }

  get size(): number {
    return Object.keys(this.entries).length;
  }

  getSummary(folder: string, sig: string): MatchSummary | undefined {
    const e = this.entries[normPath(folder)];
    return e && e.sig === sig ? e.summary : undefined;
  }

  setSummary(folder: string, sig: string, summary: MatchSummary): void {
    const k = normPath(folder);
    this.entries[k] = { sig, summary, stats: this.entries[k]?.stats };
    this.touch();
  }

  getRoundStats(folder: string, recName: string, sig: string): RoundStats | undefined {
    const s = this.entries[normPath(folder)]?.stats?.[recName.toLowerCase()];
    return s && s.sig === sig ? s.stats : undefined;
  }

  setRoundStats(folder: string, recName: string, sig: string, stats: RoundStats): void {
    const e = this.entries[normPath(folder)];
    if (!e) return; // only cached for folders the library knows
    e.stats ??= {};
    e.stats[recName.toLowerCase()] = { sig, stats };
    this.touch();
  }

  /** Drop entries for folders not in `keep` (normalised paths). */
  prune(keep: Set<string>): void {
    for (const k of Object.keys(this.entries))
      if (!keep.has(k)) {
        delete this.entries[k];
        this.dirty = true;
      }
  }

  private touch(): void {
    this.dirty = true;
  }

  /** Write soon (debounced) if anything changed. */
  scheduleSave(delayMs = 500): void {
    if (!this.writer || !this.dirty || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.save();
    }, delayMs);
    this.timer.unref?.();
  }

  save(): Promise<void> {
    if (!this.writer || !this.dirty) return Promise.resolve();
    this.dirty = false;
    return this.writer.schedule();
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.save();
    await this.writer?.flush();
  }
}
