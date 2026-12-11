import {
  createMockRound,
  createMockSoundMap,
  defaultSettings,
  type MediaKind,
  MOCK_MEDIA,
  MOCK_PLUG_CADENCE,
  MOCK_PLUG_ID,
  MOCK_PLUG_SHOTS,
  mockMediaWav,
  mockPlugInfo,
  quatRotate,
  type RoundData,
  type SoundBus,
  type SoundCue,
  type SoundLayer,
  type SoundMap,
  type SoundRecipe,
  type SoundRtpc,
  type Vec3,
} from '@r6/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fallbacks } from '../diagnostics/fallbacks';
import { getSceneAt, ScenePool } from '../playback/scene';
import { MediaFetchError } from './bufferCache';
import { AudioEngine, type AudioEngineOptions, type AudioFrame, audioRoundFlags } from './engine';
import { FakeAudioContext, type FakeBufferSource, type FakeGain, type FakePanner } from './fakeAudioContext';
import { setLoopRtpcFlags } from './loopRtpc';
import { FADE_LOOP_END_S, LOOKAHEAD_S, RESYNC_CAP_MS, STALE_S, WARM_REST_MS } from './policy';
import { dbToGain, distanceDb, distanceModelFor } from './spatial';
import type { VoiceCaps } from './voicePool';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

interface HarnessOpts {
  cues?: SoundCue[];
  buildCues?: AudioEngineOptions['buildCues'];
  map?: SoundMap;
  caps?: VoiceCaps;
  raycast?: AudioFrame['raycast'];
  /** Awaited before a media fetch answers (slow / stuck decodes). */
  gate?: (url: string) => Promise<void>;
}

function harness(o: HarnessOpts = {}) {
  let perf = 10_000;
  const ctx = new FakeAudioContext(() => perf);
  const fetches: string[] = [];
  const map = o.map ?? createMockSoundMap();
  const eng = new AudioEngine({
    createContext: () => ctx as unknown as AudioContext,
    now: () => perf,
    fetchBytes: async (url) => {
      fetches.push(url);
      if (o.gate) await o.gate(url);
      const id = Number(/(\d+)\.(?:wav|ogg)$/.exec(url)?.[1]);
      const w = mockMediaWav(id);
      if (!w) throw new MediaFetchError(url, 404);
      return w.slice().buffer;
    },
    fetchJson: async (url) => mockPlugInfo(Number(/(\d+)\.json$/.exec(url)?.[1])),
    buildCues: o.buildCues ?? (o.cues ? () => o.cues ?? [] : undefined),
    caps: o.caps,
  });
  eng.setSoundMap(map);
  eng.setRound(createMockRound(1));
  const frame: AudioFrame = {
    time: 0,
    playing: true,
    speed: 1,
    audio: { ...defaultSettings().audio },
    snapshot: null,
    cameraMode: 'fpv',
    followed: 0,
    raycast: o.raycast,
  };
  const pump = (patch: Partial<AudioFrame> = {}) => {
    Object.assign(frame, patch);
    eng.pump(frame);
  };
  /** Move wall + audio clocks by `ms`; playback time follows at `speed` while playing. */
  const advance = (ms: number) => {
    perf += ms;
    ctx.advance(ms / 1000);
    if (frame.playing) frame.time += (ms / 1000) * frame.speed;
  };
  const run = async (ms: number, step = 16, each?: () => void) => {
    for (let e = 0; e < ms; e += step) {
      advance(step);
      each?.();
      pump();
      await flush();
    }
  };
  const warm = async () => {
    const ids = [...Object.keys(MOCK_MEDIA).map(Number), MOCK_PLUG_ID];
    for (const id of ids) await eng.cache.request(`r6snd://media/${id}.wav`);
  };
  const seek = (t: number) => {
    frame.time = t;
    eng.seek(t);
  };
  /** Only the kill-confirm media (900005) decoded up front. */
  const warmKill = async () => {
    await eng.cache.request('r6snd://media/900005.wav');
  };
  return { eng, ctx, frame, pump, advance, run, warm, fetches, seek, warmKill };
}

const ui = (t: number, recipe = 'mock.kill.confirm', extra: Partial<SoundCue> = {}): SoundCue => ({
  t,
  kind: 'ui',
  recipe,
  ...extra,
});

function customMap(recipes: Partial<SoundRecipe>[]): SoundMap {
  const base = createMockSoundMap();
  for (const r of recipes) {
    const id = r.id ?? 'x';
    const media = 900005;
    base.recipes[id] = {
      id,
      variants: [
        [{ mediaId: media, kind: 'pcm' as MediaKind, gainDb: 0, pitchCents: 0, delayMs: 0, loop: false }],
      ],
      pick: 'first',
      bus: 'ui' as SoundBus,
      priority: 50,
      spatial: false,
      ...r,
    };
  }
  return base;
}

const started = (ctx: FakeAudioContext): FakeBufferSource[] => ctx.sources.filter((s) => s.startArgs);

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  fallbacks.clear();
});
afterEach(() => {
  warn.mockRestore();
});

describe('AudioEngine scheduling', () => {
  it('schedules only cues inside the lookahead window, at the mapped audio time', async () => {
    const h = harness({ cues: [10, 10.15, 10.3, 11].map((t) => ui(t)) });
    await h.warm();
    const c0 = h.ctx.currentTime;
    h.pump({ time: 10 });
    expect(started(h.ctx)).toHaveLength(2);
    const [a, b] = started(h.ctx);
    expect(a.startArgs?.when).toBeCloseTo(c0 + 0.004, 4); // due now → minimum lead
    expect(b.startArgs?.when).toBeCloseTo(c0 + 0.15, 3);
    await h.run(112);
    expect(started(h.ctx)).toHaveLength(3);
    expect(started(h.ctx)[2].startArgs?.when).toBeCloseTo(c0 + 0.3, 3);
    const st = h.eng.stats();
    expect(st.cuesScheduled).toBe(3);
    expect(st.voicesStarted).toBe(3);
    expect(st.lastCueT).toBeCloseTo(10.3);
    expect(st.contextState).toBe('running');
    for (const r of st.recent) {
      expect(r.t - r.at).toBeLessThanOrEqual(LOOKAHEAD_S + 1e-6);
      expect(r.at - r.t).toBeLessThanOrEqual(STALE_S);
    }
    expect(Math.abs(st.driftMs)).toBeLessThan(1);
  });

  it('maps timeline to audio time at the playback speed and scales playbackRate within limits', async () => {
    const h = harness({ cues: [ui(20), ui(20.3)] });
    await h.warm();
    const c0 = h.ctx.currentTime;
    h.pump({ time: 20, speed: 2 });
    const s = started(h.ctx);
    expect(s).toHaveLength(2);
    expect(s[1].startArgs?.when).toBeCloseTo(c0 + 0.15, 3);
    expect(s[1].playbackRate.value).toBe(1.25);
  });

  it('drops cues that became stale during a stall instead of bursting them', async () => {
    const h = harness({ cues: [ui(10.25), ui(10.3), ui(10.5)] });
    await h.warm();
    h.pump({ time: 10 });
    expect(started(h.ctx)).toHaveLength(0);
    h.advance(380); // no pumps for 380 ms (consistent clock: not a seek)
    h.pump();
    const st = h.eng.stats();
    expect(st.cuesDropped).toBe(2);
    expect(st.cuesScheduled).toBe(1);
    expect(st.lastCueT).toBeCloseTo(10.5);
  });

  it('fetches buffers on demand and prefetches upcoming cues', async () => {
    const h = harness({ cues: [ui(10.1), ui(14, 'mock.round.countdownBeep')] });
    h.pump({ time: 10 });
    // the 10.1 voice waits for its buffer (urgent); the 14 s cue is prefetched
    expect(h.fetches).toContain('r6snd://media/900005.wav');
    expect(h.fetches).toContain('r6snd://media/900004.wav');
    await flush();
    expect(started(h.ctx)).toHaveLength(1);
    expect(h.eng.stats().buffersLoaded).toBe(2);
  });
});

