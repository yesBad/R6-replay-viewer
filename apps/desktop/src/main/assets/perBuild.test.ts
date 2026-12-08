/**
 * Unit 77: the asset service per game build — separate caches and indexes per build, the live install's layout
 * unchanged, dedupe across builds, partial downloads, cache hygiene. Uses a fake extract executor (no Oodle).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attachmentUrl,
  characterUrl,
  defaultSettings,
  type GameBuild,
  gadgetUrl,
  type JobKind,
  type JobRequest,
  mapSceneUrl,
  mergeSettings,
  type Settings,
} from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { fingerprintOf, listForgeStats, STAMP_FILE } from './cache';
import type { ExtractExecutor, JobEnv } from './executors';
import { dedupeKey, type RunnableJob, type WorkerProgress } from './jobRunner';
import type { OodleBackend } from './oodle';
import { AssetService, type AssetServiceDeps } from './service';
import { makeGameDir, writeTestIndex } from './testing';

const W = '407193663917';
const W2 = '409325881472';
const H = '423855929';
const OLD = '10030685';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await sleep(5);
  }
}

/** Fake extract worker: records runs (with their env) and writes what runJob would write, into env.cacheDir. */
class FakeExtract implements ExtractExecutor {
  runs: { req: JobRequest; env: JobEnv }[] = [];
  block = new Set<JobKind>();
  fail = new Map<string, string>();
  private held: (() => void)[] = [];

  tags(): string[] {
    return this.runs.map(
      (r) => `${r.req.kind}${r.req.buildKey ? `@${r.req.buildKey}` : ''}${r.req.key ? `:${r.req.key}` : ''}`,
    );
  }

  release(): void {
    for (const r of this.held.splice(0)) r();
  }

  async run(job: RunnableJob, env: JobEnv, onProgress: (p: WorkerProgress) => void): Promise<unknown> {
    const { kind, key } = job.req;
    this.runs.push({ req: job.req, env });
    onProgress({ phase: 'start', done: 0, total: 2 });
    if (this.block.has(kind)) await new Promise<void>((r) => this.held.push(r));
    const err = this.fail.get(`${kind}:${key ?? ''}`);
    if (err) throw new Error(`${err}\n    at fake (worker.ts:1)`);
    const write = (rel: string, data: string) => {
      const f = path.join(env.cacheDir, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, data);
    };
    switch (kind) {
      case 'index':
        writeTestIndex(env.indexPath, env.gameDir, 7);
        break;
      case 'ui':
        write('ui/manifest.json', JSON.stringify({ fonts: [{ url: 'r6asset://cache/ui/fonts/a.otf' }] }));
        break;
      case 'mapScene':
        write(`mapscene/${key}/geometry.bin`, 'g'.repeat(100));
        write(`mapscene/${key}/manifest.json`, JSON.stringify({ worldId: key, geometry: 'geometry.bin' }));
        break;
      case 'characters':
        // like @r6/forge buildCharacter: absolute live-layout URLs in the manifest
        for (const h of (key ?? '').split(','))
          write(
            `characters/${h}/manifest.json`,
            JSON.stringify({ heroName: h, body: { url: characterUrl(h, 'body.glb') } }),
          );
        break;
      case 'gadgets':
        for (const u of (key ?? '').split(','))
          write(`gadgets/${u}/manifest.json`, JSON.stringify({ url: gadgetUrl(u, 'model.glb') }));
        break;
      case 'attachments':
        for (const u of (key ?? '').split(','))
          write(`attachments/${u}/manifest.json`, JSON.stringify({ uid: u }));
        break;
      case 'sound':
        write('sound/soundmap.json', '{}');
        break;
    }
    onProgress({ phase: 'done', done: 2, total: 2 });
    return { ok: kind };
  }

  async cancel(): Promise<void> {}
  async reset(): Promise<void> {}
}

