/**
 * Getting DepotDownloader (unit 72): an override path, or the pinned official release under
 * `<userData>/tools/DepotDownloader/<version>/`.
 *
 * WHY THE PATH IS FIXED: DepotDownloader keeps the remembered Steam login (the token from the QR login) in .NET
 * IsolatedStorage (`%LOCALAPPDATA%\IsolatedStorage\…\Url.<hash>\AssemFiles\account.config`), and that store is
 * keyed by the exe's location. A copy of the exe at another path does not see the login, so the user would have
 * to scan a QR code again. The install therefore goes to one fixed, versioned path and is never moved: it is
 * unpacked in a temp dir next to it and renamed into place in one step. A new pinned version means a new path,
 * and so one new QR login.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ToolRelease {
  version: string;
  url: string;
  sha256: string;
  exe: string;
}

export interface EnsureToolOptions {
  userData: string;
  /** Explicit DepotDownloader.exe (settings). Must exist; it is used as is. An empty string counts as unset. */
  override?: string;
  /** Download progress 0…1 (about 100 reports, then a final 1). Callers joining a running install get it too. */
  onProgress?(fraction: number): void;
  /** Abort the release download after this long without data (default `DOWNLOAD_IDLE_TIMEOUT_MS`). */
  idleTimeoutMs?: number;
  /** Tests only: another release (a local server and a synthetic zip). */
  release?: ToolRelease;
  /** Tests only: ignore `R6_DEPOT_TOOL`. */
  ignoreEnv?: boolean;
}

/** Abort the release download when no bytes arrive for this long (a half-open connection never ends otherwise). */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

/** Written last into the install dir; an install without it (or with a different exe size) is redone. */
const MARKER = '.r6-install.json';

interface Marker {
  version: string;
  sha256: string;
  exeBytes: number;
}

/** Windows' own bsdtar, which reads zip files (Git Bash's GNU tar does not). */
export function systemTar(): string {
  if (process.platform !== 'win32') return 'tar';
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
}

/** The fixed install dir of a release: `<userData>/tools/DepotDownloader/<version>`. */
export function toolInstallDir(userData: string, release: ToolRelease): string {
  return path.join(userData, 'tools', 'DepotDownloader', release.version);
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** True when `dir` holds a complete install of `release` (marker written last, exe size unchanged). */
function installed(dir: string, release: ToolRelease): boolean {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')) as Marker;
    const exe = fs.statSync(path.join(dir, release.exe));
    return (
      marker.version === release.version &&
      marker.sha256 === release.sha256 &&
      exe.isFile() &&
      exe.size === marker.exeBytes &&
      exe.size > 0
    );
  } catch {
    return false;
  }
}

