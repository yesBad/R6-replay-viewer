/**
 * Running DepotDownloader (unit 72): parsed lines, QR prompts, cancellation and the "login ok, then silent" stall.
 *
 * stdin is `'ignore'` (the null device) for every run except a QR login. DepotDownloader never needs input here:
 * a remembered login uses its stored token, and a password or Steam Guard prompt reads EOF and fails, which is
 * the clear outcome we want (the app never sends a password). During a `-qr` run stdin is a pipe that is closed
 * the moment the login succeeds: in the coordinator's real run the process stalled after a QR login while stdin
 * stayed attached, and ran normally with stdin on the null device.
 *
 * Even so, a run can go quiet after `Success! … -username <name> …`. After a QR login, until the first
 * depot / manifest / progress line, if the process prints nothing for `silentAfterLoginMs` (default 60 s) it is
 * killed and the result carries `stalledAfterLogin` and the `username`, so the caller retries with
 * `-username <name> -remember-password`. Once real work has started the watchdog is off: a multi-GB forge prints
 * nothing until it is complete.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { DepotLine, DepotRunOptions, DepotRunResult } from '../contracts';
import { parseDepotLine, QR_START } from './parse';
import { LineSplitter, QrAssembler } from './stream';

export interface RunDepotOptions extends DepotRunOptions {
  /** Kill the process when it prints nothing for this long after a successful login (default 60 000 ms). */
  silentAfterLoginMs?: number;
}

export interface RunDepotResult extends DepotRunResult {
  /** The run was killed because it went silent after the login; retry with `-username <result.username>`. */
  stalledAfterLogin?: boolean;
}

export const DEFAULT_SILENT_AFTER_LOGIN_MS = 60_000;
/** DepotDownloader rotates the QR code about every 30 s. */
const QR_LIFETIME_MS = 30_000;

type DepotError = Extract<DepotLine, { kind: 'error' }>;

/** Kill a process and its children (`taskkill /T /F` on Windows). */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const k = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    // taskkill missing or refused (non-zero exit): at least kill the direct child.
    k.on('error', () => child.kill());
    k.on('close', (code) => {
      if (code !== 0 && child.exitCode === null) child.kill();
    });
  } else {
    child.kill('SIGKILL');
  }
}

export function runDepotImpl(
  tool: string,
  args: string[],
  opts: RunDepotOptions = {},
): Promise<RunDepotResult> {
  const { signal } = opts;
  if (signal?.aborted) return Promise.resolve({ exitCode: null, cancelled: true });

  const qrLogin = args.includes('-qr');
  const silentMs = opts.silentAfterLoginMs ?? DEFAULT_SILENT_AFTER_LOGIN_MS;
  const promptId = `qr-${randomBytes(6).toString('hex')}`;

  return new Promise<RunDepotResult>((resolve) => {
    let error: DepotError | undefined;
    let username: string | undefined;
    let cancelled = false;
    let stalled = false;
    let settled = false;
    let lastOutput = Date.now();
    let watchdog: NodeJS.Timeout | undefined;

    const child = spawn(tool, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdio: [qrLogin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // Writing to a closed pipe after the process exited must not crash main.
    child.stdin?.on('error', () => {});

    const onAbort = (): void => {
      cancelled = true;
      killTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let workStarted = false;
    const disarmWatchdog = (): void => {
      workStarted = true;
      if (watchdog) clearInterval(watchdog);
      watchdog = undefined;
    };
    const armWatchdog = (): void => {
      if (watchdog || workStarted || silentMs <= 0) return;
      watchdog = setInterval(
        () => {
          if (Date.now() - lastOutput < silentMs) return;
          stalled = true;
          disarmWatchdog();
          killTree(child);
        },
        Math.max(10, Math.min(1000, Math.floor(silentMs / 4))),
      );
    };

    const handle = (qr: { asm: QrAssembler; active: boolean }, raw: string): void => {
      lastOutput = Date.now();
      if (qr.active) {
        // `The QR code has changed:` is followed by the start line again: one qrStart (changed) per rotation.
        if (!qr.asm.started && raw.trim() === QR_START) return;
        const grid = qr.asm.push(raw);
        if (grid === undefined) return; // a row of the block (or its top quiet zone)
        qr.active = false;
        if (grid) {
          opts.onQr?.({ promptId, modules: grid, expiresAt: Date.now() + QR_LIFETIME_MS });
          return;
        }
        qr.asm.reset();
      }
      if (raw.trim().length === 0) return; // blank lines and the bottom quiet zone carry nothing
      const line = parseDepotLine(raw);
      switch (line.kind) {
        case 'qrStart':
          qr.active = true;
          qr.asm.reset();
          break;
        case 'loginOk':
          if (line.username) username = line.username;
          // Failures printed while waiting for the scan (DepotDownloader reconnects and keeps the QR session) are
          // superseded by the successful login.
          if (error && (error.code === 'login' || error.code === 'network')) error = undefined;
          child.stdin?.end();
          armWatchdog();
          break;
        case 'error':
          error ??= line;
          break;
        case 'depot':
        case 'manifest':
        case 'progress':
          // Real work started: from here a long silence is a big file downloading, not the post-login stall.
          disarmWatchdog();
          break;
      }
      opts.onLine?.(line, raw);
    };

    const streams = [child.stdout, child.stderr].map((s) => {
      const qr = { asm: new QrAssembler(), active: false };
      const splitter = new LineSplitter((l) => handle(qr, l));
      s?.on('data', (d: Buffer) => splitter.push(d));
      return splitter;
    });

    const finish = (exitCode: number | null, spawnError?: Error): void => {
      if (settled) return;
      settled = true;
      for (const s of streams) s.end();
      if (watchdog) clearInterval(watchdog);
      signal?.removeEventListener('abort', onAbort);
      if (spawnError && !error) {
        error = {
          kind: 'error',
          code: 'other',
          message: `could not start DepotDownloader: ${spawnError.message}`,
        };
      }
      const result: RunDepotResult = { exitCode, cancelled };
      if (error) result.error = error;
      if (username) result.username = username;
      if (stalled) result.stalledAfterLogin = true;
      resolve(result);
    };

    child.on('error', (e) => finish(null, e));
    child.on('close', (code) => finish(code));
  });
}
