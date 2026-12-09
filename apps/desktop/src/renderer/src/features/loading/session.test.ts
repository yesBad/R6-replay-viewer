import { createMockRound } from '@r6/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mapLoadProgress, useLoadSignals } from '../../data';
import { applyRoundProgress, resetLoadSignals, trackMapScene } from '../../data/loading';
import { type CharacterLoadSignal, roundToken } from '../characters/readiness';
import type { EquipmentSignal } from '../equipment/progress';
import { readTimings, recordTimings, setTimingStorage } from './history';
import {
  appendSample,
  beginLoading,
  DEGRADED_CONTINUE_MS,
  dismissLoading,
  endLoading,
  feedLoading,
  loadingTestState,
  resetLoadingEnv,
  setLoadingEnv,
  shownProgress,
  update,
  useLoading,
} from './session';

/** Session clock, based on performance.now() like the load signals' timestamps. */
let t0 = 0;
let t = 0;
let engineRound: unknown;
/** End of the last long frame (frame pacing for the scene gate); frames are otherwise drawn "now". */
let lastLongAt = Number.NEGATIVE_INFINITY;
const ready: Record<string, boolean> = {};

beforeEach(() => {
  t0 = performance.now();
  t = t0;
  engineRound = undefined;
  lastLongAt = Number.NEGATIVE_INFINITY;
  for (const k of Object.keys(ready)) delete ready[k];
  resetLoadSignals();
  setTimingStorage(undefined);
  setLoadingEnv({
    now: () => t,
    engine: () => true,
    engineRound: () => engineRound,
    featureReady: (f) => !!ready[f],
    // the readiness flags alone (unit 92's report is tested on its own below)
    charactersLoad: undefined,
    frames: () => ({ lastFrameAt: t, lastLongAt }),
    settleMs: 0,
    // unit 93: not tracked by default (its own tests below feed a signal)
    equipment: undefined,
  });
});
afterEach(() => {
  endLoading();
  resetLoadingEnv();
});

const KEY = 'mock:1';
const stage = (id: string) => useLoading.getState().stages.find((s) => s.id === id);

/** Simulate the engine attaching the round and the map system loading `worldId`. */
function attach(round: ReturnType<typeof createMockRound>) {
  engineRound = round;
  mapLoadProgress.begin(round.header.worldId);
  trackMapScene(round.header.worldId, 'ensuring');
}