describe('AudioEngine seek / pause / scrub', () => {
  it('seek releases every voice and re-arms the cursor without a stale burst', async () => {
    const cues = Array.from({ length: 9 }, (_, i) => ui(10 + i * 0.05));
    const h = harness({ cues });
    await h.warm();
    h.pump({ time: 10 });
    const before = h.eng.stats();
    expect(before.voicesActive).toBeGreaterThan(0);
    h.seek(9);
    expect(h.eng.stats().voicesActive).toBe(0);
    for (const s of started(h.ctx)) expect(s.stopAt).toBeLessThanOrEqual(h.ctx.currentTime + 0.03);
    h.pump();
    expect(h.eng.stats().cuesScheduled).toBe(before.cuesScheduled);
    h.advance(400);
    h.seek(10.32);
    h.pump();
    const after = h.eng.stats();
    const fresh = after.recent.slice(before.cuesScheduled);
    expect(fresh.map((r) => r.t)).toEqual([10.35, 10.4].map((t) => expect.closeTo(t, 6)));
    expect(after.seeks).toBe(2);
    expect(after.scrubbing).toBe(false);
  });

  it('pause stops voices, schedules nothing, suspends after idle and resumes on play', async () => {
    const h = harness({ cues: [ui(10.05), ui(10.1), ui(10.6)] });
    await h.warm();
    h.pump({ time: 10 });
    expect(h.eng.stats().voicesActive).toBe(2);
    h.pump({ playing: false });
    expect(h.eng.stats().voicesActive).toBe(0);
    for (const s of started(h.ctx)) expect(s.stopAt).toBeDefined();
    await h.run(2600);
    expect(h.eng.stats().cuesScheduled).toBe(2);
    expect(h.ctx.state).toBe('suspended');
    expect(h.eng.stats().voicesReleasing).toBe(0);
    h.pump({ playing: true });
    expect(h.ctx.resumeCalls).toBe(1);
    await flush();
    expect(h.ctx.state).toBe('running');
    await h.run(700);
    // playback resumes at 10.0: the two cues stopped before they were heard play again, then 10.6
    const st = h.eng.stats();
    expect(st.cuesScheduled).toBe(5);
    expect(st.recent.slice(2).map((r) => r.t)).toEqual([10.05, 10.1, 10.6]);
  });

  it('mutes and schedules nothing while scrubbing, then resumes at the new playhead', async () => {
    const cues = Array.from({ length: 40 }, (_, i) => ui(10 + i * 0.1));
    const h = harness({ cues });
    await h.warm();
    h.pump({ time: 10 });
    h.seek(11);
    h.advance(50);
    h.seek(11.5);
    let st = h.eng.stats();
    expect(st.scrubbing).toBe(true);
    expect(st.masterGain).toBe(0);
    const n = st.cuesScheduled;
    await h.run(200);
    expect(h.eng.stats().cuesScheduled).toBe(n);
    await h.run(300);
    st = h.eng.stats();
    expect(st.scrubbing).toBe(false);
    expect(st.masterGain).toBeCloseTo(0.8);
    expect(st.cuesScheduled).toBeGreaterThan(n);
    const fresh = st.recent.slice(n);
    for (const r of fresh) expect(r.t).toBeGreaterThanOrEqual(r.at - STALE_S);
  });

  it('a large time jump without a seek event is handled like a seek', async () => {
    const h = harness({ cues: [ui(10.05), ui(30.1)] });
    await h.warm();
    h.pump({ time: 10 });
    expect(h.eng.stats().voicesActive).toBe(1);
    h.advance(16);
    h.pump({ time: 30 });
    const st = h.eng.stats();
    expect(st.seeks).toBe(1);
    expect(st.lastCueT).toBeCloseTo(30.1);
  });

  it('applies the speed policy: low priority skipped at 3×, silent at 8×', async () => {
    const h = harness({ cues: [ui(10.1), { t: 10.1, kind: 'footstep', recipe: 'mock.footstep.walk' }] });
    await h.warm();
    h.pump({ time: 10, speed: 3 });
    let st = h.eng.stats();
    expect(st.cuesScheduled).toBe(1);
    expect(st.cuesSkipped).toBe(1);
    const h2 = harness({ cues: [ui(10.1)] });
    await h2.warm();
    h2.pump({ time: 10, speed: 8 });
    st = h2.eng.stats();
    expect(st.cuesScheduled).toBe(0);
  });
});

