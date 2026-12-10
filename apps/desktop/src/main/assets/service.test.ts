import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorldNotFoundError } from '@r6/forge';
import {
  type AssetStatus,
  characterUrl,
  createMockSoundMap,
  defaultSettings,
  type ExtractionProgress,
  type JobKind,
  MOCK_WORLD_ID,
  mapSceneUrl,
  mergeSettings,
  type Settings,
} from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { listForgeStats, STAMP_FILE } from './cache';
import { type ExtractExecutor, type JobEnv, mockExecutor } from './executors';
import { JobCancelledError, type RunnableJob, type WorkerProgress } from './jobRunner';
import type { OodleBackend } from './oodle';
import { AssetService, type AssetServiceDeps, PRIORITY } from './service';
import { makeGameDir, writeTestIndex, writeUidIndex } from './testing';

const W = '407193663917';
const W2 = '409325881472';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await sleep(5);
  }
}

/** Stand-in for the extract worker: records runs and writes the outputs runJob would write. */
class FakeExtract implements ExtractExecutor {
  runs: { kind: JobKind; key?: string; force?: boolean; env: JobEnv }[] = [];
  fail = new Map<string, string>();
  block = new Set<JobKind>();
  /** Kinds whose run "succeeds" without writing anything. */
  skipWrite = new Set<JobKind>();
  cancels = 0;
  resets = 0;
  /** Progress (done of 2) a run reports before it blocks. */
  startDone = new Map<JobKind, number>();
  /** Phase a run reports before it blocks (default 'start'). */
  startPhase = new Map<JobKind, string>();
  private held = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();

  tags(): string[] {
    return this.runs.map((r) => `${r.kind}${r.key ? `:${r.key}` : ''}`);
  }

  release(kind?: JobKind): void {
    for (const [id, h] of this.held) {
      if (kind && !id.startsWith(`${kind}|`)) continue;
      this.held.delete(id);
      h.resolve();
    }
  }

  async run(job: RunnableJob, env: JobEnv, onProgress: (p: WorkerProgress) => void): Promise<unknown> {
    const { kind, key, force } = job.req;
    this.runs.push({ kind, key, force, env });
    onProgress({
      phase: this.startPhase.get(kind) ?? 'start',
      done: this.startDone.get(kind) ?? 0,
      total: 2,
    });
    if (this.block.has(kind)) {
      await new Promise<void>((resolve, reject) =>
        this.held.set(`${kind}|${job.jobId}`, { resolve, reject }),
      );
    }
    const err = this.fail.get(`${kind}:${key ?? ''}`);
    if (err) throw new Error(`${err}\n    at fake (worker.ts:1)`);
    if (this.skipWrite.has(kind)) return { skipped: true };
    const c = env.cacheDir;
    const write = (rel: string, data: string) => {
      const f = path.join(c, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, data);
    };
    switch (kind) {
      case 'index':
        writeTestIndex(env.indexPath, env.gameDir, 7);
        break;
      case 'ui':
        write(
          'ui/manifest.json',
          JSON.stringify({ version: 1, builtAt: 'x', fonts: [], operators: {}, icons: {}, mapArt: {} }),
        );
        break;
      case 'mapScene':
        write(`mapscene/${key}/geometry.bin`, 'g'.repeat(1000));
        write(`mapscene/${key}/manifest.json`, JSON.stringify({ worldId: key }));
        break;
      case 'characters':
        for (const h of (key ?? '').split(','))
          write(`characters/${h}/manifest.json`, JSON.stringify({ heroName: h }));
        break;
      case 'sound':
        write('sound/media-index.json', '{"version":1}');
        write('sound/soundmap.json', JSON.stringify(createMockSoundMap()));
        break;
    }
    onProgress({ phase: 'done', done: 2, total: 2 });
    return { ok: kind };
  }

  async cancel(job: RunnableJob): Promise<void> {
    this.cancels++;
    for (const [id, h] of this.held) {
      if (!id.endsWith(`|${job.jobId}`)) continue;
      this.held.delete(id);
      h.reject(new Error('extract worker exited (1)'));
    }
  }

  async reset(): Promise<void> {
    this.resets++;
  }
}

const DLL = 'C:\\Games\\Other\\oo2core_8_win64.dll';
function fakeOodle(found = true): OodleBackend & { probes: string[] } {
  const probes: string[] = [];
  return {
    probes,
    find: async ({ explicit }) => [
      ...(explicit ? [{ path: explicit, source: 'settings' as const, version: 9, size: 10 }] : []),
      ...(found ? [{ path: DLL, source: 'steam' as const, version: 8, size: 1234, ok: true }] : []),
    ],
    probe: async (p) => {
      probes.push(p);
      const ok = !p.includes('bad');
      return {
        path: p,
        ok,
        version: 8,
        size: 1234,
        error: ok ? undefined : 'OodleLZ_Decompress not exported',
      };
    },
  };
}

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function setup(o: Partial<AssetServiceDeps> & { autoExtract?: boolean; noOodle?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-19-svc-'));
  roots.push(root);
  const gameDir = makeGameDir(root);
  const cacheDir = path.join(root, 'cache');
  let settings: Settings = defaultSettings();
  if (o.autoExtract === false) settings = mergeSettings(settings, { assets: { autoExtract: false } });
  const exec = new FakeExtract();
  const oodle = fakeOodle(!o.noOodle);
  const progress: ExtractionProgress[] = [];
  const statuses: AssetStatus[] = [];
  const logs: string[] = [];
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
    detectGameDir: async () => gameDir,
    executor: exec,
    oodle,
    emit: (event, payload) => {
      if (event === 'assets:progress') progress.push(payload as ExtractionProgress);
      else statuses.push(payload as AssetStatus);
    },
    log: (m) => logs.push(m),
    runner: { retryDelayMs: 5, progressIntervalMs: 5 },
    statusDebounceMs: 5,
    installCacheMs: 0,
    ...o,
  });
  return { svc, exec, oodle, progress, statuses, logs, gameDir, cacheDir, settings: () => settings };
}

