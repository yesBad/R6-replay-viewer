import type { SoundCue, SoundMap, SoundRecipe } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { CueTimeline, pickVariant } from './cueTimeline';
import { parseMediaMeta } from './mediaMeta';

const recipe = (id: string, n: number, pick: SoundRecipe['pick']): SoundRecipe => ({
  id,
  variants: Array.from({ length: n }, (_, i) => [
    { mediaId: 900001 + i, kind: 'pcm', gainDb: 0, pitchCents: 0, delayMs: 0, loop: false },
  ]),
  pick,
  bus: 'foley',
  priority: 30,
  spatial: true,
});

const map = (recipes: SoundRecipe[]): SoundMap => ({
  version: 1,
  builtAt: '',
  recipes: Object.fromEntries(recipes.map((r) => [r.id, r])),
  weapons: {},
  weaponHashToKey: {},
  weaponNameToKey: {},
  categories: {},
});

describe('CueTimeline', () => {
  it('sorts cues, finds lower bounds and re-arms both cursors', () => {
    const m = map([recipe('a', 1, 'first')]);
    const cues: SoundCue[] = [3, 1, 2, 2, 5].map((t) => ({ t, kind: 'ui', recipe: 'a' }));
    const tl = new CueTimeline(cues, m);
    expect(tl.cues.map((c) => c.t)).toEqual([1, 2, 2, 3, 5]);
    expect(tl.lowerBound(2)).toBe(1);
    expect(tl.lowerBound(2.5)).toBe(3);
    expect(tl.lowerBound(99)).toBe(5);
    tl.prefetchCursor = 5;
    tl.rearm(2.1);
    expect(tl.cursor).toBe(3);
    expect(tl.prefetchCursor).toBe(3);
  });

  it('picks variants deterministically: sequence cycles, random avoids immediate repeats', () => {
    const seq = recipe('s', 3, 'sequence');
    const rnd = recipe('r', 4, 'random');
    const m = map([seq, rnd]);
    const cues: SoundCue[] = [];
    for (let i = 0; i < 40; i++) cues.push({ t: i, kind: 'footstep', recipe: i % 2 ? 'r' : 's' });
    const a = new CueTimeline(cues, m);
    const b = new CueTimeline(cues, m);
    expect([...a.variants]).toEqual([...b.variants]);
    const sv = a.cues.map((c, i) => (c.recipe === 's' ? a.variants[i] : -1)).filter((v) => v >= 0);
    expect(sv.slice(0, 6)).toEqual([0, 1, 2, 0, 1, 2]);
    const rv = a.cues.map((c, i) => (c.recipe === 'r' ? a.variants[i] : -1)).filter((v) => v >= 0);
    for (let i = 1; i < rv.length; i++) expect(rv[i]).not.toBe(rv[i - 1]);
    expect(new Set(rv).size).toBeGreaterThan(1);
    expect(pickVariant(recipe('f', 3, 'first'), 7, 3, -1)).toBe(0);
  });

  it('pairs loopStart/loopStop by key and reports loops sounding at a time', () => {
    const m = map([recipe('loop', 1, 'first')]);
    const cues: SoundCue[] = [
      { t: 5, kind: 'loopStart', recipe: 'loop', loopKey: 'drone:1' },
      { t: 8, kind: 'loopStart', recipe: 'loop', loopKey: 'drone:2' },
      { t: 12, kind: 'loopStop', recipe: 'loop', loopKey: 'drone:1' },
      { t: 15, kind: 'loopStart', recipe: 'loop', loopKey: 'amb' },
    ];
    const tl = new CueTimeline(cues, m);
    expect(tl.loops.map((s) => [s.key, s.startT, s.stopT])).toEqual([
      ['drone:1', 5, 12],
      ['drone:2', 8, Number.POSITIVE_INFINITY],
      ['amb', 15, Number.POSITIVE_INFINITY],
    ]);
    expect(tl.activeLoopsAt(10).map((s) => s.key)).toEqual(['drone:1', 'drone:2']);
    expect(tl.activeLoopsAt(13).map((s) => s.key)).toEqual(['drone:2']);
    expect(tl.loopByStart.get(0)?.key).toBe('drone:1');
  });

  it('pairs loops without a loopKey by emitter, even when the stop names another recipe', () => {
    const m = map([recipe('loop', 1, 'first'), recipe('stop', 1, 'first')]);
    const cues: SoundCue[] = [
      { t: 1, kind: 'loopStart', recipe: 'loop', followEntity: '77' },
      { t: 2, kind: 'loopStart', recipe: 'loop', followEntity: '88' },
      { t: 4, kind: 'loopStop', recipe: 'stop', followEntity: '77' },
      { t: 6, kind: 'loopStop', recipe: 'loop', followEntity: '88' },
      { t: 7, kind: 'loopStop', recipe: 'loop', followEntity: '99' }, // unmatched
    ];
    const tl = new CueTimeline(cues, m);
    expect(tl.loops.map((s) => [s.key, s.stopT])).toEqual([
      ['loop#77', 4],
      ['loop#88', 6],
    ]);
    expect(tl.loopKeyAt.get(2)).toBe('loop#77');
    expect(tl.loopKeyAt.get(3)).toBe('loop#88');
    expect(tl.loopKeyAt.has(4)).toBe(false);
  });

  it('drops non-finite cue times before sorting', () => {
    const m = map([recipe('a', 1, 'first')]);
    const cues: SoundCue[] = [2, Number.NaN, 1, 3, Number.POSITIVE_INFINITY, 0.5].map((t) => ({
      t,
      kind: 'ui',
      recipe: 'a',
    }));
    const tl = new CueTimeline(cues, m);
    expect(tl.cues.map((c) => c.t)).toEqual([0.5, 1, 2, 3]);
    expect(tl.lowerBound(1.5)).toBe(2);
  });
});

