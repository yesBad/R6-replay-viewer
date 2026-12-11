import { type ExtractionProgress, MAP_SCENE_BUILD_PHASES } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { JobSignal, MapLoadSignal, MapSceneSignal, RoundSignal } from '../../data';
import type { CharacterLoadSignal } from '../characters/readiness';
import type { EquipmentSignal } from '../equipment/progress';
import {
  BUILD_PHASES,
  computeStages,
  MAP_PHASES,
  overallOf,
  phaseFraction,
  phaseSpan,
  roundNote,
  type Stage,
  type StageInput,
  WEIGHTS,
} from './stages';

const W = '441825219764';
const SINCE = 1000;

function input(over: Partial<StageInput> = {}): StageInput {
  return {
    roundLoaded: false,
    heroes: ['1', '2', '3'],
    engine: true,
    attached: false,
    jobs: {},
    charactersReady: false,
    audioReady: false,
    since: SINCE,
    worldId: W,
    ...over,
  };
}

const sig = (p: Partial<RoundSignal>): RoundSignal => ({
  ref: { mock: 1 },
  phase: 'decode',
  progress: 0.4,
  at: SINCE + 10,
  ...p,
});

const scene = (state: MapSceneSignal['state'], startedAt = SINCE + 5): MapSceneSignal => ({
  worldId: W,
  state,
  startedAt,
  at: startedAt + 1,
});

const map = (p: Partial<MapLoadSignal>): MapLoadSignal => ({
  worldId: W,
  seq: 2,
  state: 'loading',
  phase: 'ensure',
  done: 0,
  total: 0,
  phases: {},
  startedAt: SINCE + 5,
  at: SINCE + 6,
  ...p,
});

const job = (
  p: Partial<ExtractionProgress> & Pick<ExtractionProgress, 'kind'>,
  at = SINCE + 50,
): JobSignal => ({
  jobId: `job-${p.kind}`,
  state: 'running',
  phase: 'meshes',
  done: 0,
  total: 0,
  at,
  startedAt: at - 10_000,
  ...p,
});

const byId = (r: ReturnType<typeof computeStages>) => Object.fromEntries(r.stages.map((s) => [s.id, s]));

/** The stage states a warm (cached) load goes through, in order. */
function warmSequence(): StageInput[] {
  const attached = { roundLoaded: true, attached: true };
  return [
    input(),
    input({ roundSignal: sig({ phase: 'cache', progress: 0.01 }) }),
    input({ roundSignal: sig({ phase: 'decode', step: 'pawns', progress: 0.3, source: 'parse' }) }),
    input({ roundSignal: sig({ phase: 'transfer', progress: 0.9, source: 'parse' }) }),
    input({
      ...attached,
      roundSignal: sig({ phase: 'done', progress: 1, source: 'parse' }),
      mapScene: scene('ensuring'),
      map: map({}),
    }),
    input({ ...attached, mapScene: scene('manifest'), map: map({}) }),
    input({ ...attached, mapScene: scene('ready'), map: map({ phase: 'textures', done: 10, total: 100 }) }),
    input({
      ...attached,
      mapScene: scene('ready'),
      map: map({ phase: 'textures', done: 100, total: 100 }),
      charactersReady: true,
    }),
    input({
      ...attached,
      mapScene: scene('ready'),
      map: map({ phase: 'merge', done: 5, total: 40 }),
      charactersReady: true,
    }),
    input({
      ...attached,
      mapScene: scene('ready'),
      map: map({ phase: 'compile', done: 0, total: 1 }),
      charactersReady: true,
    }),
    input({
      ...attached,
      mapScene: scene('ready'),
      map: map({ state: 'done', phase: 'compile' }),
      charactersReady: true,
    }),
  ];
}

