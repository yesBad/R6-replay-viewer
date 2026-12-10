import { createMockRound } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  type CharacterLoadSignal,
  CharacterLoadTracker,
  characterLoadSignal,
  failureMessage,
  heroNames,
  MANIFEST_SHARE,
  MODELS_SHARE,
  roundToken,
  setCharacterLoad,
} from './readiness';

function tracker(
  heroes: string[],
  over: { animReady?: boolean; carried?: string[]; animKnownUnavailable?: string } = {},
) {
  const seen: CharacterLoadSignal[] = [];
  const t = new CharacterLoadTracker({
    round: 7,
    heroes,
    name: (h) => `OP${h}`,
    animReady: over.animReady ?? false,
    carried: over.carried,
    animKnownUnavailable: over.animKnownUnavailable,
    now: () => 0,
    onChange: (s) => seen.push(s),
  });
  return { t, seen };
}

const settled = async (p: Promise<unknown>) => {
  let done = false;
  void p.then(() => {
    done = true;
  });
  await new Promise((r) => setTimeout(r, 0));
  return done;
};

describe('operator readiness tracker', () => {
  it('finishes only when every file of every operator and the animation library are in', async () => {
    const { t, seen } = tracker(['1', '2']);
    expect(t.signal()).toMatchObject({ state: 'loading', phase: 'ensure', progress: 0, heroes: 2 });
    t.ensuredRefs({ 1: {}, 2: {} });
    expect(t.signal().phase).toBe('models');
    t.manifest('1', 2);
    t.manifest('2', 0); // a manifest without models (mock) is complete at once
    expect(t.signal().files).toEqual({ done: 0, total: 2 });
    t.file('1', 'body');
    expect(await settled(t.finished)).toBe(false);
    t.file('1', 'head');
    // models in, the library not yet
    expect(t.signal()).toMatchObject({ phase: 'anims', state: 'loading', progress: MODELS_SHARE });
    expect(await settled(t.finished)).toBe(false);
    t.animDone(true);
    expect(await t.finished).toBe('done');
    expect(t.signal()).toMatchObject({ state: 'done', phase: 'done', progress: 1, failures: [] });
    // progress never decreased through the events
    for (let i = 1; i < seen.length; i++)
      expect(seen[i].progress).toBeGreaterThanOrEqual(seen[i - 1].progress);
    // per operator: manifest share, then its files
    const one = tracker(['1']).t;
    one.ensuredRefs({ 1: {} });
    one.manifest('1', 4);
    one.file('1', 'body');
    expect(one.signal().progress).toBeCloseTo(MODELS_SHARE * (MANIFEST_SHARE + (1 - MANIFEST_SHARE) * 0.25));
  });

  it('ends failed-soft with the operators and files that failed', async () => {
    const { t } = tracker(['1', '2', '3'], { animReady: true, carried: ['OLD body'] });
    expect(t.modelsSettled).toBe(false);
    t.ensuredRefs({ 1: {}, 2: {}, 3: null });
    t.manifest('1', 2);
    t.file('1', 'body', 'bad magic');
    t.file('1', 'weapon 2');
    t.heroFailed('2', 'manifest 404');
    expect(await t.finished).toBe('failed');
    const s = t.signal();
    expect(s.state).toBe('failed');
    expect(s.failures).toEqual(['OLD body', 'OP1 body', 'OP2 (manifest 404)', 'OP3 (not extracted)']);
    expect(s.error).toBe('4 operator models failed: OLD body, OP1 body, OP2 (manifest 404), +1 more');
    expect(t.failuresByHero()).toEqual(
      new Map([
        ['1', ['OP1 body']],
        ['2', ['OP2 (manifest 404)']],
        ['3', ['OP3 (not extracted)']],
      ]),
    );
  });

  it('an unavailable animation library, an ensure error and the safety cap are failures too', async () => {
    const a = tracker([]).t;
    a.animDone(false, 'cannot extract (no game)');
    expect(await a.finished).toBe('failed');
    expect(a.signal().error).toBe('Animation library unavailable (cannot extract (no game))');

    const b = tracker(['7'], { animReady: true }).t;
    b.ensuredRefs(undefined, 'ipc down');
    expect(await b.finished).toBe('failed');
    expect(b.signal().error).toBe('1 operator model failed: OP7 (not loaded: ipc down)');

    const c = tracker(['7']).t;
    c.ensuredRefs({ 7: {} });
    c.cap('Operator models still loading after 90 s');
    expect(await c.finished).toBe('failed');
    expect(c.signal()).toMatchObject({ state: 'failed', progress: 1 });
    expect(c.signal().error).toBe('Operator models still loading after 90 s');
    // a late failure is still recorded for the hero
    c.manifest('7', 1);
    c.file('7', 'body', 'late');
    expect(c.failuresByHero().get('7')).toEqual(['OP7 body']);
  });

  it('what an earlier round reported is a note on a done load, not a failure again', async () => {
    const a = tracker(['1'], { carried: ['OLD body'], animKnownUnavailable: 'cannot extract (no game)' }).t;
    a.ensuredRefs({ 1: {} });
    a.manifest('1', 1);
    a.file('1', 'body');
    expect(a.modelsSettled).toBe(true);
    a.animDone(false, 'cannot extract (no game)');
    expect(await a.finished).toBe('done');
    expect(a.animUnavailable).toBe('cannot extract (no game)');
    expect(a.signal()).toMatchObject({
      state: 'done',
      failures: ['OLD body'],
      error: undefined,
      note: '1 operator model failed: OLD body; Animation library unavailable (cannot extract (no game)) (as in an earlier round)',
    });
    // a new failure this round fails, listing the known ones too
    const b = tracker(['1'], { animReady: true, carried: ['OLD body'] }).t;
    b.ensuredRefs({ 1: {} });
    b.manifest('1', 1);
    b.file('1', 'body', 'bad magic');
    expect(await b.finished).toBe('failed');
    expect(b.signal()).toMatchObject({
      error: '2 operator models failed: OLD body, OP1 body',
      note: undefined,
    });
  });

  it('nothing to load and the library in: done at once', async () => {
    const { t } = tracker([], { animReady: true });
    expect(await t.finished).toBe('done');
    expect(t.signal()).toMatchObject({ state: 'done', progress: 1, heroes: 0 });
  });

  it('formats messages and names operators from the round', () => {
    expect(failureMessage([])).toBeUndefined();
    expect(failureMessage(['A body'])).toBe('1 operator model failed: A body');
    expect(failureMessage(['A', 'B'], 'x', 'capped')).toBe(
      'capped; 2 operator models failed: A, B; Animation library unavailable (x)',
    );
    const round = createMockRound(1);
    const p = round.players[0];
    const name = heroNames(round);
    expect(name(p.operator.heroName as string)).toBe(p.operator.name || p.operator.key);
    expect(name('42')).toBe('operator 42');
  });

  it('keeps the current round signal for the loading session, by round token', () => {
    const { t } = tracker([]);
    setCharacterLoad(t.signal());
    expect(characterLoadSignal()?.round).toBe(7);
    setCharacterLoad(null);
    expect(characterLoadSignal()).toBeNull();
    const a = createMockRound(1);
    const b = createMockRound(1);
    expect(roundToken(a)).toBe(roundToken(a));
    expect(roundToken(a)).not.toBe(roundToken(b));
  });
});