describe('AudioEngine voices', () => {
  it('caps voices with priority stealing and rejects weaker cues', async () => {
    const map = customMap([
      { id: 'p10', priority: 10 },
      { id: 'p50', priority: 50 },
      { id: 'p30', priority: 30 },
      { id: 'p40', priority: 40 },
      { id: 'p5', priority: 5 },
    ]);
    const cues = [ui(10.05, 'p10'), ui(10.05, 'p50'), ui(10.05, 'p30'), ui(10.05, 'p40'), ui(10.06, 'p5')];
    const h = harness({ map, cues, caps: { global: 3, bus: {}, group: {}, perSource: {} } });
    await h.warm();
    h.pump({ time: 10 });
    const st = h.eng.stats();
    expect(st.voicesActive).toBe(3);
    expect(st.voicesStolen).toBe(1);
    expect(st.voicesRejected).toBe(1);
    const [first] = started(h.ctx);
    expect(first.stopAt).toBeDefined(); // p10 was the victim
    expect(started(h.ctx).filter((s) => s.stopAt === undefined)).toHaveLength(3);
  });

  it('holds the per-shooter gunshot cap (3) under rapid fire', async () => {
    const cues: SoundCue[] = Array.from({ length: 6 }, (_, i) => ({
      t: 10.01 + i * 0.02,
      kind: 'shot',
      recipe: 'mock.weapon.single',
      playerIndex: 3,
      pos: [5, 5, 1.4] as Vec3,
    }));
    const h = harness({ cues });
    await h.warm();
    h.pump({ time: 10 });
    const st = h.eng.stats();
    expect(st.voicesByGroup.gunshot).toBe(3);
    expect(st.voicesStolen).toBe(3);
    expect(st.voicesPeak).toBeLessThanOrEqual(3);
  });

  it('plays PLUG slices (offset/duration) back to back and the tail at burst end', async () => {
    const cues: SoundCue[] = [0, 1, 2].map((k) => ({
      t: 10 + k * MOCK_PLUG_CADENCE,
      kind: 'shot' as const,
      recipe: 'mock.weapon.auto',
      slice: k,
    }));
    cues.push({ t: 10.19, kind: 'burstEnd', recipe: 'mock.weapon.auto' });
    const h = harness({ cues });
    await h.warm();
    h.pump({ time: 10 });
    const s = started(h.ctx);
    expect(s).toHaveLength(4);
    for (let k = 0; k < 3; k++) {
      expect(s[k].startArgs?.offset).toBeCloseTo(k * MOCK_PLUG_CADENCE, 5);
      expect(s[k].startArgs?.duration).toBeCloseTo(MOCK_PLUG_CADENCE, 5);
    }
    expect(s[3].startArgs?.offset).toBeCloseTo(MOCK_PLUG_SHOTS * MOCK_PLUG_CADENCE, 5);
    expect(s[3].startArgs?.duration).toBeCloseTo(0.6, 3);
    // edge fades on the slice gain
    const g = [...s[1].outputs][0] as FakeGain;
    expect(g.gain.events.filter((e) => e.type === 'linear')).toHaveLength(2);
  });

  it('starts loops, restores them at the right offset after a seek and stops them on loopStop', async () => {
    const cues: SoundCue[] = [
      { t: 5, kind: 'loopStart', recipe: 'mock.drone.engine', loopKey: 'drone' },
      { t: 20, kind: 'loopStop', recipe: 'mock.drone.engine', loopKey: 'drone' },
    ];
    const h = harness({ cues });
    await h.warm();
    h.pump({ time: 4.9 });
    let s = started(h.ctx);
    expect(s).toHaveLength(1);
    expect(s[0].loop).toBe(true);
    expect(s[0].startArgs?.offset).toBeCloseTo(0, 2);
    expect(h.eng.stats().loopsActive).toBe(1);

    h.advance(400);
    h.seek(12.25);
    h.pump();
    s = started(h.ctx);
    expect(s[0].stopAt).toBeDefined();
    expect(s).toHaveLength(2);
    expect(s[1].loop).toBe(true);
    expect(s[1].startArgs?.offset).toBeCloseTo(0.25, 1); // (12.25 − 5) mod 1.0 s loop

    h.advance(400);
    h.seek(19.85);
    const c = h.ctx.currentTime;
    h.pump();
    s = started(h.ctx);
    expect(s).toHaveLength(3);
    // loopStop at t=20 is inside the lookahead: scheduled at its audio time (+ the loop end fade, unit 131)
    expect(s[2].stopAt).toBeCloseTo(c + 0.15 + FADE_LOOP_END_S + 0.005, 2);
    h.advance(400);
    h.seek(25);
    h.pump();
    expect(started(h.ctx)).toHaveLength(3); // span ended: nothing restored
  });

  it('restores a loop at the buffer position implied by rate / speed', async () => {
    const cues: SoundCue[] = [{ t: 5, kind: 'loopStart', recipe: 'mock.drone.engine', loopKey: 'd' }];
    const h = harness({ cues });
    await h.warm();
    h.seek(5.4);
    h.pump({ time: 5.4, speed: 2 }); // rate = 1.25 → 0.4 timeline s = 0.25 buffer s
    const s = started(h.ctx);
    expect(s).toHaveLength(1);
    expect(s[0].startArgs?.offset).toBeCloseTo((0.4 + 0.004 * 2) * (1.25 / 2), 3);
  });

  it('does not steal voices for a cue that cannot start (PLUG slice table still loading)', async () => {
    const map = createMockSoundMap();
    const auto = map.recipes['mock.weapon.auto'];
    map.recipes['mock.weapon.auto'] = { ...auto, plug: auto.plug && { ...auto.plug, slices: [] } };
    // a low-priority footstep (30) holds the only voice; the shot (75) would normally steal it
    const cues: SoundCue[] = [
      { t: 10.05, kind: 'footstep', recipe: 'mock.footstep.walk' },
      { t: 10.1, kind: 'shot', recipe: 'mock.weapon.auto', slice: 0 },
      { t: 10.9, kind: 'shot', recipe: 'mock.weapon.auto', slice: 1 },
    ];
    const h = harness({ map, cues, caps: { global: 1, bus: {}, group: {}, perSource: {} } });
    await h.warm();
    h.pump({ time: 10 });
    let st = h.eng.stats();
    expect(st.voicesActive).toBe(1);
    expect(st.voicesStolen).toBe(0); // the footstep was not cut for a shot that could not play
    expect(started(h.ctx)[0].stopAt).toBeUndefined();
    expect(st.cuesUnavailable).toBe(1);
    await flush(); // plug/<id>.json arrives
    await h.run(800);
    st = h.eng.stats();
    const shot = started(h.ctx).find((s) => (s.startArgs?.duration ?? 0) > 0);
    expect(shot?.startArgs?.offset).toBeCloseTo(MOCK_PLUG_CADENCE, 5); // slice 1
  });

  it('player perspective: follow changes rebuild softly (debounced, no doubled cues)', async () => {
    const cues = Array.from({ length: 30 }, (_, i) => ui(10 + i * 0.25));
    const perspectives: (number | undefined)[] = [];
    const h = harness({
      buildCues: (_r, _m, opts) => {
        perspectives.push(opts?.perspectivePlayer);
        return cues;
      },
    });
    await h.warm();
    h.frame.audio.perspective = 'player';
    h.pump({ time: 10 });
    const b0 = perspectives.length;
    expect(h.eng.stats().cuesScheduled).toBeGreaterThan(0);
    // cycle the followed player quickly: nothing is rebuilt until the choice settles
    for (const p of [1, 2, 3]) {
      h.advance(50);
      h.pump({ followed: p });
    }
    expect(perspectives).toHaveLength(b0);
    const live = h.eng.stats().voicesActive;
    expect(live).toBeGreaterThan(0);
    await h.run(400);
    expect(perspectives.slice(b0)).toEqual([3]);
    const st = h.eng.stats();
    expect(st.voicesStolen).toBe(0);
    expect(started(h.ctx).filter((s) => s.stopAt !== undefined)).toHaveLength(0); // one-shots kept playing
    const ts = st.recent.map((r) => r.t);
    expect(new Set(ts).size).toBe(ts.length); // no cue scheduled twice across the rebuild
    expect(st.cuesDropped).toBe(0);
  });

  it('remembers unavailable media (404) instead of refetching every cue', async () => {
    const map = customMap([
      {
        id: 'missing',
        variants: [[{ mediaId: 123456, kind: 'pcm', gainDb: 0, pitchCents: 0, delayMs: 0, loop: false }]],
      },
    ]);
    const h = harness({ map, cues: [ui(10.05, 'missing'), ui(10.5, 'missing'), ui(11, 'missing')] });
    h.pump({ time: 10 });
    await flush();
    await h.run(1100);
    const url = 'r6snd://media/123456.wav';
    expect(h.fetches.filter((f) => f === url)).toHaveLength(1);
    const st = h.eng.stats();
    expect(st.cuesUnavailable).toBe(2);
    expect(st.voicesActive).toBe(0);
    // one warning for the file (plus, once, the unit 124 fallback line)
    expect(warn.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('[audio]'))).toHaveLength(1);
    expect(
      warn.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('[fallback] sound: sound media')),
    ).toHaveLength(1);
  });
});

