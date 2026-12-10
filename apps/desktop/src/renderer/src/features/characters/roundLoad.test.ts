import { type AnimLibrary, createMockRound, type RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { fallbacks } from '../diagnostics/fallbacks';
import { AnimLibraryStore } from './anim';
import type { CharacterLoadReport, LoadedCharacter } from './assets';
import { characterLoadSignal, roundToken } from './readiness';
import {
  animBuildFlagState,
  animBuildFlags,
  animLibraryComplete,
  animLibraryGap,
  animLibraryServes,
  ensureAnimations,
  loadRound,
  resetAnimBuildFlags,
  setAnimBuildFlags,
} from './roundLoad';

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A library with the sections a real round needs (locomotion, deaths, first-person). */
const FULL = {
  format: 'r6-anims',
  version: 4,
  bin: 'clips.bin',
  clips: [],
  melee: [],
  locomotion: [{}],
  deaths: [],
  fp: {},
} as unknown as AnimLibrary;

function store(lib: AnimLibrary | null) {
  const s = { fetches: 0, lib };
  const st = new AnimLibraryStore(async (url) => {
    s.fetches++;
    if (!s.lib) return null;
    return url.endsWith('library.json')
      ? new TextEncoder().encode(JSON.stringify(s.lib)).buffer
      : new ArrayBuffer(4);
  });
  return { st, s };
}

const realRound = (): RoundData => ({ ...createMockRound(1), file: 'C:/replays/r.rec' }) as RoundData;

/** A loader the test drives step by step through its report. */
function manualLoader() {
  let report!: CharacterLoadReport;
  let finish!: (m: Map<string, LoadedCharacter>) => void;
  const loader = (_heroes: string[], r?: CharacterLoadReport) => {
    report = r as CharacterLoadReport;
    return new Promise<Map<string, LoadedCharacter>>((res) => {
      finish = res;
    });
  };
  return { loader, report: () => report, finish: (m = new Map<string, LoadedCharacter>()) => finish(m) };
}

describe('round operator load', () => {
  it('waits for every model, then asks for the animation library and reads it; never reveals before', async () => {
    const round = realRound();
    const { st, s } = store(FULL);
    const l = manualLoader();
    let ensures = 0;
    const loaded: Map<string, string[]>[] = [];
    const load = loadRound({
      round,
      missing: ['1', '2'],
      carried: [],
      store: st,
      current: () => true,
      onModels: (_m, f) => loaded.push(f),
      loadCharacters: l.loader,
      ensureAnimLibrary: async () => {
        ensures++;
        return { ready: true };
      },
    });
    let done = false;
    void load.done.then(() => {
      done = true;
    });
    await tick();
    expect(characterLoadSignal()?.phase).toBe('ensure');
    // the library is asked for only once the main process ensured the characters
    expect(ensures).toBe(0);
    l.report().ensured({ 1: { heroName: '1', manifestUrl: 'a' }, 2: { heroName: '2', manifestUrl: 'b' } });
    l.report().manifest('1', 2);
    l.report().manifest('2', 1);
    l.report().file('1', 'body');
    await tick();
    expect(ensures).toBe(1);
    expect(await load.anim).toBe(true);
    expect(s.fetches).toBe(2);
    expect(done).toBe(false);
    expect(characterLoadSignal()).toMatchObject({ phase: 'models', files: { done: 1, total: 3 } });
    l.report().file('1', 'head');
    l.report().file('2', 'weapon 2');
    l.finish();
    expect(await load.done).toBe('done');
    await tick();
    expect(characterLoadSignal()).toMatchObject({ state: 'done', progress: 1 });
    expect(loaded[0]).toEqual(
      new Map([
        ['1', []],
        ['2', []],
      ]),
    );
  });

  it('a model that fails ends the load failed-soft with its operator', async () => {
    const { st } = store(FULL);
    const l = manualLoader();
    const load = loadRound({
      round: realRound(),
      missing: ['1'],
      carried: [],
      store: st,
      current: () => true,
      onModels: () => undefined,
      loadCharacters: l.loader,
      ensureAnimLibrary: async () => ({ ready: true }),
    });
    await tick();
    l.report().ensured({ 1: { heroName: '1', manifestUrl: 'a' } });
    l.report().manifest('1', 1, 'ASH');
    l.report().file('1', 'body', 'Unexpected token');
    l.finish();
    expect(await load.done).toBe('failed');
    expect(characterLoadSignal()?.error).toBe('1 operator model failed: ASH body');
  });

  it('an animation library the main process cannot build is not fetched and fails soft with its reason', async () => {
    const { st, s } = store(null);
    const load = loadRound({
      round: realRound(),
      missing: [],
      carried: [],
      store: st,
      current: () => true,
      onModels: () => undefined,
      ensureAnimLibrary: async () => ({ ready: false, reason: 'cannot extract (game not found)' }),
    });
    expect(await load.anim).toBe(false);
    expect(await load.done).toBe('failed');
    expect(s.fetches).toBe(0);
    expect(characterLoadSignal()?.error).toBe(
      'Animation library unavailable (cannot extract (game not found))',
    );
  });

  it('a library without locomotion is out of date for a real round; any library serves a mock round', async () => {
    const old = { ...FULL, locomotion: undefined } as AnimLibrary;
    const { st } = store(old);
    const real = loadRound({
      round: realRound(),
      missing: [],
      carried: [],
      store: st,
      current: () => true,
      onModels: () => undefined,
      ensureAnimLibrary: async () => ({ ready: true }),
    });
    expect(await real.done).toBe('failed');
    expect(characterLoadSignal()?.error).toMatch(/out of date, without locomotion \(library v4/);
    expect(animLibraryComplete(st, createMockRound(1))).toBe(true);
    const mock = loadRound({
      round: createMockRound(1),
      missing: [],
      carried: [],
      store: st,
      current: () => true,
      onModels: () => undefined,
      ensureAnimLibrary: async () => {
        throw new Error('not called');
      },
    });
    expect(await mock.done).toBe('done');
  });

  it('unit 123: says which sections are missing, the game builds and the builder warnings', () => {
    const round = { ...realRound(), header: { ...realRound().header, code: 10050079 } } as RoundData;
    const lib = {
      ...FULL,
      locomotion: [],
      fp: undefined,
      gameBuild: '10050079',
      warnings: ['locomotion: 0 of 24 clips (clip 0x62D431EAEC: 5925 B in an unknown clip layout)'],
    } as unknown as AnimLibrary;
    expect(animLibraryGap(lib, round)).toBe(
      'out of date, without locomotion, first person (library v4, built from game build 10050079, round game ' +
        'build 10050079): locomotion: 0 of 24 clips (clip 0x62D431EAEC: 5925 B in an unknown clip layout)',
    );
    expect(animLibraryGap(null, round)).toBe('unreadable');
  });

  it('the safety caps end the wait failed-soft with a reason, never while files keep arriving', async () => {
    const { st } = store(FULL);
    const base = {
      round: realRound(),
      missing: ['1'],
      carried: [] as string[],
      store: st,
      onModels: () => undefined,
      ensureAnimLibrary: async () => ({ ready: true }),
    };
    // the main process never answers
    const a = manualLoader();
    const ensure = loadRound({
      ...base,
      carried: ['OLD body'],
      current: () => true,
      loadCharacters: a.loader,
      caps: { ensureMs: 20, stallMs: 1000, modelsMs: 1000 },
    });
    expect(await ensure.done).toBe('failed');
    expect(characterLoadSignal()?.error).toBe(
      'Operator models still extracting after 0 s; 1 operator model failed: OLD body',
    );
    // the library wait ends with it (the loco poll's retries take over)
    expect(await ensure.anim).toBe(false);
    // files keep arriving for longer than the stall time: no cap until they stop
    const b = manualLoader();
    const stalled = loadRound({
      ...base,
      current: () => true,
      loadCharacters: b.loader,
      caps: { ensureMs: 1000, stallMs: 60, modelsMs: 10_000 },
    });
    await tick();
    b.report().ensured({ 1: { heroName: '1', manifestUrl: 'a' } });
    b.report().manifest('1', 20);
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 30));
      b.report().file('1', `weapon ${i}`);
    }
    expect(stalled.tracker.isFinished).toBe(false);
    expect(await stalled.done).toBe('failed');
    expect(characterLoadSignal()?.error).toBe('Operator models stalled: nothing loaded for 0 s');
    // in all
    const c = manualLoader();
    let current = true;
    const capped = loadRound({
      ...base,
      current: () => current,
      loadCharacters: c.loader,
      caps: { ensureMs: 1000, stallMs: 1000, modelsMs: 20 },
    });
    await tick();
    c.report().ensured({ 1: { heroName: '1', manifestUrl: 'a' } });
    expect(await capped.done).toBe('failed');
    expect(characterLoadSignal()?.error).toBe('Operator models still loading after 0 s');
    // a superseded load stops reporting
    current = false;
    const before = characterLoadSignal();
    c.report().manifest('1', 1);
    expect(characterLoadSignal()).toBe(before);
  });

  it('a library build longer than the stall time is no stall once the models are in', async () => {
    const { st } = store(FULL);
    const l = manualLoader();
    const round = realRound();
    let built!: () => void;
    const load = loadRound({
      round,
      missing: ['1'],
      carried: [],
      store: st,
      current: () => true,
      onModels: () => undefined,
      loadCharacters: l.loader,
      ensureAnimLibrary: () =>
        new Promise((r) => {
          built = () => r({ ready: true });
        }),
      caps: { ensureMs: 1000, stallMs: 40, modelsMs: 10_000 },
    });
    await tick();
    l.report().ensured({ 1: { heroName: '1', manifestUrl: 'a' } });
    l.report().manifest('1', 1);
    l.report().file('1', 'body');
    l.finish();
    await new Promise((r) => setTimeout(r, 120));
    expect(load.tracker.isFinished).toBe(false);
    expect(characterLoadSignal()).toMatchObject({ round: roundToken(round), phase: 'anims' });
    built();
    expect(await load.anim).toBe(true);
    expect(await load.done).toBe('done');
  });
});

