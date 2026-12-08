/**
 * Real DepotDownloader run (gated: R6_DEPOT_TOOL + R6_DEPOT_USERNAME, an already remembered login; CI has neither).
 * Downloads a ~1.4 MB selection of the live content manifest through `toFilelist` and checks that exactly those
 * files arrive, with the listed sizes and SHA-1s. Never starts a QR login; never prints the username.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRepoRoot } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { parseManifestListing, selectDepotFiles, toFilelist } from './index';

const tool = process.env.R6_DEPOT_TOOL;
const user = process.env.R6_DEPOT_USERNAME;
const enabled = !!tool && !!user && fs.existsSync(tool);

const MANIFEST = '4626296325385318099';

function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (!rel && e.name === '.DepotDownloader') continue;
    const r = rel ? `${rel}\\${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else out.push(r);
  }
  return out;
}

describe.skipIf(!enabled)('DepotDownloader -filelist (real tool)', () => {
  it('downloads exactly the selected files', { timeout: 600_000 }, async (ctx) => {
    const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url))) ?? '.';
    const listing = parseManifestListing(
      fs.readFileSync(
        path.join(root, 'docs', 'research', 'depot', `manifest_359551_${MANIFEST}.txt`),
        'utf8',
      ),
    );
    // Small, real files: the dmtx data forges of the core selection (tier 0, no textures) and a nested
    // support file from `all` (checks that parent directories are created without listing them).
    const core = selectDepotFiles(listing, { scope: 'core', textureTier: 0 });
    const all = selectDepotFiles(listing, { scope: 'all' });
    const files = [
      ...core.files.filter((f) => /^datapc64_dmtx(_playgo)?(\.forge|_bnk_mesh\.forge)$/.test(f.path)),
      ...all.files.filter((f) => f.path === 'Support\\Benchmark\\font1'),
    ];
    expect(files.map((f) => f.path).sort()).toEqual([
      'Support\\Benchmark\\font1',
      'datapc64_dmtx.forge',
      'datapc64_dmtx_bnk_mesh.forge',
      'datapc64_dmtx_playgo.forge',
    ]);
    const work = path.join(os.tmpdir(), 'r6-e2e', '74', 'real-test');
    const dir = path.join(work, 'dl');
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const fl = path.join(work, 'filelist.txt');
    fs.writeFileSync(fl, toFilelist(files));

    const args = [
      '-app',
      '359550',
      '-depot',
      '359551',
      '-manifest',
      MANIFEST,
      '-username',
      user ?? '',
      '-remember-password',
    ];
    args.push('-filelist', fl, '-dir', dir, '-loginid', '74');
    let log = '';
    const code = await new Promise<number | null>((resolve, reject) => {
      const p = spawn(tool ?? '', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      p.stdout.on('data', (d) => (log += d));
      p.stderr.on('data', (d) => (log += d));
      p.on('error', reject);
      p.on('close', resolve);
    });
    const safeLog = user ? log.split(user).join('<user>') : log;
    fs.writeFileSync(path.join(work, 'tool.log'), safeLog);
    // Ten units share one Steam account: a login rate limit is the environment, not this unit's code.
    if (code !== 0 && /RateLimitExceeded/.test(log)) ctx.skip('Steam login rate limit (RateLimitExceeded)');
    expect(code, safeLog.slice(-2000)).toBe(0);

    const got = walk(dir).sort((a, b) => a.localeCompare(b));
    expect(got.map((p) => p.toLowerCase()).sort()).toEqual(files.map((f) => f.path.toLowerCase()).sort());
    for (const f of files) {
      const buf = fs.readFileSync(path.join(dir, f.path));
      expect(buf.length, f.path).toBe(f.size);
      expect(crypto.createHash('sha1').update(buf).digest('hex'), f.path).toBe(f.sha);
    }
  });
});