describe('AudioEngine spatial', () => {
  const listener = { position: [0, 0, 1.6] as Vec3, forward: [0, 1, 0] as Vec3, up: [0, 0, 1] as Vec3 };

  it('puts the listener on the camera pose and attenuates by distance (HRTF panner)', async () => {
    const h = harness({ cues: [{ t: 10.05, kind: 'shot', recipe: 'mock.shot.generic', pos: [10, 0, 1.6] }] });
    await h.warm();
    h.eng.updateSpatial({ ...h.frame, listener });
    const l = h.ctx.listener;
    expect([l.positionX.value, l.positionY.value, l.positionZ.value]).toEqual([0, 0, 1.6]);
    expect([l.forwardX.value, l.forwardY.value, l.forwardZ.value]).toEqual([0, 1, 0]);
    expect([l.upX.value, l.upY.value, l.upZ.value]).toEqual([0, 0, 1]);
    h.pump({ time: 10 });
    const panner = h.ctx.created.find((n) => n.kind === 'panner') as FakePanner;
    expect(panner.panningModel).toBe('HRTF');
    expect(panner.rolloffFactor).toBe(0);
    expect([panner.positionX.value, panner.positionY.value, panner.positionZ.value]).toEqual([10, 0, 1.6]);
    const att = [...[...h.ctx.created].filter((n) => n.kind === 'gain')].find((g) =>
      g.outputs.has(panner),
    ) as FakeGain;
    const model = distanceModelFor(createMockSoundMap().recipes['mock.shot.generic']);
    expect(att.gain.value).toBeCloseTo(dbToGain(distanceDb(model, 10)), 4);
    expect(h.eng.stats().hrtfVoices).toBe(1);
    // turning around keeps the listener on the camera
    h.eng.updateSpatial({ ...h.frame, listener: { ...listener, forward: [0, -1, 0] } });
    expect(l.forwardY.value).toBe(-1);
  });

  it('uses equal-power panning when HRTF is off', async () => {
    const h = harness({ cues: [{ t: 10.05, kind: 'shot', recipe: 'mock.shot.generic', pos: [3, 3, 1.6] }] });
    await h.warm();
    h.frame.audio.hrtf = false;
    h.eng.updateSpatial({ ...h.frame, listener });
    h.pump({ time: 10 });
    const panner = h.ctx.created.find((n) => n.kind === 'panner') as FakePanner;
    expect(panner.panningModel).toBe('equalpower');
  });

  it('follows moving players and occludes through floors and walls', async () => {
    const round = createMockRound(1);
    const snapA = getSceneAt(round, 60);
    const snapB = getSceneAt(round, 61);
    let rays = 0;
    const raycast: AudioFrame['raycast'] = (_o, _d, max) => {
      rays++;
      return max > 2 ? { distance: 1 } : null; // one wall right in front of the listener
    };
    const cues: SoundCue[] = [
      { t: 60.05, kind: 'shot', recipe: 'mock.shot.generic', followPlayer: 6, playerIndex: 6 },
      { t: 60.05, kind: 'explosion', recipe: 'mock.explosion.frag', pos: [snapA.players[0].pos[0], 0, 8] },
    ];
    const h = harness({ cues, raycast });
    await h.warm();
    const p0 = snapA.players[0];
    const eye: Vec3 = [p0.pos[0], p0.pos[1], p0.pos[2] + 1.6];
    const pose = {
      position: eye,
      forward: quatRotate(p0.viewQ, [0, 1, 0]),
      up: quatRotate(p0.viewQ, [0, 0, 1]),
    };
    h.eng.updateSpatial({ ...h.frame, snapshot: snapA, listener: pose });
    h.pump({ time: 60, snapshot: snapA });
    expect(rays).toBeGreaterThan(0);
    const panners = h.ctx.created.filter((n) => n.kind === 'panner') as FakePanner[];
    expect(panners).toHaveLength(2);
    const p6 = snapA.players[6].pos;
    expect(panners[0].positionX.value).toBeCloseTo(p6[0]);
    expect(panners[0].positionZ.value).toBeCloseTo(p6[2] + 1.4);
    // the explosion is ≥ 1 floor above the listener → floor occlusion lowpass
    const lpfs = h.ctx.created.filter((n) => n.kind === 'biquad') as unknown as {
      frequency: { value: number };
    }[];
    expect(Math.min(...lpfs.map((f) => f.frequency.value))).toBeLessThanOrEqual(1500);
    expect(h.eng.stats().occludedVoices).toBeGreaterThan(0);
    // next frame: the shooter moved → the panner follows
    h.eng.updateSpatial({ ...h.frame, snapshot: snapB, listener: pose });
    const q6 = snapB.players[6].pos;
    expect(panners[0].positionX.value).toBeCloseTo(q6[0]);
    expect(panners[0].positionY.value).toBeCloseTo(q6[1]);
  });

  it('finds a device that shows up in a later tick of the same pooled snapshot (unit 104)', async () => {
    const round = createMockRound(1);
    const cam = round.devices.find((d) => d.kind === 'camera');
    const frag = round.devices.find((d) => d.kind === 'projectile');
    if (!cam || !frag) throw new Error('mock devices');
    const fragAt = getSceneAt(round, 140.5).devices.find((d) => d.entityId === frag.entityId)?.pos;
    if (!fragAt) throw new Error('mock frag position');
    const cues: SoundCue[] = [
      { t: 138.95, kind: 'shot', recipe: 'mock.shot.generic', followEntity: cam.entityId },
      { t: 140.55, kind: 'shot', recipe: 'mock.shot.generic', followEntity: frag.entityId },
    ];
    const h = harness({ cues });
    await h.warm();
    const pose = {
      position: [fragAt[0] + 2, fragAt[1], fragAt[2]] as Vec3,
      forward: [0, 1, 0] as Vec3,
      up: [0, 0, 1] as Vec3,
    };
    const pool = new ScenePool();
    const s1 = pool.sample(round, 138.9);
    expect(s1.devices.some((d) => d.entityId === frag.entityId)).toBe(false);
    h.eng.updateSpatial({ ...h.frame, snapshot: s1, listener: pose });
    h.seek(138.9);
    h.pump({ time: 138.9, snapshot: s1 });
    expect(h.ctx.created.filter((n) => n.kind === 'panner')).toHaveLength(1);
    // the next tick rewrites the same object; the frag is in it now
    const s2 = pool.sample(round, 140.5);
    expect(s2).toBe(s1);
    h.advance(1000); // a jump, not a scrub drag
    h.seek(140.5);
    h.pump({ time: 140.5, snapshot: s2 });
    const panners = h.ctx.created.filter((n) => n.kind === 'panner') as FakePanner[];
    expect(panners).toHaveLength(2);
    expect(panners[1].positionX.value).toBeCloseTo(fragAt[0]);
    expect(panners[1].positionY.value).toBeCloseTo(fragAt[1]);
  });

  it('flattens sources to the camera height in the overhead view (no occlusion)', async () => {
    const h = harness({ cues: [{ t: 10.05, kind: 'shot', recipe: 'mock.shot.generic', pos: [4, 3, 1.4] }] });
    await h.warm();
    const top = { position: [0, 0, 40] as Vec3, forward: [0, 0, -1] as Vec3, up: [0, 1, 0] as Vec3 };
    h.eng.updateSpatial({ ...h.frame, cameraMode: 'overhead', listener: top });
    h.pump({ time: 10, cameraMode: 'overhead' });
    const panner = h.ctx.created.find((n) => n.kind === 'panner') as FakePanner;
    expect(panner.positionZ.value).toBe(40);
    const att = h.ctx.created.filter((n) => n.kind === 'gain').find((g) => g.outputs.has(panner)) as FakeGain;
    const model = distanceModelFor(createMockSoundMap().recipes['mock.shot.generic']);
    expect(att.gain.value).toBeCloseTo(dbToGain(distanceDb(model, 5)), 4); // horizontal distance
  });
});

