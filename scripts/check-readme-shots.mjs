// Usage: node scripts/check-readme-shots.mjs [--version <v>]
// Fails when the README screenshots (docs/images, made by `bun run readme:shots`) were not regenerated for
// the version being released: docs/images/shots.json `version` must equal --version (default:
// apps/desktop/package.json "version") and every image the README shows must exist. Run by
// .github/workflows/release.yml; CI has no game files, so the images are made locally before tagging
// (docs/RELEASING.md).
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const images = path.join(root, 'docs', 'images');
const IMAGES = ['fpv.jpg', 'follow.jpg', 'overhead.jpg', 'scoreboard.jpg', 'library.jpg'];
const MAX_TOTAL = 4 * 1024 * 1024;

const at = process.argv.indexOf('--version');
const version =
  at >= 0
    ? process.argv[at + 1]
    : JSON.parse(readFileSync(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8')).version;

const fail = (msg) => {
  console.error(`[readme-shots] ${msg}`);
  console.error('[readme-shots] Regenerate them locally with `bun run readme:shots` (docs/RELEASING.md).');
  process.exit(1);
};

const metaFile = path.join(images, 'shots.json');
if (!existsSync(metaFile)) fail('docs/images/shots.json is missing.');
let meta;
try {
  meta = JSON.parse(readFileSync(metaFile, 'utf8'));
} catch (e) {
  fail(`docs/images/shots.json is not valid JSON: ${e.message}`);
}
if (meta.version !== version)
  fail(`the screenshots are from ${meta.version ?? '(no version)'}, the release is ${version}.`);
let total = 0;
for (const f of IMAGES) {
  const p = path.join(images, f);
  if (!existsSync(p)) fail(`docs/images/${f} is missing.`);
  total += statSync(p).size;
}
if (total > MAX_TOTAL) fail(`the images total ${(total / 1048576).toFixed(1)} MB (limit 4 MB).`);
console.log(
  `[readme-shots] ok: ${version}, ${meta.round}, ${meta.date}, ${(total / 1048576).toFixed(1)} MB in ${IMAGES.length} images`,
);