async function download(
  url: string,
  dest: string,
  idleMs: number,
  onProgress: (fraction: number) => void,
): Promise<string> {
  const ac = new AbortController();
  let idle: NodeJS.Timeout | undefined;
  const kick = (): void => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(
      () => ac.abort(new Error(`DepotDownloader download stalled (no data for ${idleMs / 1000} s)`)),
      idleMs,
    );
  };
  kick();
  try {
    const res = await fetch(url, { redirect: 'follow', signal: ac.signal });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`DepotDownloader download failed: HTTP ${res.status}`);
    }
    const total = Number(res.headers.get('content-length') ?? 0);
    const hash = createHash('sha256');
    const out = fs.createWriteStream(dest);
    let writeError: Error | undefined;
    out.on('error', (e) => {
      writeError = e;
      out.emit('drain');
    });
    let done = 0;
    let reported = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        kick();
        hash.update(value);
        done += value.byteLength;
        if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
        if (writeError) throw writeError;
        // At most ~100 reports (they become IPC events); the caller reports the final 1.
        const fraction = total > 0 ? Math.min(1, done / total) : 0;
        if (fraction - reported >= 0.01) {
          reported = fraction;
          onProgress(fraction);
        }
      }
    } finally {
      // Ends the HTTP body when the loop stopped early; a no-op after the last chunk.
      await reader.cancel().catch(() => {});
      await new Promise<void>((resolve) => {
        if (out.destroyed) resolve();
        else out.end(() => resolve());
      });
    }
    if (writeError) throw writeError;
    return hash.digest('hex');
  } catch (e) {
    throw ac.signal.aborted && ac.signal.reason instanceof Error ? ac.signal.reason : e;
  } finally {
    if (idle) clearTimeout(idle);
  }
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${path.basename(cmd)} exited with ${code}: ${err.trim().slice(0, 500)}`)),
    );
  });
}

async function install(
  userData: string,
  release: ToolRelease,
  idleMs: number,
  onProgress: (fraction: number) => void,
): Promise<string> {
  const finalDir = toolInstallDir(userData, release);
  const exe = path.join(finalDir, release.exe);
  if (installed(finalDir, release)) return exe;
  const parent = path.dirname(finalDir);
  fs.mkdirSync(parent, { recursive: true });
  const tag = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const zip = path.join(parent, `.download-${release.version}-${tag}.zip`);
  const tmp = path.join(parent, `.tmp-${release.version}-${tag}`);
  try {
    onProgress(0);
    const sha = await download(release.url, zip, idleMs, onProgress);
    if (sha !== release.sha256.toLowerCase()) {
      throw new Error(
        `DepotDownloader download has the wrong SHA-256 (${sha}, expected ${release.sha256}); not installed`,
      );
    }
    fs.mkdirSync(tmp, { recursive: true });
    await run(systemTar(), ['-xf', zip, '-C', tmp]);
    const tmpExe = path.join(tmp, release.exe);
    if (!isFile(tmpExe)) throw new Error(`DepotDownloader archive has no ${release.exe}`);
    const marker: Marker = {
      version: release.version,
      sha256: release.sha256,
      exeBytes: fs.statSync(tmpExe).size,
    };
    fs.writeFileSync(path.join(tmp, MARKER), JSON.stringify(marker));
    // Another app instance may have finished the same install meanwhile: keep its copy (it may be running).
    if (installed(finalDir, release)) return exe;
    try {
      // A partial or corrupt install (no marker, wrong exe size) is replaced.
      if (fs.existsSync(finalDir)) fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(tmp, finalDir);
    } catch (e) {
      if (installed(finalDir, release)) return exe; // lost the race to another instance
      throw new Error(`could not install DepotDownloader to ${finalDir}: ${(e as Error).message}`);
    }
    return exe;
  } finally {
    fs.rmSync(zip, { force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** One install at a time per target dir; callers that join a running install get its progress too. */
const inFlight = new Map<string, { job: Promise<string>; listeners: Set<(f: number) => void> }>();

export async function ensureToolImpl(opts: EnsureToolOptions, pinned: ToolRelease): Promise<string> {
  const override = opts.override || (opts.ignoreEnv ? undefined : process.env.R6_DEPOT_TOOL);
  if (override) {
    const p = path.resolve(override);
    if (!isFile(p)) {
      const from = opts.override ? 'the configured path' : 'R6_DEPOT_TOOL';
      throw new Error(`DepotDownloader not found at ${from}: ${p}`);
    }
    return p;
  }
  const release = opts.release ?? pinned;
  const key = toolInstallDir(opts.userData, release);
  const { onProgress } = opts;
  let entry = inFlight.get(key);
  if (entry) {
    if (onProgress) entry.listeners.add(onProgress);
  } else {
    // Registered before `install` starts: it reports 0 synchronously.
    const listeners = new Set<(f: number) => void>(onProgress ? [onProgress] : []);
    const fanOut = (f: number): void => {
      for (const l of listeners) l(f);
    };
    const idleMs = opts.idleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
    const job = install(opts.userData, release, idleMs, fanOut).finally(() => inFlight.delete(key));
    entry = { job, listeners };
    inFlight.set(key, entry);
  }
  try {
    const exe = await entry.job;
    onProgress?.(1);
    return exe;
  } finally {
    if (onProgress) entry.listeners.delete(onProgress);
  }
}