describe('computeStages', () => {
  it('starts with the round running and everything else pending', () => {
    const r = computeStages(input());
    const s = byId(r);
    expect(s.round.state).toBe('running');
    expect(s.round.detail).toBe('Opening replay');
    for (const id of ['build', 'map', 'characters', 'sound']) expect(s[id].state).toBe('pending');
    expect(r.ready).toBe(false);
    expect(r.overall).toBe(0);
    expect(r.phaseText).toBe('Opening replay');
  });

  it('shows the parse worker step and cache source', () => {
    const r = computeStages(input({ roundSignal: sig({ phase: 'decode', step: 'pawns', progress: 0.42 }) }));
    expect(byId(r).round).toMatchObject({
      state: 'running',
      progress: 0.42,
      detail: 'Decoding player movement',
    });
    const read = computeStages(
      input({ roundSignal: sig({ phase: 'read', progress: 0.05, bytes: 5.7 * 1048576 }) }),
    );
    expect(byId(read).round.detail).toBe('Reading replay (5.7 MB)');
    const disk = computeStages(
      input({ roundLoaded: true, roundSignal: sig({ phase: 'done', progress: 1, source: 'disk' }) }),
    );
    expect(byId(disk).round).toMatchObject({ state: 'done', note: 'From round cache' });
  });

  it('a parse failure is fatal and never ready', () => {
    const r = computeStages(input({ roundError: 'Replay could not be read' }));
    expect(byId(r).round.state).toBe('failed');
    expect(r.fatal).toEqual({ stage: 'round', message: 'Replay could not be read' });
    expect(r.ready).toBe(false);
    expect(r.phaseText).toBe('Replay could not be read');
  });

  it('progress grows monotonically through a warm load and ends ready at 1', () => {
    let last = -1;
    const seq = warmSequence();
    for (const [i, inp] of seq.entries()) {
      const r = computeStages(inp);
      expect(r.overall, `step ${i}`).toBeGreaterThanOrEqual(last);
      last = r.overall;
    }
    const end = computeStages(seq[seq.length - 1]);
    expect(end.ready).toBe(true);
    expect(end.overall).toBe(1);
    expect(byId(end).build).toMatchObject({
      state: 'done',
      note: 'From asset cache',
      weight: WEIGHTS.buildCached,
    });
  });

  it('a cache hit drops the build weight only when it completes (bar moves forward)', () => {
    const before = computeStages(
      input({ roundLoaded: true, attached: true, mapScene: scene('ensuring'), map: map({}) }),
    );
    const after = computeStages(
      input({ roundLoaded: true, attached: true, mapScene: scene('manifest'), map: map({}) }),
    );
    expect(byId(before).build.weight).toBe(WEIGHTS.build);
    expect(byId(after).build.weight).toBe(WEIGHTS.buildCached);
    expect(after.overall).toBeGreaterThan(before.overall);
  });

  it('follows a map scene build job phase by phase', () => {
    const base = { roundLoaded: true, attached: true, mapScene: scene('ensuring'), map: map({}) };
    const phases: [string, number, number][] = [
      ['placements', 1, 1],
      ['meshes', 100, 1000],
      ['meshes', 900, 1000],
      ['materials', 10, 50],
      ['textures', 400, 800],
      ['pack', 3, 10],
      ['validate', 0, 1],
    ];
    let last = -1;
    for (const [phase, done, total] of phases) {
      const r = computeStages(
        input({
          ...base,
          jobs: { [`mapScene:${W}`]: job({ kind: 'mapScene', key: W, phase, done, total }) },
        }),
      );
      const b = byId(r).build;
      expect(b.state).toBe('running');
      expect(b.detail).toContain(`Building map scene: ${phase}`);
      expect(b.progress ?? 0).toBeGreaterThan(last);
      last = b.progress ?? 0;
    }
    const done = computeStages(
      input({
        ...base,
        mapScene: scene('manifest'),
        jobs: {
          [`mapScene:${W}`]: job({
            kind: 'mapScene',
            key: W,
            state: 'done',
            phase: 'done',
            done: 1,
            total: 1,
          }),
        },
      }),
    );
    expect(byId(done).build).toMatchObject({ state: 'done', weight: WEIGHTS.build, note: 'Built in 10 s' });
  });

  it('shows the forge index build and a queue position', () => {
    const base = { roundLoaded: true, attached: true, mapScene: scene('ensuring'), map: map({}) };
    const idx = computeStages(
      input({ ...base, jobs: { 'index:': job({ kind: 'index', phase: 'index', done: 50, total: 314 }) } }),
    );
    expect(byId(idx).build.detail).toBe('Indexing game files 50 / 314');
    // unit 108: the map job walks forges again when the index left the map's World out
    const rewalk = computeStages(
      input({
        ...base,
        jobs: { [`mapScene:${W}`]: job({ kind: 'mapScene', key: W, phase: 'index', done: 1, total: 3 }) },
      }),
    );
    expect(byId(rewalk).build.detail).toBe('Updating the game file index 1 / 3');
    const queued = computeStages(
      input({
        ...base,
        jobs: {
          [`mapScene:${W}`]: job({ kind: 'mapScene', key: W, state: 'queued', phase: 'queued' }),
          'sound:': job({ kind: 'sound', phase: 'media', done: 40, total: 100 }),
        },
      }),
    );
    expect(byId(queued).build.detail).toBe('Queued behind sound bank (media 40 / 100)');
    const queuedPct = computeStages(
      input({
        ...base,
        jobs: {
          [`mapScene:${W}`]: job({ kind: 'mapScene', key: W, state: 'queued', phase: 'queued' }),
          'ui:': job({ kind: 'ui', phase: 'ui', done: 1, total: 4 }),
        },
      }),
    );
    expect(byId(queuedPct).build.detail).toBe('Queued behind menu art (25%)');
  });

  it('ignores jobs that finished before this session', () => {
    const r = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        mapScene: scene('manifest'),
        map: map({}),
        jobs: {
          [`mapScene:${W}`]: job({ kind: 'mapScene', key: W, state: 'done', phase: 'done' }, SINCE - 5),
        },
      }),
    );
    expect(byId(r).build).toMatchObject({ state: 'done', note: 'From asset cache' });
  });

  it('renderer map phases: textures, merge, compile', () => {
    const at = (phase: string, done: number, total: number) =>
      byId(
        computeStages(
          input({
            roundLoaded: true,
            attached: true,
            mapScene: scene('ready'),
            map: map({ phase, done, total }),
          }),
        ),
      ).map;
    expect(at('textures', 50, 100)).toMatchObject({ state: 'running', detail: 'Textures 50 / 100' });
    expect(at('textures', 50, 100).progress).toBeCloseTo(MAP_PHASES[0][1] / 2, 5);
    expect(at('merge', 10, 20).detail).toBe('Building geometry 10 / 20');
    expect(at('compile', 0, 1).detail).toBe('Compiling shaders');
    expect(phaseFraction(MAP_PHASES, 'compile', 1, 1)).toBeCloseTo(1, 5);
    // unit 98: the loader's own line wins (byte progress of the downloads)
    const withDetail = byId(
      computeStages(
        input({
          roundLoaded: true,
          attached: true,
          mapScene: scene('ready'),
          map: map({ phase: 'textures', done: 3, total: 10, detail: 'Map data 3 / 10 MB' }),
        }),
      ),
    ).map;
    expect(withDetail.detail).toBe('Map data 3 / 10 MB');
    expect(withDetail.progress).toBeCloseTo(MAP_PHASES[0][1] * 0.3, 5);
  });

  it('the ghost map (no scene available) ends loading with a note', () => {
    const r = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        charactersReady: true,
        mapScene: scene('unavailable'),
        map: map({ state: 'ghost' }),
      }),
    );
    const s = byId(r);
    expect(s.build).toMatchObject({ state: 'skipped', note: 'Map scene not available' });
    expect(s.map.state).toBe('done');
    expect(s.map.note).toMatch(/^Ghost map — Map scene not available/);
    expect(r.ready).toBe(true);
    expect(r.degraded).toBeUndefined();
  });

  it('a failed map build is shown (degraded) but the round can still be watched', () => {
    const r = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        charactersReady: true,
        mapScene: scene('unavailable'),
        map: map({ state: 'ghost' }),
        jobs: {
          [`mapScene:${W}`]: job({
            kind: 'mapScene',
            key: W,
            state: 'error',
            phase: 'textures',
            message: 'oodle failed',
          }),
        },
      }),
    );
    expect(byId(r).build).toMatchObject({ state: 'failed', error: 'Map build failed: oodle failed' });
    expect(byId(r).map.note).toBe('Ghost map — Map build failed: oodle failed');
    expect(r.degraded).toEqual({ stage: 'build', message: 'Map build failed: oodle failed' });
    expect(r.ready).toBe(true);
  });

  it('a map load exception fails the map stage (degraded)', () => {
    const r = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        charactersReady: true,
        mapScene: scene('ready'),
        map: map({ state: 'error', error: 'fetch mesh.bin: 404' }),
      }),
    );
    expect(byId(r).map).toMatchObject({ state: 'failed', error: 'Map failed to load: fetch mesh.bin: 404' });
    expect(r.degraded?.stage).toBe('map');
    expect(r.ready).toBe(true);
  });

  it('a same-map round switch keeps the map: build and map are done at once', () => {
    const r = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        charactersReady: true,
        mapScene: scene('ready', SINCE - 60_000),
        map: map({ state: 'done', phase: 'compile', startedAt: SINCE - 60_000 }),
      }),
    );
    expect(byId(r).build).toMatchObject({ state: 'done', note: 'Already loaded' });
    expect(byId(r).map).toMatchObject({ state: 'done', note: 'Already loaded' });
    expect(r.ready).toBe(true);
  });

  it('a map of another world is not this round’s map', () => {
    const r = computeStages(
      input({ roundLoaded: true, attached: true, map: map({ worldId: '123', state: 'done' }) }),
    );
    expect(byId(r).map.state).toBe('pending');
    expect(r.ready).toBe(false);
  });

  it('operators gate the round; their extraction job shows progress', () => {
    const base = { roundLoaded: true, attached: true, mapScene: scene('ready'), map: map({ state: 'done' }) };
    const loading = computeStages(input(base));
    expect(byId(loading).characters).toMatchObject({ state: 'running', detail: 'Loading 3 operator models' });
    expect(loading.ready).toBe(false);
    const extracting = computeStages(
      input({
        ...base,
        jobs: {
          'characters:1,2': job({ kind: 'characters', key: '1,2', phase: 'characters', done: 1, total: 4 }),
        },
      }),
    );
    expect(byId(extracting).characters).toMatchObject({
      progress: 0.2,
      detail: 'Extracting operator models 1 / 4',
      weight: WEIGHTS.charactersExtract,
    });
    expect(byId(extracting).characters.queued).toBeUndefined();
    // unit 145: a job waiting in the queue is flagged (its time left comes from its expected duration)
    const queued = computeStages(
      input({
        ...base,
        jobs: {
          'characters:1,2': job({
            kind: 'characters',
            key: '1,2',
            phase: 'characters',
            state: 'queued',
            total: 4,
          }),
        },
      }),
    );
    expect(byId(queued).characters).toMatchObject({
      detail: 'Operator models queued',
      queued: true,
      progress: 0,
    });
    const done = computeStages(input({ ...base, charactersReady: true }));
    expect(byId(done).characters).toMatchObject({ state: 'done', note: '3 operators' });
    expect(done.ready).toBe(true);
  });

  it('unit 92: the operators stage follows extraction, every model file and the animation library', () => {
    const base = { roundLoaded: true, attached: true, mapScene: scene('ready'), map: map({ state: 'done' }) };
    const load = (p: Partial<CharacterLoadSignal>): CharacterLoadSignal => ({
      round: 1,
      state: 'loading',
      phase: 'ensure',
      heroes: 3,
      files: { done: 0, total: 0 },
      progress: 0,
      anim: 'pending',
      failures: [],
      startedAt: SINCE,
      at: SINCE,
      ...p,
    });
    const extract = (done: number, state: ExtractionProgress['state'] = 'running') => ({
      'characters:1,2': job({ kind: 'characters', key: '1,2', phase: 'characters', state, done, total: 4 }),
    });
    const steps = [
      computeStages(input({ ...base, charactersLoad: load({}) })),
      computeStages(input({ ...base, charactersLoad: load({}), jobs: extract(2) })),
      computeStages(input({ ...base, charactersLoad: load({}), jobs: extract(4, 'done') })),
      computeStages(
        input({
          ...base,
          charactersLoad: load({ phase: 'models', files: { done: 3, total: 12 }, progress: 0.3 }),
          jobs: extract(4, 'done'),
        }),
      ),
      computeStages(
        input({ ...base, charactersLoad: load({ phase: 'anims', progress: 0.9 }), jobs: extract(4, 'done') }),
      ),
    ].map((r) => byId(r).characters);
    expect(steps.map((s) => s.detail)).toEqual([
      'Checking operator models',
      'Extracting operator models 2 / 4',
      'Checking operator models',
      'Loading operator models 3 / 12',
      'Loading animation library',
    ]);
    const progress = steps.map((s) => s.progress ?? -1);
    expect(progress[0]).toBe(0);
    for (let i = 1; i < progress.length; i++) expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
    expect(progress[4]).toBeCloseTo(0.6 + 0.4 * 0.9);
    // the readiness flag still gates: a finished load waits for it
    expect(steps.every((s) => s.state === 'running')).toBe(true);
    const ok = computeStages(
      input({ ...base, charactersReady: true, charactersLoad: load({ state: 'done' }) }),
    );
    expect(byId(ok).characters).toMatchObject({ state: 'done', note: '3 operators' });
    expect(ok.degraded).toBeUndefined();
    // what an earlier round reported: a note on a done stage, no second hold
    const known = computeStages(
      input({
        ...base,
        charactersReady: true,
        charactersLoad: load({
          state: 'done',
          note: '1 operator model failed: ASH body (as in an earlier round)',
        }),
      }),
    );
    expect(byId(known).characters).toMatchObject({
      state: 'done',
      note: '1 operator model failed: ASH body (as in an earlier round)',
    });
    expect(known.degraded).toBeUndefined();
    // failed-soft: ready, degraded with the reason (the overlay offers to continue)
    const failed = computeStages(
      input({
        ...base,
        charactersReady: true,
        charactersLoad: load({ state: 'failed', error: '2 operator models failed: ASH body, THERMITE head' }),
      }),
    );
    expect(byId(failed).characters).toMatchObject({
      state: 'failed',
      error: '2 operator models failed: ASH body, THERMITE head',
    });
    expect(failed.degraded).toEqual({
      stage: 'characters',
      message: '2 operator models failed: ASH body, THERMITE head',
    });
    expect(failed.ready).toBe(true);
  });

  it('sound runs in the background and never blocks', () => {
    const r = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        charactersReady: true,
        mapScene: scene('ready'),
        map: map({ state: 'done' }),
        jobs: { 'sound:': job({ kind: 'sound', phase: 'media', done: 3, total: 10 }) },
      }),
    );
    expect(byId(r).sound).toMatchObject({
      state: 'running',
      background: true,
      gate: false,
      weight: 0,
      progress: 0.3,
    });
    expect(r.ready).toBe(true);
  });

  it('without a 3D engine only the round gates', () => {
    const r = computeStages(input({ engine: false, roundLoaded: true }));
    for (const id of ['build', 'map', 'characters', 'sound']) expect(byId(r)[id].state).toBe('skipped');
    expect(r.ready).toBe(true);
  });

  it('a replay without a map id goes straight to the ghost map', () => {
    const r = computeStages(
      input({
        worldId: '',
        roundLoaded: true,
        attached: true,
        charactersReady: true,
        map: map({ worldId: '', state: 'ghost' }),
      }),
    );
    expect(byId(r).build).toMatchObject({ state: 'skipped', note: 'No map id in this replay' });
    expect(byId(r).map.note).toBe('Ghost map — No map id in this replay');
    expect(r.ready).toBe(true);
  });
});

