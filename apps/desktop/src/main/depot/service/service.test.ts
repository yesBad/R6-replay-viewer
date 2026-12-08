import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DepotFile, DepotListing, DepotSelectOptions } from '@r6/forge';
import {
  type DepotJob,
  type DepotQrPrompt,
  type DepotStatus,
  defaultSettings,
  type Settings,
} from '@r6/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applySettingsPatch } from '../../settings/store';
import type { DepotRunOptions, DepotRunResult } from '../contracts';
import { BUILD_META, type BuildMeta } from '../store';
import { DepotService, type DepotServiceDeps, type LiveInstall } from '.';
import { listFiles, listingText, parseListingText, sha1 } from './testing';

const USER = 'steamuser_x';

interface FakeDepot {
  manifest: string;
  files: Record<string, Buffer>;
}

/** Files by depot+manifest the fake Steam serves. */
type World = Record<string, FakeDepot[]>;

function toListing(d: FakeDepot): DepotFile[] {
  return Object.entries(d.files).map(([p, b]) => ({
    path: p,
    size: b.length,
    chunks: 1,
    sha: sha1(b),
    flags: 0,
  }));
}

interface Call {
  args: string[];
  filelist?: string[];
}

function argOf(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Every value after `name` up to the next `-flag` (DepotDownloader's `-depot A B -manifest X Y`). */
function argsOf(args: string[], name: string): string[] {
  const i = args.indexOf(name);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < args.length && !args[j].startsWith('-'); j++) out.push(args[j]);
  return out;
}

function fakeRunDepot(
  world: World,
  behave: {
    corrupt?: Set<string>;
    hang?: boolean;
    hangAfterOk?: boolean;
    loginError?: boolean;
    rateLimit?: boolean;
    onDownload?: () => Promise<unknown>;
  } = {},
) {
  const calls: Call[] = [];
  const run = async (_tool: string, args: string[], o: DepotRunOptions = {}): Promise<DepotRunResult> => {
    const call: Call = { args };
    calls.push(call);
    if (args.includes('-qr')) {
      o.onQr?.({ promptId: 'q1', modules: [[true, false]] });
      if (behave.hang)
        return new Promise((res) =>
          o.signal?.addEventListener('abort', () => res({ exitCode: null, cancelled: true }), { once: true }),
        );
      o.onLine?.(
        { kind: 'loginOk', username: USER },
        `Success! Next time you can login with -username ${USER}`,
      );
      if (behave.hangAfterOk)
        return new Promise((res) =>
          o.signal?.addEventListener(
            'abort',
            () => res({ exitCode: null, cancelled: true, username: USER }),
            {
              once: true,
            },
          ),
        );
      return { exitCode: 0, cancelled: false, username: USER };
    }
    if (behave.rateLimit) {
      o.onLine?.({ kind: 'text', text: '' }, 'Unable to login to Steam3: RateLimitExceeded');
      const error = {
        kind: 'error' as const,
        code: 'login' as const,
        message: 'Error: InitializeSteam failed',
      };
      return { exitCode: 1, cancelled: false, error };
    }
    if (behave.loginError) {
      const error = { kind: 'error' as const, code: 'login' as const, message: `Failed to log in ${USER}` };
      o.onLine?.(error, error.message);
      return { exitCode: 1, cancelled: false, error };
    }
    const depots = argsOf(args, '-depot');
    const manifests = argsOf(args, '-manifest');
    expect(manifests).toHaveLength(depots.length);
    const dir = argOf(args, '-dir') as string;
    const ds = depots.map((depot, k) => world[depot]?.find((x) => x.manifest === manifests[k]));
    if (ds.some((d) => !d)) {
      const error = { kind: 'error' as const, code: 'manifest' as const, message: 'manifest not found' };
      return { exitCode: 1, cancelled: false, error };
    }
    fs.mkdirSync(dir, { recursive: true });
    if (args.includes('-manifest-only')) {
      depots.forEach((depot, k) => {
        fs.writeFileSync(
          path.join(dir, `manifest_${depot}_${manifests[k]}.txt`),
          listingText(depot, manifests[k], toListing(ds[k] as FakeDepot)),
        );
      });
      return { exitCode: 0, cancelled: false };
    }
    const files: Record<string, Buffer> = Object.assign({}, ...ds.map((d) => (d as FakeDepot).files));
    const list = fs
      .readFileSync(argOf(args, '-filelist') as string, 'utf8')
      .split('\n')
      .filter(Boolean);
    call.filelist = list;
    await behave.onDownload?.();
    let i = 0;
    for (const p of list) {
      const buf = files[p];
      if (!buf) continue;
      if (behave.hang && i === 1)
        return new Promise((res) =>
          o.signal?.addEventListener('abort', () => res({ exitCode: null, cancelled: true }), { once: true }),
        );
      const out = path.join(dir, ...p.split('\\'));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, behave.corrupt?.has(p) ? Buffer.alloc(buf.length, 7) : buf);
      i++;
      o.onLine?.({ kind: 'progress', percent: (100 * i) / list.length, file: out }, '');
    }
    return { exitCode: 0, cancelled: false };
  };
  return { run, calls };
}

