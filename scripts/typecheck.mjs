// Single entry point for type checking so the compiler can be swapped in one place.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = resolve(root, 'node_modules/typescript/bin/tsc');
const r = spawnSync(
  process.execPath,
  [tsc, '-p', resolve(root, 'tsconfig.json'), '--noEmit', ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    cwd: root,
  },
);
process.exit(r.status ?? 1);