describe('AudioEngine with the mock round', () => {
  it('plays buildSoundCues output in sync from a seek at 64 s', async () => {
    const round = createMockRound(1);
    const h = harness();
    h.seek(64);
    h.frame.time = 64;
    const step = () => {
      const snap = getSceneAt(round, h.frame.time);
      h.frame.snapshot = snap;
      const p = snap.players[0];
      h.eng.updateSpatial({
        ...h.frame,
        listener: {
          position: [p.pos[0], p.pos[1], p.pos[2] + 1.6],
          forward: quatRotate(p.viewQ, [0, 1, 0]),
          up: quatRotate(p.viewQ, [0, 0, 1]),
        },
      });
    };
    h.pump();
    await h.run(7000, 16, step);
    const st = h.eng.stats();
    expect(st.cuesTotal).toBeGreaterThan(0);
    expect(st.cuesScheduled).toBeGreaterThan(0);
    expect(st.voicesStarted).toBeGreaterThan(0);
    expect(st.buffersLoaded).toBeGreaterThan(0);
    expect(st.cuesDropped).toBe(0);
    expect(st.lastCueT).toBeGreaterThanOrEqual(64);
    expect(st.lastCueT).toBeLessThanOrEqual(h.frame.time + LOOKAHEAD_S);
    for (const r of st.recent) {
      expect(r.t).toBeGreaterThanOrEqual(64);
      expect(r.t - r.at).toBeLessThanOrEqual(LOOKAHEAD_S + 1e-6);
      expect(r.leadMs).toBeGreaterThan(-STALE_S * 1000);
    }
    expect(st.voicesPeak).toBeLessThanOrEqual(64);
  });
});

describe('AudioEngine · destruction (unit 40)', () => {
  // occlusion rays go through AudioFrame.raycast (= ctx.raycast); unit 35 makes that raycast hole-aware, so
  // after a destruction cue every voice re-raycasts on the next frame instead of after OCC_REFRESH_MS
  async function occludedAfterHole(withDestruction: boolean) {
    const round = createMockRound(1);
    const snap = getSceneAt(round, 60);
    let open = false;
    const raycast: AudioFrame['raycast'] = (_o, _d, max) => (!open && max > 2 ? { distance: 1 } : null);
    const p0 = snap.players[0];
    const src: Vec3 = [p0.pos[0] + 10, p0.pos[1], p0.pos[2] + 1.6];
    const cues: SoundCue[] = [{ t: 60.05, kind: 'explosion', recipe: 'mock.explosion.frag', pos: src }];
    if (withDestruction) cues.push({ t: 60.25, kind: 'destruction', recipe: 'mock.bullet.impact', pos: src });
    const h = harness({ cues, raycast });
    await h.warm();
    const pose = {
      position: [p0.pos[0], p0.pos[1], p0.pos[2] + 1.6] as Vec3,
      forward: [1, 0, 0] as Vec3,
      up: [0, 0, 1] as Vec3,
    };
    h.eng.updateSpatial({ ...h.frame, snapshot: snap, listener: pose });
    h.pump({ time: 60, snapshot: snap });
    const before = h.eng.stats().occludedVoices;
    open = true; // the wall between listener and explosion just got a hole
    h.advance(60);
    h.pump();
    h.eng.updateSpatial({ ...h.frame, snapshot: snap, listener: pose });
    const st = h.eng.stats();
    return { before, after: st.occludedVoices, invalidations: st.occlusionInvalidations };
  }

  it('re-raycasts occlusion on the frame after a destruction cue starts', async () => {
    expect(await occludedAfterHole(true)).toEqual({ before: 1, after: 0, invalidations: 1 });
    // without one the stale occlusion holds until the periodic refresh
    expect(await occludedAfterHole(false)).toEqual({ before: 1, after: 1, invalidations: 0 });
  });

  it('caps impacts per target and routes melee / destruction to their own group', async () => {
    const cues: SoundCue[] = Array.from({ length: 6 }, (_, i) => ({
      t: 60.05 + i * 0.001,
      kind: 'impact' as const,
      recipe: 'mock.bullet.impact',
      entityId: 'wall',
    }));
    const h = harness({ cues });
    await h.warm();
    h.pump({ time: 60 });
    expect(h.eng.stats().voicesActive).toBe(2); // perSource impact cap
  });
});