describe('AssetService status', () => {
  it('reports install, Oodle and an unbuilt index before anything ran', async () => {
    const { svc, cacheDir, gameDir } = setup();
    const st = await svc.status();
    expect(st.gameDir).toBe(gameDir);
    expect(st.cacheDir).toBe(cacheDir);
    expect(st.oodle).toMatchObject({ path: DLL, found: true, ok: true, source: 'steam', version: 8 });
    expect(st.index).toMatchObject({ state: 'idle', message: 'not built' });
    expect(st.ui.state).toBe('idle');
    expect(st.sound.state).toBe('idle');
    expect(st.mapScenes).toEqual({});
    expect(st.cacheBytes).toBe(0);
    expect(st.queue).toEqual([]);
  });

  it('without an Oodle DLL nothing is extracted and the reason is reported', async () => {
    const { svc, exec } = setup({ noOodle: true });
    const st = await svc.status();
    expect(st.oodle.found).toBe(false);
    expect(st.oodle.error).toMatch(/No Oodle DLL/);
    expect(await svc.ensureMapScene(W)).toBeNull();
    expect(await svc.getSoundMap()).toBeNull();
    await expect(svc.startJob({ kind: 'ui' })).rejects.toThrow(/cannot extract assets: No Oodle DLL/);
    expect(exec.runs).toEqual([]);
  });
});

describe('AssetService forge index', () => {
  it('builds the index before the first map, then serves the map from cache', async () => {
    const { svc, exec, statuses } = setup();
    const ref = await svc.ensureMapScene(W);
    expect(ref).toEqual({ worldId: W, manifestUrl: mapSceneUrl(W) });
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`]);
    expect(exec.runs[0].env.oodlePath).toBe(DLL);
    expect(exec.runs[0].env.indexPath).toBe(svc.indexPath());
    const st = await svc.status();
    expect(st.index).toMatchObject({ state: 'done', entries: 7 });
    expect(st.mapScenes[W]).toMatchObject({ state: 'done', progress: 1 });
    expect(await svc.ensureMapScene(W)).toEqual(ref);
    expect(exec.runs).toHaveLength(2);
    await until(() => statuses.length > 0);
  });

  it('reuses a dev index (R6_FORGE_INDEX) without rebuilding or modifying it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-19-dev-'));
    roots.push(root);
    const g = makeGameDir(root);
    const dev = path.join(root, 'fixtures', 'forge-index.bin');
    writeTestIndex(dev, g, 11);
    const before = fs.readFileSync(dev);
    const { svc, exec } = setup({ detectGameDir: async () => g, devIndexPath: dev });
    expect((await svc.indexInfo()).state).toBe('fresh');
    expect((await svc.status()).index).toMatchObject({ state: 'done', entries: 11 });
    await svc.ensureMapScene(W);
    expect(exec.tags()).toEqual([`mapScene:${W}`]);
    expect(fs.readFileSync(dev).equals(before)).toBe(true);
  });

  it('a patched install makes the index and built scenes stale → rebuilt on demand', async () => {
    const { svc, exec, gameDir } = setup();
    await svc.ensureMapScene(W);
    fs.writeFileSync(path.join(gameDir, 'datapc64.forge'), 'patched contents');
    const st = await svc.status();
    expect(st.index).toMatchObject({ state: 'idle', message: '1 forges changed' });
    expect(st.mapScenes[W]).toMatchObject({ state: 'idle', message: 'out of date' });
    expect((await svc.indexInfo()).state).toBe('stale');
    await svc.ensureMapScene(W);
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`, 'index', `mapScene:${W}`]);
  });

  it('a builder code version change makes built assets stale → rebuilt on demand, stamped', async () => {
    let code = 'v1';
    const { svc, exec, cacheDir } = setup({ codeVersion: (k) => (k === 'mapScene' ? code : undefined) });
    await svc.ensureMapScene(W);
    await svc.ensureMapScene(W);
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`]);
    const stampOf = () =>
      JSON.parse(fs.readFileSync(path.join(cacheDir, 'mapscene', W, STAMP_FILE), 'utf8')) as {
        code?: string;
      };
    expect(stampOf().code).toBe('v1');
    code = 'v2';
    expect((await svc.status()).mapScenes[W]).toMatchObject({ state: 'idle', message: 'out of date' });
    await svc.ensureMapScene(W);
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`, `mapScene:${W}`]);
    expect(stampOf().code).toBe('v2');
  });

  it('forced index rebuild drops the index file and resets the worker', async () => {
    const { svc, exec } = setup();
    await svc.ensureMapScene(W);
    const resets = exec.resets;
    // an explicit index job always reaches the worker (load + verify), without dropping the index
    const { jobId } = await svc.startJob({ kind: 'index' });
    await svc.runner.idle();
    expect(svc.runner.get(jobId)?.state).toBe('done');
    expect(exec.tags().filter((t) => t === 'index')).toHaveLength(2);
    expect(exec.resets).toBe(resets); // fresh index: the worker's cached Forge is kept
    await svc.startJob({ kind: 'index', force: true });
    await svc.runner.idle();
    expect(exec.resets).toBe(resets + 1);
    expect(exec.tags().filter((t) => t === 'index')).toHaveLength(3);
    expect((await svc.status()).index.state).toBe('done');
  });

  it('a stale index resets the worker so its cached Forge is reopened (and rebuilt)', async () => {
    const { svc, exec, gameDir } = setup();
    await svc.ensureMapScene(W);
    const resets = exec.resets;
    fs.writeFileSync(path.join(gameDir, 'datapc64.forge'), 'patched while running');
    await svc.ensureMapScene(W);
    expect(exec.resets).toBe(resets + 1);
    expect((await svc.indexInfo()).state).toBe('fresh');
  });

  it('an index failure fails the dependent job without running it', async () => {
    const { svc, exec } = setup();
    exec.fail.set('index:', 'forge walk failed');
    expect(await svc.ensureMapScene(W)).toBeNull();
    expect(exec.tags()).toEqual(['index']);
    const st = await svc.status();
    expect(st.index).toMatchObject({ state: 'error', error: 'forge walk failed' });
    expect(st.mapScenes[W]).toMatchObject({ state: 'error' });
    expect(st.mapScenes[W].error).toMatch(/index job error: forge walk failed/);
  });
});

