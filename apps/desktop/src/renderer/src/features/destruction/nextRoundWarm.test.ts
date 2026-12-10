import type { MatchDetail, RoundData } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  NextRoundWarm,
  nextRoundOf,
  WARM_AFTER_S,
  WARM_BATCH,
  WARM_BUSY_MS,
  WARM_GAP_MS,
  type WarmDeps,
  type WarmItem,
  warmProxies,
} from './nextRoundWarm';

const round = (roundIndex: number) => ({ matchId: 'M', roundIndex }) as unknown as RoundData;

function items(n: number, shared = 0): WarmItem[] {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const out: WarmItem[] = [];
  for (let i = 0; i < n; i++)
    out.push({ mesh: new THREE.Mesh(geo), material: new THREE.MeshBasicMaterial() });
  // chunks sharing a variant material and a mesh shape (one program to compile)
  for (let i = 0; i < shared; i++) out.push({ mesh: new THREE.Mesh(geo), material: out[0].material });
  return out;
}

/** Wall clock of the frames below (ms). */
const clock = { now: 0 };

/** Deps with controllable promises: `compile` resolves when `link()` is called. */
function harness(list: WarmItem[], o: { next?: RoundData | null; compiled?: Set<THREE.Material> } = {}) {
  const compiled = o.compiled ?? new Set<THREE.Material>();
  const batches: WarmItem[][] = [];
  const planned: RoundData[] = [];
  let linkers: (() => void)[] = [];
  const deps: WarmDeps = {
    next: async () => (o.next === undefined ? round(5) : o.next),
    plan: (next) => {
      planned.push(next);
      return list;
    },
    compiled: (m) => compiled.has(m),
    compile: (b) => {
      batches.push(b);
      return new Promise<void>((res) =>
        linkers.push(() => {
          for (const it of b) compiled.add(it.material);
          res();
        }),
      );
    },
    now: () => clock.now,
  };
  const link = async () => {
    const l = linkers;
    linkers = [];
    for (const f of l) f();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { deps, batches, planned, link, compiled };
}

const FRAME_MS = 1000 / 60;
type FrameOpts = Partial<{ playing: boolean; dragging: boolean }>;

/** One frame `ms` after the previous one (`dt` clamped like the engine's). */
const tick = (w: NextRoundWarm, ms = FRAME_MS, o: FrameOpts = {}) => {
  clock.now += ms;
  w.update({
    dt: Math.min(0.1, ms / 1000),
    playing: o.playing ?? true,
    dragging: o.dragging ?? false,
    nowMs: clock.now,
    on: true,
  });
};

/** 60 fps frames for `ms` of wall time. */
const run = (w: NextRoundWarm, ms: number, o: FrameOpts = {}) => {
  for (let t = 0; t < ms; t += FRAME_MS) tick(w, FRAME_MS, o);
};

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** Play until the warm-up has loaded the next round (state `planning`, or a final state). */
async function untilLoaded(w: NextRoundWarm) {
  for (let i = 0; i <= WARM_AFTER_S * 60 + 2; i++) tick(w);
  await flush();
}

describe('NextRoundWarm', () => {
  it('waits for the current round to play a while, then compiles the next round in small batches', async () => {
    const list = items(5, 2);
    const h = harness(list);
    const w = new NextRoundWarm(h.deps);
    w.bind(round(4));
    // paused time and drag time do not count
    run(w, 10_000, { playing: false });
    run(w, 10_000, { dragging: true });
    expect(w.stats.state).toBe('waiting');
    for (let i = 0; i < WARM_AFTER_S * 60 - 2; i++) tick(w);
    expect(w.stats.state).toBe('waiting');
    for (let i = 0; i < 3; i++) tick(w);
    expect(w.stats.state).toBe('loading');
    await flush();
    expect(w.stats).toMatchObject({ state: 'planning', next: 5 });
    // planning waits for a quiet frame: not during a drag, not right after a long frame
    tick(w, FRAME_MS, { dragging: true });
    tick(w, WARM_BUSY_MS + 50);
    expect(h.planned).toHaveLength(0);
    tick(w);
    expect(h.planned).toHaveLength(1);
    expect(w.stats).toMatchObject({ state: 'compiling', variants: 5, queued: 5 });
    // one batch at a time, WARM_BATCH stand-ins each, a gap after each link
    tick(w);
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]).toHaveLength(WARM_BATCH);
    tick(w);
    expect(h.batches).toHaveLength(1); // still linking
    await h.link();
    tick(w); // starts the gap
    run(w, WARM_GAP_MS / 2);
    expect(h.batches).toHaveLength(1);
    run(w, WARM_GAP_MS / 2 + 20);
    expect(h.batches).toHaveLength(2);
    // no batch during a drag or right after a long frame
    await h.link();
    run(w, WARM_GAP_MS * 2, { dragging: true });
    tick(w, WARM_BUSY_MS + 50);
    expect(h.batches).toHaveLength(2);
    tick(w);
    expect(h.batches).toHaveLength(3);
    expect(h.batches[2]).toHaveLength(1);
    clock.now += 40; // linking takes a while
    await h.link();
    expect(w.stats).toMatchObject({ state: 'done', compiled: 5, batches: 3 });
    expect(w.stats.ms).toBeGreaterThan(WARM_GAP_MS * 2);
  });

  it('skips materials compiled before; queues every mesh shape of a new material', async () => {
    const list = items(3);
    // the first material also drawn by an instanced mesh: another program
    const inst = new THREE.InstancedMesh(list[0].mesh.geometry, list[0].material, 1);
    list.push({ mesh: inst, material: list[0].material });
    const h = harness(list, { compiled: new Set([list[1].material]) });
    const w = new NextRoundWarm(h.deps);
    w.bind(round(1));
    await untilLoaded(w);
    tick(w); // plan
    expect(w.stats).toMatchObject({ state: 'compiling', variants: 3, queued: 3 });
    tick(w);
    await h.link();
    tick(w);
    run(w, WARM_GAP_MS + 20);
    await h.link();
    expect(h.batches.flat().map((it) => it.mesh)).toEqual([list[0].mesh, list[2].mesh, inst]);
    expect(w.stats.state).toBe('done');
  });

  it('nothing to do: last round, nothing new, or rebound meanwhile', async () => {
    const last = harness(items(2), { next: null });
    const w = new NextRoundWarm(last.deps);
    w.bind(round(9));
    await untilLoaded(w);
    expect(w.stats.state).toBe('none');

    const list = items(2);
    const known = harness(list, { compiled: new Set(list.map((it) => it.material)) });
    const w2 = new NextRoundWarm(known.deps);
    w2.bind(round(1));
    await untilLoaded(w2);
    tick(w2);
    expect(w2.stats).toMatchObject({ state: 'done', variants: 2, queued: 0 });

    const h = harness(items(2));
    const w3 = new NextRoundWarm(h.deps);
    w3.bind(round(1));
    for (let i = 0; i <= WARM_AFTER_S * 60 + 2; i++) tick(w3);
    w3.bind(round(2)); // the round changed while the next one loaded: its result is dropped
    await flush();
    expect(w3.stats.state).toBe('waiting');
    tick(w3);
    expect(h.planned).toHaveLength(0);
    expect(h.batches).toHaveLength(0);
  });

  it('a rebind or unbind aborts the pending load (its round request can be released)', async () => {
    const signals: AbortSignal[] = [];
    const h = harness(items(2));
    const next: WarmDeps['next'] = (_r, signal) => {
      signals.push(signal);
      return new Promise(() => {}); // never arrives
    };
    const w = new NextRoundWarm({ ...h.deps, next });
    w.bind(round(1));
    await untilLoaded(w);
    expect(w.stats.state).toBe('loading');
    expect(signals.map((s) => s.aborted)).toEqual([false]);
    const r2 = round(2);
    w.bind(r2);
    expect(signals[0].aborted).toBe(true);
    await untilLoaded(w);
    // the same round bound again (a 'round' event) still wants its next round
    w.bind(r2);
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    w.bind(null);
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  });

  it('off: nothing starts', () => {
    const h = harness(items(2));
    const w = new NextRoundWarm(h.deps);
    w.bind(round(1));
    for (let i = 0; i < 2000; i++)
      w.update({ dt: 1 / 60, playing: true, dragging: false, nowMs: i * 16, on: false });
    expect(w.stats.state).toBe('waiting');
  });

  it('a failed load or compile ends the warm-up without throwing', async () => {
    const h = harness(items(2));
    h.deps.next = () => Promise.reject(new Error('gone'));
    const w = new NextRoundWarm(h.deps);
    w.bind(round(1));
    await untilLoaded(w);
    expect(w.stats.state).toBe('failed');

    const h2 = harness(items(1));
    h2.deps.compile = () => {
      throw new Error('lost context');
    };
    const w2 = new NextRoundWarm(h2.deps);
    w2.bind(round(1));
    await untilLoaded(w2);
    tick(w2); // plan
    tick(w2); // the batch throws
    await flush();
    expect(w2.stats.state).toBe('done');
  });
});

describe('warm helpers', () => {
  it('nextRoundOf: the next round index of the same match', () => {
    const match = {
      matchId: 'M',
      rounds: [{ roundIndex: 3 }, { roundIndex: 0 }, { roundIndex: 5 }, { roundIndex: 1 }],
    } as unknown as MatchDetail;
    expect(nextRoundOf(match, round(1))).toEqual({ matchId: 'M', roundIndex: 3 });
    expect(nextRoundOf(match, round(3))).toEqual({ matchId: 'M', roundIndex: 5 });
    expect(nextRoundOf(match, round(5))).toBeUndefined();
    expect(nextRoundOf({ ...match, matchId: 'X' }, round(1))).toBeUndefined();
    expect(nextRoundOf(null, round(1))).toBeUndefined();
  });

  it('warmProxies: one stand-in per item with its variant material and the chunk geometry', () => {
    const list = items(2);
    list[1].mesh.receiveShadow = true;
    const g = warmProxies(list);
    expect(g.children).toHaveLength(2);
    const p = g.children[1] as THREE.Mesh;
    expect(p.material).toBe(list[1].material);
    expect(p.geometry).toBe(list[1].mesh.geometry);
    expect(p.receiveShadow).toBe(true);
  });
});