describe('AudioEngine · warm window and resume (unit 95)', () => {
  const KILL = 'r6snd://media/900005.wav';
  const BEEP = 'r6snd://media/900004.wav';

  it('decodes the window at a paused playhead, so play starts on time without waiting for a fetch', async () => {
    const h = harness({ cues: [ui(10.1), ui(11), ui(14, 'mock.round.countdownBeep')] });
    h.pump({ time: 10, playing: false });
    let w = h.eng.warmStatus();
    expect(w).toMatchObject({ t: 10, total: 1, done: 0, complete: false });
    // only the window (3 s): the 14 s beep is not decoded yet
    expect(h.fetches).toEqual([KILL]);
    await flush();
    h.pump();
    w = h.eng.warmStatus();
    expect(w).toMatchObject({ total: 1, done: 1, complete: true });
    h.pump({ playing: true });
    // the buffer was ready: the voice started in this pump, nothing waited
    expect(started(h.ctx)).toHaveLength(1);
    expect(h.eng.stats().warm).toMatchObject({ holds: 0, windows: 1 });
  });

  it('a resume re-arms from where the clock started: a cue due before the first pump still starts', async () => {
    const h = harness({ cues: [ui(10.02), ui(10.04), ui(10.3)] });
    await h.warm();
    h.pump({ time: 10, playing: false });
    // play() at 10.0; the first audio pump runs 60 ms later (busy main thread)
    h.advance(60);
    h.pump({ time: 10.06, playing: true });
    const st = h.eng.stats();
    // 10.04 is 20 ms late: starts now; 10.02 is 40 ms late: still within STALE_S
    expect(st.recent.map((r) => r.t)).toEqual([10.02, 10.04]);
    expect(st.cuesDropped).toBe(0);
    // a resume long after the pause point (a seek without an event) does not replay what lies behind
    const h2 = harness({ cues: [ui(10.02), ui(12.02)] });
    await h2.warm();
    h2.pump({ time: 10, playing: false });
    h2.advance(16);
    h2.pump({ time: 12, playing: true });
    expect(h2.eng.stats().recent.map((r) => r.t)).toEqual([12.02]);
  });

  it('a loop that began between play() and the first pump starts once (no doubled loop)', async () => {
    const cues: SoundCue[] = [
      { t: 10.01, kind: 'loopStart', recipe: 'mock.drone.engine', loopKey: 'drone' },
      { t: 20, kind: 'loopStop', recipe: 'mock.drone.engine', loopKey: 'drone' },
    ];
    const h = harness({ cues });
    await h.warm();
    h.pump({ time: 10, playing: false });
    h.advance(30);
    h.pump({ time: 10.03, playing: true });
    const loops = started(h.ctx).filter((v) => v.loop);
    expect(loops).toHaveLength(1);
    expect(loops[0].stopAt).toBeUndefined();
    expect(h.eng.stats()).toMatchObject({ loopsActive: 1, cuesScheduled: 1 });
  });

  it('a seek drops the old window: the loading screen never sees the old position as decoded', async () => {
    const h = harness({ cues: [ui(10.1), ui(20.1, 'mock.round.countdownBeep')] });
    h.pump({ time: 10, playing: false });
    await flush();
    h.pump();
    expect(h.eng.warmStatus()).toMatchObject({ t: 10, complete: true });
    h.seek(20);
    h.pump();
    // resting: no window yet, and nothing reported complete
    expect(h.eng.warmStatus()?.complete).toBe(false);
    h.advance(WARM_REST_MS);
    h.pump();
    expect(h.eng.warmStatus()).toMatchObject({ t: 20, complete: false });
  });

  it('keyboard seeks while playing withdraw the queued loads of the windows they leave', async () => {
    let release = () => {};
    const stuck = new Promise<void>((r) => {
      release = r;
    });
    // 40 cues 0.25 s apart, each its own media: a 3 s window holds 13 of them
    const recipes = Array.from({ length: 40 }, (_, i) => ({
      id: `k${i}`,
      variants: [
        [
          {
            mediaId: 800_000 + i,
            kind: 'pcm' as MediaKind,
            gainDb: 0,
            pitchCents: 0,
            delayMs: 0,
            loop: false,
          },
        ],
      ],
    }));
    const cues = recipes.map((r, i) => ui(10 + i * 0.25, r.id));
    const h = harness({ cues, map: customMap(recipes), gate: () => stuck });
    h.pump({ time: 0 });
    for (const t of [10, 13.5, 17]) {
      // a tap every ~200 ms (keyboard scrub heuristic), each resting long enough to warm
      h.seek(t);
      h.pump();
      h.advance(WARM_REST_MS + 10);
      h.pump();
      h.advance(60);
    }
    expect(h.eng.stats().scrubbing).toBe(true);
    expect(h.eng.warmStatus()?.t).toBeCloseTo(17.13, 1);
    // the loader is stuck on the first window: only the current window waits behind it, no backlog
    expect(h.eng.cache.stats().queued).toBeLessThanOrEqual(13);
    release();
    await flush();
  });

  it('waits for the playhead to rest before choosing a window (no work per drag step)', async () => {
    const h = harness({ cues: [ui(10.1), ui(20.1, 'mock.round.countdownBeep')] });
    h.pump({ time: 0, playing: false });
    h.seek(10);
    h.pump();
    h.advance(50);
    h.seek(20);
    h.pump();
    expect(h.fetches).toEqual([]);
    h.advance(WARM_REST_MS);
    h.pump();
    expect(h.fetches).toEqual([BEEP]);
    expect(h.eng.warmStatus()?.t).toBe(20);
  });

  it('after a seek while playing, cues resume once the head is decoded: on time, nothing dropped', async () => {
    const h = harness({ cues: [ui(20.05), ui(20.15), ui(20.6)] });
    h.pump({ time: 10 });
    h.seek(20);
    h.pump();
    // the head (20.05 / 20.15) is still decoding: nothing scheduled yet
    expect(h.eng.stats().cuesScheduled).toBe(0);
    await flush();
    await h.run(800);
    const st = h.eng.stats();
    expect(st.cuesScheduled).toBe(3);
    expect(st.cuesLate).toBe(0);
    expect(st.cuesDropped).toBe(0);
    for (const r of st.recent) expect(r.leadMs).toBeGreaterThan(0);
    expect(st.warm).toMatchObject({ holds: 1, heldCues: 0, holdTimeouts: 0 });
  });

  it('holds at most RESYNC_CAP_MS; cues passed meanwhile are skipped, never started late', async () => {
    let release = () => {};
    const stuck = new Promise<void>((r) => {
      release = r;
    });
    const cues = Array.from({ length: 10 }, (_, i) => ui(20.05 + i * 0.05));
    const h = harness({ cues, gate: (u) => (u === KILL ? stuck : Promise.resolve()) });
    h.pump({ time: 10 });
    h.seek(20);
    await h.run(RESYNC_CAP_MS - 20);
    expect(h.eng.stats().cuesScheduled).toBe(0);
    await h.run(60);
    let st = h.eng.stats();
    expect(st.warm?.holdTimeouts).toBe(1);
    expect(st.warm?.heldCues).toBeGreaterThan(0);
    // released: the scheduler runs again from the playhead (the voices wait for the buffer as before)
    release();
    await h.run(300);
    st = h.eng.stats();
    for (const r of st.recent) expect(r.t).toBeGreaterThanOrEqual(20.05 + 0.05 * 4 - 1e-6);
    expect(st.cuesDropped).toBe(0);
  });

  it('timeline drag (store flag): quiet while dragging, the rest position decodes, clean resume at the final time', async () => {
    const cues = [
      ...Array.from({ length: 30 }, (_, i) => ui(10 + i * 0.1)),
      ...Array.from({ length: 10 }, (_, i) => ui(30.05 + i * 0.1, 'mock.round.countdownBeep')),
    ];
    const h = harness({ cues });
    await h.warmKill();
    h.pump({ time: 10 });
    expect(h.eng.stats().voicesActive).toBeGreaterThan(0);
    const n0 = h.eng.stats().cuesScheduled;
    // drag start: the store pauses, then flags scrubbing
    h.pump({ playing: false });
    h.eng.setScrubbing(true);
    let st = h.eng.stats();
    expect(st).toMatchObject({ scrubbing: true, scrubDrag: true, masterGain: 0, voicesActive: 0 });
    for (const t of [12, 18, 25, 30]) {
      h.seek(t);
      h.pump();
      h.advance(40);
    }
    // the drag rests at 30 for a while (the keyboard heuristic must not end the drag, the context stays up)
    await h.run(2400);
    st = h.eng.stats();
    expect(st.scrubbing).toBe(true);
    expect(h.ctx.state).toBe('running');
    expect(st.suspends).toBe(0);
    expect(st.cuesScheduled).toBe(n0);
    expect(h.fetches).toContain(BEEP);
    expect(h.eng.warmStatus()).toMatchObject({ t: 30, complete: true });
    // release: the store clears the flag, then resumes playback
    h.eng.setScrubbing(false);
    h.pump({ playing: true });
    await h.run(500);
    st = h.eng.stats();
    expect(st.scrubbing).toBe(false);
    expect(st.masterGain).toBeCloseTo(0.8);
    const fresh = st.recent.slice(n0);
    expect(fresh.length).toBeGreaterThan(0);
    for (const r of fresh) {
      expect(r.t).toBeGreaterThanOrEqual(30);
      expect(r.leadMs).toBeGreaterThan(0);
    }
    expect(st.cuesDropped + st.cuesLate).toBe(0);
    expect(st.warm?.holds).toBe(0); // decoded during the drag: nothing waited
  });

  it('the loading hold keeps the context running; its end is a resume', async () => {
    const h = harness({ cues: [ui(10.05)] });
    h.pump({ time: 10, playing: false, hold: true });
    await h.run(2600);
    expect(h.ctx.state).toBe('running');
    expect(h.eng.stats().suspends).toBe(0);
    h.pump({ hold: false, playing: true });
    await h.run(200);
    const st = h.eng.stats();
    expect(st.cuesScheduled).toBe(1);
    expect(st.recent[0].leadMs).toBeGreaterThan(0);
    // not held: paused idles into a suspended context as before
    h.pump({ playing: false });
    await h.run(2600);
    expect(h.ctx.state).toBe('suspended');
  });
});

