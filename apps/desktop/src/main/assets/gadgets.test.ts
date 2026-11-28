/**
 * Unit 36: the `gadgets` asset kind in the asset service — on-demand `ensureGadgets`, per-uid stamps,
 * key validation, status, mock mode, clearing. The extract worker is faked (it writes what buildGadgets
 * writes: `gadgets/<uid>/manifest.json`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultSettings, type GadgetAsset, gadgetUrl, type JobKind, type Settings } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { assetState, STAMP_FILE } from './cache';
import { type ExtractExecutor, mockExecutor } from './executors';
import { AssetService } from './service';
import { makeGameDir, writeTestIndex } from './testing';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function setup(opts: { mock?: boolean; failUid?: string; code?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-36-gadgets-'));
  roots.push(root);
  const gameDir = makeGameDir(root);
  const cacheDir = path.join(root, 'cache');
  const settings: Settings = defaultSettings();
  const runs: { kind: JobKind; key?: string }[] = [];
  let code = opts.code ?? 'gd1';
  const fake: ExtractExecutor = {
    run: async (job, env) => {
      const { kind, key } = job.req;
      runs.push({ kind, key });
      if (kind === 'index') writeTestIndex(env.indexPath, env.gameDir, 3);
      if (kind === 'gadgets')
        for (const u of (key ?? '').split(',')) {
          if (u === opts.failUid) continue; // a broken gadget: no manifest
          const dir = path.join(env.cacheDir, 'gadgets', u);
          fs.mkdirSync(dir, { recursive: true });
          const a: GadgetAsset = {
            format: 'r6-gadget',
            version: 1,
            assetUid: u,
            info: { assetUid: u, name: 'Drone', category: 'drone', source: 'table' },
            builtAt: 'x',
          };
          fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(a));
        }
      return { ok: kind };
    },
    cancel: async () => undefined,
    reset: async () => undefined,
  };
  const svc = new AssetService({
    mock: !!opts.mock,
    cacheDir: () => cacheDir,
    settings: { get: () => settings, update: async () => settings },
    detectGameDir: async () => gameDir,
    executor: opts.mock ? mockExecutor({ stepMs: 1 }) : fake,
    oodle: {
      find: async () => [{ path: 'C:\\x\\oo2core_9_win64.dll', source: 'steam', version: 9, size: 1 }],
      probe: async (p) => ({ path: p, ok: true, version: 9, size: 1 }),
    },
    emit: () => undefined,
    log: () => undefined,
    codeVersion: (k) => (k === 'gadgets' ? code : undefined),
    runner: { retryDelayMs: 1, progressIntervalMs: 5, maxRetries: 0 },
    statusDebounceMs: 5,
    installCacheMs: 0,
  });
  return { svc, runs, cacheDir, setCode: (c: string) => (code = c) };
}

describe('AssetService gadgets (unit 36)', () => {
  it('builds missing uids in one job, stamps each, and serves the cache afterwards', async () => {
    const { svc, runs, cacheDir } = setup();
    const r = await svc.ensureGadgets(['407956311459', '0406076330092', '407956311459']);
    expect(r).toEqual({
      '407956311459': { assetUid: '407956311459', manifestUrl: gadgetUrl('407956311459') },
      '406076330092': { assetUid: '406076330092', manifestUrl: gadgetUrl('406076330092') },
    });
    expect(runs.map((j) => `${j.kind}:${j.key ?? ''}`)).toEqual([
      'index:',
      'gadgets:406076330092,407956311459',
    ]);
    expect(fs.existsSync(path.join(cacheDir, 'gadgets', '406076330092', STAMP_FILE))).toBe(true);
    // second call: nothing to build
    await svc.ensureGadgets(['406076330092']);
    expect(runs.filter((j) => j.kind === 'gadgets')).toHaveLength(1);
    const st = await svc.status();
    expect(st.gadgets?.['406076330092']?.state).toBe('done');
    expect((await svc.cacheSizes()).gadgets).toBeGreaterThan(0);
  });

  it('rejects map objects (uid 0) and non-uids, and validates job keys', async () => {
    const { svc, runs } = setup();
    expect(await svc.ensureGadgets(['0', '../x', 'abc'])).toEqual({ '0': null, '../x': null, abc: null });
    expect(runs).toHaveLength(0);
    await expect(svc.startJob({ kind: 'gadgets', key: '1,../2' })).rejects.toThrow(/spawn resource/);
    await expect(svc.startJob({ kind: 'gadgets', key: '' })).rejects.toThrow(/spawn resource/);
    expect(svc.normalizeRequest({ kind: 'gadgets', key: '9, 007,9' })).toEqual({
      kind: 'gadgets',
      key: '7,9',
    });
  });

  it('a uid the build left without a manifest is null; the others are kept', async () => {
    const { svc } = setup({ failUid: '22' });
    const r = await svc.ensureGadgets(['11', '22']);
    expect(r['11']).not.toBeNull();
    expect(r['22']).toBeNull();
  });

  it('a builder code version change makes cached gadgets stale', async () => {
    const { svc, runs, cacheDir, setCode } = setup();
    await svc.ensureGadgets(['5']);
    expect(assetState(cacheDir, 'gadgets', '5', { code: 'gd1' })).toBe('fresh');
    setCode('gd2');
    await svc.ensureGadgets(['5']);
    expect(runs.filter((j) => j.kind === 'gadgets')).toHaveLength(2);
  });

  it('clearCache removes the gadgets dir', async () => {
    const { svc, cacheDir } = setup();
    await svc.ensureGadgets(['5']);
    await svc.clearCache('gadgets');
    expect(fs.existsSync(path.join(cacheDir, 'gadgets'))).toBe(false);
  });

  it('mock mode writes model-less manifests (renderer keeps proxies), also via the mock executor', async () => {
    const { svc, cacheDir } = setup({ mock: true });
    const r = await svc.ensureGadgets(['123']);
    expect(r['123']?.manifestUrl).toBe(gadgetUrl('123'));
    const a = JSON.parse(fs.readFileSync(path.join(cacheDir, 'gadgets', '123', 'manifest.json'), 'utf8'));
    expect(a).toMatchObject({ format: 'r6-gadget', assetUid: '123', error: 'mock mode' });
    expect(a.model).toBeUndefined();
    const { jobId } = await svc.startJob({ kind: 'gadgets', key: '456' });
    await svc.runner.idle();
    expect(svc.runner.get(jobId)?.state).toBe('done');
    expect(fs.existsSync(path.join(cacheDir, 'gadgets', '456', 'manifest.json'))).toBe(true);
  });
});
