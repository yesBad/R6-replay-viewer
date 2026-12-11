/**
 * Asset service. OWNER: unit 19 — Oodle discovery/validation, forge index lifecycle, job runner over the
 * extract worker (queue, dedupe, progress, cancel, retry), on-demand MapScenes per worldId, characters
 * per round, sound index + soundmap, cache size/clearing. See ./service.ts.
 * Under R6_MOCK the mock MapScene / characters are written to the cache dir so the renderer loads them
 * through r6asset:// exactly like real assets, the mock soundmap is served from memory, and jobs run on a
 * mock executor that reports progress.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assetCodeVersion } from '@r6/forge';
import {
  ANIM_LIBRARY_DIR,
  type AssetBuildOptions,
  type AssetDiagnostics,
  type AssetDiagnosticsQuery,
  LIVE_BUILD_KEY,
} from '@r6/shared';
import { app, clipboard } from 'electron';
import type { MainContext } from '../context';
import { checkBuildIdentity } from '../install/identityCheck';
import type { LogService } from '../log';
import { WorkerClient } from '../workers/client';
import { AnimLibraryService, ensureRoundAnimLibrary, readAnimLibraryHeader } from './anim';
import createAnimWorker from './anim.worker?nodeWorker';
import { buildCacheDir, normalizeBuildKey, perBuild } from './builds';
import { DecalLibraryService, installFingerprint } from './decals';
import createDecalWorker from './decals.worker?nodeWorker';
import { type DiagnosticsInput, formatDiagnostics, redactUserPaths } from './diagnostics';
import { mockExecutor, workerExecutor } from './executors';
import { createFxLibrary } from './fx';
import createFxWorker from './fx.worker?nodeWorker';
import { workerOodleBackend } from './oodle';
import createOodleWorker from './oodle.worker?nodeWorker';
import { SelfTestService } from './selftest';
import createSelftestWorker from './selftest.worker?nodeWorker';
import { AssetService } from './service';
import { WeaponIconService } from './weaponIcons';

export { AssetService } from './service';

/** Unit 124: the GPU adapter and driver as Chromium's GPU process reports them (one line; undefined when unknown). */
async function gpuDriverLine(): Promise<string | undefined> {
  try {
    const info = (await Promise.race([
      app.getGPUInfo('basic'),
      new Promise((r) => setTimeout(() => r(undefined), 2000)),
    ])) as
      | {
          gpuDevice?: {
            active?: boolean;
            vendorId?: number;
            deviceId?: number;
            driverVersion?: string;
            driverVendor?: string;
          }[];
        }
      | undefined;
    const devices = info?.gpuDevice ?? [];
    const d = devices.find((x) => x.active) ?? devices[0];
    if (!d) return undefined;
    const hex = (n: number | undefined) => (n === undefined ? '?' : `0x${n.toString(16).padStart(4, '0')}`);
    return [
      d.driverVersion
        ? `driver ${d.driverVendor ? `${d.driverVendor} ` : ''}${d.driverVersion}`
        : 'driver unknown',
      `adapter ${hex(d.vendorId)}:${hex(d.deviceId)}`,
      devices.length > 1 ? `${devices.length} adapters` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  } catch {
    return undefined;
  }
}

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
  // e2e under R6_MOCK (unit 92): a slow mock characters job, and operators whose model fails to load
  const mockCharactersMs = ctx.mock ? Number(process.env.R6_MOCK_CHARACTERS_MS) || 0 : 0;
  const mockCharacterFail = ctx.mock ? Number(process.env.R6_MOCK_CHARACTER_FAIL) || 0 : 0;
  const service = new AssetService({
    mock: ctx.mock,
    warmup: !ctx.e2e,
    cacheDir: () => ctx.paths.cacheDir(),
    settings: {
      get: () => ctx.use('settings').get(),
      update: (patch) => ctx.use('settings').update(patch),
    },
    detectGameDir: async () => (ctx.mock ? undefined : (await ctx.use('install').detect()).gameDir),
    // unit 76's resolver: every build the app can read (the live install, downloaded builds)
    listBuilds: () => ctx.use('builds').list(),
    executor: ctx.mock
      ? mockExecutor(mockCharactersMs ? { jobMs: { characters: mockCharactersMs } } : {})
      : workerExecutor(ctx.workers.extract),
    oodle: workerOodleBackend(oodleWorker),
    emit: (event, payload) => ctx.emit(event, payload),
    log: (msg, ...rest) => ctx.log('assets', msg, ...rest),
    devIndexPath: process.env.R6_FORGE_INDEX || undefined,
    codeVersion: assetCodeVersion,
    mockCharacters: ctx.mock ? { job: mockCharactersMs > 0, broken: mockCharacterFail } : undefined,
  });

  // unit 41: decal library (own cache dir `decals/`, built in its own worker after a map scene is ensured)
  const decalWorker = new WorkerClient('decals', (options) => {
    const w = createDecalWorker(options);
    w.unref();
    return w;
  });
  // unit 45: animation library (own cache dir `anims/`, built in its own worker once characters are ensured)
  const animWorker = new WorkerClient('anims', (options) => {
    const w = createAnimWorker(options);
    w.unref();
    return w;
  });
  // unit 44: particle sprite library (own cache dir `fx/`, built in its own worker after a map scene is ensured)
  const fxWorker = new WorkerClient('fx', (options) => {
    const w = createFxWorker(options);
    w.unref();
    return w;
  });

  // unit 77: the decal / animation / fx libraries of each game build (`<cache>/builds/<key>/{decals,anims,fx}`;
  // the live install's stay at `<cache>/{decals,anims,fx}`), each reading its own build's forges and index
  const libraries = perBuild((key) => {
    const cacheDir = () => buildCacheDir(ctx.paths.cacheDir(), key);
    const canExtract = () => service.canExtract(key);
    const indexInfo = () => service.indexInfo(key);
    const indexFresh = async () => (await indexInfo()).state === 'fresh';
    const log = (msg: string) => ctx.log('assets', key ? `[build ${key}] ${msg}` : msg);
    return {
      decals: new DecalLibraryService({
        mock: ctx.mock,
        cacheDir,
        canExtract,
        indexFresh,
        fingerprint: installFingerprint,
        build: (env) => decalWorker.call('build', [env]),
        log,
      }),
      anims: new AnimLibraryService({
        mock: ctx.mock,
        cacheDir,
        canExtract,
        indexFresh,
        fingerprint: installFingerprint,
        build: (env) => animWorker.call('build', [env]),
        // unit 123: the build code stamped into the library and named in its errors
        gameBuild: async () => {
          if (key && /^\d+$/.test(key)) return key;
          const b = (await ctx.use('builds').list()).find((x) => x.key === (key ?? LIVE_BUILD_KEY));
          return b?.codes?.[0]?.toString() ?? b?.season;
        },
        log,
      }),
      fx: createFxLibrary({
        mock: ctx.mock,
        cacheDir,
        service: { canExtract, indexInfo },
        build: (env) => fxWorker.call('build', [env]),
        muzzles: (env, req) => fxWorker.call('muzzles', [env, req]) as never,
        log,
      }),
      // unit 150: kill-feed weapon icons, decoded on demand in the fx worker
      weaponIcons: new WeaponIconService({
        mock: ctx.mock,
        cacheDir,
        buildKey: key,
        canExtract,
        indexFresh,
        extract: (env, uids) => fxWorker.call('weaponIcons', [env, uids]) as never,
        log,
      }),
    };
  });
  const live = libraries(undefined);
  /** The canonical build of a request (a build that is the live install's folder is the live install). */
  const buildOf = async (opts?: AssetBuildOptions): Promise<string | undefined | null> => {
    try {
      return (await service.scope(opts?.buildKey)).buildKey;
    } catch {
      return null; // malformed key: the service call returns null refs and logs it
    }
  };
  // unit 124: "Check game files": its own worker (the index opened read-only), one run at a time
  const selftestWorker = new WorkerClient('selftest', (options) => {
    const w = createSelftestWorker(options);
    w.unref();
    return w;
  });
  const selfTest = new SelfTestService({
    mock: ctx.mock,
    canExtract: (key) => service.canExtract(key),
    indexInfo: (key) => service.indexInfo(key),
    animLibrary: (key) => {
      const libs = libraries(key);
      return {
        lib: readAnimLibraryHeader(buildCacheDir(ctx.paths.cacheDir(), key)),
        reason: libs.anims.reason ?? libs.anims.lastError,
      };
    },
    worker: selftestWorker,
    log: (m) => ctx.log('assets', m),
  });

  /** Unit 108: the diagnostics report (redacted), optionally copied to the clipboard. */
  const diagnostics = async (q: AssetDiagnosticsQuery = {}): Promise<AssetDiagnostics> => {
    const query: AssetDiagnosticsQuery = q && typeof q === 'object' ? q : {};
    const safe = async <T>(f: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await f();
      } catch {
        return undefined;
      }
    };
    const install = ctx.mock ? undefined : await safe(() => ctx.use('install').detect());
    const builds = await safe(() => ctx.use('builds').list());
    const live = builds?.find((b) => b.key === LIVE_BUILD_KEY);
    const need =
      query.version !== undefined
        ? await safe(
            async () =>
              (
                await ctx.use('builds').resolve({
                  version: query.version ?? '',
                  ...(query.code ? { code: query.code } : {}),
                  ...(query.worldId ? { worldId: query.worldId } : {}),
                })
              ).need,
          )
        : undefined;
    const input: DiagnosticsInput = {
      appVersion: app.getVersion(),
      // unit 124 + 125: where the app keeps its data (portable, env or the default profile folder)
      platform: `${process.platform} ${process.arch}${dataModeText(ctx.dataRoot)}`,
      query,
      install,
      installIdentity: live
        ? { code: live.codes?.[0], season: live.season, manifests: live.manifests }
        : undefined,
      need,
      assets: await service.diagnose({ worldId: query.worldId, buildKey: query.buildKey }),
      animLibrary: ctx.mock ? undefined : libraries(undefined).anims.describe(),
      now: Date.now(),
    };
    // unit 124: build identity (Steam vs catalog vs inferred), the GPU driver, the last self-test, the last errors
    if (!ctx.mock && install?.exists) {
      const identity = await safe(() => ctx.use('installIdentity').get());
      input.identity = checkBuildIdentity({
        buildId: install.buildId,
        manifests: install.manifests,
        identity,
        replay: query.code ? { code: query.code, version: query.version } : undefined,
      });
      if (input.installIdentity && identity?.codeFrom) input.installIdentity.codeFrom = identity.codeFrom;
    }
    input.gpuDriver = await gpuDriverLine();
    input.selfTest = selfTest.last;
    let logs: LogService | undefined;
    try {
      logs = ctx.use('logs');
    } catch {
      logs = undefined;
    }
    if (logs) {
      input.recentErrors = logs.logger.recent(20);
      input.logDir = logs.dir;
    }
    let userName: string | undefined;
    try {
      userName = os.userInfo().username;
    } catch {
      userName = undefined;
    }
    const formatted = formatDiagnostics(input);
    const text = logs ? logs.redact(formatted) : redactUserPaths(formatted, os.homedir(), userName);
    let copied: boolean | undefined;
    if (query.copy) {
      try {
        clipboard.writeText(text);
        copied = true;
      } catch {
        copied = false;
      }
    }
    return copied === undefined ? { text } : { text, copied };
  };

  /** World + build pairs whose failure was logged with a diagnostics block this session. */
  const reported = new Set<string>();
  const ensureMapScene = async (worldId: string, opts?: AssetBuildOptions) => {
    const ref = await service.ensureMapScene(worldId, opts);
    // unit 108: what a support request needs when a map failed to build (the packaged app logs to its console):
    // once per world and build, and not for a cancelled job, a cooldown or extraction turned off
    if (!ref && !ctx.mock) {
      let buildKey: string | undefined;
      try {
        buildKey = normalizeBuildKey(opts?.buildKey);
      } catch {
        buildKey = undefined;
      }
      const once = `${worldId}|${buildKey ?? ''}`;
      if (service.runner.latest('mapScene', worldId, buildKey)?.state === 'error' && !reported.has(once)) {
        reported.add(once);
        void diagnostics({ worldId, buildKey: opts?.buildKey })
          .then((d) => ctx.log('assets', `map ${worldId} unavailable\n${d.text}`))
          .catch(() => undefined);
      }
    }
    const key = await buildOf(opts);
    if (key !== null) {
      const libs = libraries(key);
      void libs.decals.ensure();
      void libs.fx.ensure();
    }
    return ref;
  };

  const ensureAnimLibrary = (opts?: AssetBuildOptions) =>
    ensureRoundAnimLibrary(opts, {
      buildOf,
      ensure: async (key) => {
        const anims = libraries(key).anims;
        const ready = await anims.ensure();
        return ready ? { ready } : { ready, reason: anims.reason ?? 'not built' };
      },
      log: (m) => ctx.log('assets', m),
    });

  ctx.provide('assets', { ensureMapScene });
  ctx.provide('diagnostics', { report: async (q) => (await diagnostics({ ...q, copy: false })).text });
  ctx.provide('assetService', service);
  ctx.handle('assets', {
    'assets:getStatus': () => service.status(),
    'assets:getManifest': () => service.getManifest(),
    'assets:findOodle': () => service.findOodle(),
    'assets:setOodlePath': (p) => service.setOodlePath(p),
    'assets:startJob': (req) => service.startJob(req),
    'assets:cancelJob': (jobId) => service.cancelJob(jobId),
    'assets:releaseDemand': (token) => service.releaseDemand(token),
    'assets:ensureMapScene': ensureMapScene,
    'assets:ensureCharacters': async (heroNames, opts) => {
      const refs = await service.ensureCharacters(heroNames, opts);
      const key = await buildOf(opts);
      if (key !== null) void libraries(key).anims.ensure();
      return refs;
    },
    // unit 92: the round load waits for the library the renderer reads (joining the build ensureCharacters
    // started) instead of polling its URL. Unit 145: a round of another build gets that build's own library
    // (`buildKey` in the answer); when it has none the live install's is served, with the reason (`fallback`)
    'assets:ensureAnimLibrary': (opts) => ensureAnimLibrary(opts),
    'assets:ensureGadgets': (assetUids, opts) => service.ensureGadgets(assetUids, opts),
    'assets:ensureAttachments': (uids, opts) => service.ensureAttachments(uids, opts),
    'assets:attachmentFailures': (uids, opts) => service.attachmentFailures(uids, opts), // unit 124
    'assets:fxMuzzles': (req) => live.fx.muzzles(req), // unit 59 (live install)
    // unit 150: kill-feed weapon icons of the request's build
    'assets:weaponIcons': async (uids, opts) => {
      const key = await buildOf(opts);
      if (key === null) {
        const out: Record<string, null> = {};
        for (const u of Array.isArray(uids) ? uids : []) if (typeof u === 'string') out[u] = null;
        return out;
      }
      return libraries(key).weaponIcons.ensure(uids);
    },
    'assets:getSoundMap': () => service.getSoundMap(),
    'assets:diagnostics': (q) => diagnostics(q),
    'assets:selfTest': async (req) => {
      let buildKey: string | undefined;
      try {
        buildKey = normalizeBuildKey(req?.buildKey);
      } catch {
        buildKey = undefined;
      }
      return selfTest.run(buildKey ? { buildKey } : {}, (p) => ctx.emit('assets:selfTestProgress', p));
    },
    'assets:cancelSelfTest': () => selfTest.cancel(),
    'assets:lastSelfTest': () => selfTest.last,
    'assets:clearCache': async (what, opts) => {
      const root = await service.clearCache(what, opts);
      // the animation library is character data: clearing characters rebuilds it too
      if (what === 'all' || what === 'characters')
        fs.rmSync(path.join(root, ANIM_LIBRARY_DIR), { recursive: true, force: true });
    },
  });
  // unit 77: a build the depot service deleted (its folder gone, checked against the builds list) loses its
  // asset cache; files added to a build (a map download) re-list its forges so its index updates incrementally.
  // registerDepot runs after registerAssets, so subscribe once every domain is registered.
  queueMicrotask(() => {
    try {
      ctx.use('depot').onBuildChanged((build) => {
        void service.onBuildChanged(build).catch((e) => ctx.log('assets', `build change: ${String(e)}`));
      });
    } catch (e) {
      ctx.log('assets', `depot service unavailable, build changes are not tracked: ${String(e)}`);
    }
  });
  service.start();
  // unit 97: a renderer reload or crash ends its player sessions without `assets:releaseDemand`
  app.on('web-contents-created', (_e, wc) => {
    const gone = () => service.releaseAllDemand();
    wc.on('did-navigate', gone);
    wc.on('render-process-gone', gone);
  });
  const { decals, anims, fx: fxLib } = live;
  void anims.ensure(); // under R6_MOCK this writes the mock library at once
  if (!ctx.e2e) setTimeout(() => void decals.ensure(), 5000).unref();
  if (!ctx.e2e) setTimeout(() => void fxLib.ensure(), 5000).unref();
  if (!ctx.e2e) setTimeout(() => void anims.ensure(), 6000).unref();
}

/** ` · portable data` (and why a portable build fell back), for the report's App line. */
function dataModeText(root: MainContext['dataRoot']): string {
  if (!root) return '';
  return ` · ${root.mode} data${root.fallback ? ` (${root.fallback})` : ''}`;
}