describe('AudioEngine · deferred round build (unit 111)', () => {
  function deferred() {
    const builds: (() => void)[] = [];
    let n = 0;
    const map = createMockSoundMap();
    const recipe = Object.keys(map.recipes)[0];
    const eng = new AudioEngine({
      createContext: () => new FakeAudioContext(() => 0) as unknown as AudioContext,
      now: () => 0,
      fetchBytes: async () => new ArrayBuffer(0),
      buildCues: () => {
        n++;
        return [{ t: 1, kind: 'shot', recipe } as SoundCue];
      },
      roundSchedule: (b) => builds.push(b),
    });
    eng.setSoundMap(map);
    return { eng, map, builds, built: () => n };
  }

  afterEach(() => {
    audioRoundFlags.defer = true;
  });

  it('builds the new round’s cues when the scheduler runs, the warm signal waiting meanwhile', () => {
    const h = deferred();
    expect(h.built()).toBe(0); // no round yet
    h.eng.setRound(createMockRound(1));
    expect(h.builds).toHaveLength(1);
    expect(h.built()).toBe(0);
    expect(h.eng.stats().cuesTotal).toBe(0);
    expect(h.eng.warmStatus()).toMatchObject({ complete: false, total: 0 });
    h.builds[0]();
    expect(h.built()).toBe(1);
    expect(h.eng.stats().cuesTotal).toBe(1);
  });

  it('playing before the scheduler ran builds at the first pump', () => {
    const h = deferred();
    h.eng.setRound(createMockRound(1));
    const frame: AudioFrame = {
      time: 0,
      playing: false,
      speed: 1,
      audio: { ...defaultSettings().audio },
      snapshot: null,
      cameraMode: 'fpv',
      followed: 0,
    };
    h.eng.pump(frame);
    expect(h.built()).toBe(0);
    h.eng.pump({ ...frame, playing: true });
    expect(h.built()).toBe(1);
    h.builds[0]();
    expect(h.built()).toBe(1);
  });

  it('a build that happened meanwhile (sound map) makes the scheduled one a no-op; off: built at once', () => {
    const h = deferred();
    h.eng.setRound(createMockRound(1));
    h.eng.setSoundMap(h.map);
    expect(h.built()).toBe(1);
    h.builds[0]();
    expect(h.built()).toBe(1);
    audioRoundFlags.defer = false;
    h.eng.setRound(createMockRound(2));
    expect(h.built()).toBe(2);
    expect(h.builds).toHaveLength(1);
  });
});

describe('AudioEngine · randomizer per play (unit 148)', () => {
  const rand = customMap([
    {
      id: 'test.rand',
      variants: [
        [
          {
            mediaId: 900005,
            kind: 'pcm',
            gainDb: 0,
            pitchCents: 0,
            delayMs: 0,
            loop: false,
            gainRandDb: [-6, 0],
            pitchRandCents: [-100, 100],
          },
        ],
      ],
    },
  ]);
  const cues = Array.from({ length: 8 }, (_, k) => ui(1 + k * 0.05, 'test.rand'));
  async function play() {
    const h = harness({ cues, map: rand });
    await h.warm();
    // a source's layer gain, read while it is connected (an ended source is disconnected)
    const gains = new Map<FakeBufferSource, number>();
    const look = () => {
      for (const x of started(h.ctx)) {
        const g = [...x.outputs][0] as FakeGain | undefined;
        if (g && !gains.has(x)) gains.set(x, g.gain.value);
      }
    };
    h.pump({ time: 0.9 });
    look();
    await h.run(800, 20, look);
    return started(h.ctx).map((x) => ({ cents: x.detune.value, gain: gains.get(x) }));
  }
  afterEach(() => setLoopRtpcFlags({ reset: true }));

  it('offsets each play by the recipe ranges, the same on every run (seek-stable)', async () => {
    const a = await play();
    expect(a).toHaveLength(8);
    for (const x of a) {
      expect(x.cents).toBeGreaterThanOrEqual(-100);
      expect(x.cents).toBeLessThanOrEqual(100);
      expect(x.gain).toBeGreaterThanOrEqual(0.5);
      expect(x.gain).toBeLessThanOrEqual(1);
    }
    expect(new Set(a.map((x) => Math.round(x.cents))).size).toBeGreaterThan(4);
    expect(await play()).toEqual(a);
  });

  it('soundVariation off: every play at the static gain and pitch', async () => {
    setLoopRtpcFlags({ soundVariation: false });
    for (const x of await play()) {
      expect(x.cents).toBe(0);
      expect(x.gain).toBe(1);
    }
  });
});

