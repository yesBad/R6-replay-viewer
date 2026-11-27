/**
 * The "ui" extraction job: fonts + operator art for every known operator + known HUD icons + map art
 * → `<cacheDir>/ui/manifest.json` (AssetManifest). OWNER: unit 07 (uses unit 08's `extractKnownIcons`).
 * SCAFFOLD: writes an empty manifest so the app pipeline works end to end.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AssetManifest } from '@r6/shared';
import type { JobContext } from '../contracts';

export async function runUiJob(ctx: JobContext): Promise<AssetManifest> {
  const manifest: AssetManifest = {
    version: 1,
    builtAt: new Date().toISOString(),
    fonts: [],
    operators: {},
    icons: {},
    mapArt: {},
  };
  const dir = path.join(ctx.cacheDir, 'ui');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  ctx.progress({ phase: 'done', done: 1, total: 1, message: 'ui: scaffold (empty manifest)' });
  return manifest;
}
