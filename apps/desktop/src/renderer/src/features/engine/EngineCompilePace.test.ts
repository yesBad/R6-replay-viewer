import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompilePace, gpuCaughtUp, STEP_MS } from './EngineCompilePace';

/** A pace whose `later` runs when the test pumps it, over a fake program cache. */
function setup(caughtUp?: () => Promise<void> | null) {
  let programs = 0;
  let clock = 0;
  const pending: (() => void)[] = [];
  const pace = new CompilePace(
    () => programs,
    () => clock,
    (fn) => {
      pending.push(fn);
    },
    caughtUp,
  );
  const linking: { rep: THREE.Object3D; done: () => void }[] = [];
  /** `fresh` reps build a program; each compile resolves when the test links it. */
  const compile =
    (fresh: Set<THREE.Object3D>, cost = 0) =>
    (rep: THREE.Object3D) => {
      clock += cost;
      if (fresh.has(rep)) programs++;
      return new Promise<void>((resolve) => {
        linking.push({ rep, done: resolve });
      });
    };
  const pump = async () => {
    await new Promise((r) => setTimeout(r, 0));
    while (pending.length) (pending.shift() as () => void)();
  };
  return { pace, compile, linking, pump };
}

const reps = (n: number) => Array.from({ length: n }, () => new THREE.Object3D());

describe('unit 130: CompilePace', () => {
  it('one new program per step; cached representatives ride along; a call resolves once its own linked', async () => {
    const { pace, compile, linking, pump } = setup();
    const [a, b, c, d] = reps(4);
    let doneA = false;
    let doneB = false;
    void pace.add([a, b, c], compile(new Set([a, c]))).then(() => {
      doneA = true;
    });
    void pace.add([d], compile(new Set([d]))).then(() => {
      doneB = true;
    });
    await pump();
    // a builds a program: the step stops there
    expect(linking.map((l) => l.rep)).toEqual([a]);
    expect(pace.queued).toBe(3);
    linking[0].done();
    await pump();
    // b is cached, c builds: both in the second step
    expect(linking.map((l) => l.rep)).toEqual([a, b, c]);
    linking[1].done();
    await pump();
    expect(linking).toHaveLength(3); // c still linking
    linking[2].done();
    await pump();
    expect(doneA).toBe(true);
    expect(linking.map((l) => l.rep)).toEqual([a, b, c, d]);
    expect(doneB).toBe(false);
    linking[3].done();
    await pump();
    expect(doneB).toBe(true);
    expect(pace.stats).toMatchObject({ jobs: 2, steps: 3, objects: 4, queued: 0, timeouts: 0 });
  });

  it('a step of cached representatives stops after its main-thread budget', async () => {
    const { pace, compile, linking, pump } = setup();
    const rs = reps(6);
    void pace.add(rs, compile(new Set(), STEP_MS / 2));
    await pump();
    expect(linking).toHaveLength(2);
    for (const l of linking) l.done();
    await pump();
    expect(linking).toHaveLength(4);
  });

  it('a compile that throws or rejects counts as done', async () => {
    const { pace, pump } = setup();
    const [a, b] = reps(2);
    let n = 0;
    const done = pace.add([a, b], (rep) => {
      n++;
      if (rep === a) throw new Error('lost context');
      return Promise.reject(new Error('link'));
    });
    await pump();
    await pump();
    await done;
    expect(n).toBe(2);
  });

  it('nothing to compile resolves at once', async () => {
    const { pace } = setup();
    await pace.add([], () => Promise.resolve());
    expect(pace.stats.jobs).toBe(0);
  });

  it('with fences, a step that built a program ends once the GPU process caught up, before its link', async () => {
    const fences: (() => void)[] = [];
    const { pace, compile, linking, pump } = setup(
      () =>
        new Promise<void>((resolve) => {
          fences.push(resolve);
        }),
    );
    const [a, b] = reps(2);
    let done = false;
    void pace.add([a, b], compile(new Set([a, b]))).then(() => {
      done = true;
    });
    await pump();
    expect(linking.map((l) => l.rep)).toEqual([a]);
    expect(fences).toHaveLength(1);
    fences[0](); // translated: the next program may go, a still linking
    await pump();
    expect(linking.map((l) => l.rep)).toEqual([a, b]);
    linking[1].done(); // b links first: the call still waits for a
    await pump();
    expect(done).toBe(false);
    linking[0].done();
    await pump();
    expect(done).toBe(true);
    expect(pace.stats).toMatchObject({ steps: 2, timeouts: 0 });
  });
});

describe('unit 130: gpuCaughtUp', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls a fence without blocking until it signalled, then deletes it', async () => {
    vi.useFakeTimers();
    const sync = {};
    let status = 0x911b; // TIMEOUT_EXPIRED
    const calls: string[] = [];
    const gl = {
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      TIMEOUT_EXPIRED: 0x911b,
      fenceSync: () => sync,
      flush: () => calls.push('flush'),
      clientWaitSync: (s: object, flags: number, timeout: number) => {
        expect([s, flags, timeout]).toEqual([sync, 0, 0]);
        calls.push('wait');
        return status;
      },
      deleteSync: (s: object) => {
        expect(s).toBe(sync);
        calls.push('delete');
      },
    } as unknown as WebGL2RenderingContext;
    let done = false;
    void gpuCaughtUp(gl)?.then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(40);
    expect(done).toBe(false);
    status = 0x911a; // CONDITION_SATISFIED
    await vi.advanceTimersByTimeAsync(20);
    expect(done).toBe(true);
    expect(calls[0]).toBe('flush');
    expect(calls.at(-1)).toBe('delete');
  });

  it('null without fences', () => {
    expect(gpuCaughtUp({} as WebGL2RenderingContext)).toBeNull();
  });
});
