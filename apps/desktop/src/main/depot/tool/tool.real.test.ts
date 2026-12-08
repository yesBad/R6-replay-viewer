/**
 * Real DepotDownloader runs (unit 72). Gated on `R6_DEPOT_TOOL` and `R6_DEPOT_USERNAME` (an already remembered
 * login; these tests never start a QR login). Outputs go to `%TEMP%/r6-e2e/72/`. Budget: one manifest listing and
 * one 40 KB file from depot 377237, plus the 33 MB release zip.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DepotLine } from '../contracts';
import { buildDepotArgs, DEPOT_TOOL_RELEASE, ensureTool, redactUsername, runDepot } from './index';

const TOOL = process.env.R6_DEPOT_TOOL;
const USER = process.env.R6_DEPOT_USERNAME;
const enabled = Boolean(TOOL && USER && fs.existsSync(TOOL));
const OUT = path.join(os.tmpdir(), 'r6-e2e', '72');
const SUPPORT_DEPOT = 377237;
const LOGIN_ID = 72;

/** Run the real tool and keep a redacted transcript of every line. */
async function run(name: string, args: string[]) {
  const lines: DepotLine[] = [];
  const log: string[] = [];
  const r = await runDepot(TOOL as string, args, {
    onLine: (l, raw) => {
      lines.push(l);
      log.push(`${l.kind.padEnd(10)} ${redactUsername(raw, USER)}`);
    },
  });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(
    path.join(OUT, `${name}.log`),
    `${redactUsername(args.join(' '), USER)}\n${log.join('\n')}\n=> ${redactUsername(JSON.stringify(r), USER)}\n`,
  );
  return { r, lines };
}

describe.runIf(enabled)('real DepotDownloader (remembered login)', () => {
  it('lists depot 377237 with -manifest-only', { timeout: 300_000 }, async () => {
    const dir = path.join(OUT, 'manifest-only');
    fs.rmSync(dir, { recursive: true, force: true });
    const args = buildDepotArgs({
      app: 359550,
      depot: SUPPORT_DEPOT,
      username: USER,
      rememberPassword: true,
      manifestOnly: true,
      dir,
      loginId: LOGIN_ID,
    });
    const { r, lines } = await run('real-manifest-only', args);
    expect(r.error).toBeUndefined();
    expect(r.exitCode).toBe(0);
    expect(lines).toContainEqual({ kind: 'depot', depotId: String(SUPPORT_DEPOT) });
    const manifest = lines.find((l) => l.kind === 'manifest');
    expect(manifest).toBeDefined();
    const id = manifest?.kind === 'manifest' ? manifest.manifestId : '';
    expect(fs.existsSync(path.join(dir, `manifest_${SUPPORT_DEPOT}_${id}.txt`))).toBe(true);
  });

  it('downloads streaminginstall.ini from depot 377237 via -filelist', { timeout: 300_000 }, async () => {
    const dir = path.join(OUT, 'filelist');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const filelist = path.join(OUT, 'filelist.txt');
    fs.writeFileSync(filelist, 'streaminginstall.ini\n');
    const args = buildDepotArgs({
      app: 359550,
      depot: SUPPORT_DEPOT,
      username: USER,
      rememberPassword: true,
      dir,
      filelist,
      loginId: LOGIN_ID,
    });
    const { r, lines } = await run('real-filelist', args);
    expect(r.error).toBeUndefined();
    expect(r.exitCode).toBe(0);
    const file = path.join(dir, 'streaminginstall.ini');
    const bytes = fs.readFileSync(file);
    // Size and SHA-1 as the live manifest listing written by the -manifest-only test.
    const listingDir = path.join(OUT, 'manifest-only');
    const listing = fs.readdirSync(listingDir).find((f) => f.startsWith(`manifest_${SUPPORT_DEPOT}_`));
    expect(listing).toBeDefined();
    const row = fs
      .readFileSync(path.join(listingDir, listing as string), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/))
      .find((cols) => cols[4] === 'streaminginstall.ini');
    expect(row).toBeDefined();
    expect(bytes.length).toBe(Number(row?.[0]));
    expect(createHash('sha1').update(bytes).digest('hex')).toBe(row?.[2]);
    const progress = lines.filter((l) => l.kind === 'progress');
    expect(progress.at(-1)).toMatchObject({ percent: 100 });
    const done = lines.find((l) => l.kind === 'depotDone');
    expect(done).toMatchObject({ kind: 'depotDone', depotId: String(SUPPORT_DEPOT) });
    expect(lines.some((l) => l.kind === 'total')).toBe(true);
    // Only the requested file (plus DepotDownloader's own state dir).
    expect(fs.readdirSync(dir).sort()).toEqual(['.DepotDownloader', 'streaminginstall.ini']);
    fs.writeFileSync(
      path.join(OUT, 'real-filelist.sha1'),
      `${createHash('sha1').update(bytes).digest('hex')}  ${bytes.length}  streaminginstall.ini\n`,
    );
  });

  it('installs the pinned release into a temp userData (33 MB, SHA-256 checked)', {
    timeout: 600_000,
  }, async () => {
    const userData = path.join(OUT, 'userdata');
    fs.rmSync(userData, { recursive: true, force: true });
    const progress: number[] = [];
    const exe = await ensureTool({ userData, ignoreEnv: true, onProgress: (f) => progress.push(f) });
    expect(exe).toBe(path.join(userData, 'tools', 'DepotDownloader', '3.4.0', DEPOT_TOOL_RELEASE.exe));
    expect(fs.statSync(exe).size).toBeGreaterThan(10_000_000);
    expect(progress.at(-1)).toBe(1);
    // Throttled to ~1% steps (these become IPC events).
    expect(progress.length).toBeLessThanOrEqual(102);
    // Same size as the coordinator's copy of the same release.
    expect(fs.statSync(exe).size).toBe(fs.statSync(TOOL as string).size);
    // The installed exe runs (prints its version, no login).
    const out: string[] = [];
    const r = await runDepot(exe, ['-V'], { onLine: (_l, raw) => out.push(raw) });
    expect(r.exitCode).toBe(0);
    expect(out.join('\n')).toMatch(/DepotDownloader v?3\.4\.0/);
    fs.writeFileSync(
      path.join(OUT, 'real-ensure-tool.log'),
      `${exe}\n${out.join('\n')}\nprogress samples: ${progress.length}\n`,
    );
  });
});
