/**
 * R6_MOCK assets: the procedural MapScene / skeleton-only characters written into the cache dir so the
 * renderer loads them through r6asset:// exactly like real assets (the sound map is served from memory).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createMockCharacter, createMockMapScene, type GadgetAsset, MOCK_WORLD_ID } from '@r6/shared';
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

/**
 * Mock character: a manifest without models. `broken` (e2e, R6_MOCK_CHARACTER_FAIL, unit 92) lists a body
 * GLB whose bytes are not a GLB, so the renderer's model load fails like a damaged cache file.
 */
export function writeMockCharacter(cacheDir: string, heroName: string, broken = false): void {
  const dir = path.join(cacheDir, 'characters', heroName);
  fs.mkdirSync(dir, { recursive: true });
  const asset = createMockCharacter(heroName);
  if (broken) {
    asset.body = { url: 'body.glb' };
    fs.writeFileSync(path.join(dir, 'body.glb'), 'not a glb (R6_MOCK_CHARACTER_FAIL)');
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(asset));
  writeStamp(dir, {
    v: 1,
    kind: 'characters',
    key: heroName,
    jobId: MOCK_JOB_ID,
    builtAt: new Date().toISOString(),
  });
}

/**
 * Mock gadget (unit 36): a manifest without a model — the mock round's devices have no real spawn
 * resources, so the renderer keeps its proxy shapes.
 */
export function writeMockGadget(cacheDir: string, assetUid: string): void {
  const dir = path.join(cacheDir, 'gadgets', assetUid);
  fs.mkdirSync(dir, { recursive: true });
  const asset: GadgetAsset = {
    format: 'r6-gadget',
    version: 1,
    assetUid,
    info: { assetUid, name: 'Device', category: 'unknown', source: 'kind' },
    error: 'mock mode',
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(asset));
  writeStamp(dir, { v: 1, kind: 'gadgets', key: assetUid, jobId: MOCK_JOB_ID, builtAt: asset.builtAt });
}

/** Mock attachment manifest (unit 55): no model, so the renderer keeps the procedural optic. */
export { writeMockAttachmentManifest as writeMockAttachment } from './attach';