function select(listing: DepotListing, o: DepotSelectOptions) {
  const files = listing.files.filter((f) => {
    const map = /^maps\\/i.test(f.path);
    if (o.scope === 'all') return true;
    if (o.scope === 'map') return map && f.path.includes(String(o.worldId));
    return !map;
  });
  return { files, bytes: files.reduce((s, f) => s + f.size, 0) };
}

const buf = (s: string, n = 1) => Buffer.from(s.repeat(n));

const WORLD: World = {
  '359551': [
    {
      manifest: '111',
      files: {
        'RainbowSix.exe': buf('exe', 100),
        'datapc64.forge': buf('core-forge', 50),
        'maps\\77.forge': buf('map77', 20),
        'shared.forge': buf('same-in-both', 30),
      },
    },
    {
      manifest: '333',
      files: { 'RainbowSix.exe': buf('exe2', 100), 'shared.forge': buf('same-in-both', 30) },
    },
  ],
  '377237': [{ manifest: '222', files: { 'streaminginstall.ini': buf('[ini]', 3) } }],
};

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-depot-test-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function makeService(
  over: Partial<DepotServiceDeps> & { behave?: Parameters<typeof fakeRunDepot>[1]; username?: string } = {},
) {
  const fake = fakeRunDepot(WORLD, over.behave);
  let settings: Settings = defaultSettings();
  const progress: DepotJob[] = [];
  const statuses: DepotStatus[] = [];
  const qrs: DepotQrPrompt[] = [];
  const logs: string[] = [];
  const deps: DepotServiceDeps = {
    userData: path.join(root, 'userData'),
    mock: false,
    tool: { ensureTool: async () => 'C:/fake/DepotDownloader.exe', runDepot: fake.run },
    listing: { parse: parseListingText, select, toFilelist: (f) => `${f.map((x) => x.path).join('\n')}\n` },
    catalog: {
      manifestsForCode: (c): Record<string, string> | undefined =>
        c === 100 ? { '359551': '111', '377237': '222' } : c === 200 ? { '359551': '333' } : undefined,
      seasonForCode: (c) => (c === 100 || c === 200 || c === 300 ? 'Y11S3' : undefined),
      codeForManifest: (d, m) => (d === '359551' && m === '111' ? 100 : undefined),
    },
    settings: {
      get: () => settings,
      update: async (p) => {
        settings = applySettingsPatch(settings, p);
        return settings;
      },
    },
    env: {
      buildsDir: path.join(root, 'builds'),
      username: 'username' in over ? over.username : USER,
      loginId: 75,
    },
    liveInstall: async () => undefined,
    emitStatus: (s) => statuses.push(s),
    emitProgress: (j) => progress.push(j),
    emitQr: (p) => qrs.push(p),
    log: (m) => logs.push(m),
    tempRoot: path.join(root, 'tmp'),
    progressIntervalMs: 0,
    ...over,
  };
  const service = new DepotService(deps);
  return {
    service,
    fake,
    progress,
    statuses,
    qrs,
    logs,
    settings: () => settings,
    update: deps.settings.update,
  };
}

