import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyJobProgress,
  applyRoundProgress,
  finishRound,
  ipcErrorMessage,
  mapLoadProgress,
  refKey,
  resetLoadSignals,
  trackMapScene,
  useLoadSignals,
} from './loading';

const REF = { matchId: 'm', roundIndex: 2 };
const KEY = refKey(REF);
const round = () => useLoadSignals.getState().rounds[KEY];

beforeEach(() => resetLoadSignals());

describe('load signals', () => {
  it('keys rounds like data/index roundKey', () => {
    expect(refKey({ mock: 3 })).toBe('mock:3');
    expect(refKey({ file: 'C:/a.rec' })).toBe('file:C:/a.rec');
    expect(KEY).toBe('m#2');
  });

  it('round progress only grows within a request; late events of a finished one are ignored', () => {
    applyRoundProgress({ ref: REF, phase: 'queued', progress: 0 });
    applyRoundProgress({
      ref: REF,
      phase: 'decode',
      step: 'pawns',
      progress: 0.5,
      source: 'parse',
      bytes: 9,
    });
    // a second request (the player joining a prefetch) starts at 0: the shared load keeps its place
    applyRoundProgress({ ref: REF, phase: 'queued', progress: 0 });
    expect(round()).toMatchObject({ phase: 'decode', step: 'pawns', progress: 0.5 });
    applyRoundProgress({ ref: REF, phase: 'transfer', progress: 0.9 });
    expect(round()).toMatchObject({ phase: 'transfer', progress: 0.9, source: 'parse', bytes: 9 });
    finishRound(KEY);
    expect(round()).toMatchObject({ phase: 'done', progress: 1 });
    applyRoundProgress({ ref: REF, phase: 'transfer', progress: 0.9 }); // the prefetch's own transfer
    expect(round().phase).toBe('done');
    // reopening the round is a new request; it remembers where the finished one got the round from
    applyRoundProgress({ ref: REF, phase: 'queued', progress: 0 });
    expect(round()).toMatchObject({ phase: 'queued', progress: 0, earlier: [{ source: 'parse', bytes: 9 }] });
    expect(round().source).toBeUndefined();
    // a third request lists both finished ones, oldest first
    applyRoundProgress({ ref: REF, phase: 'done', progress: 1, source: 'memory' });
    applyRoundProgress({ ref: REF, phase: 'queued', progress: 0 });
    expect(round().earlier?.map((e) => e.source)).toEqual(['parse', 'memory']);
  });

  it('keeps main’s error message over the invoke rejection', () => {
    applyRoundProgress({ ref: REF, phase: 'error', progress: 0.1, message: 'Replay not found: x.rec' });
    finishRound(KEY, "Error invoking remote method 'library:getRound': Error: Replay not found: x.rec");
    expect(round()).toMatchObject({ phase: 'error', message: 'Replay not found: x.rec' });
    finishRound('other', "Error invoking remote method 'library:getRound': TypeError: bad");
    expect(useLoadSignals.getState().rounds.other.message).toBe('bad');
    expect(ipcErrorMessage('plain')).toBe('plain');
  });

  it('jobs keep their start per job id, from when they start running', () => {
    applyJobProgress({
      jobId: 'a',
      kind: 'mapScene',
      key: '1',
      state: 'running',
      phase: 'meshes',
      done: 1,
      total: 9,
    });
    const first = useLoadSignals.getState().jobs['mapScene:1'];
    applyJobProgress({
      jobId: 'a',
      kind: 'mapScene',
      key: '1',
      state: 'running',
      phase: 'pack',
      done: 2,
      total: 9,
    });
    const next = useLoadSignals.getState().jobs['mapScene:1'];
    expect(next.startedAt).toBe(first.startedAt);
    expect(next.phase).toBe('pack');
    applyJobProgress({
      jobId: 'b',
      kind: 'mapScene',
      key: '1',
      state: 'queued',
      phase: 'queued',
      done: 0,
      total: 0,
    });
    const queued = useLoadSignals.getState().jobs['mapScene:1'];
    expect(queued.startedAt).toBeGreaterThanOrEqual(first.startedAt);
    // the clock restarts when the queued job starts running
    const t = performance.now();
    while (performance.now() - t < 5) {
      /* let the clock move */
    }
    applyJobProgress({
      jobId: 'b',
      kind: 'mapScene',
      key: '1',
      state: 'running',
      phase: 'placements',
      done: 0,
      total: 1,
    });
    expect(useLoadSignals.getState().jobs['mapScene:1'].startedAt).toBeGreaterThan(queued.startedAt);
  });

  it('map scene ensure states', () => {
    trackMapScene('7', 'ensuring');
    const s0 = useLoadSignals.getState().mapScenes['7'];
    trackMapScene('7', 'ready');
    expect(useLoadSignals.getState().mapScenes['7']).toMatchObject({
      state: 'ready',
      startedAt: s0.startedAt,
    });
    trackMapScene('7', 'error', 'manifest 404');
    expect(useLoadSignals.getState().mapScenes['7'].error).toBe('manifest 404');
  });

  it('map load: begin → phases → end; fail marks an error; nothing after the end', () => {
    mapLoadProgress.begin('7');
    const seq = useLoadSignals.getState().map?.seq ?? 0;
    mapLoadProgress.progress({ phase: 'textures', done: 3, total: 10 });
    mapLoadProgress.progress({ phase: 'merge', done: 1, total: 4 });
    expect(useLoadSignals.getState().map).toMatchObject({
      worldId: '7',
      state: 'loading',
      phase: 'merge',
      phases: { textures: { done: 3, total: 10 }, merge: { done: 1, total: 4 } },
    });
    mapLoadProgress.end(false);
    mapLoadProgress.progress({ phase: 'textures', done: 9, total: 10 });
    expect(useLoadSignals.getState().map).toMatchObject({ state: 'done', phase: 'merge' });
    mapLoadProgress.begin('8');
    expect(useLoadSignals.getState().map?.seq).toBe(seq + 1);
    mapLoadProgress.end(true);
    expect(useLoadSignals.getState().map?.state).toBe('ghost');
    mapLoadProgress.begin('8');
    mapLoadProgress.fail(new Error('boom'));
    mapLoadProgress.end(true);
    expect(useLoadSignals.getState().map).toMatchObject({ state: 'error', error: 'boom' });
  });
});
