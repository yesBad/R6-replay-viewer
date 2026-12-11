import { describe, expect, it } from 'vitest';
import {
  CONFIDENT_FOR_MS,
  estimateOverall,
  estimateStage,
  expectedDuration,
  formatEta,
  formatEtaShort,
  HIDE_AFTER_MS,
  measurePace,
  PACE_MAX,
  PRIOR_BUILT_MS,
  PRIOR_EQUIPMENT_SWITCH_MS,
  PRIOR_EXTRACT_MS,
  PRIOR_MS,
  PRIOR_SCENE_COLD_MS,
  quantizeSeconds,
  type StageEstimate,
  smoothEta,
  stageTimings,
  stageVariant,
  steppedRemaining,
} from './eta';
import type { TimingRecord } from './history';
import type { Stage, StageId } from './stages';
import { WEIGHTS } from './stages';

const W = '441825219764';
const st = (id: StageId, p: Partial<Stage> = {}): Stage => ({
  id,
  label: id,
  state: 'running',
  weight: 1,
  gate: id !== 'sound',
  ...p,
});
const rec = (ms: number, at = 1): TimingRecord[string] => ({ ms, n: 1, at });

describe('stageVariant', () => {
  it('names the kind of work from the stage', () => {
    expect(stageVariant(st('build', { state: 'done', note: 'From asset cache' }))).toBe('cached');
    expect(stageVariant(st('build', { state: 'done', note: 'Built in 40 s' }))).toBe('built');
    expect(stageVariant(st('build', { state: 'done', note: 'Already loaded' }))).toBe('loaded');
    expect(stageVariant(st('build', { detail: 'Building map scene: textures 3 / 9' }), { worldId: W })).toBe(
      'built',
    );
    expect(stageVariant(st('build', { detail: 'Checking map cache' }), { worldId: W })).toBeUndefined();
    expect(stageVariant(st('build', { state: 'pending' }), { worldId: W, sameMap: true })).toBe('loaded');
    expect(stageVariant(st('build', { state: 'pending' }))).toBeUndefined();
    expect(stageVariant(st('map', { state: 'pending' }), { worldId: W })).toBe('load');
    expect(stageVariant(st('map', { state: 'pending' }))).toBeUndefined();
    expect(stageVariant(st('characters', { weight: WEIGHTS.charactersExtract }))).toBe('extract');
    expect(stageVariant(st('characters', { weight: WEIGHTS.characters }))).toBe('load');
    expect(stageVariant(st('round', { state: 'done', note: 'From memory cache' }))).toBe('cache');
    expect(stageVariant(st('round'), { roundSource: 'parse' })).toBe('parse');
  });
});

describe('expectedDuration', () => {
  const timings: TimingRecord = {
    'map:load': rec(9000, 1),
    [`map:load:${W}`]: rec(14_000, 2),
    'build:built': rec(45_000, 1),
    [`build:built:${W}`]: rec(50_000, 3),
    'round:parse': rec(1200, 1),
    'round:memory': rec(150, 5),
  };

  it('prefers this map, then any map, then the prior', () => {
    expect(expectedDuration({ id: 'map' }, 'load', W, timings)).toEqual({ ms: 14_000, source: 'history' });
    expect(expectedDuration({ id: 'map' }, 'load', 'other', timings)).toEqual({
      ms: 9000,
      source: 'history',
    });
    expect(expectedDuration({ id: 'map' }, 'load', W, {})).toEqual({ ms: PRIOR_MS.map, source: 'prior' });
    expect(expectedDuration({ id: 'map' }, 'loaded', W, {}).ms).toBeLessThan(1000);
  });

  it('a map built before is guessed from the cache now, a new map as a cold build', () => {
    const e = expectedDuration({ id: 'build' }, undefined, W, timings);
    expect(e.source).toBe('prior');
    expect(e.ms).toBeLessThan(5000);
    // a map never seen: it may need a cold build
    expect(expectedDuration({ id: 'build' }, undefined, 'new', timings)).toEqual({
      ms: PRIOR_BUILT_MS,
      source: 'prior',
    });
    // a cold build without any history is a guess too
    expect(expectedDuration({ id: 'build' }, 'built', 'new', {})).toEqual({
      ms: PRIOR_BUILT_MS,
      source: 'prior',
    });
    expect(expectedDuration({ id: 'build' }, 'built', 'new', timings)).toEqual({
      ms: 45_000,
      source: 'history',
    });
  });

  it('while the kind of work is unknown, the newest record is only a guess', () => {
    expect(expectedDuration({ id: 'round' }, undefined, undefined, timings)).toEqual({
      ms: 150,
      source: 'prior',
    });
    expect(expectedDuration({ id: 'map' }, undefined, undefined, timings).source).toBe('prior');
    expect(expectedDuration({ id: 'characters' }, undefined, undefined, {})).toEqual({
      ms: PRIOR_MS.characters,
      source: 'prior',
    });
  });
});