describe('loading session', () => {
  it('runs from open to ready with stage timings and a monotonic bar', () => {
    setLoadingEnv({ settleMs: 500 });
    beginLoading(KEY);
    expect(useLoading.getState()).toMatchObject({ key: KEY, active: true, ready: false });
    t = t0 + 100;
    applyRoundProgress({ ref: { mock: 1 }, phase: 'decode', step: 'pawns', progress: 0.5, source: 'parse' });
    expect(stage('round')).toMatchObject({ state: 'running', progress: 0.5 });
    const round = createMockRound(1);
    t = t0 + 300;
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: ['a', 'b'] });
    expect(stage('round')).toMatchObject({ state: 'done', startedAt: t0, endedAt: t0 + 300 });
    t = t0 + 400;
    attach(round);
    update();
    expect(stage('build')?.state).toBe('running');
    t = t0 + 500;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.progress({ phase: 'textures', done: 5, total: 10 });
    expect(stage('build')).toMatchObject({ state: 'done', note: 'From asset cache' });
    expect(stage('map')).toMatchObject({ state: 'running', detail: 'Textures 5 / 10' });
    mapLoadProgress.progress({ phase: 'compile', done: 0, total: 1 });
    t = t0 + 1000;
    mapLoadProgress.end(false);
    expect(useLoading.getState().ready).toBe(false); // operators still loading
    ready.characters = true;
    t = t0 + 1100;
    update();
    // last gate: smooth frames. A 600 ms stall (shader linking) at 1300 → ready 500 ms after it
    expect(stage('scene')).toMatchObject({
      state: 'running',
      detail: 'Compiling shaders',
      startedAt: t0 + 1100,
    });
    expect(useLoading.getState()).toMatchObject({
      ready: false,
      active: true,
      phaseText: 'Compiling shaders',
    });
    lastLongAt = t0 + 1300;
    t = t0 + 1700;
    update();
    expect(useLoading.getState().ready).toBe(false);
    t = t0 + 1800;
    update();
    const s = useLoading.getState();
    expect(s).toMatchObject({ ready: true, active: false, overall: 1, readyAt: t0 + 1800 });
    expect(stage('scene')).toMatchObject({ state: 'done', endedAt: t0 + 1800 });
    expect(stage('build')).toMatchObject({ startedAt: t0 + 400, endedAt: t0 + 500 });
    expect(stage('map')).toMatchObject({ startedAt: t0 + 500, endedAt: t0 + 1000 });
    const log = s.log.map((l) => l.overall);
    for (let i = 1; i < log.length; i++) expect(log[i]).toBeGreaterThanOrEqual(log[i - 1]);
    const hook = loadingTestState();
    expect(hook.stages.map((x) => [x.id, x.state])).toEqual([
      ['round', 'done'],
      ['build', 'done'],
      ['map', 'done'],
      ['characters', 'done'],
      ['equipment', 'skipped'],
      ['scene', 'done'],
      ['sound', 'running'],
    ]);
    expect(hook.elapsedMs).toBe(1800);
  });

  it('the bar never moves back when a stage gains weight', () => {
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: ['1'] });
    attach(round);
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.end(false);
    update();
    const before = useLoading.getState().overall;
    // an operator extraction job appears: characters weigh more, the raw ratio drops
    useLoadSignals.setState({
      jobs: {
        'characters:1': {
          jobId: 'j',
          kind: 'characters',
          key: '1',
          state: 'running',
          phase: 'characters',
          done: 0,
          total: 4,
          at: t + 1,
          startedAt: t,
        },
      },
    });
    expect(useLoading.getState().overall).toBe(before);
  });

  it('a parse error keeps the overlay up (fatal)', () => {
    beginLoading(KEY);
    feedLoading(KEY, { loaded: false, error: 'Replay could not be read' });
    expect(useLoading.getState()).toMatchObject({ active: true, ready: false });
    expect(useLoading.getState().fatal?.message).toBe('Replay could not be read');
  });

  it('a degraded load waits for the user, then continues by itself', () => {
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] });
    attach(round);
    ready.characters = true;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.fail(new Error('boom'));
    mapLoadProgress.end(true);
    expect(useLoading.getState()).toMatchObject({ ready: true, active: true });
    expect(useLoading.getState().degraded?.message).toBe('Map failed to load: boom');
    t += DEGRADED_CONTINUE_MS - 1;
    update();
    expect(useLoading.getState().active).toBe(true);
    t += 2;
    update();
    expect(useLoading.getState().active).toBe(false);
  });

  it('continue dismisses a degraded load at once', () => {
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] });
    attach(round);
    ready.characters = true;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.fail(new Error('boom'));
    mapLoadProgress.end(true);
    dismissLoading();
    expect(useLoading.getState().active).toBe(false);
  });

  it('ignores feeds for another key and restarts on a new key', () => {
    beginLoading(KEY);
    feedLoading('mock:2', { loaded: true, round: {}, worldId: 'x' });
    expect(stage('round')?.state).toBe('running');
    beginLoading(KEY); // same key: kept (StrictMode re-run)
    expect(useLoading.getState().key).toBe(KEY);
    t = t0 + 4000;
    beginLoading('mock:2');
    expect(useLoading.getState()).toMatchObject({ key: 'mock:2', startedAt: t0 + 4000, overall: 0 });
    endLoading('mock:1'); // stale end: ignored
    expect(useLoading.getState().key).toBe('mock:2');
    endLoading('mock:2');
    expect(useLoading.getState().key).toBeNull();
  });
});

describe('unit 92: operators report', () => {
  it("the previous round's readiness flag never finishes the operators stage; this round's report does", () => {
    let report: CharacterLoadSignal | null = null;
    setLoadingEnv({ charactersLoad: () => report });
    ready.characters = true; // still set by the previous round (or the engine's first, empty one)
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: ['a'] });
    attach(round);
    update();
    expect(stage('characters')?.state).toBe('running');
    const base: CharacterLoadSignal = {
      round: roundToken(createMockRound(2)),
      state: 'done',
      phase: 'done',
      heroes: 1,
      files: { done: 2, total: 2 },
      progress: 1,
      anim: 'ready',
      failures: [],
      startedAt: t0,
      at: t0,
    };
    report = base; // another round's report
    update();
    expect(stage('characters')?.state).toBe('running');
    report = {
      ...base,
      round: roundToken(round),
      state: 'loading',
      phase: 'models',
      progress: 0.5,
      files: { done: 1, total: 2 },
    };
    update();
    expect(stage('characters')).toMatchObject({ state: 'running', detail: 'Loading operator models 1 / 2' });
    report = { ...base, round: roundToken(round), state: 'failed', error: '1 operator model failed: A body' };
    update();
    expect(stage('characters')).toMatchObject({ state: 'failed', error: '1 operator model failed: A body' });
  });
});