describe('the round build animation library (unit 145)', () => {
  /** The fallbacks this unit records (the test library's empty sections record their own, unit 124). */
  const buildFallbacks = () => fallbacks.list().filter((f) => f.item.startsWith('library of build'));

  /** A store whose fetches are served per URL; `libs` maps a URL part (the build's folder) to its library. */
  function buildStore(libs: Record<string, AnimLibrary | null>) {
    const urls: string[] = [];
    const st = new AnimLibraryStore(async (url) => {
      urls.push(url);
      const key = Object.keys(libs).find((k) => url.includes(k === 'live' ? '/anims/' : `builds/${k}/`));
      const lib = key ? libs[key] : null;
      if (key === 'live' && url.includes('builds/')) return null;
      if (!lib) return null;
      return url.endsWith('library.json')
        ? new TextEncoder().encode(JSON.stringify(lib)).buffer
        : new ArrayBuffer(4);
    });
    return { st, urls };
  }

  it("reads the round's build library when main has it, and asks for it with the build", async () => {
    fallbacks.clear();
    const { st, urls } = buildStore({ Y9S3: { ...FULL, gameBuild: '9' } as AnimLibrary, live: FULL });
    const asked: unknown[] = [];
    const r = await ensureAnimations(
      st,
      realRound(),
      async (opts) => {
        asked.push(opts);
        return { ready: true, buildKey: 'Y9S3' };
      },
      'Y9S3',
    );
    expect(r).toEqual({ ok: true });
    expect(asked[0]).toMatchObject({ buildKey: 'Y9S3' });
    expect(urls.every((u) => u.includes('builds/Y9S3/anims/'))).toBe(true);
    expect(st.serves('Y9S3')).toBe(true);
    expect(st.lib?.gameBuild).toBe('9');
    expect(buildFallbacks()).toEqual([]);
  });

  it("falls back to the live install's library with the reason main gave", async () => {
    fallbacks.clear();
    const { st, urls } = buildStore({ live: FULL });
    const r = await ensureAnimations(
      st,
      realRound(),
      async () => ({ ready: true, fallback: 'build failed: melee state machine not found' }),
      'Y9S3',
    );
    expect(r).toEqual({ ok: true });
    expect(urls.some((u) => u.includes('builds/'))).toBe(false);
    expect(st.serves(undefined)).toBe(true);
    expect(buildFallbacks()).toMatchObject([
      { item: 'library of build Y9S3', reason: 'build failed: melee state machine not found' },
    ]);
  });

  it('an unreadable build library falls back to the live one; a live round switches back to live', async () => {
    fallbacks.clear();
    const { st } = buildStore({ Y9S3: null, live: FULL });
    expect(
      await ensureAnimations(st, realRound(), async () => ({ ready: true, buildKey: 'Y9S3' }), 'Y9S3'),
    ).toEqual({
      ok: true,
    });
    expect(st.serves(undefined)).toBe(true);
    expect(buildFallbacks()[0]).toMatchObject({ reason: 'its library could not be read' });

    const b = buildStore({ Y9S3: FULL, live: { ...FULL, gameBuild: 'live' } as AnimLibrary });
    await ensureAnimations(b.st, realRound(), async () => ({ ready: true, buildKey: 'Y9S3' }), 'Y9S3');
    expect(b.st.serves('Y9S3')).toBe(true);
    // the next round is the live install's: it is asked for again and replaces the build's
    const round = realRound();
    expect(animLibraryServes(b.st, round, undefined)).toBe(false);
    await ensureAnimations(b.st, round, async () => ({ ready: true }), undefined);
    expect(b.st.serves(undefined)).toBe(true);
    expect(b.st.lib?.gameBuild).toBe('live');
    expect(animLibraryServes(b.st, round, undefined)).toBe(true);
  });

  it('loadRound waits for the build library when the store holds another build', async () => {
    const { st } = buildStore({ Y9S3: FULL, live: FULL });
    await st.refresh(); // the live library is in
    expect(st.serves(undefined)).toBe(true);
    const asked: unknown[] = [];
    const load = loadRound({
      round: realRound(),
      missing: [],
      carried: [],
      buildKey: 'Y9S3',
      store: st,
      current: () => true,
      onModels: () => undefined,
      ensureAnimLibrary: async (opts) => {
        asked.push(opts);
        return { ready: true, buildKey: 'Y9S3' };
      },
    });
    expect(load.tracker.animPending).toBe(true);
    expect(await load.anim).toBe(true);
    expect(asked).toHaveLength(1);
    expect(st.serves('Y9S3')).toBe(true);
  });

  it('a build that falls back every round does not re-read the live library every round', async () => {
    const { st, urls } = buildStore({ live: FULL });
    const ensure = async () => ({ ready: true, fallback: 'build failed: boom' });
    await ensureAnimations(st, realRound(), ensure, 'Y9S3');
    const reads = urls.length;
    expect(await ensureAnimations(st, realRound(), ensure, 'Y9S3')).toEqual({ ok: true });
    expect(urls.length).toBe(reads);
  });

  it('switch off (`animBuildLibrary: false`): a round of another build reads the live library', async () => {
    const { st } = buildStore({ Y9S3: FULL, live: FULL });
    const asked: unknown[] = [];
    setAnimBuildFlags({ animBuildLibrary: false });
    try {
      expect(animBuildFlagState()).toEqual({ animBuildLibrary: false });
      const load = loadRound({
        round: realRound(),
        missing: [],
        carried: [],
        buildKey: 'Y9S3',
        store: st,
        current: () => true,
        onModels: () => undefined,
        ensureAnimLibrary: async (opts) => {
          asked.push(opts);
          return { ready: true };
        },
      });
      expect(await load.anim).toBe(true);
      expect((asked[0] as { buildKey?: string } | undefined)?.buildKey).toBeUndefined();
      expect(st.serves(undefined)).toBe(true);
    } finally {
      resetAnimBuildFlags();
    }
    expect(animBuildFlags.on).toBe(true);
  });
});