describe('AssetService on-demand assets', () => {
  it('concurrent ensureMapScene calls share one job', async () => {
    const { svc, exec } = setup();
    const refs = await Promise.all([svc.ensureMapScene(W), svc.ensureMapScene(W), svc.ensureMapScene(W2)]);
    expect(refs.map((r) => r?.worldId)).toEqual([W, W, W2]);
    expect(exec.tags().sort()).toEqual(['index', `mapScene:${W2}`, `mapScene:${W}`].sort());
  });

  it('rejects ids that are not U64 strings (no path traversal)', async () => {
    const { svc, exec } = setup();
    expect(await svc.ensureMapScene('../../evil')).toBeNull();
    expect(await svc.ensureCharacters(['..\\x', '12'])).toMatchObject({ '..\\x': null });
    await expect(svc.startJob({ kind: 'mapScene', key: 'a/b' })).rejects.toThrow(/worldId/);
    await expect(svc.startJob({ kind: 'characters', key: '1,../2' })).rejects.toThrow(/heroName/);
    await expect(svc.startJob({ kind: 'nope' as JobKind })).rejects.toThrow(/unknown job kind/);
    expect(exec.tags().every((t) => !t.includes('.'))).toBe(true);
  });

  it('surfaces build errors, backs off on demand, and retries on startJob', async () => {
    const { svc, exec, progress } = setup();
    exec.fail.set(`mapScene:${W}`, 'mapscene: not implemented');
    expect(await svc.ensureMapScene(W)).toBeNull();
    const st = await svc.status();
    expect(st.mapScenes[W]).toMatchObject({ state: 'error', error: 'mapscene: not implemented' });
    expect(
      progress.some((p) => p.key === W && p.state === 'error' && p.message === 'mapscene: not implemented'),
    ).toBe(true);
    // within the cooldown a second on-demand call doesn't hammer the worker
    expect(await svc.ensureMapScene(W)).toBeNull();
    expect(exec.tags().filter((t) => t === `mapScene:${W}`)).toHaveLength(1);
    // explicit retry
    exec.fail.clear();
    const { jobId } = await svc.startJob({ kind: 'mapScene', key: W });
    await svc.runner.idle();
    expect(svc.runner.get(jobId)?.state).toBe('done');
    expect(await svc.ensureMapScene(W)).not.toBeNull();
    expect((await svc.status()).mapScenes[W].state).toBe('done');
  });

  it('a failed rebuild still serves the previous (stale) build', async () => {
    const { svc, exec, settings } = setup();
    await svc.ensureMapScene(W);
    await svc['d'].settings.update({ assets: { textureTier: 4 } });
    expect(settings().assets.textureTier).toBe(4);
    exec.fail.set(`mapScene:${W}`, 'boom');
    expect(await svc.ensureMapScene(W)).toEqual({ worldId: W, manifestUrl: mapSceneUrl(W) });
    expect(exec.tags().filter((t) => t === `mapScene:${W}`)).toHaveLength(2);
  });

  it('characters: one job per round, only missing heroes, already-running heroes are awaited', async () => {
    const { svc, exec } = setup();
    const a = await svc.ensureCharacters(['2', '1', '1']);
    expect(a).toEqual({
      '1': { heroName: '1', manifestUrl: characterUrl('1') },
      '2': { heroName: '2', manifestUrl: characterUrl('2') },
    });
    expect(exec.tags()).toEqual(['index', 'characters:1,2']);
    const b = await svc.ensureCharacters(['2', '3']);
    expect(Object.keys(b).sort()).toEqual(['2', '3']);
    expect(exec.tags()).toEqual(['index', 'characters:1,2', 'characters:3']);

    exec.block.add('characters');
    const p1 = svc.ensureCharacters(['4', '5']);
    await until(() => exec.tags().includes('characters:4,5'));
    const p2 = svc.ensureCharacters(['5']);
    await sleep(20);
    exec.release('characters');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1['4']).not.toBeNull();
    expect(r2['5']).not.toBeNull();
    expect(exec.tags().filter((t) => t.startsWith('characters'))).toHaveLength(3);
    const st = await svc.status();
    expect(Object.keys(st.characters).sort()).toEqual(['1', '2', '3', '4', '5']);
    expect(st.characters['4'].state).toBe('done');
  });

  it('characters: a failing job still keeps heroes it finished', async () => {
    const { svc, exec } = setup();
    exec.fail.set('characters:7,8', 'hero 8 broke');
    const r = await svc.ensureCharacters(['7', '8']);
    // the fake writes no files when failing → both null, error in status
    expect(r).toEqual({ '7': null, '8': null });
    const st = await svc.status();
    expect(st.characters['8']).toMatchObject({ state: 'error', error: 'hero 8 broke' });
  });

  it('getSoundMap and getManifest build on demand and memoize', async () => {
    const { svc, exec } = setup();
    const map = await svc.getSoundMap();
    expect(map?.version).toBe(createMockSoundMap().version);
    expect(Object.keys(map?.recipes ?? {}).length).toBeGreaterThan(0);
    expect(await svc.getSoundMap()).toBe(map);
    const m = await svc.getManifest();
    expect(m).toMatchObject({ version: 1, fonts: [] });
    expect(exec.tags()).toEqual(['index', 'sound', 'ui']);
    const st = await svc.status();
    expect(st.sound.state).toBe('done');
    expect(st.ui.state).toBe('done');
  });

  it('autoExtract off: nothing is built on demand, explicit jobs still work', async () => {
    const { svc, exec } = setup({ autoExtract: false });
    expect(await svc.ensureMapScene(W)).toBeNull();
    expect(await svc.ensureCharacters(['1'])).toEqual({ '1': null });
    expect(exec.runs).toEqual([]);
    await svc.startJob({ kind: 'mapScene', key: W });
    await svc.runner.idle();
    expect(await svc.ensureMapScene(W)).not.toBeNull();
  });
});

