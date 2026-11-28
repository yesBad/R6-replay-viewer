// Usage: node scripts/release/version.mjs [--args]
// Build/version stamp for release builds (used by scripts/release/dist.mjs).
//   (no flag)  prints the build info as JSON
//   --args     prints the electron-builder CLI overrides that stamp it into the build:
//              -c.buildVersion=<major.minor.patch.commitCount>   (Windows FileVersion / ProductVersion)
//              -c.extraMetadata.r6Build.*                        (commit, date, dirty → packaged package.json)
// The marketing version stays apps/desktop/package.json "version" (frozen; bump it there).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function git(...args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/** Version info for the current checkout. Works without git (commit 'unknown', count 0). */
export function buildInfo(now = new Date()) {
  const pkg = JSON.parse(readFileSync(path.join(root, 'apps/desktop/package.json'), 'utf8'));
  const version = String(pkg.version);
  const core = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!core) throw new Error(`apps/desktop/package.json version is not semver: ${version}`);
  const commit = git('rev-parse', '--short=10', 'HEAD') || 'unknown';
  const commitCount = Number(git('rev-list', '--count', 'HEAD')) || 0;
  const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
  // Windows version resources take four 16-bit fields.
  const buildVersion = `${core[1]}.${core[2]}.${core[3]}.${Math.min(commitCount, 65535)}`;
  return { version, buildVersion, commit, commitCount, dirty, date: now.toISOString() };
}

/** electron-builder `-c.*` overrides for `info`. */
export function builderArgs(info) {
  return [
    `-c.buildVersion=${info.buildVersion}`,
    `-c.extraMetadata.r6Build.commit=${info.commit}`,
    `-c.extraMetadata.r6Build.date=${info.date}`,
    `-c.extraMetadata.r6Build.dirty=${info.dirty}`,
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const info = buildInfo();
  console.log(process.argv.includes('--args') ? builderArgs(info).join(' ') : JSON.stringify(info, null, 2));
}
