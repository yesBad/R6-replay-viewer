/**
 * Test-only stand-ins (unit 75) for the units this service codes against while they are stubs in this branch:
 *   - `parseListingText`  a minimal DepotDownloader manifest listing parser (unit 74 owns the real one)
 *   - `spawnDepot`        a minimal DepotDownloader process runner (unit 72 owns the real one)
 * Production code never imports this file.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DepotFile, DepotListing } from '@r6/forge';
import type { DepotLine, DepotRunOptions, DepotRunResult } from '../contracts';

/** Minimal `manifest_<depot>_<manifest>.txt` parser (header + `Size Chunks SHA Flags Name` rows). */
export function parseListingText(text: string): DepotListing {
  const depot = /Content Manifest for Depot (\d+)/.exec(text)?.[1] ?? '';
  const head = /Manifest ID \/ date\s*:\s*(\d+)\s*\/\s*([^\r\n]+?)\s*$/m.exec(text);
  const files: DepotFile[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+([0-9a-f]{40})\s+([0-9a-f]+)\s+(.+?)\s*$/i.exec(line);
    if (m)
      files.push({ size: Number(m[1]), chunks: Number(m[2]), sha: m[3], flags: Number(m[4]), path: m[5] });
  }
  const num = (re: RegExp) => {
    const v = re.exec(text)?.[1];
    return v === undefined ? undefined : Number(v);
  };
  return {
    depotId: depot,
    manifestId: head?.[1] ?? '',
    date: head?.[2],
    totalFiles: num(/Total number of files\s*:\s*(\d+)/),
    totalBytes: num(/Total bytes on disk\s*:\s*(\d+)/),
    files,
  };
}

/** Writes a listing in DepotDownloader's format (for fakes). */
export function listingText(depot: string, manifest: string, files: DepotFile[]): string {
  const rows = files.map(
    (f) =>
      `${String(f.size).padStart(14)} ${String(f.chunks).padStart(6)} ${f.sha} ${String(f.flags).padStart(5)} ${f.path}`,
  );
  return [
    `Content Manifest for Depot ${depot} `,
    '',
    `Manifest ID / date     : ${manifest} / 11/25/2026 22:52:33 `,
    `Total number of files  : ${files.length} `,
    `Total bytes on disk    : ${files.reduce((s, f) => s + f.size, 0)} `,
    '',
    '',
    '          Size Chunks File SHA                                 Flags Name',
    ...rows,
    '',
  ].join('\n');
}

export function sha1(buf: Buffer | string): string {
  return createHash('sha1').update(buf).digest('hex');
}

/** Minimal DepotDownloader output line parser (the lines the service reacts to). */
export function parseLine(raw: string): DepotLine {
  const line = raw.replace(/\s+$/, '');
  let m = /^\s*(\d+(?:[.,]\d+)?)%\s+(.+)$/.exec(line);
  if (m) return { kind: 'progress', percent: Number(m[1].replace(',', '.')), file: m[2] };
  m = /^Success! Next time you can login with -username (\S+)/.exec(line);
  if (m) return { kind: 'loginOk', username: m[1] };
  m = /^Manifest (\d+) \(([^)]*)\)/.exec(line);
  if (m) return { kind: 'manifest', manifestId: m[1], date: m[2] };
  if (/is not available from this account/i.test(line))
    return { kind: 'error', code: 'notAvailable', message: line };
  if (/access denied/i.test(line)) return { kind: 'error', code: 'accessDenied', message: line };
  if (/^(Encountered error|Error)/i.test(line) || /failed to/i.test(line))
    return { kind: 'error', code: /logon|login|password/i.test(line) ? 'login' : 'other', message: line };
  return { kind: 'text', text: line };
}

/**
 * Minimal runner: stdin closed (DepotDownloader can stall after a login with stdin attached), stdout + stderr
 * split into lines, the process tree killed on abort.
 */
export function spawnDepot(
  tool: string,
  args: string[],
  opts: DepotRunOptions = {},
): Promise<DepotRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, {
      cwd: opts.cwd ?? path.dirname(tool),
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let error: Extract<DepotLine, { kind: 'error' }> | undefined;
    let username: string | undefined;
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      if (process.platform === 'win32' && child.pid)
        spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGKILL');
    };
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const feed = (stream: NodeJS.ReadableStream) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const raw of lines) {
          const line = parseLine(raw);
          if (line.kind === 'error') error ??= line;
          if (line.kind === 'loginOk') username = line.username;
          opts.onLine?.(line, raw);
        }
      });
    };
    if (child.stdout) feed(child.stdout);
    if (child.stderr) feed(child.stderr);
    child.on('error', reject);
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, cancelled, error, username });
    });
  });
}

/** Files of a scratch folder, relative, for assertions. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}