describe('estimateStage', () => {
  const exp = { ms: 10_000, source: 'history' as const };

  it('finished stages have nothing left; pending ones their expected time', () => {
    expect(estimateStage(st('map', { state: 'done' }), {}, exp, 0).remainingMs).toBe(0);
    expect(estimateStage(st('map', { state: 'pending' }), {}, exp, 0)).toMatchObject({
      remainingMs: 10_000,
      source: 'history',
    });
  });

  it('blends from history to the measured rate as progress is seen', () => {
    // 2 s in, 40 % done since 0: the rate says 3 s left, history 6 s
    const e = estimateStage(
      st('map', { progress: 0.4 }),
      { startedAt: 0, movedAt: 0, movedFrom: 0 },
      exp,
      2000,
    );
    expect(e.source).toBe('rate');
    expect(e.remainingMs).toBeCloseTo(3000, 0);
    // barely moved: mostly history
    const early = estimateStage(
      st('map', { progress: 0.02 }),
      { startedAt: 0, movedAt: 0, movedFrom: 0 },
      exp,
      400,
    );
    expect(early.source).toBe('history');
    expect(early.remainingMs).toBeGreaterThan(9000);
  });

  it('indeterminate stages count down their expected time, then fall back to a guess', () => {
    expect(estimateStage(st('scene'), { startedAt: 0 }, exp, 4000)).toMatchObject({
      remainingMs: 6000,
      source: 'history',
    });
    expect(estimateStage(st('scene'), { startedAt: 0 }, exp, 12_000).source).toBe('prior');
  });
});

