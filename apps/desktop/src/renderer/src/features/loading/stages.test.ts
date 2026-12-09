import type { ExtractionProgress } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { JobSignal, MapLoadSignal, MapSceneSignal, RoundSignal } from '../../data';
import type { EquipmentSignal } from '../equipment/progress';
import { computeStages, MAP_PHASES, phaseFraction, type StageInput, WEIGHTS } from './stages';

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
    const done = computeStages(input({ ...base, charactersReady: true }));
    expect(byId(done).characters).toMatchObject({ state: 'done', note: '3 operators' });
    expect(done.ready).toBe(true);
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
    const queued = computeStages(
      input({
        ...base,
        equipment: eq(),
        jobs: { 'attachments:b': job({ kind: 'attachments', key: 'b', state: 'queued', phase: 'queued' }) },
      }),
    );
    expect(byId(queued).equipment.detail).toBe('Weapon attachments queued');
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
