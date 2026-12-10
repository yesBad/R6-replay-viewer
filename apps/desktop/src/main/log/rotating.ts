/**
 * Unit 124: size-capped, rotating log files. `<dir>/<base>.log` grows to `maxBytes`, then becomes
 * `<base>.1.log` (… up to `files - 1` backups; the oldest is deleted). Writes are buffered and flushed on a short
 * timer (and synchronously on `flush()`, e.g. at quit), so a burst of lines costs one append.
 */
import fs from 'node:fs';
import path from 'node:path';

export const LOG_BASE = 'r6-replay-viewer';
export const LOG_MAX_BYTES = 2 * 1024 * 1024;
export const LOG_FILES = 2;

export interface RotatingLogOptions {
  dir: string;
  base?: string;
  maxBytes?: number;
  /** Files kept, the current one included (2 = current + one backup). */
  files?: number;
  /** Flush delay (ms); 0 = write through. */
  flushMs?: number;
}

export class RotatingLog {
  readonly dir: string;
  readonly base: string;
  readonly maxBytes: number;
  readonly files: number;
  private buffer: string[] = [];
  private bufferBytes = 0;
  private size = -1;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The last write error (the log never throws into its callers). */
  error?: string;

  constructor(private readonly o: RotatingLogOptions) {
    this.dir = o.dir;
    this.base = o.base ?? LOG_BASE;
    this.maxBytes = Math.max(1024, o.maxBytes ?? LOG_MAX_BYTES);
    this.files = Math.max(1, o.files ?? LOG_FILES);
  }

  /** `<base>.log`, `<base>.1.log`, … newest first. */
  paths(): string[] {
    const out = [path.join(this.dir, `${this.base}.log`)];
    for (let i = 1; i < this.files; i++) out.push(path.join(this.dir, `${this.base}.${i}.log`));
    return out;
  }

  get current(): string {
    return path.join(this.dir, `${this.base}.log`);
  }

  /** Queue one line (a newline is added). */
  write(line: string): void {
    const text = line.endsWith('\n') ? line : `${line}\n`;
    this.buffer.push(text);
    this.bufferBytes += Buffer.byteLength(text);
    if (!this.o.flushMs || this.bufferBytes >= 64 * 1024) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.o.flushMs);
      this.timer.unref?.();
    }
  }

  /** Write the buffered lines now (rotating first when they would overflow the current file). */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.buffer.length) return;
    const lines = this.buffer;
    this.buffer = [];
    this.bufferBytes = 0;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      if (this.size < 0) this.size = fileSize(this.current);
      let chunk = '';
      let chunkBytes = 0;
      for (const l of lines) {
        const n = Buffer.byteLength(l);
        if (this.size + chunkBytes + n > this.maxBytes && this.size + chunkBytes > 0) {
          if (chunk) fs.appendFileSync(this.current, chunk);
          this.rotate();
          chunk = '';
          chunkBytes = 0;
        }
        chunk += l;
        chunkBytes += n;
      }
      if (chunk) {
        fs.appendFileSync(this.current, chunk);
        this.size += chunkBytes;
      }
      this.error = undefined;
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.size = -1;
    }
  }

  private rotate(): void {
    const p = this.paths();
    try {
      fs.rmSync(p[p.length - 1] as string, { force: true });
    } catch {
      /* in use: renamed over below when possible */
    }
    for (let i = p.length - 2; i >= 0; i--) {
      const from = p[i] as string;
      const to = p[i + 1] as string;
      if (fs.existsSync(from))
        try {
          fs.renameSync(from, to);
        } catch {
          /* keep writing to the current file */
        }
    }
    if (p.length === 1) fs.rmSync(p[0] as string, { force: true });
    this.size = fileSize(this.current);
  }

  /** The last `bytes` of the logs, oldest first, flushed first (for the debug report). */
  tail(bytes: number): string {
    this.flush();
    const parts: string[] = [];
    let left = bytes;
    for (const file of this.paths()) {
      if (left <= 0) break;
      const size = fileSize(file);
      if (!size) continue;
      const n = Math.min(size, left);
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(n);
          fs.readSync(fd, buf, 0, n, size - n);
          let text = buf.toString('utf8');
          // start on a whole line when the read began mid-file
          if (n < size) text = text.slice(text.indexOf('\n') + 1);
          parts.unshift(text);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        /* unreadable: skipped */
      }
      left -= n;
    }
    return parts.join('');
  }

  /** The log files and their sizes. */
  list(): { name: string; bytes: number }[] {
    this.flush();
    return this.paths()
      .filter((p) => fs.existsSync(p))
      .map((p) => ({ name: path.basename(p), bytes: fileSize(p) }));
  }
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}