describe('estimateOverall', () => {
  const e = (remainingMs: number, source: StageEstimate['source'] = 'history'): StageEstimate => ({
    remainingMs,
    source,
    totalMs: remainingMs,
  });

  it('runs the operators alongside the map scene and map', () => {
    const stages = [st('round'), st('build'), st('map'), st('characters'), st('scene')];
    const r = estimateOverall(stages, {
      round: e(1000),
      build: e(2000),
      map: e(10_000),
      characters: e(5000),
      scene: e(1000),
    });
    expect(r?.remainingMs).toBe(14_000);
    expect(r?.confident).toBe(true);
    const slowOps = estimateOverall(stages, {
      round: e(0, 'done'),
      build: e(0, 'done'),
      map: e(1000),
      characters: e(8000),
      scene: e(1000),
    });
    expect(slowOps?.remainingMs).toBe(9000);
  });

  it('adds the equipment warm-up after the map and operators (unit 93)', () => {
    const stages = [st('round'), st('build'), st('map'), st('characters'), st('equipment'), st('scene')];
    const r = estimateOverall(stages, {
      round: e(1000),
      build: e(2000),
      map: e(10_000),
      characters: e(5000),
      equipment: e(4000),
      scene: e(1000),
    });
    expect(r?.remainingMs).toBe(18_000);
    expect(stageVariant(st('equipment'), { worldId: W, sameMap: true })).toBe('switch');
    expect(stageVariant(st('equipment'), { worldId: W })).toBe('load');
    expect(stageVariant(st('equipment', { state: 'pending' }))).toBeUndefined();
    // a same-map switch reuses the compiled groups: a short guess until a switch is recorded
    expect(expectedDuration({ id: 'equipment' }, 'switch', W, {})).toEqual({
      ms: PRIOR_EQUIPMENT_SWITCH_MS,
      source: 'prior',
    });
    expect(
      expectedDuration({ id: 'equipment' }, 'switch', W, {
        [`equipment:switch:${W}`]: { ms: 40, n: 1, at: 0 },
      }),
    ).toEqual({
      ms: 40,
      source: 'history',
    });
    expect(expectedDuration({ id: 'equipment' }, 'load', W, {})).toEqual({
      ms: PRIOR_MS.equipment,
      source: 'prior',
    });
  });

  it('is not confident when most of the time left is guessed', () => {
    const stages = [st('round'), st('build'), st('map'), st('scene')];
    const r = estimateOverall(stages, {
      round: e(500, 'rate'),
      build: e(1000, 'prior'),
      map: e(12_000, 'prior'),
      scene: e(1000),
    });
    expect(r?.confident).toBe(false);
  });

  it('nothing left when every gate stage finished', () => {
    expect(estimateOverall([st('map', { state: 'done' }), st('sound')], {})).toBeUndefined();
  });
});

describe('smoothEta', () => {
  it('counts down in real time and shows only after some confidence', () => {
    let t = smoothEta(undefined, { remainingMs: 20_000, confident: true }, 0);
    expect(t?.shown).toBe(false);
    t = smoothEta(t, { remainingMs: 19_500, confident: true }, 500);
    expect(t?.shown).toBe(false);
    t = smoothEta(t, { remainingMs: 19_000, confident: true }, CONFIDENT_FOR_MS + 200);
    expect(t?.shown).toBe(true);
    expect(t?.seconds).toBe(20);
  });

  it('never jumps: a noisy estimate gives a steadily falling label', () => {
    let t: ReturnType<typeof smoothEta>;
    const labels: number[] = [];
    // true time left 30 s, estimate noise ±40 % every 100 ms
    for (let ms = 0; ms <= 25_000; ms += 100) {
      const noise = 1 + 0.4 * Math.sin(ms / 170) * Math.cos(ms / 530);
      t = smoothEta(t, { remainingMs: (30_000 - ms) * noise, confident: true }, ms);
      if (t?.shown) labels.push(t.seconds);
    }
    expect(labels.length).toBeGreaterThan(100);
    let ups = 0;
    for (let i = 1; i < labels.length; i++) if (labels[i] > labels[i - 1]) ups++;
    expect(ups).toBe(0);
    // and it tracks the truth: ~5 s left at the end
    expect(labels[labels.length - 1]).toBeLessThanOrEqual(10);
  });

  it('rises slowly when the load falls behind, and only when clearly behind', () => {
    let t: ReturnType<typeof smoothEta>;
    for (let ms = 0; ms <= 2000; ms += 100)
      t = smoothEta(t, { remainingMs: 10_000 - ms, confident: true }, ms);
    const before = t?.seconds ?? 0;
    // a stall: the estimate jumps to 30 s
    t = smoothEta(t, { remainingMs: 30_000, confident: true }, 2100);
    expect(t?.seconds).toBe(before);
    for (let ms = 2200; ms <= 12_000; ms += 100)
      t = smoothEta(t, { remainingMs: 30_000, confident: true }, ms);
    expect(t?.seconds ?? 0).toBeGreaterThan(before);
    expect(t?.ms ?? 0).toBeLessThan(30_000);
  });

  it('hides after a while without confidence, and ends with nothing left', () => {
    let t = smoothEta(undefined, { remainingMs: 9000, confident: true }, 0);
    t = smoothEta(t, { remainingMs: 8000, confident: true }, 1000);
    expect(t?.shown).toBe(true);
    t = smoothEta(t, { remainingMs: 8000, confident: false }, 1100);
    expect(t?.shown).toBe(true);
    t = smoothEta(t, { remainingMs: 8000, confident: false }, 1100 + HIDE_AFTER_MS);
    expect(t?.shown).toBe(false);
    expect(smoothEta(t, undefined, 5000)).toBeUndefined();
  });
});