describe('equipment stage (unit 93)', () => {
  const base = {
    roundLoaded: true,
    attached: true,
    charactersReady: true,
    mapScene: scene('ready'),
    map: map({ state: 'done' }),
  };
  const eq = (p: Partial<EquipmentSignal> = {}): EquipmentSignal => ({
    total: 8,
    done: 2,
    missing: 0,
    warmTotal: 0,
    warmDone: 0,
    complete: false,
    startedAt: SINCE + 20,
    ...p,
  });

  it('is skipped when not tracked and pending until the round is attached', () => {
    expect(byId(computeStages(input(base))).equipment).toMatchObject({ state: 'skipped', weight: 0 });
    const r = computeStages(input({ roundLoaded: true, equipment: null }));
    expect(byId(r).equipment).toMatchObject({ state: 'pending', weight: WEIGHTS.equipment });
  });

  it('gates the reveal: the scene waits until the equipment is in', () => {
    const before = computeStages(input({ ...base, equipment: null }));
    expect(byId(before).equipment).toMatchObject({ state: 'running', detail: 'Preparing equipment' });
    expect(byId(before).scene.state).toBe('pending');
    expect(before.ready).toBe(false);
    expect(before.phaseText).toBe('Preparing equipment');
    const running = computeStages(input({ ...base, equipment: eq({ detail: 'Gadget models 2 / 8' }) }));
    expect(byId(running).equipment).toMatchObject({ progress: 0.25, detail: 'Gadget models 2 / 8' });
    const warming = computeStages(input({ ...base, equipment: eq({ done: 8, warmTotal: 8, warmDone: 8 }) }));
    expect(byId(warming).equipment.progress).toBe(0.99); // never full before it is complete
    const done = computeStages(input({ ...base, equipment: eq({ done: 8, complete: true }) }));
    expect(byId(done).equipment).toMatchObject({ state: 'done', progress: 1, note: '8 items' });
    expect(byId(done).scene.state).toBe('done');
    expect(done.ready).toBe(true);
  });

  it('notes missing models, an empty round and a capped wait', () => {
    const note = (p: Partial<EquipmentSignal>) =>
      byId(computeStages(input({ ...base, equipment: eq({ complete: true, ...p }) }))).equipment.note;
    expect(note({ total: 1, done: 1 })).toBe('1 item');
    expect(note({ done: 8, missing: 3 })).toBe('8 items, 3 without a model');
    expect(note({ total: 0, done: 0 })).toBe('Nothing to load');
    expect(note({ timedOut: 4 })).toBe('Continuing, 4 still loading');
  });

  it('shows the gadget and attachment extraction jobs with the extraction weight', () => {
    const extracting = computeStages(
      input({
        ...base,
        equipment: eq(),
        jobs: { 'gadgets:a': job({ kind: 'gadgets', key: 'a', phase: 'meshes', done: 3, total: 9 }) },
      }),
    );
    expect(byId(extracting).equipment).toMatchObject({
      detail: 'Extracting gadget models 3 / 9',
      weight: WEIGHTS.equipmentExtract,
    });
    // unit 145: the share of the extraction still to do (the stage's progress does not count it)
    expect(byId(extracting).equipment.extractLeft).toBeCloseTo(6 / 9);
    const queued = computeStages(
      input({
        ...base,
        equipment: eq(),
        jobs: { 'attachments:b': job({ kind: 'attachments', key: 'b', state: 'queued', phase: 'queued' }) },
      }),
    );
    expect(byId(queued).equipment).toMatchObject({
      detail: 'Weapon attachments queued',
      queued: true,
      extractLeft: 1,
    });
  });

  it('a failed equipment build is shown (degraded) but the round can still be watched', () => {
    const r = computeStages(
      input({ ...base, equipment: eq({ complete: true, missing: 8, error: 'oodle failed' }) }),
    );
    expect(byId(r).equipment).toMatchObject({
      state: 'failed',
      error: 'Equipment build failed: oodle failed',
    });
    expect(r.degraded).toEqual({ stage: 'equipment', message: 'Equipment build failed: oodle failed' });
    expect(r.ready).toBe(true);
    // another lookup's failed job is not this round's equipment (the prefetch matches the uids)
    const other = computeStages(
      input({
        ...base,
        equipment: eq({ complete: true }),
        jobs: {
          'gadgets:a': job({
            kind: 'gadgets',
            key: 'a',
            state: 'error',
            phase: 'meshes',
            message: 'oodle failed',
          }),
        },
      }),
    );
    expect(byId(other).equipment.state).toBe('done');
    expect(other.degraded).toBeUndefined();
  });

  it('uses the prefetch’s own bar when it gives one', () => {
    const r = computeStages(
      input({ ...base, equipment: eq({ done: 8, warmTotal: 40, warmDone: 1, progress: 0.62 }) }),
    );
    expect(byId(r).equipment.progress).toBe(0.62);
  });

  it('without a 3D engine it is skipped', () => {
    const r = computeStages(input({ engine: false, roundLoaded: true, equipment: null }));
    expect(byId(r).equipment).toMatchObject({ state: 'skipped', weight: 0 });
    expect(r.ready).toBe(true);
  });
});