describe('AudioEngine · loops shaped by game parameters (unit 131)', () => {
  /** A drone parked until 12 s, driving at 3 m/s until 20 s, parked again until 30 s. */
  function droneRound(): RoundData {
    const round = createMockRound(1);
    const t: number[] = [];
    const pos: number[] = [];
    for (let s = 0; s <= 30; s += 1 / 30) {
      t.push(s);
      pos.push(3 * Math.min(8, Math.max(0, s - 12)), 0, 0);
    }
    round.devices = [
      { entityId: 'dX', kind: 'drone', t: new Float32Array(t), pos: new Float32Array(pos), spawn: 0 },
    ];
    return round;
  }
  const vel = (points: [number, number][], param: SoundRtpc['param'] = 'volume'): SoundRtpc => ({
    gp: 1,
    input: 'drone.velocity',
    param,
    points,
  });
  const layer = (mediaId: number, rtpc: SoundRtpc[]): SoundLayer => ({
    mediaId,
    kind: 'pcm',
    gainDb: 0,
    pitchCents: 0,
    delayMs: 0,
    loop: true,
    rtpc,
  });
  // drive 900009 (1 s), idle 900012 (2 s), first-person cockpit 900013 (0.9 s)
  const motor = customMap([
    {
      id: 'test.motor',
      bus: 'gadgets',
      variants: [
        [
          layer(900009, [
            vel([
              [0, 0],
              [30, 1],
            ]),
            vel(
              [
                [0, 0],
                [50, 500],
              ],
              'pitch',
            ),
          ]),
          layer(900012, [
            vel(
              [
                [0, 1],
                [30, 0],
              ],
              'blend',
            ),
          ]),
          layer(900013, [
            {
              gp: 686111808,
              param: 'volume',
              points: [
                [0, 0],
                [0.5, 1],
              ],
            },
          ]),
        ],
      ],
    },
  ]);
  const cues: SoundCue[] = [
    { t: 10, kind: 'loopStart', recipe: 'test.motor', loopKey: 'm', followEntity: 'dX' },
    { t: 25, kind: 'loopStop', recipe: 'test.motor', loopKey: 'm', followEntity: 'dX' },
  ];
  const byLength = (ctx: FakeAudioContext, sec: number) =>
    started(ctx).filter((s) => Math.abs((s.buffer?.duration ?? 0) - sec) < 0.01);
  const gainOf = (s: FakeBufferSource) => ([...s.outputs][0] as FakeGain).gain.value;

  afterEach(() => setLoopRtpcFlags({ reset: true }));

  it('starts the motor once, without the muted layer, and follows the drone: idle → drive → idle', async () => {
    const h = harness({ cues, map: motor });
    h.eng.setRound(droneRound());
    await h.warm();
    h.pump({ time: 9.9 });
    expect(byLength(h.ctx, 0.9)).toHaveLength(0); // first-person cockpit: muted in third person, never started
    const [drive] = byLength(h.ctx, 1);
    const [idle] = byLength(h.ctx, 2);
    expect(drive && idle).toBeTruthy();
    expect(gainOf(drive)).toBeCloseTo(0, 3); // parked: the drive layer is silent
    expect(gainOf(idle)).toBeCloseTo(1, 3);
    // the loop fades in
    const env = [...([...drive.outputs][0] as FakeGain).outputs][0] as FakeGain;
    expect(env.gain.events.map((e) => e.type)).toEqual(['set', 'linear']);
    await h.run(6000, 40); // t ≈ 15.9: driving at 3 m/s → velocity 30
    expect(gainOf(drive)).toBeCloseTo(1, 2);
    expect(gainOf(idle)).toBeCloseTo(0, 2);
    expect(drive.detune.value).toBeCloseTo(300, 0);
    await h.run(6000, 40); // t ≈ 21.9: parked again
    expect(gainOf(drive)).toBeCloseTo(0, 2);
    expect(gainOf(idle)).toBeCloseTo(1, 2);
    // one voice all along: no restarts while it moved
    expect(started(h.ctx)).toHaveLength(2);
    await h.run(3500, 40); // past the loopStop at 25
    expect(drive.stopAt).toBeDefined();
  });

  it('soundRtpc off: every layer at its static gain, as before', async () => {
    setLoopRtpcFlags({ soundRtpc: false });
    const h = harness({ cues, map: motor });
    h.eng.setRound(droneRound());
    await h.warm();
    h.pump({ time: 9.9 });
    const s = started(h.ctx);
    expect(s).toHaveLength(3);
    for (const x of s) expect(gainOf(x)).toBeCloseTo(1, 6);
    await h.run(6000, 40);
    for (const x of s) expect(gainOf(x)).toBeCloseTo(1, 6);
  });

  it('unit 148: the device view on the drone restarts its motor with the cockpit layer, and back', async () => {
    const fp = (lo: number, hi: number): SoundRtpc => ({
      gp: 686111808,
      input: 'view.firstPerson',
      param: 'volume',
      points: [
        [0, lo],
        [0.5, lo],
        [0.51, hi],
        [1, hi],
      ],
    });
    const map = customMap([
      {
        id: 'test.motor',
        bus: 'gadgets',
        variants: [[layer(900012, [fp(1, 0)]), layer(900013, [fp(0, 1)])]],
      },
    ]);
    const h = harness({ cues, map });
    h.eng.setRound(droneRound());
    await h.warm();
    h.pump({ time: 10.1 });
    expect(byLength(h.ctx, 2)).toHaveLength(1); // third person: the outside layer
    expect(byLength(h.ctx, 0.9)).toHaveLength(0);
    // another device in view: nothing restarts
    await h.run(200, 40, () => Object.assign(h.frame, { cameraMode: 'device', viewDevice: 'other' }));
    expect(started(h.ctx)).toHaveLength(1);
    // the camera looks through this drone: the cockpit layer starts, the outside one stops
    await h.run(800, 40, () => Object.assign(h.frame, { viewDevice: 'dX' }));
    const [cockpit] = byLength(h.ctx, 0.9);
    expect(cockpit).toBeTruthy();
    expect(gainOf(cockpit)).toBeCloseTo(1, 6);
    expect(byLength(h.ctx, 2)[0].stopAt).toBeDefined();
    expect(byLength(h.ctx, 2)).toHaveLength(1);
    // back to the player's eyes: the outside layer again
    await h.run(800, 40, () => Object.assign(h.frame, { cameraMode: 'fpv', viewDevice: undefined }));
    expect(cockpit.stopAt).toBeDefined();
    expect(byLength(h.ctx, 2)).toHaveLength(2);
    expect(byLength(h.ctx, 0.9)).toHaveLength(1);
  });

  it('unit 148: a loop without a driven curve starts at its curves for the game defaults', async () => {
    const amb: SoundRtpc = {
      gp: 4061653853,
      param: 'volume',
      default: 50,
      points: [
        [0, 1],
        [100, 0],
      ],
    };
    const map = customMap([{ id: 'test.motor', bus: 'gadgets', variants: [[layer(900012, [amb])]] }]);
    const h = harness({ cues, map });
    h.eng.setRound(droneRound());
    await h.warm();
    h.pump({ time: 10.1 });
    const [s] = byLength(h.ctx, 2);
    expect(gainOf(s)).toBeCloseTo(0.5, 6); // the curve at the default 50
    setLoopRtpcFlags({ soundRtpc: false });
    const off = harness({ cues, map });
    off.eng.setRound(droneRound());
    await off.warm();
    off.pump({ time: 10.1 });
    expect(gainOf(byLength(off.ctx, 2)[0])).toBeCloseTo(1, 6);
  });

  it('rebuilds its cues when the switch changes', () => {
    let calls = 0;
    const opts: (boolean | undefined)[] = [];
    const h = harness({
      buildCues: (_r, _m, o) => {
        calls++;
        opts.push(o?.rtpc);
        return cues;
      },
      map: motor,
    });
    const n = calls;
    expect(opts.at(-1)).toBe(true);
    h.pump({ time: 1 });
    expect(calls).toBe(n);
    setLoopRtpcFlags({ soundRtpc: false });
    h.pump({ time: 1 });
    expect(calls).toBe(n + 1);
    expect(opts.at(-1)).toBe(false);
  });
});
