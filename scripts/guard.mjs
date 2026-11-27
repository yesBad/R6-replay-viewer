// Fails fast when workspace packages resolve outside the current checkout (e.g. a git worktree
// that skipped `bun install` silently picking up the main checkout's node_modules).

import { existsSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgs = ['@r6/shared', '@r6/rec-parser', '@r6/forge', '@r6/game-data'];
let bad = false;
if (!existsSync(resolve(root, 'node_modules'))) {
  console.error(
    `[guard] ${root}/node_modules is missing - run \`bun install --frozen-lockfile\` in this checkout.`,
  );
  process.exit(1);
}
for (const p of pkgs) {
  let resolved;
  try {
    resolved = realpathSync(resolve(root, 'node_modules', p));
  } catch (e) {
    console.error(`[guard] cannot resolve ${p}: ${e.message}`);
    bad = true;
    continue;
  }
  const rel = relative(root, resolved);
  if (rel.startsWith('..') || (rel.split(sep)[0] === 'node_modules' && rel.includes('.claude'))) {
    console.error(
      `[guard] ${p} resolves to ${resolved}, outside this checkout (${root}). Run \`bun install\` here.`,
    );
    bad = true;
  }
}
const electronDist = resolve(root, 'node_modules/electron/dist/electron.exe');
if (process.platform === 'win32' && !existsSync(electronDist) && !process.env.ELECTRON_OVERRIDE_DIST_PATH) {
  console.warn('[guard] electron binary missing - run `node scripts/postinstall.mjs`.');
}
if (bad) process.exit(1);
