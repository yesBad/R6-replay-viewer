// Usage: node scripts/check-owned.mjs <NN> [--base <ref>]
// Lists files changed since the base ref (committed + staged + unstaged + untracked) and fails if any
// path is outside unit NN's owned globs (ownership.json). Contract edits are allowed but reported.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const own = JSON.parse(readFileSync(resolve(root, 'ownership.json'), 'utf8'));
const args = process.argv.slice(2);
const nn = (args.find((a) => /^\d{1,2}$/.test(a)) ?? '').padStart(2, '0');
const bi = args.indexOf('--base');
const base = bi >= 0 ? args[bi + 1] : own.base;
const unit = own.units[nn];
if (!unit) {
  console.error(`usage: check-owned <NN>  (01..${Object.keys(own.units).length})`);
  process.exit(2);
}

/** Minimal glob → RegExp: **, *, ?, {a,b}. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      re += `(?:${glob
        .slice(i + 1, end)
        .split(',')
        .map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&'))
        .join('|')})`;
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
const changed = new Set();
const add = (out) => {
  for (const l of out.split('\n')) if (l.trim()) changed.add(l.trim().replace(/\\/g, '/'));
};
try {
  add(git('diff', '--name-only', `${base}...HEAD`));
} catch {
  console.error(`[check-owned] base ref '${base}' not found`);
  process.exit(2);
}
add(git('diff', '--name-only', 'HEAD'));
add(git('diff', '--name-only', '--cached'));
add(git('ls-files', '--others', '--exclude-standard'));

const mine = [...unit.paths, ...own.shared.map((g) => g.replace('{NN}', nn))].map(globToRegExp);
const reported = own.reported.map(globToRegExp);
const frozen = own.frozen.map(globToRegExp);
const bad = [];
const contracts = [];
for (const f of [...changed].sort()) {
  if (frozen.some((r) => r.test(f))) bad.push(`${f}  (frozen)`);
  else if (mine.some((r) => r.test(f))) continue;
  else if (reported.some((r) => r.test(f))) contracts.push(f);
  else bad.push(f);
}
console.log(`[check-owned] unit ${nn} (${unit.slug}): ${changed.size} changed file(s) vs ${base}`);
if (contracts.length) {
  console.log('[check-owned] contract changes (must be additive; list them in your report):');
  for (const f of contracts) console.log(`  ~ ${f}`);
}
if (bad.length) {
  console.error('[check-owned] files outside your ownership:');
  for (const f of bad) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('[check-owned] ok');
