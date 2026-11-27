// Bun does not always run electron's postinstall. Ensure the binary is present (uses the
// shared %LOCALAPPDATA%\electron\Cache, so this is fast after the first download).

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const electronDir = resolve(root, 'node_modules/electron');
if (process.env.ELECTRON_OVERRIDE_DIST_PATH) process.exit(0);
if (existsSync(electronDir) && !existsSync(resolve(electronDir, 'path.txt'))) {
  const r = spawnSync(process.execPath, ['install.js'], { cwd: electronDir, stdio: 'inherit' });
  process.exit(r.status ?? 0);
}