describe('labels', () => {
  it('rounds coarser as the time grows', () => {
    expect(quantizeSeconds(300)).toBe(1);
    expect(quantizeSeconds(7200)).toBe(8);
    expect(quantizeSeconds(23_000)).toBe(25);
    expect(quantizeSeconds(80_000)).toBe(90);
    expect(quantizeSeconds(250_000)).toBe(240);
    expect(formatEta(2)).toBe('almost done');
    expect(formatEta(8)).toBe('about 8 s left');
    expect(formatEta(60)).toBe('about 1 min left');
    expect(formatEta(90)).toBe('about 1.5 min left');
    expect(formatEta(150)).toBe('about 2.5 min left');
    expect(formatEta(240)).toBe('about 4 min left');
    expect(formatEtaShort(25)).toBe('~25 s');
    expect(formatEtaShort(90)).toBe('~1.5 min');
    expect(formatEtaShort(120)).toBe('~2 min');
  });
});

describe('stageTimings', () => {
  it('records finished gate stages by kind of work, per map where it matters', () => {
    const out = stageTimings(
      [
        { ...st('round', { state: 'done', note: 'Parsed (5.0 MB)' }), startedAt: 0, endedAt: 900 },
        { ...st('build', { state: 'done', note: 'From asset cache' }), startedAt: 900, endedAt: 1600 },
        { ...st('map', { state: 'done' }), startedAt: 1600, endedAt: 12_000 },
        { ...st('characters', { state: 'done', weight: WEIGHTS.characters }), startedAt: 900, endedAt: 5000 },
        { ...st('scene', { state: 'skipped' }), startedAt: 12_000, endedAt: 12_000 },
        { ...st('sound', { state: 'done', gate: false }), startedAt: 900, endedAt: 9000 },
      ],
      W,
      'parse',
    );
    expect(out).toEqual({
      'round:parse': 900,
      'build:cached': 700,
      [`build:cached:${W}`]: 700,
      'map:load': 10_400,
      [`map:load:${W}`]: 10_400,
      'characters:load': 4100,
    });
  });

  it('never records a map load that began before this load (partial)', () => {
    const map = { ...st('map', { state: 'done' }), startedAt: 0, endedAt: 4000 };
    expect(stageTimings([map], W, undefined, { mapStartedBefore: true })).toEqual({});
    const same = { ...st('map', { state: 'done', note: 'Already loaded' }), startedAt: 0, endedAt: 5 };
    expect(stageTimings([same], W, undefined, { mapStartedBefore: true })).toEqual({
      'map:loaded': 5,
      [`map:loaded:${W}`]: 5,
    });
  });

  it("records a same-map switch's equipment as a switch, not as a load (unit 93)", () => {
    const eq = { ...st('equipment', { state: 'done' }), startedAt: 0, endedAt: 40 };
    expect(stageTimings([eq], W, undefined, { sameMap: true })).toEqual({
      'equipment:switch': 40,
      [`equipment:switch:${W}`]: 40,
    });
    expect(stageTimings([eq], W)).toEqual({ 'equipment:load': 40, [`equipment:load:${W}`]: 40 });
  });

  it('never records a ghost map', () => {
    const out = stageTimings(
      [{ ...st('map', { state: 'done', note: 'Ghost map — x' }), startedAt: 0, endedAt: 5 }],
      W,
    );
    expect(out).toEqual({});
  });
});