describe('finished stages', () => {
  it('an ensure from an earlier session is not this load: wait for the map system’s own', () => {
    const r = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        mapScene: scene('ready', SINCE - 60_000),
        map: map({ state: 'loading', phase: 'ensure' }),
      }),
    );
    expect(byId(r).build).toMatchObject({ state: 'running', detail: 'Checking map cache' });
  });

  it('latched stages are used as they are (a later map reload for another world changes nothing)', () => {
    const done = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        mapScene: scene('ready'),
        map: map({ state: 'done', phase: 'compile' }),
        charactersReady: true,
      }),
    );
    expect(byId(done).map.state).toBe('done');
    const latched = Object.fromEntries(done.stages.filter((s) => s.state === 'done').map((s) => [s.id, s]));
    const reloaded = computeStages(
      input({
        roundLoaded: true,
        attached: true,
        mapScene: scene('ready'),
        map: map({ worldId: `override:${W}`, state: 'loading', phase: 'ensure' }),
        charactersReady: true,
        latched,
      }),
    );
    expect(byId(reloaded).map.state).toBe('done');
    expect(reloaded.ready).toBe(true);
  });
});

describe('build phases (unit 96)', () => {
  const base = { roundLoaded: true, attached: true, mapScene: scene('ensuring'), map: map({}) };
  const building = (phase: string, done: number, total: number, extra: Partial<StageInput> = {}) =>
    byId(
      computeStages(
        input({
          ...base,
          jobs: { [`mapScene:${W}`]: job({ kind: 'mapScene', key: W, phase, done, total }) },
          ...extra,
        }),
      ),
    ).build;

  it('every phase the map scene builder reports has a share, in build order', () => {
    expect(BUILD_PHASES.map(([p]) => p)).toEqual([...MAP_SCENE_BUILD_PHASES]);
    for (const p of MAP_SCENE_BUILD_PHASES) expect(phaseFraction(BUILD_PHASES, p, 0, 1)).toBeDefined();
    const sum = BUILD_PHASES.reduce((a, [, share, tail = 0]) => a + share + tail, 0);
    expect(sum).toBeCloseTo(1, 6);
    expect(phaseFraction(BUILD_PHASES, 'validate', 1, 1)).toBeCloseTo(1, 6);
  });

  it('emissive-bake moves the build stage forward (it used to drop back to 0)', () => {
    const pack = building('pack', 10, 10).progress ?? 0;
    const bake = building('emissive-bake', 0, 1);
    expect(bake.progress ?? 0).toBeGreaterThan(pack);
    expect(bake.detail).toBe('Building map scene: emissive-bake');
    expect(building('emissive-bake', 1, 1).progress ?? 0).toBeGreaterThan(bake.progress ?? 0);
    expect(building('validate', 0, 1).progress ?? 0).toBeCloseTo(
      building('emissive-bake', 1, 1).progress ?? 0,
      9,
    );
  });

  it('an unknown future phase holds the stage where it was', () => {
    const prev = building('pack', 5, 10);
    const held = building('future-phase', 3, 7, { previous: { build: prev } });
    expect(held.state).toBe('running');
    expect(held.progress).toBe(prev.progress);
    expect(held.detail).toBe('Building map scene: future-phase 3 / 7');
    // without a previous stage it holds at the start of the build, never below what the stage had
    expect(building('future-phase', 0, 1).progress).toBe(0);
  });

  it('single-step phases and silent work after a phase set a ceiling', () => {
    // placements reports 0 / 1 then 1 / 1: the ceiling is its end
    const pl = building('placements', 0, 1);
    expect(pl.progress).toBe(0);
    expect(pl.ceiling).toBeCloseTo(0.15, 6);
    // pack complete: breakables and file writes follow without reports (its tail)
    const packDone = building('pack', 10, 10);
    expect(packDone.ceiling ?? 0).toBeCloseTo((packDone.progress ?? 0) + 0.01, 6);
    // the lighting read reports 0 / 1, then 1 / 1
    const light = building('lighting', 0, 1);
    expect(light.progress ?? 0).toBeGreaterThan(packDone.progress ?? 0);
    expect((light.ceiling ?? 0) - (light.progress ?? 0)).toBeCloseTo(0.09, 6);
    // counted phases: the next count
    const tex = building('textures', 10, 100);
    expect((tex.ceiling ?? 0) - (tex.progress ?? 0)).toBeCloseTo(0.44 / 100, 6);
    // a finished phase without a tail has no ceiling
    expect(building('materials', 5, 5).ceiling).toBeUndefined();
  });

  it('phaseSpan matches phaseFraction and returns undefined for unknown phases', () => {
    expect(phaseSpan(BUILD_PHASES, 'nope', 1, 1)).toBeUndefined();
    expect(phaseSpan(MAP_PHASES, 'compile', 0, 1)).toEqual({ progress: 0.96, ceiling: 1 });
    expect(phaseSpan(BUILD_PHASES, 'textures', 5, 10)?.progress).toBe(
      phaseFraction(BUILD_PHASES, 'textures', 5, 10),
    );
  });

  it('a build queued behind a queued forge index starts at 0 (the index runs first)', () => {
    const jobs = {
      'index:': job({ kind: 'index', state: 'queued', phase: 'queued' }),
      [`mapScene:${W}`]: job({ kind: 'mapScene', key: W, state: 'queued', phase: 'queued' }),
    };
    expect(byId(computeStages(input({ ...base, jobs }))).build.progress).toBe(0);
  });

  it('a build queued after the forge index keeps the index share', () => {
    const jobs = {
      'index:': job({ kind: 'index', state: 'done', phase: 'done', done: 1, total: 1 }),
      [`mapScene:${W}`]: job({ kind: 'mapScene', key: W, state: 'queued', phase: 'queued' }),
    };
    const b = byId(computeStages(input({ ...base, jobs }))).build;
    expect(b.detail).toBe('Queued');
    expect(b.progress).toBeCloseTo(0.3, 6);
  });

  it('the map load compile step eases to the end of the stage', () => {
    const m = byId(
      computeStages(
        input({ ...base, mapScene: scene('ready'), map: map({ phase: 'compile', done: 0, total: 1 }) }),
      ),
    ).map;
    expect(m.progress).toBeCloseTo(0.96, 6);
    expect(m.ceiling).toBe(1);
  });

  it('overallOf weighs finished stages as complete', () => {
    const st = (state: Stage['state'], weight: number, progress?: number) =>
      ({ state, weight, progress }) as Pick<Stage, 'state' | 'progress' | 'weight'>;
    expect(overallOf([st('done', 2), st('running', 2, 0.5)])).toBeCloseTo(0.75, 6);
    expect(overallOf([st('skipped', 0), st('running', 4)])).toBe(0);
    expect(overallOf([])).toBe(0);
  });
});

