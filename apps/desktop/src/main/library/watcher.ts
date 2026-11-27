/**
 * Replay folder watcher (chokidar): reports debounced changes of `.rec` files in `<dir>/Match-…`
 * folders (depth 1).
 * Ignores the game's `DissectTmp` recording scratch dir, temp/partial files and non-.rec files; waits
 * for writes to settle (`awaitWriteFinish`) so a round being written is reported once, complete.
 */
import type { Stats } from 'node:fs';
import { type FSWatcher, watch } from 'chokidar';
import { normPath } from './folders';

const SEGMENT_IGNORED = /(^|[\\/])dissecttmp([\\/]|$)/i;
const TEMP_FILE = /\.(partial|tmp|tmprec)$/i;

export function watchIgnored(p: string, stats?: Stats): boolean {
  if (SEGMENT_IGNORED.test(p) || TEMP_FILE.test(p)) return true;
  return !!stats?.isFile() && !p.toLowerCase().endsWith('.rec');
}

export interface LibraryWatcherOptions {
  debounceMs?: number;
  /** awaitWriteFinish stability threshold. */
  stableMs?: number;
  log?(msg: string): void;
}

export class LibraryWatcher {
  private watcher: FSWatcher | undefined;
  private dirsKey = '';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private changed = new Set<string>();
  private readyP: Promise<void> = Promise.resolve();
  /** setDirs/close are serialised so concurrent callers never leak a chokidar instance. */
  private ops: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly onChange: (paths: string[]) => void,
    private readonly o: LibraryWatcherOptions = {},
  ) {}

  get watching(): string[] {
    return this.dirsKey ? this.dirsKey.split('\n') : [];
  }

  /** Watch exactly `dirs` (no-op when unchanged; [] stops watching; ignored after close()). */
  setDirs(dirs: string[]): Promise<void> {
    const run = this.ops.then(() => this.apply(dirs));
    this.ops = run.catch((e) => this.o.log?.(`watch setup failed: ${String(e)}`));
    return this.ops;
  }

  private async apply(dirs: string[]): Promise<void> {
    if (this.closed) return;
    const uniq = [...new Map(dirs.map((d) => [normPath(d), d])).values()].sort();
    const key = uniq.join('\n');
    if (key === this.dirsKey) return;
    await this.stop();
    this.dirsKey = key;
    if (!uniq.length) return;
    const w = watch(uniq, {
      ignoreInitial: true,
      depth: 1,
      ignored: watchIgnored,
      ignorePermissionErrors: true,
      awaitWriteFinish: { stabilityThreshold: this.o.stableMs ?? 1500, pollInterval: 200 },
    });
    this.readyP = new Promise((resolve) => w.once('ready', () => resolve()));
    w.on('all', (_event, p) => this.bump(String(p)));
    w.on('error', (e) => this.o.log?.(`watch error: ${String(e)}`));
    this.watcher = w;
  }

  /** Resolves once the initial directory crawl finished (tests). */
  ready(): Promise<void> {
    return this.readyP;
  }

  private bump(p: string): void {
    if (this.closed) return;
    this.changed.add(p);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const paths = [...this.changed];
      this.changed.clear();
      this.onChange(paths);
    }, this.o.debounceMs ?? 1500);
    this.timer.unref?.();
  }

  private async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.changed.clear();
    const w = this.watcher;
    this.watcher = undefined;
    this.dirsKey = '';
    this.readyP = Promise.resolve();
    if (w) await w.close().catch(() => undefined);
  }

  /** Stop watching for good (later setDirs calls are ignored). */
  close(): Promise<void> {
    this.closed = true;
    this.ops = this.ops.then(() => this.stop());
    return this.ops;
  }
}
