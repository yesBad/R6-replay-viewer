/**
 * Unit 124: persistent logs. `createLogService` runs first in the main process (before any domain logs), so
 * `ctx.log`, console warnings and errors of main and its workers (their stderr is piped through main's), and the
 * renderer's warnings and errors (`console-message`) land in `<userData>/logs/r6-replay-viewer.log` (2 × 2 MB,
 * rotating). Every line is redacted (./redact.ts) and rate-limited (./logger.ts).
 *
 * `registerLogs` (after settings) learns the remembered Steam login, so it never reaches a file.
 */
import os from 'node:os';
import type { WebContents } from 'electron';
import type { MainContext } from '../context';
import { AppLogger, type LogLevel } from './logger';
import { createRedactor, NameScrubber, type Redactor } from './redact';
import { RotatingLog } from './rotating';

export { AppLogger, type LogLevel, messageShape } from './logger';
export { createRedactor, NameScrubber, namesIn, type Redactor } from './redact';
export { LOG_BASE, LOG_FILES, LOG_MAX_BYTES, RotatingLog } from './rotating';

export interface LogService {
  dir: string;
  file: RotatingLog;
  logger: AppLogger;
  names: NameScrubber;
  /** Paths, the OS account name and every learned name. */
  redact: Redactor;
  /** Learn the names in a library / round payload before any of it can be logged. */
  learn(payload: unknown): void;
  /** Forward a window's renderer warnings and errors to the log. */
  attach(wc: WebContents): void;
}

declare module '../context' {
  interface MainServices {
    /** Unit 124: the app's log files, redaction and the names it scrubs. */
    logs: LogService;
    /** Unit 124: the diagnostics report (assets domain) for `app:saveDebugReport`. */
    diagnostics: { report(query: import('@r6/shared').AssetDiagnosticsQuery): Promise<string> };
  }
}

function osUserName(): string | undefined {
  try {
    return os.userInfo().username;
  } catch {
    return undefined;
  }
}

/** Renderer console levels → log levels (Electron 45 `console-message`). */
const RENDERER_LEVEL: Record<string, LogLevel | undefined> = { warning: 'warn', error: 'error' };

export function createLogService(dir: string, opts: { captureStderr?: boolean } = {}): LogService {
  const names = new NameScrubber();
  const redact = createRedactor({ home: os.homedir(), userName: osUserName(), names });
  const file = new RotatingLog({ dir, flushMs: 250 });
  const logger = new AppLogger({ file, redact });
  const attached = new WeakSet<WebContents>();
  const service: LogService = {
    dir,
    file,
    logger,
    names,
    redact,
    learn: (payload) => {
      try {
        names.learn(payload);
      } catch {
        /* never fails the caller */
      }
    },
    attach: (wc) => {
      if (attached.has(wc)) return;
      attached.add(wc);
      wc.on('console-message', (e) => {
        const level = RENDERER_LEVEL[(e as { level?: string }).level ?? ''];
        if (level) logger.log(level, 'renderer', String((e as { message?: unknown }).message ?? ''));
      });
      wc.on('render-process-gone', (_e, d) =>
        logger.log('error', 'renderer', `render process gone: ${d.reason} (exit ${d.exitCode})`),
      );
    },
  };
  if (opts.captureStderr !== false) captureStderr(logger);
  process.once('exit', () => file.flush());
  return service;
}

/**
 * Tee `process.stderr` into the log: console.warn / console.error of main, Node warnings, and the stderr of the
 * worker threads (piped through main's stream). The original write always runs.
 */
function captureStderr(logger: AppLogger): void {
  const stream = process.stderr as NodeJS.WriteStream & { __r6Log?: boolean };
  if (stream.__r6Log) return;
  stream.__r6Log = true;
  const write = stream.write.bind(stream) as (...a: unknown[]) => boolean;
  let busy = false;
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (!busy) {
      busy = true;
      try {
        const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
        const trimmed = text.replace(/\s+$/, '');
        if (trimmed) logger.log(/\berror\b/i.test(trimmed) ? 'error' : 'warn', 'stderr', trimmed);
      } catch {
        /* the log never breaks stderr */
      } finally {
        busy = false;
      }
    }
    return write(chunk, ...rest);
  }) as typeof stream.write;
}

/** After settings: learn the remembered Steam login (and follow changes), log window consoles. */
export function registerLogs(ctx: MainContext): void {
  const logs = ctx.use('logs');
  const steam = (u: string | undefined) => {
    if (u) logs.names.add([u], '<steam>');
  };
  steam(process.env.R6_DEPOT_USERNAME);
  try {
    steam(ctx.use('settings').get().depot?.username);
    ctx.use('settingsStore').onChange((s) => steam(s.depot?.username));
  } catch {
    /* settings unavailable (tests) */
  }
}
