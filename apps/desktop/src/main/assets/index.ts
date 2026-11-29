/**
 * Asset service. OWNER: unit 19 — Oodle discovery/validation, forge index lifecycle, job runner over the
 * extract worker (queue, dedupe, progress, cancel, retry), on-demand MapScenes per worldId, characters
 * per round, sound index + soundmap, cache size/clearing. See ./service.ts.
 * Under R6_MOCK the mock MapScene / characters are written to the cache dir so the renderer loads them
 * through r6asset:// exactly like real assets, the mock soundmap is served from memory, and jobs run on a
 * mock executor that reports progress.
 */
import fs from 'node:fs';
import path from 'node:path';
import { assetCodeVersion } from '@r6/forge';
import { ANIM_LIBRARY_DIR } from '@r6/shared';
import type { MainContext } from '../context';
import { WorkerClient } from '../workers/client';
import { AnimLibraryService } from './anim';
import createAnimWorker from './anim.worker?nodeWorker';
import { DecalLibraryService, installFingerprint } from './decals';
import createDecalWorker from './decals.worker?nodeWorker';
import { mockExecutor, workerExecutor } from './executors';
import { createFxLibrary } from './fx';
import createFxWorker from './fx.worker?nodeWorker';
import { workerOodleBackend } from './oodle';
import createOodleWorker from './oodle.worker?nodeWorker';
import { AssetService } from './service';

export { AssetService } from './service';

declare module '../context' {
  interface MainServices {
    /** Unit 19: the full asset service (jobs, status, index path, sound map) for other main modules. */
    assetService: AssetService;
  }
}

export function registerAssets(ctx: MainContext): void {
  const oodleWorker = new WorkerClient('oodle', (options) => {
    const w = createOodleWorker(options);
    w.unref(); // never keeps the app alive
    return w;
  });
  const service = new AssetService({
    mock: ctx.mock,
    warmup: !ctx.e2e,
    cacheDir: () => ctx.paths.cacheDir(),
    settings: {
      get: () => ctx.use('settings').get(),
      update: (patch) => ctx.use('settings').update(patch),
    },
    detectGameDir: async () => (ctx.mock ? undefined : (await ctx.use('install').detect()).gameDir),
    executor: ctx.mock ? mockExecutor() : workerExecutor(ctx.workers.extract),
    oodle: workerOodleBackend(oodleWorker),
    emit: (event, payload) => ctx.emit(event, payload),
    log: (msg, ...rest) => ctx.log('assets', msg, ...rest),
    devIndexPath: process.env.R6_FORGE_INDEX || undefined,
    codeVersion: assetCodeVersion,
  });

  // unit 41: decal library (own cache dir `decals/`, built in its own worker after a map scene is ensured)
  const decalWorker = new WorkerClient('decals', (options) => {
    const w = createDecalWorker(options);
    w.unref();
    return w;
  });
  const decals = new DecalLibraryService({
    mock: ctx.mock,
    cacheDir: () => ctx.paths.cacheDir(),
    canExtract: () => service.canExtract(),
    indexFresh: async () => (await service.indexInfo()).state === 'fresh',
    fingerprint: installFingerprint,
    build: (env) => decalWorker.call('build', [env]),
    log: (msg) => ctx.log('assets', msg),
  });
  // unit 45: animation library (own cache dir `anims/`, built in its own worker once characters are ensured)
  const animWorker = new WorkerClient('anims', (options) => {
    const w = createAnimWorker(options);
    w.unref();
    return w;
  });
  const anims = new AnimLibraryService({
    mock: ctx.mock,
    cacheDir: () => ctx.paths.cacheDir(),
    canExtract: () => service.canExtract(),
    indexFresh: async () => (await service.indexInfo()).state === 'fresh',
    fingerprint: installFingerprint,
    build: (env) => animWorker.call('build', [env]),
    log: (msg) => ctx.log('assets', msg),
  });
  // unit 44: particle sprite library (own cache dir `fx/`, built in its own worker after a map scene is ensured)
  const fxWorker = new WorkerClient('fx', (options) => {
    const w = createFxWorker(options);
    w.unref();
    return w;
  });
  const fxLib = createFxLibrary({
    mock: ctx.mock,
    cacheDir: () => ctx.paths.cacheDir(),
    service,
    build: (env) => fxWorker.call('build', [env]),
    muzzles: (env, req) => fxWorker.call('muzzles', [env, req]) as never,
    log: (msg) => ctx.log('assets', msg),
  });
  const ensureMapScene = async (worldId: string) => {
    const ref = await service.ensureMapScene(worldId);
    void decals.ensure();
    void fxLib.ensure();
    return ref;
  };

  ctx.provide('assets', { ensureMapScene });
  ctx.provide('assetService', service);
  ctx.handle('assets', {
    'assets:getStatus': () => service.status(),
    'assets:getManifest': () => service.getManifest(),
    'assets:findOodle': () => service.findOodle(),
    'assets:setOodlePath': (p) => service.setOodlePath(p),
    'assets:startJob': (req) => service.startJob(req),
    'assets:cancelJob': (jobId) => service.cancelJob(jobId),
    'assets:ensureMapScene': ensureMapScene,
    'assets:ensureCharacters': async (heroNames) => {
      const refs = await service.ensureCharacters(heroNames);
      void anims.ensure();
      return refs;
    },
    'assets:ensureGadgets': (assetUids) => service.ensureGadgets(assetUids),
    'assets:ensureAttachments': (uids) => service.ensureAttachments(uids),
    'assets:fxMuzzles': (req) => fxLib.muzzles(req), // unit 59
    'assets:getSoundMap': () => service.getSoundMap(),
    'assets:clearCache': async (what) => {
      await service.clearCache(what);
      // the animation library is character data: clearing characters rebuilds it too
      if (what === 'all' || what === 'characters')
        fs.rmSync(path.join(ctx.paths.cacheDir(), ANIM_LIBRARY_DIR), { recursive: true, force: true });
    },
  });
  service.start();
  void anims.ensure(); // under R6_MOCK this writes the mock library at once
  if (!ctx.e2e) setTimeout(() => void decals.ensure(), 5000).unref();
  if (!ctx.e2e) setTimeout(() => void fxLib.ensure(), 5000).unref();
  if (!ctx.e2e) setTimeout(() => void anims.ensure(), 6000).unref();
}