const oodle: OodleBackend = {
  find: async () => [{ path: 'C:\\x\\oo2core_8_win64.dll', source: 'steam', version: 8, size: 1 }],
  probe: async (p) => ({ path: p, ok: true, version: 8, size: 1 }),
};

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** A downloaded build folder with forges (default: two). */
function makeBuildDir(
  root: string,
  key: string,
  forges = ['datapc64.forge', 'datapc64_merged_bnk_textures3.forge'],
) {
  const g = path.join(root, 'depot', key);
  fs.mkdirSync(g, { recursive: true });
  for (const f of forges) fs.writeFileSync(path.join(g, f), `${key}:${f}`);
  return g;
}

function setup(o: Partial<AssetServiceDeps> & { builds?: GameBuild[]; mock?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-77-'));
  roots.push(root);
  const gameDir = makeGameDir(root);
  const cacheDir = path.join(root, 'cache');
  const oldDir = makeBuildDir(root, OLD);
  let builds: GameBuild[] = o.builds ?? [
    { key: 'live', label: 'Steam install', source: 'steam', gameDir, complete: true },
    {
      key: OLD,
      label: 'Y11S3 · 10030685 (downloaded)',
      source: 'depot',
      gameDir: oldDir,
      complete: true,
      scopes: ['all'],
    },
  ];
  let settings: Settings = defaultSettings();
  const exec = new FakeExtract();
  const logs: string[] = [];
  const svc = new AssetService({
    mock: o.mock ?? false,
    cacheDir: () => cacheDir,
    settings: {
      get: () => settings,
      update: async (p) => {
        settings = mergeSettings(settings, p);
        return settings;
      },
    },
    detectGameDir: async () => gameDir,
    listBuilds: async () => builds,
    executor: exec,
    oodle,
    emit: () => undefined,
    log: (m) => logs.push(m),
    runner: { retryDelayMs: 5, progressIntervalMs: 5 },
    statusDebounceMs: 5,
    installCacheMs: 0,
    ...o,
  });
  return {
    svc,
    exec,
    logs,
    root,
    gameDir,
    oldDir,
    cacheDir,
    setBuilds: (b: GameBuild[]) => {
      builds = b;
    },
  };
}

/** Every file under dir (relative, forward slashes), sorted. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out.sort();
}

describe('unit 77: two builds, separate caches and indexes', () => {
  it('builds each build from its own game dir into its own cache, index first', async () => {
    const { svc, exec, cacheDir, gameDir, oldDir } = setup();
    const live = await svc.ensureMapScene(W);
    const old = await svc.ensureMapScene(W, { buildKey: OLD });
    expect(live).toEqual({ worldId: W, manifestUrl: mapSceneUrl(W) });
    expect(old).toEqual({
      worldId: W,
      manifestUrl: `r6asset://cache/builds/${OLD}/mapscene/${W}/manifest.json`,
    });
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`, `index@${OLD}`, `mapScene@${OLD}:${W}`]);

    const buildCache = path.join(cacheDir, 'builds', OLD);
    const [liveIdx, liveMap, oldIdx, oldMap] = exec.runs.map((r) => r.env);
    expect(liveIdx).toMatchObject({
      gameDir,
      cacheDir,
      indexPath: path.join(cacheDir, 'index', 'forge-index.bin'),
    });
    expect(liveMap).toEqual(liveIdx);
    expect(oldIdx).toMatchObject({
      gameDir: oldDir,
      cacheDir: buildCache,
      indexPath: path.join(buildCache, 'index', 'forge-index.bin'),
    });
    expect(oldMap).toEqual(oldIdx);
    expect(svc.indexPath(OLD)).toBe(oldIdx.indexPath);
    expect(svc.indexPath()).toBe(liveIdx.indexPath);

    // each index lists its own build's forges
    expect(tree(buildCache)).toEqual([
      'index/forge-index.bin',
      `mapscene/${W}/.r6-stamp.json`,
      `mapscene/${W}/geometry.bin`,
      `mapscene/${W}/manifest.json`,
    ]);
    expect((await svc.indexInfo(OLD)).state).toBe('fresh');
    expect((await svc.indexInfo()).state).toBe('fresh');

    // both cached: nothing runs again
    await svc.ensureMapScene(W);
    await svc.ensureMapScene(W, { buildKey: OLD });
    expect(exec.runs).toHaveLength(4);
  });

  it('reports each build separately; the top-level fields stay the live install', async () => {
    const { svc, cacheDir, oldDir } = setup();
    await svc.ensureMapScene(W2);
    const liveBytes = (await svc.status()).cacheByKind?.mapscene;
    await svc.ensureMapScene(W, { buildKey: OLD });
    await svc.ensureCharacters([H], { buildKey: OLD });
    const st = await svc.status();
    expect(Object.keys(st.mapScenes)).toEqual([W2]);
    expect(st.characters).toEqual({});
    expect(st.cacheByKind?.mapscene).toBeGreaterThan(0);
    const b = st.builds?.[OLD];
    expect(b).toMatchObject({
      buildKey: OLD,
      label: 'Y11S3 · 10030685 (downloaded)',
      gameDir: oldDir,
      cacheDir: path.join(cacheDir, 'builds', OLD),
      forges: 2,
      scopes: ['all'],
      index: { state: 'done', entries: 7 },
    });
    expect(Object.keys(b?.mapScenes ?? {})).toEqual([W]);
    expect(b?.mapScenes[W].state).toBe('done');
    expect(b?.characters[H].state).toBe('done');
    expect(b?.cacheBytes).toBeGreaterThan(100);
    expect(b?.orphan).toBeUndefined();
    expect(b?.error).toBeUndefined();
    // live cache size does not count other builds
    expect(st.cacheByKind?.mapscene).toBe(liveBytes);
  });

  it('refs of every kind point into the build folder, manifests with live URLs are relocated', async () => {
    const { svc, cacheDir } = setup();
    const chars = await svc.ensureCharacters([H], { buildKey: OLD });
    const gadgets = await svc.ensureGadgets(['77'], { buildKey: OLD });
    const atts = await svc.ensureAttachments(['55'], { buildKey: OLD });
    expect(chars[H]?.manifestUrl).toBe(`r6asset://cache/builds/${OLD}/characters/${H}/manifest.json`);
    expect(gadgets['77']?.manifestUrl).toBe(`r6asset://cache/builds/${OLD}/gadgets/77/manifest.json`);
    expect(atts['55']?.manifestUrl).toBe(`r6asset://cache/builds/${OLD}/attachments/55/manifest.json`);
    const m = JSON.parse(
      fs.readFileSync(path.join(cacheDir, 'builds', OLD, 'characters', H, 'manifest.json'), 'utf8'),
    );
    expect(m.body.url).toBe(`r6asset://cache/builds/${OLD}/characters/${H}/body.glb`);
    const g = JSON.parse(
      fs.readFileSync(path.join(cacheDir, 'builds', OLD, 'gadgets', '77', 'manifest.json'), 'utf8'),
    );
    expect(g.url).toBe(`r6asset://cache/builds/${OLD}/gadgets/77/model.glb`);

    // live: untouched
    const liveChars = await svc.ensureCharacters([H]);
    expect(liveChars[H]?.manifestUrl).toBe(characterUrl(H));
    const lm = JSON.parse(fs.readFileSync(path.join(cacheDir, 'characters', H, 'manifest.json'), 'utf8'));
    expect(lm.body.url).toBe(characterUrl(H, 'body.glb'));
  });

  it('startJob takes a build; ui of a build relocates its font URLs', async () => {
    const { svc, exec, cacheDir } = setup();
    const { jobId } = await svc.startJob({ kind: 'ui', buildKey: OLD });
    await svc.runner.idle();
    expect(svc.runner.get(jobId)?.state).toBe('done');
    expect(exec.tags()).toEqual([`index@${OLD}`, `ui@${OLD}`]);
    const ui = JSON.parse(fs.readFileSync(path.join(cacheDir, 'builds', OLD, 'ui', 'manifest.json'), 'utf8'));
    expect(ui.fonts[0].url).toBe(`r6asset://cache/builds/${OLD}/ui/fonts/a.otf`);
    expect(svc.progressOf(jobId)).toMatchObject({ buildKey: OLD, kind: 'ui', state: 'done' });
  });
});

describe('unit 77: the live install is unchanged', () => {
  it('writes exactly the pre-phase-5 layout, stamps and requests', async () => {
    const { svc, exec, cacheDir } = setup();
    await svc.ensureMapScene(W);
    await svc.ensureCharacters([H]);
    expect((await svc.ensureGadgets(['77']))['77']?.manifestUrl).toBe(gadgetUrl('77'));
    expect((await svc.ensureAttachments(['55']))['55']?.manifestUrl).toBe(attachmentUrl('55'));
    await svc.getSoundMap();
    expect(tree(cacheDir)).toEqual([
      `attachments/55/${STAMP_FILE}`,
      'attachments/55/manifest.json',
      `characters/${H}/${STAMP_FILE}`,
      `characters/${H}/manifest.json`,
      `gadgets/77/${STAMP_FILE}`,
      'gadgets/77/manifest.json',
      'index/forge-index.bin',
      `mapscene/${W}/${STAMP_FILE}`,
      `mapscene/${W}/geometry.bin`,
      `mapscene/${W}/manifest.json`,
      `sound/${STAMP_FILE}`,
      'sound/soundmap.json',
    ]);
    // requests carry no buildKey field, progress no buildKey, stamps no forge list
    for (const r of exec.runs) expect('buildKey' in r.req).toBe(false);
    for (const j of svc.runner.list()) expect('buildKey' in svc.runner.toProgress(j)).toBe(false);
    const stamp = JSON.parse(fs.readFileSync(path.join(cacheDir, 'mapscene', W, STAMP_FILE), 'utf8'));
    expect(Object.keys(stamp).sort()).toEqual([
      'builtAt',
      'fingerprint',
      'jobId',
      'key',
      'kind',
      'textureTier',
      'v',
    ]);
    expect((await svc.status()).builds?.live).toBeUndefined();
  });

  it('an existing cache from before phase 5 stays valid: nothing is rebuilt on upgrade', async () => {
    const { svc, exec, cacheDir, gameDir } = setup();
    // what the pre-phase-5 service wrote: the index + a stamped scene at the frozen paths
    writeTestIndex(path.join(cacheDir, 'index', 'forge-index.bin'), gameDir, 9);
    const dir = path.join(cacheDir, 'mapscene', W);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
    fs.writeFileSync(
      path.join(dir, STAMP_FILE),
      JSON.stringify({
        v: 1,
        kind: 'mapScene',
        key: W,
        jobId: 'job-old',
        builtAt: '2026-11-01T00:00:00.000Z',
        fingerprint: fingerprintOf(listForgeStats(gameDir)),
        textureTier: defaultSettings().assets.textureTier,
      }),
    );
    expect(await svc.ensureMapScene(W)).toEqual({ worldId: W, manifestUrl: mapSceneUrl(W) });
    expect(await svc.ensureMapScene(W, { buildKey: 'live' })).toEqual({
      worldId: W,
      manifestUrl: mapSceneUrl(W),
    });
    expect(exec.runs).toEqual([]);
    expect((await svc.status()).index).toMatchObject({ state: 'done', entries: 9 });
  });

  it('warm-up stays live-only', async () => {
    const { svc, exec } = setup();
    await svc.warmup();
    await svc.runner.idle();
    expect(exec.tags()).toEqual(['index', 'ui', 'sound']);
  });

  it('a build that is the live install folder shares the live caches', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-77-alias-'));
    roots.push(root);
    const g = makeGameDir(root);
    const { svc, exec, cacheDir } = setup({
      detectGameDir: async () => g,
      builds: [
        { key: '10048442', label: 'Steam', source: 'steam', gameDir: `${g}${path.sep}`, complete: true },
      ],
    });
    expect(await svc.ensureMapScene(W, { buildKey: '10048442' })).toEqual({
      worldId: W,
      manifestUrl: mapSceneUrl(W),
    });
    expect(exec.tags()).toEqual(['index', `mapScene:${W}`]);
    expect(fs.existsSync(path.join(cacheDir, 'builds'))).toBe(false);
    expect((await svc.status()).builds).toBeUndefined();
  });
});

describe('unit 77: jobs per build', () => {
  it('dedupes within a build, never across builds', async () => {
    const { svc, exec } = setup();
    // indexes first, so the scenes are what blocks
    await svc.startJob({ kind: 'index' });
    await svc.startJob({ kind: 'index', buildKey: OLD });
    await svc.runner.idle();
    exec.block.add('mapScene');
    const a = svc.ensureMapScene(W);
    const b = svc.ensureMapScene(W, { buildKey: OLD });
    const c = svc.ensureMapScene(W, { buildKey: OLD });
    await until(() => exec.tags().includes(`mapScene:${W}`));
    const active = svc.runner.active();
    expect(active.map((j) => dedupeKey(j.req)).sort()).toEqual([
      `mapScene:${OLD}:${W}`,
      `mapScene:live:${W}`,
    ]);
    exec.release();
    await until(() => exec.runs.length === 4);
    exec.release();
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(ra?.manifestUrl).toBe(mapSceneUrl(W));
    expect(rb?.manifestUrl).toBe(rc?.manifestUrl);
    expect(exec.tags()).toEqual(['index', `index@${OLD}`, `mapScene:${W}`, `mapScene@${OLD}:${W}`]);
    expect(dedupeKey({ kind: 'mapScene', key: W })).toBe(
      dedupeKey({ kind: 'mapScene', key: W, buildKey: 'live' }),
    );
  });

  it("a job chains behind its own build's index, not another build's", async () => {
    const { svc, exec } = setup();
    exec.block.add('index');
    const live = svc.ensureMapScene(W);
    await until(() => exec.tags().includes('index'));
    const old = svc.ensureMapScene(W, { buildKey: OLD });
    await until(() => svc.runner.active().length === 4);
    const byKey = new Map(svc.runner.active().map((j) => [dedupeKey(j.req), j]));
    const oldMap = byKey.get(`mapScene:${OLD}:${W}`);
    const oldIdx = byKey.get(`index:${OLD}:`);
    expect(oldMap?.after).toBe(oldIdx?.jobId);
    expect(byKey.get(`mapScene:live:${W}`)?.after).toBe(byKey.get('index:live:')?.jobId);
    for (let i = 0; i < 4; i++) {
      exec.release();
      await sleep(20);
    }
    await Promise.all([live, old]);
    expect(exec.runs.filter((r) => r.req.kind === 'index')).toHaveLength(2);
  });

  it('clears one build without touching the live cache, and the live one without touching builds', async () => {
    const { svc, cacheDir } = setup();
    await svc.ensureMapScene(W);
    await svc.ensureMapScene(W, { buildKey: OLD });
    await svc.clearCache('mapscene', { buildKey: OLD });
    expect(fs.existsSync(path.join(cacheDir, 'builds', OLD, 'mapscene'))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'builds', OLD, 'index', 'forge-index.bin'))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, 'mapscene', W, 'manifest.json'))).toBe(true);
    await svc.ensureMapScene(W, { buildKey: OLD });
    await svc.clearCache('all');
    expect(fs.existsSync(path.join(cacheDir, 'mapscene'))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'builds', OLD, 'mapscene', W, 'manifest.json'))).toBe(true);
    await expect(svc.clearCache('all', { buildKey: '../x' })).rejects.toThrow(/bad game build key/);
  });

  it('unknown or malformed build keys never reach the file system', async () => {
    const { svc, exec, cacheDir, logs } = setup();
    expect(await svc.ensureMapScene(W, { buildKey: '99999999' })).toBeNull();
    expect(await svc.ensureMapScene(W, { buildKey: '../../etc' })).toBeNull();
    expect(await svc.ensureCharacters([H], { buildKey: 'a/b' })).toEqual({ [H]: null });
    await expect(svc.startJob({ kind: 'ui', buildKey: '..' })).rejects.toThrow(/bad game build key/);
    await expect(svc.startJob({ kind: 'ui', buildKey: '99999999' })).rejects.toThrow(
      /game build 99999999 not found/,
    );
    expect(exec.runs).toEqual([]);
    expect(fs.existsSync(path.join(cacheDir, 'builds'))).toBe(false);
    expect(logs.join('\n')).toMatch(/bad game build key/);
  });
});

describe('unit 77: partial builds', () => {
  const partial = (dir: string, scopes: string[]): GameBuild => ({
    key: OLD,
    label: 'partial',
    source: 'depot',
    gameDir: dir,
    complete: false,
    scopes,
  });

  it('a map the build has no files for fails with the scope to download, not a crash', async () => {
    const { svc, exec, oldDir, setBuilds } = setup();
    setBuilds([partial(oldDir, ['core'])]);
    expect(await svc.ensureMapScene(W, { buildKey: OLD })).toBeNull();
    const st = await svc.status();
    expect(st.builds?.[OLD].mapScenes[W]).toMatchObject({
      state: 'error',
      error: `game build ${OLD} does not have the files for map ${W}: download scope map:${W}`,
    });
    // the index still builds from whatever forges are present; the map job never reached the worker
    expect(exec.tags()).toEqual([`index@${OLD}`]);
    // characters only need core
    expect((await svc.ensureCharacters([H], { buildKey: OLD }))[H]).not.toBeNull();

    // without core: characters name `core`
    setBuilds([partial(oldDir, [`map:${W}`])]);
    const j = await svc.startJob({ kind: 'characters', key: '1', buildKey: OLD });
    await svc.runner.idle();
    expect(svc.runner.get(j.jobId)?.error).toBe(
      `game build ${OLD} does not have the files for characters 1: download scope core`,
    );

    // once the map is downloaded it builds
    setBuilds([partial(oldDir, ['core', `map:${W}`])]);
    await svc.startJob({ kind: 'mapScene', key: W, buildKey: OLD, force: true });
    await svc.runner.idle();
    expect(exec.tags().at(-1)).toBe(`mapScene@${OLD}:${W}`);
  });

  it('a build folder without forges names the core scope', async () => {
    const { svc, oldDir, setBuilds, exec } = setup();
    for (const f of fs.readdirSync(oldDir)) fs.rmSync(path.join(oldDir, f));
    setBuilds([partial(oldDir, [])]);
    const can = await svc.canExtract(OLD);
    expect(can).toEqual({
      ok: false,
      reason: `game build ${OLD} does not have the files for any asset (no .forge files in ${oldDir}): download scope core`,
    });
    expect(await svc.ensureMapScene(W, { buildKey: OLD })).toBeNull();
    expect(exec.runs).toEqual([]);
    expect((await svc.status()).builds?.[OLD]).toMatchObject({
      forges: 0,
      error: expect.stringMatching(/scope core/),
    });
  });

  it('a worker failure on a partial build says the build is partial', async () => {
    const { svc, exec, oldDir, setBuilds } = setup();
    setBuilds([partial(oldDir, ['core', `map:${W}`])]);
    exec.fail.set(`mapScene:${W}`, 'asset 0x1234 not in the index');
    expect(await svc.ensureMapScene(W, { buildKey: OLD })).toBeNull();
    expect(svc.runner.latest('mapScene', W, OLD)?.error).toBe(
      `asset 0x1234 not in the index (game build ${OLD} is a partial download with scopes core, map:${W}: the asset may need another download)`,
    );
  });

  it('downloading another map: the index goes stale (incremental), built assets stay fresh', async () => {
    const { svc, exec, oldDir, setBuilds } = setup();
    setBuilds([partial(oldDir, ['core', `map:${W}`])]);
    await svc.ensureMapScene(W, { buildKey: OLD });
    await svc.ensureCharacters([H], { buildKey: OLD });
    expect(exec.tags()).toEqual([`index@${OLD}`, `mapScene@${OLD}:${W}`, `characters@${OLD}:${H}`]);
    // unit 75 adds map W2's forges
    fs.writeFileSync(path.join(oldDir, 'datapc64_merged_bnk_textures3_w2.forge'), 'new map');
    setBuilds([partial(oldDir, ['core', `map:${W}`, `map:${W2}`])]);
    expect(await svc.onBuildChanged({ key: OLD, gameDir: oldDir })).toBe('refreshed');
    expect(await svc.indexInfo(OLD)).toMatchObject({ state: 'stale', staleForges: 1 });
    const st = await svc.status();
    expect(st.builds?.[OLD].index).toMatchObject({ state: 'idle', message: '1 forges changed' });
    expect(st.builds?.[OLD].mapScenes[W].state).toBe('done');
    // map W and the characters are still fresh: nothing runs
    await svc.ensureMapScene(W, { buildKey: OLD });
    await svc.ensureCharacters([H], { buildKey: OLD });
    expect(exec.runs).toHaveLength(3);
    // map W2: incremental index, then the scene
    expect(await svc.ensureMapScene(W2, { buildKey: OLD })).not.toBeNull();
    expect(exec.tags().slice(3)).toEqual([`index@${OLD}`, `mapScene@${OLD}:${W2}`]);
    // a forge that changed under a built asset makes it stale
    fs.writeFileSync(path.join(oldDir, 'datapc64.forge'), 'redownloaded, different');
    expect((await svc.status()).builds?.[OLD].mapScenes[W]).toMatchObject({
      state: 'idle',
      message: 'out of date',
    });
  });
});

describe('unit 77: cache hygiene', () => {
  it('a deleted build loses its cache only after the check; an existing one is kept', async () => {
    const { svc, cacheDir, oldDir, setBuilds, logs } = setup();
    await svc.ensureMapScene(W, { buildKey: OLD });
    const buildCache = path.join(cacheDir, 'builds', OLD);
    expect(fs.existsSync(buildCache)).toBe(true);
    expect(await svc.orphanBuildCaches()).toEqual([]);

    // folder still there: kept
    expect(await svc.onBuildChanged({ key: OLD, gameDir: oldDir })).toBe('refreshed');
    expect(fs.existsSync(buildCache)).toBe(true);

    // folder gone but the builds list still serves the key from another folder: kept
    const moved = makeBuildDir(path.join(oldDir, '..', '..', 'moved'), OLD);
    setBuilds([{ key: OLD, label: 'moved', source: 'depot', gameDir: moved, complete: true }]);
    expect(await svc.onBuildChanged({ key: OLD, gameDir: path.join(oldDir, 'gone') })).toBe('kept');
    expect(fs.existsSync(buildCache)).toBe(true);

    // removed for real: an orphan, reported, then cleared on the change event
    fs.rmSync(oldDir, { recursive: true });
    setBuilds([]);
    expect(await svc.orphanBuildCaches()).toEqual([OLD]);
    const st = await svc.status();
    expect(st.builds?.[OLD]).toMatchObject({ orphan: true, error: `game build ${OLD} not found` });
    expect(await svc.onBuildChanged({ key: OLD, gameDir: oldDir })).toBe('cleared');
    expect(fs.existsSync(buildCache)).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'index', 'forge-index.bin'))).toBe(false); // live never built here
    expect(logs.join('\n')).toMatch(/build 10030685 was removed/);
    expect((await svc.status()).builds).toBeUndefined();
  });

  it('clearBuildCache removes the whole build folder (index included), never the live cache', async () => {
    const { svc, cacheDir } = setup();
    await svc.ensureMapScene(W);
    await svc.ensureMapScene(W, { buildKey: OLD });
    await svc.clearBuildCache(OLD);
    expect(fs.existsSync(path.join(cacheDir, 'builds', OLD))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'index', 'forge-index.bin'))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, 'mapscene', W, 'manifest.json'))).toBe(true);
    await expect(svc.clearBuildCache('live')).rejects.toThrow(/live install/);
  });

  it("clearCache('all') of a build that no longer exists removes its whole folder; of a live build, keeps the index", async () => {
    const { svc, cacheDir, oldDir, setBuilds } = setup();
    await svc.ensureMapScene(W, { buildKey: OLD });
    await svc.clearCache('all', { buildKey: OLD });
    expect(fs.existsSync(path.join(cacheDir, 'builds', OLD, 'index', 'forge-index.bin'))).toBe(true);
    await svc.ensureMapScene(W, { buildKey: OLD });
    fs.rmSync(oldDir, { recursive: true });
    setBuilds([]);
    expect((await svc.status()).builds?.[OLD].orphan).toBe(true);
    await svc.clearCache('all', { buildKey: OLD });
    expect(fs.existsSync(path.join(cacheDir, 'builds', OLD))).toBe(false);
    expect((await svc.status()).builds).toBeUndefined();
  });

  it('a key that is the live install clears the live cache', async () => {
    const { svc, cacheDir, gameDir } = setup({
      builds: [{ key: '10048442', label: 'Steam', source: 'steam', gameDir: '', complete: true }],
    });
    setupLiveAlias(svc, gameDir);
    await svc.ensureMapScene(W, { buildKey: '10048442' });
    expect(fs.existsSync(path.join(cacheDir, 'mapscene', W, 'manifest.json'))).toBe(true);
    expect(await svc.clearCache('mapscene', { buildKey: '10048442' })).toBe(cacheDir);
    expect(fs.existsSync(path.join(cacheDir, 'mapscene'))).toBe(false);
  });

  it('a build that cannot be read serves its cached assets as out of date, never as fresh', async () => {
    const { svc, exec, oldDir, setBuilds } = setup();
    expect(await svc.ensureMapScene(W, { buildKey: OLD })).not.toBeNull();
    fs.rmSync(oldDir, { recursive: true }); // e.g. an unplugged drive
    expect((await svc.ensureMapScene(W, { buildKey: OLD }))?.manifestUrl).toContain(`builds/${OLD}/`);
    const st = await svc.status();
    expect(st.builds?.[OLD]).toMatchObject({
      orphan: true,
      error: expect.stringMatching(/folder is missing/),
    });
    expect(st.builds?.[OLD].mapScenes[W]).toEqual({ state: 'idle', message: 'out of date' });
    setBuilds([]);
    expect(exec.runs).toHaveLength(2);
  });

  it('a cancelled build job still points the manifests it wrote at the build folder', async () => {
    const { svc, exec, cacheDir } = setup();
    await svc.startJob({ kind: 'index', buildKey: OLD });
    await svc.runner.idle();
    // the job is cancelled while the worker runs; the worker still writes its manifest before it returns
    exec.block.add('characters');
    const p = svc.ensureCharacters([H], { buildKey: OLD });
    await until(() => exec.tags().includes(`characters@${OLD}:${H}`));
    const job = svc.runner.findActive('characters', H, OLD);
    svc.cancelJob(job?.jobId ?? '');
    exec.release();
    await p;
    const file = path.join(cacheDir, 'builds', OLD, 'characters', H, 'manifest.json');
    await until(() => fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes('cache/characters'));
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).body.url).toBe(
      `r6asset://cache/builds/${OLD}/characters/${H}/body.glb`,
    );
    expect(fs.existsSync(path.join(path.dirname(file), STAMP_FILE))).toBe(false);
  });
});

/** Point the setup's one build at the live install folder (known only after setup). */
function setupLiveAlias(svc: AssetService, gameDir: string): void {
  const d = (svc as unknown as { d: AssetServiceDeps }).d;
  d.listBuilds = async () => [{ key: '10048442', label: 'Steam', source: 'steam', gameDir, complete: true }];
}

describe('unit 77: mock mode', () => {
  it('writes the mock scene into the build folder and returns its URL', async () => {
    const { svc, cacheDir } = setup({ mock: true, builds: [] });
    const ref = await svc.ensureMapScene('123', { buildKey: OLD });
    expect(ref?.manifestUrl).toMatch(
      new RegExp(`^r6asset://cache/builds/${OLD}/mapscene/\\d+/manifest\\.json$`),
    );
    expect(fs.existsSync(path.join(cacheDir, 'builds', OLD, 'mapscene'))).toBe(true);
    const live = await svc.ensureMapScene('123');
    expect(live?.manifestUrl).toMatch(/^r6asset:\/\/cache\/mapscene\//);
  });
});