describe('AssetService jobs over IPC', () => {
  it('startJob streams progress; duplicates share a job; cancelJob aborts the worker', async () => {
    const { svc, exec, progress } = setup();
    exec.block.add('mapScene');
    const { jobId } = await svc.startJob({ kind: 'mapScene', key: W });
    const dup = await svc.startJob({ kind: 'mapScene', key: W });
    expect(dup.jobId).toBe(jobId);
    await until(() => exec.tags().includes(`mapScene:${W}`));
    await until(() =>
      progress.some((p) => p.jobId === jobId && p.state === 'running' && p.phase === 'start'),
    );
    const st = await svc.status();
    expect(st.mapScenes[W]).toMatchObject({ state: 'running', jobId });
    expect(st.queue?.[0]).toMatchObject({ jobId, kind: 'mapScene', key: W, state: 'running' });
    svc.cancelJob(jobId);
    await svc.runner.idle();
    expect(exec.cancels).toBe(1);
    expect(progress.filter((p) => p.jobId === jobId).map((p) => p.state)).toEqual(
      expect.arrayContaining(['queued', 'running', 'cancelled']),
    );
    expect((await svc.status()).mapScenes[W].state).toBe('cancelled');
    expect(fs.existsSync(path.join(svc.cacheDir(), 'mapscene', W, '.r6-stamp.json'))).toBe(false);
  });

  it('a job cancelled before it reaches the worker never starts it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-19-slow-'));
    roots.push(root);
    const g = makeGameDir(root);
    const { svc, exec } = setup({
      detectGameDir: async () => {
        await sleep(30);
        return g;
      },
    });
    await svc.ensureMapScene(W); // index built
    const n = exec.runs.length;
    const { jobId } = await svc.startJob({ kind: 'ui' });
    svc.cancelJob(jobId); // runJob is still awaiting install detection
    await svc.runner.idle();
    await sleep(150); // an orphaned run would show up here
    expect(svc.runner.get(jobId)?.state).toBe('cancelled');
    expect(exec.runs).toHaveLength(n);
  });

  it('never stamps a leftover output the job did not rewrite', async () => {
    const { svc, exec, cacheDir } = setup();
    fs.mkdirSync(path.join(cacheDir, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'ui', 'manifest.json'), '{"version":1,"old":true}');
    exec.skipWrite.add('ui');
    expect(await svc.getManifest()).toMatchObject({ old: true }); // stale build still served
    const st = await svc.status();
    expect(st.ui).toMatchObject({ state: 'error' });
    expect(st.ui.error).toMatch(/without writing its output/);
    expect(fs.existsSync(path.join(cacheDir, 'ui', '.r6-stamp.json'))).toBe(false);
  });

  it('normalizes characters keys (trim, dedupe, sort)', () => {
    const { svc } = setup();
    expect(svc.normalizeRequest({ kind: 'characters', key: '20, 3,20 ,3' })).toEqual({
      kind: 'characters',
      key: '20,3',
      force: undefined,
    });
  });

  it('fresh assets complete without the worker unless forced', async () => {
    const { svc, exec } = setup();
    await svc.ensureMapScene(W);
    const n = exec.runs.length;
    const a = await svc.startJob({ kind: 'mapScene', key: W });
    await svc.runner.idle();
    expect(svc.runner.get(a.jobId)?.result).toEqual({ cached: true });
    expect(exec.runs).toHaveLength(n);
    const b = await svc.startJob({ kind: 'mapScene', key: W, force: true });
    await svc.runner.idle();
    expect(svc.runner.get(b.jobId)?.state).toBe('done');
    expect(exec.runs).toHaveLength(n + 1);
    expect(exec.runs.at(-1)?.force).toBe(true);
  });

  it('queued on-demand work is ordered map > characters > sound > ui', async () => {
    const { svc, exec } = setup();
    exec.block.add('index');
    const ui = svc.getManifest();
    await until(() => exec.tags().includes('index'));
    const sound = svc.getSoundMap();
    const chars = svc.ensureCharacters(['9']);
    const scene = svc.ensureMapScene(W);
    await sleep(20);
    exec.release('index');
    await Promise.all([ui, sound, chars, scene]);
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`, 'characters:9', 'sound', 'ui']);
  });

  it('on-demand requests jump ahead of background warm-up jobs', async () => {
    const { svc, exec } = setup();
    exec.block.add('index');
    await svc.warmup();
    await until(() => exec.tags().includes('index'));
    const scene = svc.ensureMapScene(W);
    await sleep(20);
    exec.release('index');
    await scene;
    await svc.runner.idle();
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`, 'ui', 'sound']);
  });
  it('a running warm-up job yields to on-demand map work, then runs again (unit 32 cold open)', async () => {
    const { svc, exec, logs } = setup();
    exec.block.add('ui');
    await svc.warmup();
    await until(() => exec.tags().includes('ui'));
    const scene = svc.ensureMapScene(W);
    exec.block.delete('ui');
    await scene;
    await svc.runner.idle();
    expect(exec.tags()).toEqual(['index', 'ui', `mapScene:${W}`, 'ui', 'sound']);
    expect(exec.cancels).toBe(1);
    expect(logs.some((l) => l.includes('warm-up ui job yields to on-demand mapScene'))).toBe(true);
    // the re-run ui job completed under its original id: one ui manifest, nothing left active
    expect(svc.runner.active()).toEqual([]);
    expect(
      svc.runner
        .list()
        .filter((j) => j.kind === 'ui')
        .map((j) => j.state),
    ).toEqual(['done']);
  });

  it('an on-demand sound job yields too, and its waiter still gets the result', async () => {
    const { svc, exec } = setup();
    exec.block.add('sound');
    const sound = svc.getSoundMap();
    await until(() => exec.tags().includes('sound'));
    const scene = svc.ensureMapScene(W);
    exec.block.delete('sound');
    await Promise.all([sound, scene]);
    expect(exec.tags()).toEqual(['index', 'sound', `mapScene:${W}`, 'sound']);
    expect(exec.cancels).toBe(1);
    expect(await sound).toBeTruthy();
  });

  it('a job past 60 % of its phase is not preempted', async () => {
    const { svc, exec } = setup();
    exec.block.add('ui');
    exec.startDone.set('ui', 2);
    await svc.warmup();
    await until(() => exec.tags().includes('ui'));
    const scene = svc.ensureMapScene(W);
    await sleep(20);
    expect(exec.cancels).toBe(0);
    exec.release('ui');
    exec.block.delete('ui');
    await scene;
    expect(exec.tags().slice(0, 3)).toEqual(['index', 'ui', `mapScene:${W}`]);
  });
});

