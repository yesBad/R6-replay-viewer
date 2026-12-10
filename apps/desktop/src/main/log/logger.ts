/**
 * Unit 124: the app's log. Main-process lines (`ctx.log`, console warnings and errors, worker stderr) and the
 * renderer's warnings and errors (`console-message`) go through one rate limiter and the redactor into rotating
 * files (./rotating.ts). The last warnings and errors are kept in memory for the diagnostics report.
 *
 * Rate limit: per message shape (digits and hex collapsed, first 120 characters), `burst` lines per `windowMs`;
 * the rest are counted and summarised once the shape shows up again after its window ("… 512 similar lines
 * suppressed"). A global cap bounds every other flood. A per-frame warning therefore costs a Map lookup.
 */
import { formatWithOptions } from 'node:util';
import type { Redactor } from './redact';
import type { RotatingLog } from './rotating';

export type LogLevel = 'info' | 'warn' | 'error';

export interface LoggerOptions {
  file?: RotatingLog;
  redact: Redactor;
  now?: () => number;
  /** Lines per message shape per window. */
  burst?: number;
  windowMs?: number;
  /** Lines per window over all shapes. */
  globalMax?: number;
  /** Warnings and errors kept for the report. */
  recent?: number;
}

/** A message's shape for rate limiting: numbers and hex runs collapse, so `frame 12` and `frame 13` are one. */
export function messageShape(scope: string, msg: string): string {
  return `${scope}|${msg
    .slice(0, 160)
    .replace(/0x[0-9a-f]+/gi, '#')
    .replace(/\d+(\.\d+)?/g, '#')
    .slice(0, 120)}`;
}

interface Shape {
  windowStart: number;
  lines: number;
  suppressed: number;
}

export class AppLogger {
  private shapes = new Map<string, Shape>();
  private windowStart = 0;
  private windowLines = 0;
  private globalSuppressed = 0;
  private recentLines: string[] = [];
  /** Lines suppressed by the limits since start (tests, report). */
  suppressed = 0;

  constructor(private readonly o: LoggerOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Format arguments like console.log, then `log`. */
  logArgs(level: LogLevel, scope: string, args: unknown[]): void {
    const msg = args.length
      ? typeof args[0] === 'string' && args.length === 1
        ? args[0]
        : formatWithOptions({ depth: 3, breakLength: Number.POSITIVE_INFINITY }, ...args)
      : '';
    this.log(level, scope, msg);
  }

  log(level: LogLevel, scope: string, message: string): void {
    const now = this.now();
    const windowMs = this.o.windowMs ?? 60_000;
    // global window
    if (now - this.windowStart >= windowMs) {
      if (this.globalSuppressed)
        this.emit(
          now,
          'warn',
          'log',
          `${this.globalSuppressed} lines suppressed (more than the per-minute cap)`,
        );
      this.windowStart = now;
      this.windowLines = 0;
      this.globalSuppressed = 0;
    }
    const key = messageShape(scope, message);
    let s = this.shapes.get(key);
    if (!s || now - s.windowStart >= windowMs) {
      const before = s?.suppressed ?? 0;
      s = { windowStart: now, lines: 0, suppressed: 0 };
      this.shapes.set(key, s);
      if (before) this.emit(now, 'info', scope, `… ${before} similar lines suppressed`);
      if (this.shapes.size > 2000) this.pruneShapes(now, windowMs);
    }
    if (s.lines >= (this.o.burst ?? 5)) {
      s.suppressed++;
      this.suppressed++;
      return;
    }
    if (this.windowLines >= (this.o.globalMax ?? 400)) {
      this.globalSuppressed++;
      this.suppressed++;
      return;
    }
    s.lines++;
    this.windowLines++;
    this.emit(now, level, scope, message);
  }

  private pruneShapes(now: number, windowMs: number): void {
    for (const [k, v] of this.shapes)
      if (now - v.windowStart >= windowMs && !v.suppressed) this.shapes.delete(k);
  }

  private emit(now: number, level: LogLevel, scope: string, message: string): void {
    let text: string;
    try {
      text = this.o.redact(message);
    } catch {
      text = '[unredactable line dropped]';
    }
    // keep a line a line: a stack trace keeps its first frames
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const body = lines.length > 8 ? [...lines.slice(0, 8), `  … ${lines.length - 8} more lines`] : lines;
    const line = `${new Date(now).toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${body.join('\n    ')}`;
    if (level !== 'info') {
      this.recentLines.push(line);
      const max = this.o.recent ?? 50;
      if (this.recentLines.length > max) this.recentLines.splice(0, this.recentLines.length - max);
    }
    this.o.file?.write(line);
  }

  /** The last `n` warnings and errors (redacted when written; redact again for names learned since). */
  recent(n = 20): string[] {
    return this.recentLines.slice(-n).map((l) => this.o.redact(l));
  }

  flush(): void {
    this.o.file?.flush();
  }
}
