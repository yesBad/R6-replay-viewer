import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AnimLibrary } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  animSectionChecks,
  firstSoundBank,
  operatorCandidate,
  runSelfTest,
  type SelfTestDeps,
  SelfTestService,
  type SelfTestWorker,
  worldCandidates,
} from './selftest';
import type { IndexInfo } from './service';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function lib(over: Partial<AnimLibrary> = {}): AnimLibrary {
  return {
    format: 'r6-anims',
    version: 4,
    builtAt: '',
    bin: 'clips.bin',
    clips: [{ uid: '1', name: 'Knife_Hit', duration: 1 } as never],
    melee: [{} as never],
    locomotion: [{} as never, {} as never],
    actions: [{} as never],
    deaths: [{} as never],
    fp: { clips: { idle: 0 }, melee: [], bones: {}, skeleton: {} } as never,
    ...over,
  };
}

/** A worker whose Oodle cannot decode (unit 123's broken fake, as the worker would report it). */
function brokenOodleWorker(calls: string[] = []): SelfTestWorker {
  return {
    call: async <T>(method: string, args: unknown[] = []) => {
      calls.push(args[0] === undefined ? method : `${method}:${String(args[0])}`);
      if (method === 'open')
        return { entries: 1234, forges: ['datapc64.forge', 'datapc64_ondemand.forge'] } as T;
      if (method === 'close') return undefined as T;
      const kind = args[0];
      if (kind === 'block')
        return { state: 'fail', detail: 'asset 0: Oodle: chunk 0 decompressed 0 of 4096' } as T;
      return { state: 'fail', detail: `${String(kind)}: Oodle: chunk 0 decompressed 0 of 4096` } as T;
    },
    terminate: async () => undefined,
  };
}

function deps(over: Partial<SelfTestDeps> = {}): SelfTestDeps & { logs: string[] } {
  const logs: string[] = [];
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-124-self-'));
  roots.push(cacheDir);
  return {
    mock: false,
    canExtract: async () => ({
      ok: true,
      env: { gameDir: 'G', indexPath: 'I', oodlePath: 'C:/x/oo2core_9_win64.dll', cacheDir, textureTier: 1 },
    }),
    indexInfo: async (): Promise<IndexInfo> => ({
      state: 'fresh',
      path: 'I',
      entries: 1234,
      builtAt: '2026-12-01T00:00:00.000Z',
    }),
    animLibrary: () => ({ lib: lib() }),
    worker: brokenOodleWorker(),
    log: (m) => logs.push(m),
    logs,
    ...over,
  };
}

describe('runSelfTest (unit 124)', () => {
  it('times each step, turns a throw into a failure with its message', async () => {
    let t = 0;
    const r = await runSelfTest(
      [
        {
          id: 'a',
          label: 'A',
          run: () => {
            t += 5;
            return { state: 'pass', detail: 'ok' };
          },
        },
        {
          id: 'b',
          label: 'B',
          run: () => {
            t += 7;
            throw new Error('read failed\n  at x');
          },
        },
      ],
      { now: () => t },
    );
    expect(r.checks).toEqual([
      { id: 'a', label: 'A', state: 'pass', ms: 5, detail: 'ok' },
      { id: 'b', label: 'B', state: 'fail', ms: 7, detail: 'read failed' },
    ]);
    expect(r.ms).toBe(12);
    expect(r.cancelled).toBeUndefined();
  });

  it('stops between steps once cancelled', async () => {
    const abort = new AbortController();
    const r = await runSelfTest(
      [
        {
          id: 'a',
          label: 'A',
          run: () => {
            abort.abort();
            return { state: 'pass' };
          },
        },
        { id: 'b', label: 'B', run: () => ({ state: 'pass' }) },
      ],
      { signal: abort.signal },
    );
    expect(r.checks.map((c) => c.id)).toEqual(['a']);
    expect(r.cancelled).toBe(true);
  });
});

