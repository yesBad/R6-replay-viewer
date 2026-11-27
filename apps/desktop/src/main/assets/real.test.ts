/**
 * R6_REAL=1: the asset service against the real install. The extract worker can't be spawned from Vitest
 * (electron-vite bundles it), so this uses an in-process executor that does exactly what
 * main/workers/extract.worker.ts does (openForge + @r6/forge runJob). The cache index is seeded from the
 * fixture index (R6_FORGE_INDEX) — hard link/copy, the fixture itself is never written.
 * Outputs go to %TEMP%/r6-e2e/19; nothing is written to the game folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Forge, openForge, runJob } from '@r6/forge';
import { defaultSettings, type ExtractionProgress, mergeSettings, type Settings } from '@r6/shared';
import { corpus, scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { ExtractExecutor } from './executors';
import { localOodleBackend } from './oodle';
import { AssetService } from './service';

function inProcessExecutor(): ExtractExecutor {
  let forge: Forge | undefined;
  let forgeKey = '';
  return {
    run: async (job, env, onProgress) => {
      const key = `${env.gameDir}|${env.indexPath}|${env.oodlePath ?? ''}`;
      if (!forge || forgeKey !== key) {
        forge?.close();
        forge = await openForge({
          gameDir: env.gameDir,
          indexPath: env.indexPath,
          oodlePath: env.oodlePath,
          onIndexProgress: (p) =>
            onProgress({ phase: 'index', done: p.done, total: p.total, message: p.forge }),
        });
        forgeKey = key;
      }
      return runJob(job.req, {
        forge,
        cacheDir: env.cacheDir,
        jobId: job.jobId,
        kind: job.req.kind,
        key: job.req.key,
        force: job.req.force,
        textureTier: env.textureTier,
        progress: (p) => onProgress(p),
        log: () => undefined,
      });
    },
    cancel: async () => undefined,
    reset: async () => {
      forge?.close();
      forge = undefined;
    },
  };
}

const env = testEnv();

describe.runIf(env.real && env.hasOodle)('asset service on the real install (R6_REAL=1)', () => {
  it('runs the index job (reusing the fixture index), reports status, then ui + a corpus map', async () => {
    const out = scratchDir('19');
    const cacheDir = path.join(out, 'cache');
    fs.rmSync(cacheDir, { recursive: true, force: true });
    let settings: Settings = defaultSettings();
    const progress: ExtractionProgress[] = [];
    const svc = new AssetService({
      mock: false,
      cacheDir: () => cacheDir,
      settings: {
        get: () => settings,
        update: async (p) => {
          settings = mergeSettings(settings, p);
          return settings;
        },
      },
      detectGameDir: async () => env.gameDir,
      executor: inProcessExecutor(),
      oodle: localOodleBackend(),
      emit: (e, p) => {
        if (e === 'assets:progress') progress.push(p as ExtractionProgress);
      },
      log: (m) => console.log(`[19] ${m}`),
      devIndexPath: env.hasForgeIndex ? env.forgeIndex : undefined,
    });

    const before = await svc.status();
    expect(before.oodle.found).toBe(true);
    expect(before.oodle.ok).toBe(true);
    const info = await svc.indexInfo();
    console.log(
      `[19] index before: ${info.state} entries=${info.entries} staleForges=${info.staleForges ?? 0} (${env.hasForgeIndex ? 'seeded from fixture' : 'no fixture'})`,
    );

    const t0 = Date.now();
    const { jobId } = await svc.startJob({ kind: 'index' });
    await svc.runner.idle();
    const job = svc.runner.get(jobId);
    expect(job?.state, job?.error).toBe('done');
    const st = await svc.status();
    expect(st.index.state).toBe('done');
    expect(st.index.entries).toBeGreaterThan(1_000_000);
    console.log(
      `[19] index job ${((Date.now() - t0) / 1000).toFixed(1)} s → ${st.index.entries} entries, ` +
        `${progress.filter((p) => p.jobId === jobId).length} progress events, cache ${(
          (st.cacheBytes ?? 0) / 1e6
        ).toFixed(1)} MB`,
    );
    console.log(
      `[19] oodle: v${st.oodle.version} source=${st.oodle.source} ok=${st.oodle.ok} | gameDir set=${!!st.gameDir}`,
    );

    // ui job (scaffold or unit 07) produces the manifest through the same pipeline
    const manifest = await svc.getManifest();
    expect(manifest?.version).toBe(1);
    const st2 = await svc.status();
    expect(st2.ui.state).toBe('done');
    console.log(
      `[19] ui: fonts=${manifest?.fonts.length} operators=${Object.keys(manifest?.operators ?? {}).length} icons=${Object.keys(manifest?.icons ?? {}).length}`,
    );

    // a corpus map: built when unit 12 is merged, otherwise the error is surfaced and null returned
    const worldId = corpus()[0]?.worldId;
    if (worldId) {
      const t1 = Date.now();
      const ref = await svc.ensureMapScene(worldId);
      const ms = (await svc.status()).mapScenes[worldId];
      console.log(
        `[19] ensureMapScene(corpus[0]) → ${ref ? 'ref' : 'null'} in ${((Date.now() - t1) / 1000).toFixed(1)} s; state=${ms?.state} ${ms?.error ?? ''}`,
      );
      if (ref) expect(fs.existsSync(path.join(cacheDir, 'mapscene', worldId, 'manifest.json'))).toBe(true);
      else expect(ms?.state).toBe('error');
    }
    fs.writeFileSync(path.join(out, 'status.json'), JSON.stringify(await svc.status(), null, 2));
    await svc.dispose();
  }, 900_000);
});