describe('progress log', () => {
  it('folds bursts of counter updates and keeps every phase change', () => {
    let log = appendSample([], { t: 0, overall: 0, phase: 'Opening replay' });
    // 400 texture counts in 400 ms: one sample per 250 ms window, newest kept
    for (let i = 1; i <= 400; i++)
      log = appendSample(log, { t: 1000 + i, overall: 0.2 + i / 1000, phase: `Textures ${i} / 400` });
    log = appendSample(log, { t: 1500, overall: 0.7, phase: 'Compiling shaders' });
    expect(log.map((s) => s.phase)).toEqual([
      'Opening replay',
      'Textures 1 / 400',
      'Textures 250 / 400',
      'Textures 400 / 400',
      'Compiling shaders',
    ]);
    // slow counters keep one sample per step (>= 250 ms apart)
    let slow = appendSample([], { t: 0, overall: 0, phase: 'Textures 0 / 9' });
    for (let i = 1; i <= 9; i++)
      slow = appendSample(slow, { t: i * 300, overall: i / 10, phase: `Textures ${i} / 9` });
    expect(slow).toHaveLength(10);
    expect(slow.at(-1)?.phase).toBe('Textures 9 / 9');
    // unchanged samples are dropped
    expect(appendSample(slow, { ...(slow.at(-1) as (typeof slow)[0]), t: 99_999 })).toBe(slow);
  });
});

describe('scene gate', () => {
  function toScene() {
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] });
    attach(round);
    ready.characters = true;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.end(false);
  }

  it('a frame overdue right now counts as a stall (the timer can run before the next frame)', () => {
    setLoadingEnv({
      settleMs: 500,
      frames: () => ({ lastFrameAt: t0, lastLongAt: Number.NEGATIVE_INFINITY }),
    });
    toScene();
    t = t0 + 2000; // no frame since t0: the main thread was blocked
    update();
    expect(useLoading.getState().ready).toBe(false);
  });

  it('gives up waiting after the cap and says so', () => {
    setLoadingEnv({ settleMs: 500 });
    toScene();
    for (let i = 1; i <= 90; i++) {
      t = t0 + i * 100;
      lastLongAt = t; // stalls all the time
      update();
    }
    expect(useLoading.getState().ready).toBe(true);
    expect(stage('scene')?.note).toMatch(/^Still busy after 8\.\d s, continuing$/);
  });

  it('no frame pacing (no engine loop) settles at once', () => {
    setLoadingEnv({ settleMs: 500, frames: () => undefined });
    toScene();
    expect(useLoading.getState().ready).toBe(true);
  });
});

describe('after the loading screen is gone', () => {
  it('a later map reload (quality change, restored context, test hook) never brings it back', () => {
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] });
    attach(round);
    ready.characters = true;
    ready.audio = true;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.end(false);
    update();
    expect(useLoading.getState()).toMatchObject({ ready: true, active: false });
    // the engine reloads the map (another world id for a test scene, or the same one)
    mapLoadProgress.begin(`override:${round.header.worldId}`);
    t = t0 + 5000;
    update();
    expect(useLoading.getState()).toMatchObject({
      ready: true,
      active: false,
      overall: 1,
      phaseText: 'Ready',
    });
    expect(stage('map')?.state).toBe('done');
    mapLoadProgress.begin(round.header.worldId);
    update();
    expect(useLoading.getState().active).toBe(false);
  });
});