describe('SelfTestService (unit 124)', () => {
  it('a broken Oodle fails every read with the error, the index and library still pass', async () => {
    const calls: string[] = [];
    const d = deps({ worker: brokenOodleWorker(calls) });
    const svc = new SelfTestService(d);
    const progress: number[] = [];
    const r = await svc.run({}, (p) => progress.push(p.done));
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(by.index?.state).toBe('pass');
    expect(by.open?.detail).toBe('1,234 entries, oo2core_9_win64.dll');
    expect(by.oodle?.state).toBe('fail');
    expect(by.oodle?.detail).toMatch(/^datapc64\.forge FAILED \d+ ms: asset 0: Oodle: chunk 0/);
    expect(by.world?.detail).toBe('world: Oodle: chunk 0 decompressed 0 of 4096');
    expect(by.body?.state).toBe('fail');
    expect(by.sound?.state).toBe('skip'); // no media index in the cache
    expect(by['anim:melee']).toMatchObject({ state: 'pass', detail: '1 melee clips' });
    expect(by['anim:rappel']).toMatchObject({ state: 'info' });
    expect(progress.at(-1)).toBe(r.checks.length);
    expect(calls).toContain('check:block');
    expect(calls.at(-1)).toBe('close');
    expect(svc.last).toBe(r);
    expect(d.logs[0]).toMatch(/^check game files: \d+ ok, \d+ failed in \d+ ms: Oodle/);
  });

  it('skips the reads without an index, says why the library is missing', async () => {
    const calls: string[] = [];
    const svc = new SelfTestService(
      deps({
        indexInfo: async () => ({ state: 'missing', path: 'I' }),
        animLibrary: () => ({ reason: 'build failed: melee state machine not found' }),
        worker: brokenOodleWorker(calls),
      }),
    );
    const r = await svc.run();
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(by.index).toMatchObject({ state: 'fail', detail: 'missing' });
    expect(by.open).toMatchObject({ state: 'skip', detail: 'no forge index yet' });
    expect(by.world).toMatchObject({ state: 'skip', detail: 'index not open (no forge index yet)' });
    expect(by['anim:locomotion']).toMatchObject({
      state: 'fail',
      detail: 'no library: build failed: melee state machine not found',
    });
    expect(calls).toEqual(['close']);
  });

  it('one run at a time; cancel ends the worker and marks the run', async () => {
    let release: () => void = () => undefined;
    let terminated = 0;
    const worker: SelfTestWorker = {
      call: async <T>(method: string) => {
        if (method === 'open') {
          await new Promise<void>((r) => {
            release = r;
          });
          throw new Error('selftest worker exited (1)');
        }
        return undefined as T;
      },
      terminate: async () => {
        terminated++;
        release();
      },
    };
    const svc = new SelfTestService(deps({ worker }));
    const a = svc.run();
    const b = svc.run();
    expect(svc.busy).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    await svc.cancel();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBe(rb);
    expect(ra.cancelled).toBe(true);
    expect(ra.checks.map((c) => c.id)).toEqual(['index']);
    expect(terminated).toBe(1);
    expect(svc.busy).toBe(false);
  });

  it('mock mode never touches the worker', async () => {
    const calls: string[] = [];
    const r = await new SelfTestService(deps({ mock: true, worker: brokenOodleWorker(calls) })).run();
    expect(r.checks[0]).toMatchObject({ id: 'index', state: 'skip' });
    expect(r.checks.some((c) => c.id === 'anim:melee')).toBe(true);
    expect(calls).toEqual(['close']);
    // no mock library: a skip, not five failures
    const none = await new SelfTestService(
      deps({ mock: true, animLibrary: () => ({ lib: undefined }) }),
    ).run();
    expect(none.checks.map((c) => `${c.id}:${c.state}`)).toEqual(['index:skip', 'anim:skip']);
  });
});

describe('self-test inputs (unit 124)', () => {
  it('library sections carry their warnings', async () => {
    const steps = animSectionChecks(
      lib({ melee: [], warnings: ['melee: state machine not found (x)'] }),
      undefined,
    );
    const melee = await steps[0]?.run();
    expect(melee).toEqual({ state: 'fail', detail: 'melee: state machine not found (x)' });
  });

  it('known maps and an operator to read', () => {
    expect(worldCandidates().length).toBeGreaterThan(10);
    expect(worldCandidates().some((c) => c.label === 'Clubhouse')).toBe(true);
    expect(operatorCandidate()?.label).toBe('ASH');
  });

  it('picks a mid-sized bank from the media index', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-124-bank-'));
    roots.push(dir);
    fs.mkdirSync(path.join(dir, 'sound'));
    fs.writeFileSync(
      path.join(dir, 'sound', 'media-index.json'),
      JSON.stringify({
        banks: [
          { uid: '1', size: 10 },
          { uid: '2', size: 500, name: 'Weapons' },
          { uid: '3', size: 9000 },
        ],
      }),
    );
    expect(firstSoundBank(dir)).toEqual({ uid: '2', name: 'Weapons' });
    expect(firstSoundBank(path.join(dir, 'none'))).toBeUndefined();
  });
});
