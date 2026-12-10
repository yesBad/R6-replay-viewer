import { createMockSoundMap, type MediaKind, type SoundCue, type SoundMap } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { CueTimeline } from './cueTimeline';
import { mediaUrl } from './media';
import { decodedBudgetBytes } from './policy';
import { selectWarm, type WarmOptions } from './warmWindow';

function map(): SoundMap {
  const m = createMockSoundMap();
  const layer = (mediaId: number, kind: MediaKind = 'pcm') => ({
    mediaId,
    kind,
    gainDb: 0,
    pitchCents: 0,
    delayMs: 0,
    loop: false,
  });
  const recipe = (id: string, variants: number[][], extra = {}) => {
    m.recipes[id] = {
      id,
      variants: variants.map((v) => v.map((x) => layer(x))),
      pick: 'sequence',
      bus: 'foley',
      priority: 50,
      spatial: false,
      ...extra,
    };
  };
  recipe('a', [[1], [2]]);
  recipe('b', [[3, 4]]);
  recipe('hum', [[10]]);
  recipe('quiet', [[20]], { bus: 'music' });
  recipe('plug', [[30]], { plug: { mediaId: 30, slices: [] } });
  return m;
}

const opts = (o: Partial<WarmOptions> = {}): WarmOptions => ({
  ahead: 3,
  head: 0.35,
  max: 48,
  allowed: (_c, r) => r.bus !== 'music',
  ...o,
});
const url = (id: number) => mediaUrl(id, 'pcm');

describe('warm window selection (unit 95)', () => {
  const cues: SoundCue[] = [
    { t: 5, kind: 'loopStart', recipe: 'hum', loopKey: 'h' },
    { t: 9.5, kind: 'ui', recipe: 'a' }, // before the window
    { t: 10.1, kind: 'ui', recipe: 'a' },
    { t: 10.2, kind: 'ui', recipe: 'quiet' }, // not allowed (muted bus)
    { t: 10.5, kind: 'ui', recipe: 'a' }, // second play: the other variant
    { t: 11, kind: 'shot', recipe: 'plug' },
    { t: 12, kind: 'ui', recipe: 'b' },
    { t: 12.9, kind: 'loopStop', recipe: 'hum', loopKey: 'h' },
    { t: 14, kind: 'ui', recipe: 'b' }, // after the window
  ];
  const m = map();
  const tl = new CueTimeline(cues, m);

  it('takes loops sounding at t first, then the chosen variant of each cue in the window, nearest first', () => {
    const s = selectWarm(tl, m, 10, opts());
    expect(s.urls).toEqual([
      url(10),
      url(tl.variants[2] === 0 ? 1 : 2),
      url(tl.variants[4] === 0 ? 1 : 2),
      url(30),
      url(3),
      url(4),
    ]);
    expect(new Set(s.urls).size).toBe(s.urls.length);
    // head: the loop + the cue within 0.35 s
    expect(s.head).toEqual(s.urls.slice(0, 2));
    expect(s.plugs).toEqual([30]);
    // the PLUG cue (11 s) is not in the head: a resume does not wait for its slice table
    expect(s.headPlugs).toEqual([]);
    expect(selectWarm(tl, m, 10.9, opts()).headPlugs).toEqual([30]);
    expect(s.cues).toBe(5);
  });

  it('counts a PLUG slice table only when its cue fits under the cap', () => {
    // loop + the 10.1 / 10.5 variants fill 3 slots: the PLUG cue at 11 s does not fit
    const s = selectWarm(tl, m, 10, opts({ max: 3 }));
    expect(s.urls).toHaveLength(3);
    expect(s.plugs).toEqual([]);
    expect(s.cues).toBe(3);
  });

  it('respects the media cap and an empty window', () => {
    expect(selectWarm(tl, m, 10, opts({ max: 2 })).urls).toHaveLength(2);
    const empty = selectWarm(tl, m, 13, opts());
    expect(empty.urls).toEqual([url(3), url(4)]);
    expect(selectWarm(tl, m, 20, opts()).urls).toEqual([]);
  });

  it('skips cues the speed policy / mix would not play', () => {
    const s = selectWarm(tl, m, 10, opts({ allowed: () => false }));
    expect(s.urls).toEqual([]);
    expect(s.cues).toBe(0);
  });
});

describe('decoded buffer budget (unit 95)', () => {
  it('scales with device memory', () => {
    const MB = 1024 * 1024;
    expect(decodedBudgetBytes(undefined)).toBe(192 * MB);
    expect(decodedBudgetBytes(8)).toBe(192 * MB);
    expect(decodedBudgetBytes(4)).toBe(96 * MB);
    expect(decodedBudgetBytes(2)).toBe(48 * MB);
    expect(decodedBudgetBytes(0.5)).toBe(48 * MB);
  });
});