describe('a map reload during the renderer gate', () => {
  it('does not send the map stage back: the session still completes', () => {
    setLoadingEnv({ settleMs: 500 });
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] });
    attach(round);
    ready.characters = true;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.end(false);
    update();
    expect(stage('scene')?.state).toBe('running');
    // e.g. engine.loadStress right after the `map` flag: a reload under another world id
    mapLoadProgress.begin(`override:${round.header.worldId}`);
    t = t0 + 600;
    update();
    expect(stage('map')?.state).toBe('done');
    expect(useLoading.getState()).toMatchObject({ ready: true, active: false });
  });
});

describe('shown progress and time left (unit 96)', () => {
  const W = '441825219764';
  const buildJob = (phase: string, done: number, total: number) =>
    useLoadSignals.setState((st) => ({
      jobs: {
        ...st.jobs,
        [`mapScene:${W}`]: {
          jobId: 'b',
          kind: 'mapScene',
          key: W,
          state: 'running',
          phase,
          done,
          total,
          at: t,
          startedAt: t0,
        },
      },
    }));
  /** A round on map W attached with a cold build running. */
  function coldBuild() {
    beginLoading(KEY);
    const round = createMockRound(1);
    round.header.worldId = W;
    feedLoading(KEY, { loaded: true, round, worldId: W, heroes: [] });
    engineRound = round;
    mapLoadProgress.begin(W);
    trackMapScene(W, 'ensuring');
    update();
    return round;
  }

  it('eases through a build step that reports nothing, never backwards', () => {
    coldBuild();
    t = t0 + 1000;
    buildJob('placements', 0, 1);
    const at0 = stage('build')?.progress ?? 0;
    expect(at0).toBe(0);
    const seen: number[] = [];
    for (let i = 1; i <= 100; i++) {
      t = t0 + 1000 + i * 100;
      update();
      seen.push(stage('build')?.progress ?? 0);
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    // moving, but short of the phase's end (0.15) until it reports
    expect(seen[seen.length - 1]).toBeGreaterThan(0.02);
    expect(seen[seen.length - 1]).toBeLessThan(0.15);
    const before = useLoading.getState().overall;
    t += 100;
    buildJob('meshes', 1, 100);
    expect(stage('build')?.progress ?? 0).toBeGreaterThanOrEqual(seen[seen.length - 1]);
    expect(useLoading.getState().overall).toBeGreaterThanOrEqual(before);
  });

  it('an unknown build phase never moves the bar back', () => {
    coldBuild();
    t = t0 + 1000;
    buildJob('textures', 400, 800);
    const p = stage('build')?.progress ?? 0;
    expect(p).toBeGreaterThan(0.4);
    t = t0 + 1100;
    buildJob('future-phase', 1, 3);
    expect(stage('build')).toMatchObject({
      state: 'running',
      detail: 'Building map scene: future-phase 1 / 3',
    });
    expect(stage('build')?.progress ?? 0).toBeGreaterThanOrEqual(p);
  });

  it('shownProgress keeps a stage from moving back and caps the easing', () => {
    const s = { id: 'map', label: 'Map', state: 'running', weight: 40, gate: true } as const;
    expect(
      shownProgress({ ...s, progress: 0.3 }, { state: 'running', progress: 0.5 }, {}, { totalMs: 1 }, 0),
    ).toBe(0.5);
    const eased = shownProgress(
      { ...s, progress: 0.96, ceiling: 1 },
      undefined,
      { stepAt: 0 },
      { totalMs: 10_000 },
      1e9,
    );
    expect(eased).toBeCloseTo(0.96 + 0.04 * 0.9, 6);
    // indeterminate stays indeterminate
    expect(
      shownProgress({ ...s }, { state: 'running', progress: 0.5 }, {}, { totalMs: 1 }, 0),
    ).toBeUndefined();
  });

  it('shows the time left from earlier loads of this map, then records this one', () => {
    recordTimings({
      [`build:cached:${W}`]: 700,
      [`map:load:${W}`]: 10_000,
      'characters:load': 3000,
      [`scene:settle:${W}`]: 1000,
      'round:parse': 500,
    });
    beginLoading(KEY);
    applyRoundProgress({ ref: { mock: 1 }, phase: 'decode', progress: 0.5, source: 'parse' });
    const round = createMockRound(1);
    round.header.worldId = W;
    t = t0 + 200;
    feedLoading(KEY, { loaded: true, round, worldId: W, heroes: [] });
    attach(round);
    update();
    expect(useLoading.getState().etaSeconds).toBeUndefined(); // not yet confident for long enough
    trackMapScene(W, 'ready');
    const etas: number[] = [];
    for (let i = 1; i <= 60; i++) {
      t = t0 + 200 + i * 100;
      mapLoadProgress.progress({ phase: 'textures', done: i, total: 100 });
      const e = useLoading.getState().etaSeconds;
      if (e !== undefined) etas.push(e);
    }
    expect(etas.length).toBeGreaterThan(40);
    expect(etas[0]).toBeGreaterThanOrEqual(8);
    expect(etas[0]).toBeLessThanOrEqual(12);
    for (let i = 1; i < etas.length; i++) expect(etas[i]).toBeLessThanOrEqual(etas[i - 1]);
    expect(loadingTestState().etaText).toMatch(/^about \d+ s left$/);
    expect(stage('map')?.etaSeconds).toBeGreaterThan(0);
    // finish: the time left goes, and this load's timings are recorded once
    t = t0 + 7000;
    mapLoadProgress.end(false);
    ready.characters = true;
    update();
    expect(useLoading.getState()).toMatchObject({ ready: true, active: false, etaSeconds: undefined });
    const rec = readTimings();
    expect(rec[`map:load:${W}`].n).toBe(2);
    expect(rec[`map:load:${W}`].ms).toBeLessThan(10_000);
    expect(rec['build:cached'].n).toBe(1);
    t = t0 + 8000;
    update();
    expect(readTimings()[`map:load:${W}`].n).toBe(2);
  });

  it('a degraded load records nothing', () => {
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] });
    attach(round);
    ready.characters = true;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.fail(new Error('boom'));
    mapLoadProgress.end(true);
    expect(useLoading.getState().ready).toBe(true);
    expect(readTimings()).toEqual({});
  });
});