describe('round notes (unit 96)', () => {
  it('names where the round came from', () => {
    expect(roundNote(sig({ phase: 'done', source: 'memory' }), SINCE)).toBe('Already in memory');
    expect(roundNote(sig({ phase: 'done', source: 'disk' }), SINCE)).toBe('From round cache');
    expect(roundNote(sig({ phase: 'done', source: 'parse', bytes: 5 * 1048576 }), SINCE)).toBe(
      'Parsed (5.0 MB)',
    );
    expect(roundNote(sig({ phase: 'done', source: 'mock' }), SINCE)).toBe('Mock round');
    expect(roundNote(sig({ phase: 'done' }), SINCE)).toBe('Received from the library');
  });

  it('a later duplicate request (main’s own prefetch) does not hide where the round came from', () => {
    const dup = sig({
      phase: 'queued',
      progress: 0,
      earlier: [{ source: 'parse', bytes: 1048576, at: SINCE + 5 }],
    });
    expect(roundNote(dup, SINCE)).toBe('Parsed (1.0 MB)');
    // ... also once that later request finished from memory
    expect(roundNote({ ...dup, phase: 'done', progress: 1, source: 'memory' }, SINCE)).toBe(
      'Parsed (1.0 MB)',
    );
    // an earlier request that finished before this session does not count: this session's request did
    const old = { ...dup, earlier: [{ source: 'parse' as const, at: SINCE - 1 }] };
    expect(roundNote({ ...old, phase: 'done', progress: 1, source: 'memory' }, SINCE)).toBe(
      'Already in memory',
    );
  });

  it('a round the renderer already had (no request in this session) is from the memory cache', () => {
    expect(roundNote(undefined, SINCE)).toBe('From memory cache');
    expect(roundNote(sig({ phase: 'done', source: 'parse', at: SINCE - 5000 }), SINCE)).toBe(
      'From memory cache',
    );
    const r = byId(computeStages(input({ roundLoaded: true }))).round;
    expect(r).toMatchObject({ state: 'done', note: 'From memory cache' });
  });
});