describe('AssetService cache management', () => {
  it('reports sizes and clears a cache kind, cancelling its running jobs first', async () => {
    const { svc, exec, cacheDir } = setup();
    await svc.ensureMapScene(W);
    await svc.getSoundMap();
    const st = await svc.status();
    expect(st.cacheByKind?.mapscene).toBeGreaterThan(1000);
    expect(st.cacheByKind?.index).toBeGreaterThan(0);
    expect(st.cacheBytes).toBe(Object.values(st.cacheByKind ?? {}).reduce((a, b) => a + b, 0));

    exec.block.add('mapScene');
    const pending = svc.ensureMapScene(W2);
    await until(() => exec.tags().includes(`mapScene:${W2}`));
    await svc.clearCache('mapscene');
    expect(await pending).toBeNull();
    expect(exec.cancels).toBe(1);
    expect(fs.existsSync(path.join(cacheDir, 'mapscene'))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'sound', 'soundmap.json'))).toBe(true);
    const after = await svc.status();
    expect(after.cacheByKind?.mapscene).toBe(0);
    expect(after.mapScenes[W]?.state ?? 'idle').toBe('idle');
    expect(after.mapScenes[W2]?.state).toBe('cancelled');

    await svc.clearCache('all');
    expect(fs.existsSync(path.join(cacheDir, 'sound'))).toBe(false);
    expect(fs.existsSync(svc.indexPath())).toBe(true); // the index is kept
    await expect(svc.clearCache('index' as 'ui')).rejects.toThrow(/unknown cache/);
  });
});

describe('AssetService Oodle', () => {
  it('setOodlePath validates by loading and only saves a usable DLL', async () => {
    const { svc, settings, oodle } = setup();
    await expect(svc.setOodlePath('D:\\bad\\oo2core_9_win64.dll')).rejects.toThrow(/Not a usable Oodle DLL/);
    expect(settings().assets.oodlePath).toBeUndefined();
    const good = 'D:\\Games\\X\\oo2core_9_win64.dll';
    const st = await svc.setOodlePath(good);
    expect(settings().assets.oodlePath).toBe(good);
    expect(st.oodle).toMatchObject({ path: good, found: true, ok: true, source: 'settings' });
    expect(oodle.probes).toContain(good);
    const cleared = await svc.setOodlePath(null);
    expect(settings().assets.oodlePath).toBe('');
    expect(cleared.oodle.path).toBe(DLL);
  });

  it('findOodle picks up a DLL installed after startup', async () => {
    let installed = false;
    const backend: OodleBackend = {
      find: async () => (installed ? [{ path: DLL, source: 'steam', version: 8, size: 1234 }] : []),
      probe: async (p) => ({ path: p, ok: true, version: 8, size: 1234 }),
    };
    const { svc } = setup({ oodle: backend });
    expect((await svc.status()).oodle.found).toBe(false);
    installed = true;
    const c = await svc.findOodle();
    expect(c[0]).toMatchObject({ path: DLL, ok: true });
    expect((await svc.status()).oodle).toMatchObject({ found: true, path: DLL });
    expect((await svc.canExtract()).ok).toBe(true);
  });

  it('findOodle lists candidates with sizes/versions and validation results', async () => {
    const { svc } = setup();
    await svc.status(); // resolves + probes the best candidate
    const c = await svc.findOodle();
    expect(c[0]).toMatchObject({ path: DLL, version: 8, size: 1234, ok: true, source: 'steam' });
  });
});