describe('parseMediaMeta', () => {
  function wav(opts: {
    rate: number;
    channels: number;
    loop?: [number, number];
    smplAfterData?: boolean;
  }): ArrayBuffer {
    const chunks: [string, Uint8Array][] = [];
    const fmt = new DataView(new ArrayBuffer(16));
    fmt.setUint16(0, 1, true);
    fmt.setUint16(2, opts.channels, true);
    fmt.setUint32(4, opts.rate, true);
    fmt.setUint32(8, opts.rate * opts.channels * 2, true);
    fmt.setUint16(12, opts.channels * 2, true);
    fmt.setUint16(14, 16, true);
    chunks.push(['fmt ', new Uint8Array(fmt.buffer)]);
    const smpl: [string, Uint8Array][] = [];
    if (opts.loop) {
      const s = new DataView(new ArrayBuffer(60));
      s.setUint32(28, 1, true);
      s.setUint32(36 + 8, opts.loop[0], true);
      s.setUint32(36 + 12, opts.loop[1], true);
      smpl.push(['smpl', new Uint8Array(s.buffer)]);
    }
    if (!opts.smplAfterData) chunks.push(...smpl);
    chunks.push(['data', new Uint8Array(10)]);
    if (opts.smplAfterData) chunks.push(...smpl);
    const size = 12 + chunks.reduce((n, [, b]) => n + 8 + b.length, 0);
    const out = new Uint8Array(size);
    const dv = new DataView(out.buffer);
    const put = (o: number, s: string) => {
      for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
    };
    put(0, 'RIFF');
    dv.setUint32(4, size - 8, true);
    put(8, 'WAVE');
    let o = 12;
    for (const [id, b] of chunks) {
      put(o, id);
      dv.setUint32(o + 4, b.length, true);
      out.set(b, o + 8);
      o += 8 + b.length;
    }
    return out.buffer;
  }

  it('reads WAV fmt and smpl loop points (end inclusive → exclusive)', () => {
    expect(parseMediaMeta(wav({ rate: 44100, channels: 2 }))).toEqual({
      container: 'wav',
      rate: 44100,
      channels: 2,
    });
    expect(parseMediaMeta(wav({ rate: 48000, channels: 1, loop: [1000, 47999] }))).toMatchObject({
      loopStart: 1000,
      loopEnd: 48000,
    });
    expect(
      parseMediaMeta(wav({ rate: 48000, channels: 1, loop: [10, 99], smplAfterData: true })),
    ).toMatchObject({ rate: 48000, loopStart: 10, loopEnd: 100 });
  });

  it('reads Ogg Vorbis id header and LOOPSTART/LOOPLENGTH comments', () => {
    const bytes = new Uint8Array(200);
    bytes.set([0x4f, 0x67, 0x67, 0x53], 0); // OggS
    const id = 40;
    bytes.set([1, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73], id);
    const dv = new DataView(bytes.buffer);
    dv.setUint8(id + 11, 6);
    dv.setUint32(id + 12, 48000, true);
    const text = 'LOOPSTART=4800\u0000LOOPLENGTH=96000';
    for (let i = 0; i < text.length; i++) bytes[100 + i] = text.charCodeAt(i);
    expect(parseMediaMeta(bytes.buffer)).toEqual({
      container: 'ogg',
      channels: 6,
      rate: 48000,
      loopStart: 4800,
      loopEnd: 100800,
    });
    expect(parseMediaMeta(new ArrayBuffer(4)).container).toBe('unknown');
  });
});