describe('unit 145: no rise after the map on a cold build', () => {
  const rate = (remainingMs: number, totalMs: number): StageEstimate => ({
    remainingMs,
    totalMs,
    source: 'rate',
  });

  it('an extraction stage without history guesses its extraction (operators, equipment)', () => {
    const ch = st('characters', { weight: WEIGHTS.charactersExtract });
    expect(stageVariant(ch)).toBe('extract');
    expect(expectedDuration(ch, 'extract', W, {})).toEqual({
      ms: PRIOR_EXTRACT_MS.characters,
      source: 'prior',
    });
    const eq = st('equipment', { weight: WEIGHTS.equipmentExtract });
    expect(stageVariant(eq)).toBe('extract');
    expect(stageVariant(st('equipment'))).toBe('load');
    expect(expectedDuration(eq, 'extract', W, {}).ms).toBe(PRIOR_EXTRACT_MS.equipment);
    // a record of the kind of work wins
    expect(expectedDuration(eq, 'extract', W, { 'equipment:extract': rec(21_000) })).toEqual({
      ms: 21_000,
      source: 'history',
    });
  });

  it('a queued extraction has no rate: its wait is not read as a slow stage', () => {
    const clock = { startedAt: 0, movedAt: 1_000, movedFrom: 0, lastPAt: 2_000, steps: 1 };
    const q = st('equipment', { progress: 0.46, queued: true });
    const e = estimateStage(q, clock, { ms: 10_000, source: 'prior' }, 90_000);
    expect(e.remainingMs).toBeCloseTo(5_400);
    expect(e.source).toBe('prior');
    // the same stage running: its (stalled) rate counts
    expect(
      estimateStage({ ...q, queued: undefined }, clock, { ms: 10_000, source: 'prior' }, 90_000).source,
    ).toBe('rate');
  });

  it('a stage that moves in steps counts down between steps, until the pause is far longer than a step', () => {
    // 4 steps of 5 s each moved it 0 → 0.4
    const clock = { movedAt: 0, movedFrom: 0, lastPAt: 20_000, steps: 4 };
    const atLast = (0.6 * 20_000) / 0.4; // 30 s at the measured rate
    expect(steppedRemaining(0.4, 0.4, 20_000, clock, 20_000)).toBeCloseTo(atLast);
    expect(steppedRemaining(0.4, 0.4, 24_000, clock, 24_000)).toBeCloseTo(atLast - 4_000);
    // the pause never brings it below half a step
    expect(steppedRemaining(0.4, 0.4, 34_000, clock, 34_000)).toBeGreaterThanOrEqual(2_500);
    // past 3 usual steps (15 s) the pause counts in the rate: it slowed down
    expect(steppedRemaining(0.4, 0.4, 36_000, clock, 36_000)).toBeCloseTo((0.6 * 36_000) / 0.4);
    // no step bookkeeping: the whole time since it moved (the unit 96 rate)
    expect(steppedRemaining(0.4, 0.4, 24_000, { movedAt: 0 }, 24_000)).toBeCloseTo((0.6 * 24_000) / 0.4);
  });

  it('the pace: measured total over expected, eased in from 30 % to 60 % of the stage, bounded', () => {
    expect(
      measurePace({ estimate: rate(20_000, 80_000), expectedMs: 40_000, progress: 0.2 }),
    ).toBeUndefined();
    expect(measurePace({ estimate: rate(20_000, 80_000), expectedMs: 40_000, progress: 0.6 })).toBeCloseTo(2);
    expect(measurePace({ estimate: rate(20_000, 80_000), expectedMs: 40_000, progress: 0.3 })).toBeCloseTo(
      1.5,
    );
    expect(measurePace({ estimate: rate(1, 1e9), expectedMs: 1_000, progress: 1 })).toBe(PACE_MAX);
    expect(
      measurePace({ estimate: { remainingMs: 1, totalMs: 1, source: 'prior' }, expectedMs: 1, progress: 1 }),
    ).toBeUndefined();
  });

  it('a guess scaled by the pace counts as known', () => {
    const e = estimateStage(
      st('characters', { state: 'pending' }),
      {},
      { ms: 40_000, source: 'prior' },
      0,
      1.7,
    );
    expect(e).toMatchObject({ remainingMs: 68_000, source: 'paced' });
    // history is not scaled
    expect(
      estimateStage(st('scene', { state: 'pending' }), {}, { ms: 1_000, source: 'history' }, 0, 2)
        .remainingMs,
    ).toBe(1_000);
  });

  it('operators queued behind the map scene build come after it, so the time left does not jump at the build end', () => {
    const building = [
      st('round', { state: 'done' }),
      st('build', { progress: 0.6 }),
      st('map', { state: 'pending' }),
      st('characters', { progress: 0, queued: true }),
      st('equipment', { progress: 0.4, queued: true }),
      st('scene', { state: 'pending' }),
    ];
    const est = {
      round: { remainingMs: 0, totalMs: 0, source: 'done' as const },
      build: rate(20_000, 50_000),
      map: { remainingMs: 12_000, totalMs: 12_000, source: 'paced' as const },
      characters: { remainingMs: 60_000, totalMs: 60_000, source: 'paced' as const },
      equipment: { remainingMs: 15_000, totalMs: 15_000, source: 'paced' as const },
      scene: { remainingMs: 2_000, totalMs: 2_000, source: 'paced' as const },
    };
    const before = estimateOverall(building, est);
    // build 20 + operators 60 + equipment 15 + scene 2 (unit 96 ran the operators alongside: 20 + 12 + 15 + 2)
    expect(before?.remainingMs).toBe(97_000);
    expect(before?.confident).toBe(true);
    // the build ended (20 s later): the operators extract now, alongside the map
    const after = estimateOverall(
      building.map((s) =>
        s.id === 'build'
          ? { ...s, state: 'done' as const }
          : s.id === 'characters'
            ? { ...s, queued: undefined }
            : s,
      ),
      { ...est, build: { remainingMs: 0, totalMs: 0, source: 'done' } },
    );
    expect(after?.remainingMs).toBe(77_000);
  });

  it('an equipment extraction that runs counts by its job, not by the stage progress that ignores it', () => {
    const eq = st('equipment', { progress: 0.87, weight: WEIGHTS.equipmentExtract, extractLeft: 0.75 });
    const clock = { startedAt: 0, movedAt: 1_000, movedFrom: 0, lastPAt: 2_000, steps: 2 };
    const e = estimateStage(eq, clock, { ms: 20_000, source: 'prior' }, 60_000);
    expect(e.remainingMs).toBeCloseTo(15_000);
    // its job done: the stage's own progress again
    expect(
      estimateStage({ ...eq, extractLeft: 0 }, clock, { ms: 20_000, source: 'prior' }, 60_000).remainingMs,
    ).toBeCloseTo(2_600);
  });

  it('the renderer gate after a cold map build is its own kind of work', () => {
    const sc = st('scene');
    expect(stageVariant(sc, { coldMap: true })).toBe('cold');
    expect(stageVariant(sc)).toBe('settle');
    expect(expectedDuration(sc, 'cold', W, {})).toEqual({ ms: PRIOR_SCENE_COLD_MS, source: 'prior' });
    const timed = (s: Stage) => ({ ...s, state: 'done' as const, startedAt: 0, endedAt: 23_000 });
    const out = stageTimings(
      [
        timed(st('build', { note: 'Built in 39 s' })),
        timed(st('scene')),
        timed(st('equipment', { weight: WEIGHTS.equipmentExtract })),
      ],
      W,
    );
    expect(out['scene:cold']).toBe(23_000);
    expect(out['scene:settle']).toBeUndefined();
    expect(out['equipment:extract']).toBe(23_000);
  });
});
