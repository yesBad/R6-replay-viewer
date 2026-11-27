import type { FloorInfo, SoundRecipe } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { cueAllowed, speedPolicy } from './policy';
import {
  BUS_DISTANCE,
  dbToGain,
  distanceDb,
  distanceModelFor,
  floorDifference,
  occlusionFor,
  toAudio,
} from './spatial';

const recipe = (o: Partial<SoundRecipe> = {}): SoundRecipe => ({
  id: 'r',
  variants: [[]],
  pick: 'first',
  bus: 'weapons',
  priority: 50,
  spatial: true,
  ...o,
});

describe('distance attenuation', () => {
  it('uses bus defaults: full level inside refDistance, inverse law, silent at maxDistance', () => {
    const m = distanceModelFor(recipe({ bus: 'foley' }));
    expect(m.maxDistance).toBe(BUS_DISTANCE.foley.maxDistance);
    expect(distanceDb(m, 0.5)).toBe(0);
    const d10 = distanceDb(m, 10);
    expect(d10).toBeCloseTo(-20 * 1.2 * Math.log10(10 / 1.5), 5);
    expect(distanceDb(m, 20)).toBeLessThan(d10);
    expect(distanceDb(m, m.maxDistance)).toBe(Number.NEGATIVE_INFINITY);
    expect(distanceDb(m, m.maxDistance * 0.99)).toBeLessThan(-40); // faded, no hard cut
  });

  it('interpolates a recipe curve and honours its maxDistance', () => {
    const m = distanceModelFor(
      recipe({
        attenuation: {
          maxDistance: 50,
          curve: [
            [20, -20],
            [0, 0],
            [10, -6],
          ],
        },
      }),
    );
    expect(m.curve?.map((p) => p[0])).toEqual([0, 10, 20]);
    expect(distanceDb(m, 5)).toBeCloseTo(-3);
    expect(distanceDb(m, 15)).toBeCloseTo(-13);
    expect(distanceDb(m, 30)).toBeCloseTo(-20); // holds the last point …
    expect(distanceDb(m, 45)).toBeLessThan(-20); // … then fades over the last 20 %
    expect(distanceDb(m, 50)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('dB → gain', () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
    expect(dbToGain(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe('occlusion', () => {
  it('maps floor differences and ray hits to gain + lowpass', () => {
    expect(occlusionFor(0, 0)).toEqual({ db: 0, cutoffHz: 20000 });
    expect(occlusionFor(1, 0)).toEqual({ db: -8, cutoffHz: 1500 });
    expect(occlusionFor(0, 2)).toEqual({ db: -8, cutoffHz: 2500 });
    expect(occlusionFor(0, 3).db).toBe(-12);
    expect(occlusionFor(5, 9).db).toBeGreaterThanOrEqual(-24);
    expect(occlusionFor(1, 2).db).toBe(-12); // rays count half through a floor
  });

  it('counts floors from keys, map floor bands or 3 m height bands', () => {
    const floors: FloorInfo[] = [
      { key: '1F', label: '1F', zMin: -1, zMax: 3 },
      { key: '2F', label: '2F', zMin: 3, zMax: 7 },
      { key: 'R', label: 'R', zMin: 7, zMax: 12 },
    ];
    expect(floorDifference(undefined, 0, 0, '1F', '2F')).toBe(1);
    expect(floorDifference(floors, 0.1, 7.5)).toBe(2); // 1F → R on a map without 3F
    expect(floorDifference(undefined, 0, 0, '1F', 'R')).toBe(3); // keys only: 1F, 2F, 3F, R
    expect(floorDifference(floors, 0.1, 4)).toBe(1);
    expect(floorDifference(undefined, 0, 1.5)).toBe(0);
    expect(floorDifference(undefined, 0, 3.4)).toBe(1);
    expect(floorDifference(undefined, 0, -6.5)).toBe(2);
  });

  it('audio space is the replay frame (no mirroring by default)', () => {
    expect(toAudio([1, 2, 3])).toEqual([1, 2, 3]);
  });
});

describe('speed policy', () => {
  it('plays everything at 0.5–1.5× with a clamped playbackRate', () => {
    expect(speedPolicy(1)).toMatchObject({ silent: false, rate: 1, minPriority: 0 });
    expect(speedPolicy(0.5).rate).toBe(0.8);
    expect(speedPolicy(1.5).rate).toBe(1.25);
    expect(cueAllowed(speedPolicy(1.5), 'footstep', 28)).toBe(true);
  });

  it('skips low-priority cues above 1.5× and keeps key cues only above 2×', () => {
    const p2 = speedPolicy(2);
    expect(cueAllowed(p2, 'footstep', 28)).toBe(false);
    expect(cueAllowed(p2, 'shot', 70)).toBe(true);
    const p3 = speedPolicy(3);
    expect(cueAllowed(p3, 'shot', 70)).toBe(false);
    expect(cueAllowed(p3, 'kill', 10)).toBe(true);
    expect(cueAllowed(p3, 'explosion', 10)).toBe(true);
  });

  it('is silent when too slow, too fast or reversed, but never blocks loopStop', () => {
    for (const s of [0, 0.1, -1, 8, Number.NaN]) expect(speedPolicy(s).silent).toBe(true);
    expect(cueAllowed(speedPolicy(8), 'loopStop', 0)).toBe(true);
    expect(cueAllowed(speedPolicy(8), 'kill', 99)).toBe(false);
  });
});