describe('equipment (unit 93)', () => {
  const signal = (o: Partial<EquipmentSignal> = {}): EquipmentSignal => ({
    total: 10,
    done: 4,
    missing: 0,
    warmTotal: 0,
    warmDone: 0,
    complete: false,
    startedAt: t0,
    ...o,
  });

  it('holds the reveal until the round’s equipment is loaded and compiled', () => {
    let eq: EquipmentSignal | null = null;
    let asked: unknown;
    setLoadingEnv({
      equipment: (r) => {
        asked = r;
        return eq;
      },
    });
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] });
    expect(stage('equipment')?.state).toBe('pending'); // not attached yet
    attach(round);
    ready.characters = true;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.end(false);
    update();
    expect(asked).toBe(round);
    expect(stage('equipment')).toMatchObject({ state: 'running', detail: 'Preparing equipment' });
    expect(useLoading.getState()).toMatchObject({ ready: false, phaseText: 'Preparing equipment' });
    eq = signal({ detail: 'Gadget models 4 / 10' });
    t = t0 + 200;
    update();
    expect(stage('equipment')).toMatchObject({
      state: 'running',
      progress: 0.4,
      detail: 'Gadget models 4 / 10',
    });
    expect(stage('scene')?.state).toBe('pending');
    eq = signal({ done: 10, warmTotal: 6, warmDone: 3, detail: 'Compiling equipment shaders 3 / 6' });
    update();
    expect(stage('equipment')?.progress).toBeCloseTo(13 / 16);
    eq = signal({ done: 10, missing: 2, warmTotal: 6, warmDone: 6, complete: true });
    t = t0 + 900;
    update();
    expect(stage('equipment')).toMatchObject({
      state: 'done',
      note: '10 items, 2 without a model',
      startedAt: t0,
      endedAt: t0 + 900,
    });
    expect(useLoading.getState()).toMatchObject({ ready: true, active: false });
  });

  it('a capped prefetch continues and says so', () => {
    setLoadingEnv({ equipment: () => signal({ complete: true, timedOut: 3 }) });
    beginLoading(KEY);
    const round = createMockRound(1);
    feedLoading(KEY, { loaded: true, round, worldId: round.header.worldId, heroes: [] });
    attach(round);
    ready.characters = true;
    trackMapScene(round.header.worldId, 'ready');
    mapLoadProgress.end(false);
    update();
    expect(stage('equipment')).toMatchObject({ state: 'done', note: 'Continuing, 3 still loading' });
    expect(useLoading.getState().ready).toBe(true);
  });
});
