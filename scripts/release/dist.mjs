// Usage: node scripts/release/dist.mjs [--dir] [--selftest] [--no-stamp] [--report] [-- <electron-builder args>]
// Release build wrapper. `bun run dist` / `dist:dir` (frozen package.json scripts) build the same
// artifacts but UNSTAMPED (Windows FileVersion = <version>.0, no r6Build metadata); use this for releases:
//   1. electron-vite build (apps/desktop/out)
//   2. electron-builder --win [--dir] with the version stamp from scripts/release/version.mjs
//   3. writes apps/desktop/release/build-info.json (stamp + artifact names, sizes, sha256) and prints
//      the artifact table
//   4. --selftest: runs scripts/release/selftest.mjs against release/win-unpacked
// --report skips building and only prints/refreshes the artifact table. Args after `--` go to
// electron-builder (e.g. `-- -c.compression=maximum`).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { builderArgs, buildInfo } from './version.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const desktop = path.join(root, 'apps/desktop');
const releaseDir = path.join(desktop, 'release');

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const own = sep >= 0 ? argv.slice(0, sep) : argv;
const passthrough = sep >= 0 ? argv.slice(sep + 1) : [];
const flag = (name) => own.includes(`--${name}`);

function step(label, cmd, args, cwd) {
  console.log(`\n[dist] ${label}: ${[cmd, ...args].join(' ')}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`[dist] ${label} failed (exit ${r.status ?? r.signal})`);
    process.exit(r.status || 1);
  }
}

function sha256(file) {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    h.update(buf.subarray(0, n));
  }
  fs.closeSync(fd);
  return h.digest('hex');
}

function dirSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return total;
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MiB`;

/** Installer/portable artifacts in release/ (written at or after `since`, ms) plus the unpacked dir size. */
export function collectArtifacts(dir = releaseDir, since = 0) {
  if (!fs.existsSync(dir)) return [];
  const out = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.exe') && !f.includes('__uninstaller'))
    .filter((f) => fs.statSync(path.join(dir, f)).mtimeMs >= since)
    .map((f) => {
      const file = path.join(dir, f);
      return { name: f, bytes: fs.statSync(file).size, sha256: sha256(file) };
    });
  const unpacked = path.join(dir, 'win-unpacked');
  if (fs.existsSync(unpacked)) out.push({ name: 'win-unpacked/', bytes: dirSize(unpacked) });
  return out;
}

function main() {
  const info = buildInfo();
  const started = Date.now();
  if (!flag('report')) {
    const vite = path.join(root, 'node_modules/electron-vite/bin/electron-vite.js');
    const builder = path.join(root, 'node_modules/electron-builder/cli.js');
    step('electron-vite build', process.execPath, [vite, 'build'], desktop);
    const args = [builder, '--win', ...(flag('dir') ? ['--dir'] : [])];
    if (!flag('no-stamp')) args.push(...builderArgs(info));
    step('electron-builder', process.execPath, [...args, ...passthrough], desktop);
  }
  // In --report mode list whatever is there; after a build, only what this build wrote.
  const artifacts = collectArtifacts(releaseDir, flag('report') ? 0 : started - 1000);
  if (fs.existsSync(releaseDir)) {
    fs.writeFileSync(
      path.join(releaseDir, 'build-info.json'),
      `${JSON.stringify({ ...info, artifacts }, null, 2)}\n`,
    );
  }
  console.log(
    `\n[dist] ${info.version} (${info.buildVersion}, ${info.commit}${info.dirty ? ', dirty' : ''})`,
  );
  for (const a of artifacts)
    console.log(`  ${a.name.padEnd(44)} ${mb(a.bytes).padStart(12)}  ${a.sha256 ?? ''}`);
  if (flag('selftest')) step('selftest', process.execPath, [path.join(here, 'selftest.mjs')], root);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