describe('AssetService: map world not in the game files (unit 108)', () => {
  /** A fresh index of the fake install that holds `uids`, with a map package forge that names world 1. */
  function indexWith(
    svc: AssetService,
    gameDir: string,
    uids: bigint[],
    extra: Record<string, unknown> = {},
  ) {
    fs.writeFileSync(path.join(gameDir, 'datapc64_pvp02_bank.forge'), 'bank');
    writeUidIndex(svc.indexPath(), {
      uids,
      forges: listForgeStats(gameDir).map((f) => ({
        ...f,
        ...(f.name.includes('bank') ? { packageWorldId: '1' } : {}),
        ...((extra[f.name] as object) ?? {}),
      })),
      oodle: extra.oodle as string | undefined,
    });
  }

  it('a map the build does not have fails before the worker, in words', async () => {
    const { svc, exec, gameDir, logs } = setup();
    indexWith(svc, gameDir, [1n]);
    expect((await svc.indexInfo()).state).toBe('fresh');
    expect(await svc.ensureMapScene(W)).toBeNull();
    expect(exec.tags()).toEqual([]);
    const err = (await svc.status()).mapScenes[W].error ?? '';
    expect(err).toMatch(/^Clubhouse is not in the game files of /);
    expect(err).not.toMatch(/0x|kind/i);
    expect(logs.some((l) => l.startsWith(`mapScene ${W}: Clubhouse is not in the game files`))).toBe(true);
    // the World in the index: built as before
    indexWith(svc, gameDir, [1n, BigInt(W)]);
    const { jobId } = await svc.startJob({ kind: 'mapScene', key: W });
    await svc.runner.idle();
    expect(svc.runner.get(jobId)?.state).toBe('done');
    expect(exec.tags()).toEqual([`mapScene:${W}`]);
  });

  it("the worker's World errors reach the user as words, never as a type id", async () => {
    const { svc, exec } = setup();
    exec.fail.set(`mapScene:${W}`, new WorldNotFoundError(W, 'wrong-kind', { kind: 0xb4f9751b }).message);
    expect(await svc.ensureMapScene(W)).toBeNull();
    const err = (await svc.status()).mapScenes[W].error ?? '';
    expect(err).toMatch(/^Clubhouse is stored in a format this version of the app cannot read: .* Update R6/);
    expect(err).not.toMatch(/0x/i);
    // any other error passes through as before
    exec.fail.set(`mapScene:${W2}`, 'ENOSPC: no space left on device');
    expect(await svc.ensureMapScene(W2)).toBeNull();
    expect((await svc.status()).mapScenes[W2].error).toBe('ENOSPC: no space left on device');
  });

  it('an unreadable World (forges changed under the worker) reopens the game files and builds once more', async () => {
    const { svc, exec } = setup();
    await svc.ensureMapScene(W2); // the index (its build resets the worker too)
    const resets = exec.resets;
    exec.fail.set(`mapScene:${W}`, new WorldNotFoundError(W, 'unreadable', { cause: 'bad TOC' }).message);
    exec.reset = async () => {
      exec.resets++;
      exec.fail.clear();
    };
    expect(await svc.ensureMapScene(W)).toEqual({ worldId: W, manifestUrl: mapSceneUrl(W) });
    expect(exec.tags()).toEqual(['index', `mapScene:${W2}`, `mapScene:${W}`, `mapScene:${W}`]);
    expect(exec.resets).toBe(resets + 1);
  });

  it('an index that left tables out with another DLL is stale; with the same DLL it is explained', async () => {
    const { svc, exec, gameDir } = setup();
    await svc.status(); // resolves the DLL jobs use (oo2core_8_win64.dll)
    const PKG = 'datapc64_pvp04_clubhouse_mod.forge';
    fs.writeFileSync(path.join(gameDir, PKG), 'clubhouse');
    const gaps = {
      [PKG]: { packageWorldId: W, skipped: 4, skipError: 'Oodle: chunk 0 decompressed 0 of 28' },
      'datapc64.forge': { skipped: 1 },
    };
    indexWith(svc, gameDir, [1n], { ...gaps, oodle: 'oo2core_5_win64.dll' });
    expect(await svc.indexInfo()).toMatchObject({
      state: 'stale',
      incomplete: {
        forges: 2,
        tables: 5,
        oodle: 'oo2core_5_win64.dll',
        error: 'Oodle: chunk 0 decompressed 0 of 28',
      },
    });
    // the same DLL: fresh (walking again would fail the same way); the worker walks the package again and fails
    indexWith(svc, gameDir, [1n], { ...gaps, oodle: 'oo2core_8_win64.dll' });
    expect((await svc.indexInfo()).state).toBe('fresh');
    exec.fail.set(`mapScene:${W}`, new WorldNotFoundError(W, 'not-indexed').message);
    expect(await svc.ensureMapScene(W)).toBeNull();
    expect(exec.tags()).toEqual([`mapScene:${W}`]);
    expect((await svc.status()).mapScenes[W].error).toBe(
      'Clubhouse is missing from the game file index: 4 tables in 1 game file could not be read with oo2core_8_win64.dll. Rebuild the game file index in Settings › Assets; if this stays, choose another Oodle DLL there',
    );
  });

  it('a failed pre-check keeps the stamp of a scene built before', async () => {
    const { svc, exec, gameDir, cacheDir } = setup();
    indexWith(svc, gameDir, [1n, BigInt(W)]);
    expect(await svc.ensureMapScene(W)).not.toBeNull();
    const stamp = path.join(cacheDir, 'mapscene', W, STAMP_FILE);
    expect(fs.existsSync(stamp)).toBe(true);
    // the World is gone from the index (another build's files): a forced rebuild fails before touching the scene
    indexWith(svc, gameDir, [1n]);
    const { jobId } = await svc.startJob({ kind: 'mapScene', key: W, force: true });
    await svc.runner.idle();
    expect(svc.runner.get(jobId)?.error).toMatch(/^Clubhouse is not in the game files of /);
    expect(fs.existsSync(stamp)).toBe(true);
    expect(exec.tags()).toEqual([`mapScene:${W}`]);
  });

  it('diagnose reports the build, the DLL, the index gaps and the World', async () => {
    const { svc, gameDir } = setup();
    indexWith(svc, gameDir, [1n, BigInt(W)]);
    const d = await svc.diagnose({ worldId: W });
    expect(d).toMatchObject({
      buildKey: 'live',
      oodle: { file: 'oo2core_8_win64.dll', version: 8, ok: true },
      index: { state: 'fresh', entries: 2, forges: 3 },
      world: {
        worldId: W,
        inIndex: true,
        packageForges: [],
        precheck: 'proceed (indexed)',
        cache: 'missing',
      },
    });
    expect((await svc.diagnose({ buildKey: 'nope' })).error).toBeTruthy();
  });
});

describe('AssetService Oodle floor (unit 108)', () => {
  const OLD = 'C:\\Games\\Old\\oo2core_5_win64.dll';
  it('never picks or saves a DLL older than Oodle 2.6', async () => {
    const backend: OodleBackend & { probes: string[] } = {
      probes: [],
      find: async () => [
        { path: OLD, source: 'steam', version: 5, size: 1 },
        { path: DLL, source: 'steam', version: 8, size: 1234 },
      ],
      probe: async (p) => {
        backend.probes.push(p);
        return { path: p, ok: true, version: 8, size: 1234 };
      },
    };
    const { svc, settings } = setup({ oodle: backend });
    expect((await svc.status()).oodle).toMatchObject({ path: DLL, ok: true });
    expect(backend.probes).not.toContain(OLD);
    await expect(svc.setOodlePath(OLD)).rejects.toThrow(
      /Not a usable Oodle DLL \(Oodle v5 \(oo2core_5\) is too old/,
    );
    expect(settings().assets.oodlePath).toBeUndefined();
  });

  it('only a too-old DLL: no extraction, and the reason says so', async () => {
    const backend: OodleBackend = {
      find: async () => [{ path: OLD, source: 'steam', version: 5, size: 1 }],
      probe: async (p) => ({ path: p, ok: true, version: 5, size: 1 }),
    };
    const { svc, exec } = setup({ oodle: backend });
    const st = await svc.status();
    expect(st.oodle.ok).toBe(false);
    expect(st.oodle.error).toMatch(/too old for Siege X/);
    expect(await svc.ensureMapScene(W)).toBeNull();
    expect(exec.runs).toEqual([]);
  });
});

describe('AssetService mock mode', () => {
  it('writes the mock MapScene/characters, serves the mock soundmap and runs mock jobs with progress', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-19-mock-'));
    roots.push(root);
    const cacheDir = path.join(root, 'cache');
    const progress: ExtractionProgress[] = [];
    const svc = new AssetService({
      mock: true,
      cacheDir: () => cacheDir,
      settings: { get: () => defaultSettings(), update: async () => defaultSettings() },
      detectGameDir: async () => undefined,
      executor: mockExecutor({ stepMs: 5 }),
      oodle: fakeOodle(false),
      emit: (e, p) => {
        if (e === 'assets:progress') progress.push(p as ExtractionProgress);
      },
      log: () => undefined,
      runner: { progressIntervalMs: 0 },
    });
    expect(await svc.ensureMapScene('123')).toEqual({
      worldId: MOCK_WORLD_ID,
      manifestUrl: mapSceneUrl(MOCK_WORLD_ID),
    });
    expect(fs.existsSync(path.join(cacheDir, 'mapscene', MOCK_WORLD_ID, 'manifest.json'))).toBe(true);
    const chars = await svc.ensureCharacters(['423855929']);
    expect(chars['423855929']?.manifestUrl).toBe(characterUrl('423855929'));
    expect(await svc.getSoundMap()).toEqual(createMockSoundMap());
    expect(await svc.getManifest()).toBeNull();
    expect(await svc.findOodle()).toEqual([]);
    const st = await svc.status();
    expect(st.sound.state).toBe('done');
    expect(st.mapScenes[MOCK_WORLD_ID].state).toBe('done');
    expect(st.characters['423855929'].state).toBe('done');

    const { jobId } = await svc.startJob({ kind: 'mapScene', key: MOCK_WORLD_ID });
    await svc.runner.idle();
    const mine = progress.filter((p) => p.jobId === jobId);
    expect(mine[0].state).toBe('queued');
    expect(mine.filter((p) => p.state === 'running').length).toBeGreaterThan(3);
    expect(mine.at(-1)).toMatchObject({ state: 'done', kind: 'mapScene' });

    const c = await svc.startJob({ kind: 'characters', key: '1,2' });
    await until(() => progress.some((p) => p.jobId === c.jobId && p.state === 'running'));
    svc.cancelJob(c.jobId);
    await svc.runner.idle();
    expect(progress.filter((p) => p.jobId === c.jobId).at(-1)?.state).toBe('cancelled');
  });
});