describe('sound warm window (unit 95)', () => {
  const base = {
    roundLoaded: true,
    attached: true,
    charactersReady: true,
    mapScene: scene('ready'),
    map: map({ state: 'done' }),
    settle: { state: 'settled' as const },
  };
  const warm = (p: Partial<NonNullable<StageInput['audioWarm']>>): StageInput['audioWarm'] => ({
    state: 'warming',
    gate: true,
    round: null,
    t: 60,
    done: 0,
    total: 0,
    ...p,
  });

  it('gates the reveal while the cues at the start time decode, with real progress', () => {
    const r = computeStages(input({ ...base, audioReady: true, audioWarm: warm({ done: 3, total: 12 }) }));
    expect(byId(r).sound).toMatchObject({
      state: 'running',
      gate: true,
      background: false,
      weight: 1,
      progress: 0.25,
      detail: 'Decoding sounds 3 / 12',
    });
    expect(r.ready).toBe(false);
    expect(r.phaseText).toBe('Decoding sounds 3 / 12');
    const done = computeStages(
      input({ ...base, audioReady: true, audioWarm: warm({ state: 'done', done: 12, total: 12, ms: 1400 }) }),
    );
    expect(byId(done).sound).toMatchObject({ state: 'done', gate: true, note: '12 sounds ready in 1.4 s' });
    expect(done.ready).toBe(true);
    expect(done.overall).toBe(1);
    // media that failed to load are not reported as ready
    const failed = computeStages(
      input({ ...base, audioReady: true, audioWarm: warm({ state: 'done', done: 9, total: 12 }) }),
    );
    expect(byId(failed).sound.note).toBe('9 sounds ready (3 unavailable)');
  });

  it('a finished warm stage stays finished (latched) when the window moves', () => {
    const first = computeStages(
      input({ ...base, audioReady: true, audioWarm: warm({ state: 'done', total: 4, done: 4 }) }),
    );
    const latched = { sound: byId(first).sound };
    const again = computeStages(input({ ...base, audioReady: true, audioWarm: warm({ total: 9 }), latched }));
    expect(byId(again).sound.state).toBe('done');
    expect(again.ready).toBe(true);
  });

  it('waits briefly for the sound map JSON, never for a sound bank build', () => {
    const map0 = computeStages(input({ ...base, audioWarm: warm({ state: 'map' }) }));
    expect(byId(map0).sound).toMatchObject({ state: 'running', gate: true, detail: 'Loading sound map' });
    expect(map0.ready).toBe(false);
    const building = computeStages(
      input({
        ...base,
        audioWarm: warm({ state: 'map' }),
        jobs: { 'sound:': job({ kind: 'sound', phase: 'media', done: 3, total: 10 }) },
      }),
    );
    expect(byId(building).sound).toMatchObject({
      state: 'running',
      gate: false,
      background: true,
      progress: 0.3,
    });
    expect(building.ready).toBe(true);
    // the audio system gave up waiting for the map (gate false): background, never blocks
    const late = computeStages(input({ ...base, audioWarm: warm({ state: 'off', gate: false }) }));
    expect(byId(late).sound).toMatchObject({ state: 'running', gate: false });
    expect(late.ready).toBe(true);
    // a warm that starts after the map came late stays in the background too
    const lateWarm = computeStages(
      input({ ...base, audioReady: true, audioWarm: warm({ gate: false, total: 5 }) }),
    );
    expect(byId(lateWarm).sound).toMatchObject({ state: 'done', gate: false });
    expect(lateWarm.ready).toBe(true);
  });

  it('no sound for the round (no sound map, no WebAudio): done, with the reason', () => {
    const r = computeStages(
      input({
        ...base,
        audioReady: true,
        audioWarm: warm({ state: 'off', gate: false, note: 'Sound unavailable' }),
      }),
    );
    expect(byId(r).sound).toMatchObject({ state: 'done', gate: false, note: 'Sound unavailable' });
    expect(r.ready).toBe(true);
  });
});