function readMeta(key: string): BuildMeta {
  return JSON.parse(fs.readFileSync(path.join(root, 'builds', key, BUILD_META), 'utf8'));
}

describe('DepotService downloads', () => {
  it('downloads the core scope: manifest listings, filelist, verify, .r6-build.json', async () => {
    const { service, fake, progress } = makeService();
    const changed: string[] = [];
    service.onBuildChanged((b) => changed.push(b.key));
    const { jobId } = await service.download({ code: 100, scope: 'core' });
    const job = await service.waitFor(jobId);
    expect(job.state, job.error).toBe('done');
    expect(job.buildKey).toBe('100');
    expect(job.filesTotal).toBe(4);
    expect(job.filesDone).toBe(4);

    // one manifest-only run and one download run (one Steam login each) for both depots, with -loginid
    expect(fake.calls).toHaveLength(2);
    const manifestRuns = fake.calls.filter((c) => c.args.includes('-manifest-only'));
    expect(manifestRuns.map((c) => argsOf(c.args, '-depot'))).toEqual([['359551', '377237']]);
    expect(manifestRuns.map((c) => argsOf(c.args, '-manifest'))).toEqual([['111', '222']]);
    const downloads = fake.calls.filter((c) => c.filelist);
    expect(downloads.map((c) => c.filelist)).toEqual([
      ['RainbowSix.exe', 'datapc64.forge', 'shared.forge', 'streaminginstall.ini'],
    ]);
    for (const c of fake.calls) {
      expect(argOf(c.args, '-username')).toBe(USER);
      expect(c.args).toContain('-remember-password');
      expect(argOf(c.args, '-loginid')).toBe('75');
      expect(c.args).not.toContain('-validate');
    }
    expect(argOf(downloads[0].args, '-dir')).toBe(path.join(root, 'builds', '100'));

    const meta = readMeta('100');
    expect(meta.codes).toEqual([100]);
    expect(meta.season).toBe('Y11S3');
    expect(meta.manifests).toEqual({ '359551': '111', '377237': '222' });
    expect(Object.keys(meta.listings).sort()).toEqual(['359551', '377237']);
    expect(meta.listings['359551'].files).toHaveLength(4);
    expect(meta.files.map((f) => f.path).sort()).toEqual([
      'RainbowSix.exe',
      'datapc64.forge',
      'shared.forge',
      'streaminginstall.ini',
    ]);
    expect(meta.files.every((f) => f.verified === 'sha')).toBe(true);
    expect(meta.scopes).toEqual(['core']);
    expect(meta.bytes).toBe(300 + 500 + 360 + 15);

    const b = service.build('100');
    expect(b).toMatchObject({ key: '100', source: 'depot', complete: true, files: { present: 4, total: 4 } });
    expect(b?.scopes).toEqual(['core']);
    expect(changed).toEqual(['100']);
    // states in order, ending done
    const states = progress.filter((p) => p.jobId === jobId).map((p) => p.state);
    expect(states[0]).toBe('queued');
    expect(states).toEqual(
      expect.arrayContaining(['tool', 'login', 'manifest', 'downloading', 'verifying', 'done']),
    );
    expect(states.at(-1)).toBe('done');
  });

  it('extends a build with a map scope from the cached listing (no second manifest-only)', async () => {
    const { service, fake } = makeService();
    await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    const n = fake.calls.length;
    const job = await service.waitFor(
      (await service.download({ buildKey: '100', scope: 'map', worldId: '77' })).jobId,
    );
    expect(job.state, job.error).toBe('done');
    const later = fake.calls.slice(n);
    expect(later.some((c) => c.args.includes('-manifest-only'))).toBe(false);
    expect(later.map((c) => c.filelist)).toEqual([['maps\\77.forge']]);
    const b = service.build('100');
    expect(b?.scopes).toEqual(['core', 'map:77']);
    expect(b?.files).toEqual({ present: 1, total: 1 });
    expect(fs.existsSync(path.join(root, 'builds', '100', 'maps', '77.forge'))).toBe(true);
    // nothing left to do: the same request does not start DepotDownloader again
    const m = fake.calls.length;
    const again = await service.waitFor(
      (await service.download({ buildKey: '100', scope: 'map', worldId: '77' })).jobId,
    );
    expect(again.state).toBe('done');
    expect(fake.calls.length).toBe(m);
  });

  it('fails without a remembered login (missing: login) and never prompts', async () => {
    const { service, fake, qrs } = makeService({ username: undefined });
    const job = await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    expect(job.state).toBe('error');
    expect(job.missing).toBe('login');
    expect(job.error).toMatch(/Steam login needed/);
    expect(fake.calls).toHaveLength(0);
    expect(qrs).toHaveLength(0);
    expect(service.status().login.state).toBe('none');
  });

  it('fails clearly when the catalog has no manifests for the code', async () => {
    const { service, fake } = makeService();
    const job = await service.waitFor((await service.download({ code: 300, scope: 'core' })).jobId);
    expect(job.state).toBe('error');
    expect(job.missing).toBe('manifest');
    expect(job.error).toContain('300');
    expect(job.error).toContain('Y11S3');
    expect(fake.calls).toHaveLength(0);
    expect(fs.existsSync(path.join(root, 'builds', '300'))).toBe(false);
  });

  it('reuses identical files from another build by copying (no hardlink), downloads the rest', async () => {
    const { service, fake } = makeService();
    await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    const n = fake.calls.length;
    const job = await service.waitFor((await service.download({ code: 200, scope: 'core' })).jobId);
    expect(job.state, job.error).toBe('done');
    const dl = fake.calls.slice(n).filter((c) => c.filelist);
    expect(dl.map((c) => c.filelist)).toEqual([['RainbowSix.exe']]);
    const a = path.join(root, 'builds', '100', 'shared.forge');
    const b = path.join(root, 'builds', '200', 'shared.forge');
    expect(fs.readFileSync(b).equals(fs.readFileSync(a))).toBe(true);
    expect(fs.statSync(b).nlink).toBe(1);
    expect(fs.statSync(a).nlink).toBe(1);
    expect(listFiles(path.join(root, 'builds', '200')).filter((f) => f.endsWith('.r6copy'))).toEqual([]);
    expect(service.build('200')).toMatchObject({ complete: true, files: { present: 2, total: 2 } });
  });

  it('copies from the live install when its manifest listing has the file, never writing the install', async () => {
    const gameDir = path.join(root, 'game');
    fs.mkdirSync(gameDir, { recursive: true });
    for (const [p, b] of Object.entries(WORLD['359551'][0].files)) {
      fs.mkdirSync(path.dirname(path.join(gameDir, ...p.split('\\'))), { recursive: true });
      fs.writeFileSync(path.join(gameDir, ...p.split('\\')), b);
    }
    const before = listFiles(gameDir).map((f) => [f, fs.statSync(path.join(gameDir, f)).mtimeMs]);
    const live: LiveInstall = { gameDir, manifests: { '359551': '111' } };
    const { service, fake } = makeService({ liveInstall: async () => live });
    const job = await service.waitFor((await service.download({ code: 200, scope: 'core' })).jobId);
    expect(job.state, job.error).toBe('done');
    // the live listing came from a manifest-only run; only the changed exe was downloaded
    expect(
      fake.calls.filter((c) => c.args.includes('-manifest-only')).map((c) => argOf(c.args, '-manifest')),
    ).toEqual(['333', '111']);
    expect(fake.calls.filter((c) => c.filelist).map((c) => c.filelist)).toEqual([['RainbowSix.exe']]);
    expect(listFiles(gameDir).map((f) => [f, fs.statSync(path.join(gameDir, f)).mtimeMs])).toEqual(before);
  });

  it('refuses a builds folder inside the game install', async () => {
    const gameDir = path.join(root, 'game');
    fs.mkdirSync(gameDir, { recursive: true });
    const { service, fake } = makeService({
      env: { buildsDir: path.join(gameDir, 'builds'), username: USER },
      liveInstall: async () => ({ gameDir }),
    });
    const job = await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    expect(job.state).toBe('error');
    expect(job.error).toMatch(/inside the game install/);
    expect(fake.calls).toHaveLength(0);
    expect(fs.existsSync(path.join(gameDir, 'builds'))).toBe(false);
  });

  it('reports files that fail verification and keeps the good ones', async () => {
    const { service } = makeService({ behave: { corrupt: new Set(['datapc64.forge']) } });
    const job = await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    expect(job.state).toBe('error');
    expect(job.error).toMatch(/1 of 4 downloaded files failed verification \(datapc64\.forge: sha1/);
    const meta = readMeta('100');
    expect(meta.files.map((f) => f.path)).not.toContain('datapc64.forge');
    expect(meta.files).toHaveLength(3);
    expect(service.build('100')?.complete).toBe(false);
  });

  it('force re-validates (-validate) every selected file', async () => {
    const { service, fake } = makeService();
    await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    const n = fake.calls.length;
    const job = await service.waitFor(
      (await service.download({ code: 100, scope: 'core', force: true })).jobId,
    );
    expect(job.state, job.error).toBe('done');
    const dl = fake.calls.slice(n).filter((c) => c.filelist);
    expect(dl).toHaveLength(1);
    expect(dl[0].filelist).toHaveLength(4);
    expect(dl.every((c) => c.args.includes('-validate'))).toBe(true);
  });

  it('cancels a running download through its AbortSignal and keeps finished files', async () => {
    const { service } = makeService({ behave: { hang: true } });
    const { jobId } = await service.download({ code: 100, scope: 'core' });
    for (let i = 0; i < 100 && service.status().jobs[0]?.filesDone !== 1; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(service.status().jobs[0]).toMatchObject({ state: 'downloading', filesDone: 1 });
    service.cancel(jobId);
    const job = await service.waitFor(jobId);
    expect(job.state).toBe('cancelled');
    expect(readMeta('100').files.map((f) => f.path)).toEqual(['RainbowSix.exe']);
  });

  it('dedupes an identical queued request and runs one job at a time', async () => {
    const { service } = makeService();
    const a = await service.download({ code: 100, scope: 'core' });
    const b = await service.download({ code: 100, scope: 'core' });
    const c = await service.download({ code: 200, scope: 'core' });
    expect(b.jobId).toBe(a.jobId);
    expect(c.jobId).not.toBe(a.jobId);
    expect(service.status().jobs).toHaveLength(2);
    const [ja, jc] = await Promise.all([service.waitFor(a.jobId), service.waitFor(c.jobId)]);
    expect(ja.state).toBe('done');
    expect(jc.state).toBe('done');
    expect((jc.startedAt ?? 0) >= (ja.updatedAt ?? 0)).toBe(true);
  });

  it('marks the login rejected and redacts the username from job errors and logs', async () => {
    const { service, logs } = makeService({ behave: { loginError: true } });
    const job = await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    expect(job.state).toBe('error');
    expect(job.missing).toBe('login');
    expect(job.error).not.toContain(USER);
    expect(job.error).toContain('<user>');
    expect(service.status().login.state).toBe('error');
    expect(logs.join('\n')).not.toContain(USER);
  });

  it('fails a job whose builds folder moved while it was downloading', async () => {
    const t = makeService({
      behave: {
        onDownload: () =>
          t.update({ depot: { autoDownload: false, buildsDir: path.join(root, 'elsewhere') } }),
      },
    });
    const job = await t.service.waitFor((await t.service.download({ code: 100, scope: 'core' })).jobId);
    expect(job.state).toBe('error');
    expect(job.error).toMatch(/builds folder changed/);
    expect(fs.existsSync(path.join(root, 'elsewhere', '100', BUILD_META))).toBe(false);
  });

  it('reports a Steam login rate limit clearly, without marking the login rejected', async () => {
    const { service } = makeService({ behave: { rateLimit: true } });
    const job = await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    expect(job.state).toBe('error');
    expect(job.error).toMatch(/RateLimitExceeded/);
    expect(job.missing).toBeUndefined();
    expect(service.status().login.state).toBe('remembered');
  });

  it('rejects malformed requests at submit', async () => {
    const { service } = makeService();
    await expect(service.download({ scope: 'core' })).rejects.toThrow(/code, manifests or a build key/);
    await expect(service.download({ code: 100, scope: 'map' })).rejects.toThrow(/worldId/);
    await expect(service.download({ buildKey: '../x', scope: 'core' })).rejects.toThrow(/invalid build key/);
    await expect(service.download({ manifests: { '359551': '1; rm' }, scope: 'core' })).rejects.toThrow(
      /invalid/,
    );
  });

  it('keys a manifests-only request by its catalog code, or m<manifest>', async () => {
    const { service } = makeService();
    const a = await service.download({ manifests: { '359551': '111', '377237': '222' }, scope: 'core' });
    expect(service.status().jobs.find((j) => j.jobId === a.jobId)?.buildKey).toBe('100');
    const b = await service.download({ manifests: { '359551': '333' }, scope: 'core' });
    expect(service.status().jobs.find((j) => j.jobId === b.jobId)?.buildKey).toBe('m333');
    expect((await service.waitFor(b.jobId)).state).toBe('done');
    expect(service.build('m333')?.complete).toBe(true);
  });
});

describe('DepotService builds, tool and login', () => {
  it('deletes only build folders inside the builds folder', async () => {
    const { service } = makeService();
    await service.waitFor((await service.download({ code: 100, scope: 'core' })).jobId);
    const stray = path.join(root, 'builds', '555');
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, 'keep.txt'), 'x');
    await expect(service.deleteBuild('555')).rejects.toThrow(/no \.r6-build\.json/);
    await expect(service.deleteBuild('..')).rejects.toThrow(/not a downloaded build/);
    await expect(service.deleteBuild('live')).rejects.toThrow(/not a downloaded build/);
    await expect(service.deleteBuild('C:\\Windows')).rejects.toThrow(/not a downloaded build/);
    expect(fs.existsSync(path.join(stray, 'keep.txt'))).toBe(true);
    const changed: string[] = [];
    service.onBuildChanged((b) => changed.push(`${b.key}:${b.complete}`));
    await service.deleteBuild('100');
    expect(fs.existsSync(path.join(root, 'builds', '100'))).toBe(false);
    expect(service.builds().map((b) => b.key)).toEqual([]);
    expect(changed).toEqual(['100:false']);
  });

  it('lists builds from disk after a restart and drops files that vanished', async () => {
    const a = makeService();
    await a.service.waitFor((await a.service.download({ code: 100, scope: 'core' })).jobId);
    fs.rmSync(path.join(root, 'builds', '100', 'datapc64.forge'));
    const b = makeService();
    expect(b.service.builds().map((x) => x.key)).toEqual(['100']);
    await b.service.refresh();
    expect(b.service.build('100')).toMatchObject({ complete: false, files: { present: 3, total: 4 } });
    expect(readMeta('100').files).toHaveLength(3);
  });

  it('tool status: override path, mock mode without a tool', async () => {
    const exe = path.join(root, 'DepotDownloader.exe');
    fs.writeFileSync(exe, '');
    expect(makeService({ env: { toolPath: exe } }).service.toolStatus()).toEqual({
      state: 'ready',
      path: exe,
    });
    expect(makeService({ env: { toolPath: path.join(root, 'nope.exe') } }).service.toolStatus().state).toBe(
      'error',
    );
    const mock = makeService({ mock: true, env: { username: USER, buildsDir: path.join(root, 'builds') } });
    expect(mock.service.toolStatus().state).toBe('missing');
    expect((await mock.service.installTool()).state).toBe('missing');
    const job = await mock.service.waitFor((await mock.service.download({ code: 100, scope: 'core' })).jobId);
    expect(job).toMatchObject({ state: 'error', missing: 'tool' });
    expect(job.error).toMatch(/R6_DEPOT_TOOL/);
  });

  it('installTool reports downloading, then ready with the pinned path', async () => {
    const exe = path.join(root, 'tools', 'DepotDownloader.exe');
    const { service, statuses } = makeService({
      pinnedVersion: '3.4.0',
      tool: {
        ensureTool: async (o) => {
          o.onProgress?.(0.5);
          fs.mkdirSync(path.dirname(exe), { recursive: true });
          fs.writeFileSync(exe, '');
          return exe;
        },
        runDepot: async () => ({ exitCode: 0, cancelled: false }),
      },
    });
    expect(service.toolStatus().state).toBe('missing');
    const st = await service.installTool();
    expect(st).toEqual({ state: 'ready', path: exe, version: '3.4.0' });
    expect(statuses.some((s) => s.tool.state === 'downloading')).toBe(true);
    const failing = makeService({
      tool: {
        ensureTool: async () => {
          throw new Error('sha256 mismatch');
        },
        runDepot: async () => ({ exitCode: 0, cancelled: false }),
      },
    });
    expect(await failing.service.installTool()).toMatchObject({ state: 'error', error: 'sha256 mismatch' });
  });

  it('QR login relays prompts, remembers the username, logout forgets it', async () => {
    const { service, fake, qrs, settings } = makeService({ username: undefined, loginSettleMs: 10 });
    expect(service.status().login).toEqual({ state: 'none' });
    const p = service.loginWithQr();
    expect(service.status().login.state).toBe('pending');
    const login = await p;
    expect(login).toEqual({ state: 'remembered', username: USER });
    expect(qrs).toHaveLength(1);
    const args = fake.calls[0].args;
    expect(args).toEqual(
      expect.arrayContaining(['-qr', '-remember-password', '-manifest-only', '-depot', '377237']),
    );
    expect(argOf(args, '-app')).toBe('359550');
    expect(settings().depot?.username).toBe(USER);
    expect(service.status().login).toEqual({ state: 'remembered', username: USER });
    expect(await service.logout()).toEqual({ state: 'none' });
    expect(settings().depot?.username).toBeUndefined();
  });

  it('cancelLogin stops a pending QR login', async () => {
    const { service } = makeService({ username: undefined, behave: { hang: true } });
    const p = service.loginWithQr();
    await new Promise((r) => setTimeout(r, 20));
    service.cancelLogin();
    expect(await p).toEqual({ state: 'none' });
    expect(service.status().login.state).toBe('none');
  });

  it('a login cancelled after the scan succeeded is not remembered', async () => {
    const { service, settings } = makeService({ username: undefined, behave: { hangAfterOk: true } });
    const p = service.loginWithQr();
    await new Promise((r) => setTimeout(r, 20));
    await service.logout();
    expect(await p).toEqual({ state: 'none' });
    expect(settings().depot?.username).toBeUndefined();
    expect(service.status().login.state).toBe('none');
  });

  it('R6_DEPOT_USERNAME pre-seeds a remembered login; logout clears it for the session', async () => {
    const { service } = makeService();
    expect(service.status().login).toEqual({ state: 'remembered', username: USER });
    await service.logout();
    expect(service.status().login).toEqual({ state: 'none' });
  });

  it('builds folder: settings › env › <userData>/builds', async () => {
    const { service } = makeService({ env: {} });
    expect(service.buildsDir()).toBe(path.join(root, 'userData', 'builds'));
    const e = makeService();
    expect(e.service.buildsDir()).toBe(path.join(root, 'builds'));
    await e.service.setToolPath(null);
  });
});