describe('AssetService demand tokens (unit 97)', () => {
  const H = ['11', '22'];
  const stateOf = (svc: AssetService, kind: JobKind, key?: string) =>
    svc.runner
      .list()
      .filter((j) => j.kind === kind && (key === undefined || j.key === key))
      .map((j) => j.state);

  it('closing the player drops its queued jobs and keeps the running one as cache warm-up', async () => {
    const { svc, exec, logs } = setup();
    exec.block.add('mapScene');
    const scene = svc.ensureMapScene(W, { demand: 'A' });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    const chars = svc.ensureCharacters(H, { demand: 'A' });
    await until(() => svc.runner.findActive('characters', H.join(',')) !== undefined);
    svc.releaseDemand('A');
    expect(stateOf(svc, 'characters')).toEqual(['cancelled']);
    const run = svc.runner.findActive('mapScene', W);
    expect(run?.state).toBe('running');
    expect(run?.priority).toBe(0);
    expect(svc.demand.abandoned(run?.jobId ?? '')).toBe(true);
    // the map finishes (nothing newer waits), its waiter still gets it; the characters were never built
    exec.release('mapScene');
    expect((await scene)?.worldId).toBe(W);
    expect(await chars).toEqual({ '11': null, '22': null });
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`]);
    expect(logs.some((l) => /abandoned characters job .* dropped/.test(l))).toBe(true);
    expect(logs.some((l) => /abandoned mapScene job .* continues as cache warm-up/.test(l))).toBe(true);
  });

  it("a running abandoned map yields to the next replay's map", async () => {
    const { svc, exec, logs } = setup();
    exec.block.add('mapScene');
    const first = svc.ensureMapScene(W, { demand: 'A' });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    svc.releaseDemand('A');
    const second = svc.ensureMapScene(W2, { demand: 'B' });
    await until(() => exec.tags().includes(`mapScene:${W2}`));
    expect(exec.cancels).toBe(1);
    expect(
      logs.some((l) => /abandoned mapScene job .* cancelled: the next replay needs another mapScene/.test(l)),
    ).toBe(true);
    exec.block.delete('mapScene');
    exec.release('mapScene');
    expect((await second)?.worldId).toBe(W2);
    expect(await first).toBeNull();
    expect(stateOf(svc, 'mapScene', W)).toEqual(['cancelled']);
  });

  it('an abandoned map in its writing phases finishes before the next map', async () => {
    const { svc, exec } = setup();
    exec.block.add('mapScene');
    exec.startPhase.set('mapScene', 'pack');
    const first = svc.ensureMapScene(W, { demand: 'A' });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    svc.releaseDemand('A');
    const second = svc.ensureMapScene(W2, { demand: 'B' });
    await sleep(20);
    expect(exec.cancels).toBe(0);
    exec.block.delete('mapScene');
    exec.release('mapScene');
    expect((await first)?.worldId).toBe(W);
    expect((await second)?.worldId).toBe(W2);
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`, `mapScene:${W2}`]);
  });

  it('a job another session or an untagged request still waits for is left alone', async () => {
    const { svc, exec } = setup();
    exec.block.add('mapScene');
    const a = svc.ensureMapScene(W, { demand: 'A' });
    const b = svc.ensureMapScene(W, { demand: 'B' });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    const job = svc.runner.findActive('mapScene', W);
    svc.releaseDemand('A');
    expect(svc.demand.abandoned(job?.jobId ?? '')).toBe(false);
    expect(job?.priority).toBeGreaterThan(0);
    // pinned by a request without a token
    const plain = svc.ensureCharacters(H);
    const tagged = svc.ensureCharacters(H, { demand: 'C' });
    await until(() => svc.runner.findActive('characters', H.join(',')) !== undefined);
    svc.releaseDemand('C');
    expect(svc.runner.findActive('characters', H.join(','))?.state).toBe('queued');
    exec.block.delete('mapScene');
    exec.release('mapScene');
    await Promise.all([a, b, plain, tagged]);
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`, `characters:${H.join(',')}`]);
  });

  it('re-opening joins the abandoned running job and makes it wanted again', async () => {
    const { svc, exec } = setup();
    exec.block.add('mapScene');
    const first = svc.ensureMapScene(W, { demand: 'A' });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    svc.releaseDemand('A');
    const again = svc.ensureMapScene(W, { demand: 'B' });
    await until(() => (svc.runner.findActive('mapScene', W)?.priority ?? 0) > 0);
    const job = svc.runner.findActive('mapScene', W);
    expect(svc.demand.abandoned(job?.jobId ?? '')).toBe(false);
    // so a third replay's demand does not preempt it
    const chars = svc.ensureCharacters(H, { demand: 'B' });
    await sleep(20);
    expect(exec.cancels).toBe(0);
    exec.block.delete('mapScene');
    exec.release('mapScene');
    expect((await first)?.worldId).toBe(W);
    expect((await again)?.worldId).toBe(W);
    await chars;
    expect(exec.tags().filter((t) => t.startsWith('mapScene'))).toEqual([`mapScene:${W}`]);
  });

  it('a late request of a closed session starts no job', async () => {
    const { svc, exec } = setup();
    svc.releaseDemand('A');
    expect(await svc.ensureMapScene(W, { demand: 'A' })).toBeNull();
    expect(await svc.ensureCharacters(H, { demand: 'A' })).toEqual({ '11': null, '22': null });
    expect(await svc.ensureGadgets(['123'], { demand: 'A' })).toEqual({ '123': null });
    expect(exec.tags()).toEqual([]);
    // unknown tokens and junk are a no-op
    svc.releaseDemand('');
    svc.releaseDemand(undefined as unknown as string);
    expect(await svc.ensureMapScene(W, { demand: 'B' })).toMatchObject({ worldId: W });
  });

  it('index jobs are never dropped by a release', async () => {
    const { svc, exec } = setup();
    exec.block.add('index');
    const scene = svc.ensureMapScene(W, { demand: 'A' });
    await until(() => exec.tags().includes('index'));
    svc.releaseDemand('A');
    // the queued map is dropped, the running index goes on
    expect(stateOf(svc, 'mapScene', W)).toEqual(['cancelled']);
    expect(svc.runner.findActive('index')?.state).toBe('running');
    exec.release('index');
    expect(await scene).toBeNull();
    await svc.runner.idle();
    expect(stateOf(svc, 'index')).toEqual(['done']);
    expect(svc.demand.size).toEqual({ jobs: 0, tokens: 0 });
  });

  it("another kind's request never cancels an abandoned map: the next replay's map request may join it", async () => {
    const { svc, exec } = setup();
    exec.block.add('mapScene');
    const first = svc.ensureMapScene(W, { demand: 'A' });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    svc.releaseDemand('A');
    // the next replay (same map) asks for its operators before its map request arrives
    const chars = svc.ensureCharacters(H, { demand: 'B' });
    await until(() => svc.runner.findActive('characters', H.join(',')) !== undefined);
    expect(exec.cancels).toBe(0);
    const again = svc.ensureMapScene(W, { demand: 'B' });
    await until(() => (svc.runner.findActive('mapScene', W)?.priority ?? 0) > 0);
    exec.block.delete('mapScene');
    exec.release('mapScene');
    expect((await first)?.worldId).toBe(W);
    expect((await again)?.worldId).toBe(W);
    await chars;
    expect(exec.tags().filter((t) => t.startsWith('mapScene'))).toEqual([`mapScene:${W}`]);
  });

  it("a next replay whose map is built already cancels a closed session's other map build", async () => {
    const { svc, exec, logs } = setup();
    expect(await svc.ensureMapScene(W2)).toMatchObject({ worldId: W2 });
    exec.block.add('mapScene');
    const first = svc.ensureMapScene(W, { demand: 'A' });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    svc.releaseDemand('A');
    expect(await svc.ensureMapScene(W2, { demand: 'B' })).toMatchObject({ worldId: W2 });
    expect(exec.cancels).toBe(1);
    exec.block.delete('mapScene');
    exec.release('mapScene');
    expect(await first).toBeNull();
    expect(stateOf(svc, 'mapScene', W)).toEqual(['cancelled']);
    expect(logs.filter((l) => /abandoned mapScene job .* cancelled/.test(l))).toHaveLength(1);
  });

  it('a session that closed while its request was on its way leaves no job behind', async () => {
    const { svc, exec, logs } = setup();
    exec.block.add('mapScene');
    const scene = svc.ensureMapScene(W, { demand: 'B' }); // keeps the runner busy
    await until(() => exec.tags().includes(`mapScene:${W}`));
    svc.releaseDemand('A');
    // what ensureCharacters / ensureGadgets / attachments do after their awaits, for a token released meanwhile
    const h = await svc.submit({ kind: 'characters', key: H.join(',') }, PRIORITY.demand + 3, { token: 'A' });
    expect(svc.runner.get(h.jobId)?.state).toBe('cancelled');
    await expect(h.promise).rejects.toBeInstanceOf(JobCancelledError);
    expect(logs.some((l) => /abandoned characters job .* dropped from the queue/.test(l))).toBe(true);
    // the same for a job a live session waits for: it stays as it was
    const live = svc.runner.findActive('mapScene', W);
    const before = live?.priority;
    const j = await svc.submit({ kind: 'mapScene', key: W }, PRIORITY.demand + 4, { token: 'A' });
    expect(j.jobId).toBe(live?.jobId);
    expect(svc.runner.get(j.jobId)).toMatchObject({ state: 'running', priority: before });
    expect(exec.cancels).toBe(0);
    exec.block.delete('mapScene');
    exec.release('mapScene');
    expect((await scene)?.worldId).toBe(W);
  });

  it('Settings jobs are pinned; a renderer reload releases every session', async () => {
    const { svc, exec } = setup();
    exec.block.add('mapScene');
    const { jobId } = await svc.startJob({ kind: 'mapScene', key: W });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    const viaPlayer = svc.ensureMapScene(W, { demand: 'A' });
    const chars = svc.ensureCharacters(H, { demand: 'B' });
    await until(() => svc.demand.size.tokens === 2);
    svc.releaseAllDemand();
    expect(svc.runner.get(jobId)?.state).toBe('running');
    expect(svc.demand.abandoned(jobId)).toBe(false);
    expect(stateOf(svc, 'characters')).toEqual(['cancelled']);
    exec.block.delete('mapScene');
    exec.release('mapScene');
    expect((await viaPlayer)?.worldId).toBe(W);
    expect(await chars).toEqual({ '11': null, '22': null });
    expect(svc.demand.size.tokens).toBe(0);
  });
});

describe('AssetService attachment failures (unit 124)', () => {
  it('names the extraction step for keys without a model, and nothing for built ones', async () => {
    const off = setup({ autoExtract: false });
    expect(await off.svc.attachmentFailures(['445716566863', 'x'])).toEqual({
      '445716566863': 'automatic extraction is off (Settings › Assets)',
      x: 'not an attachment id (x)',
    });
    const dir = path.join(off.cacheDir, 'attachments', '445716566863');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
    expect(await off.svc.attachmentFailures(['445716566863'])).toEqual({});
    const none = setup({ noOodle: true });
    expect((await none.svc.attachmentFailures(['445716566863']))['445716566863']).toMatch(
      /^cannot extract: No Oodle DLL/,
    );
  });
});
