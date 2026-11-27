/**
 * R6_MOCK assets: the procedural MapScene / skeleton-only characters written into the cache dir so the
 * renderer loads them through r6asset:// exactly like real assets (the sound map is served from memory).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createMockCharacter, createMockMapScene, MOCK_WORLD_ID } from '@r6/shared';
import { MOCK_JOB_ID, writeStamp } from './cache';

export function writeMockMapScene(cacheDir: string, force = false): void {
  const dir = path.join(cacheDir, 'mapscene', MOCK_WORLD_ID);
  if (!force && fs.existsSync(path.join(dir, 'manifest.json'))) return;
  const { manifest, files } = createMockMapScene();
  for (const [uri, bytes] of Object.entries(files)) {
    const f = path.join(dir, uri);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, bytes);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeStamp(dir, {
    v: 1,
    kind: 'mapScene',
    key: MOCK_WORLD_ID,
    jobId: MOCK_JOB_ID,
    builtAt: new Date().toISOString(),
  });
}

export function writeMockCharacter(cacheDir: string, heroName: string): void {
  const dir = path.join(cacheDir, 'characters', heroName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(createMockCharacter(heroName)));
  writeStamp(dir, {
    v: 1,
    kind: 'characters',
    key: heroName,
    jobId: MOCK_JOB_ID,
    builtAt: new Date().toISOString(),
  });
}
