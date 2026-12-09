import { createMockRound, type FloorInfo, type FloorKey, MOCK_FLOORS } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  autoFloor,
  CUT_HEIGHT,
  clipZForFloor,
  dimZForFloor,
  estimateSurfaces,
  floorAt,
  floorShortLabel,
  isBelowGround,
  resolveFloors,
  selectFloor,
  stepFloor,
} from './floors';

const shuffled: FloorInfo[] = [MOCK_FLOORS[2], MOCK_FLOORS[0], MOCK_FLOORS[3], MOCK_FLOORS[1]];

describe('resolveFloors', () => {
  it('prefers MapScene manifest floors, sorted bottom → top', () => {
    const src = resolveFloors(shuffled, 'villa');
    expect(src.fromManifest).toBe(true);
    expect(src.floors.map((f) => f.key)).toEqual(['B', '1F', '2F', 'R']);
  });

  it('falls back to the game-data table by map key', () => {
    const src = resolveFloors(undefined, 'mock_house');
    expect(src.fromManifest).toBe(false);
    expect(src.floors.map((f) => f.key)).toEqual(['B', '1F', '2F', 'R']);
    expect(src.floors[1].zMax).toBe(2.2);
    // unknown maps get generic floors
    expect(resolveFloors([], undefined).floors.length).toBeGreaterThanOrEqual(3);
  });
});

describe('auto floor (followed player feet z, hysteresis)', () => {
  const sources = [resolveFloors(MOCK_FLOORS), resolveFloors(undefined, 'mock_house')];
  for (const src of sources) {
    it(`walks the stairs without flicker (${src.fromManifest ? 'manifest' : 'game-data'})`, () => {
      let f = autoFloor(src, 0);
      expect(f).toBe('1F');
      const up: string[] = [];
      for (let z = 0; z <= 3.4; z += 0.1) {
        f = autoFloor(src, z, f);
        up.push(f ?? '');
      }
      // switches once, only after leaving the 1F band by the 0.4 m margin
      expect(up.filter((x, i) => i > 0 && x !== up[i - 1])).toHaveLength(1);
      expect(autoFloor(src, 2.5, '1F')).toBe('1F');
      expect(autoFloor(src, 2.7, '1F')).toBe('2F');
      // and back down: 2F holds until below 2.2 − 0.4
      expect(autoFloor(src, 1.9, '2F')).toBe('2F');
      expect(autoFloor(src, 1.7, '2F')).toBe('1F');
      expect(autoFloor(src, -3.4)).toBe('B');
    });
  }

  it('floorAt clamps to the nearest band', () => {
    expect(floorAt(MOCK_FLOORS, -40)).toBe('B');
    expect(floorAt(MOCK_FLOORS, 3.4)).toBe('2F');
    expect(floorAt(MOCK_FLOORS, 400)).toBe('R');
  });
});

describe('manual floor selection', () => {
  it('steps up / down and clamps at the ends', () => {
    expect(stepFloor(shuffled, '1F', 1)).toBe('2F');
    expect(stepFloor(shuffled, '2F', 1)).toBe('R');
    expect(stepFloor(shuffled, 'R', 1)).toBe('R');
    expect(stepFloor(shuffled, '1F', -1)).toBe('B');
    expect(stepFloor(shuffled, 'B', -1)).toBe('B');
    expect(stepFloor(shuffled, undefined, 1)).toBe('B');
    expect(stepFloor(shuffled, undefined, -1)).toBe('R');
    expect(stepFloor([], '1F', 1)).toBeUndefined();
  });

  it('selectFloor uses the manual floor when the map has it, else auto', () => {
    expect(selectFloor(MOCK_FLOORS, 'auto', '1F')).toBe('1F');
    expect(selectFloor(MOCK_FLOORS, '2F', '1F')).toBe('2F');
    expect(selectFloor(MOCK_FLOORS, '3F', '1F')).toBe('1F');
  });

  it('labels the roof', () => {
    expect(floorShortLabel('R')).toBe('Roof');
    expect(floorShortLabel('2F')).toBe('2F');
  });
});

describe('clip / dim heights', () => {
  const round = createMockRound(1);
  const surfaces = estimateSurfaces(MOCK_FLOORS, round.tracks);

  it('estimates walking surfaces from player tracks (mode per band)', () => {
    expect(surfaces.get('1F')).toBeCloseTo(0, 5);
    expect(surfaces.get('2F')).toBeCloseTo(3.4, 5);
    expect(surfaces.has('B')).toBe(false); // nobody walks the mock basement
  });

  it('cuts CUT_HEIGHT above the walking surface, never above the band top', () => {
    expect(clipZForFloor(MOCK_FLOORS, '1F', surfaces)).toBeCloseTo(CUT_HEIGHT, 5);
    expect(clipZForFloor(MOCK_FLOORS, '2F', surfaces)).toBeCloseTo(3.4 + CUT_HEIGHT, 5);
    // below the mock door headers (bottom at 2.2 m), so the 1F door openings read as gaps
    expect(clipZForFloor(MOCK_FLOORS, '1F', surfaces)).toBeLessThan(2.2);
    // without data: generic convention (band starts 1.2 m below the surface)
    expect(clipZForFloor(MOCK_FLOORS, 'B')).toBeCloseTo(-5 + 1.2 + CUT_HEIGHT, 5);
    // a surface estimate high in a short band is capped by the band top
    expect(clipZForFloor(MOCK_FLOORS, '1F', new Map([['1F', 1.5]]))).toBe(2.2);
  });

  it('does not clip the roof / unknown floors', () => {
    expect(clipZForFloor(MOCK_FLOORS, 'R', surfaces)).toBe(Number.POSITIVE_INFINITY);
    expect(clipZForFloor(MOCK_FLOORS, undefined)).toBe(Number.POSITIVE_INFINITY);
    expect(clipZForFloor(MOCK_FLOORS, '3F')).toBe(Number.POSITIVE_INFINITY);
  });

  // learned bands (game-data floorsFromLevels): the lowest band starts 50 m under its level, the top 200 m
  // over; Chalet's levels B −3.48, 1F −0.01, 2F 4.49, R 7.58
  const learned: FloorInfo[] = [
    { key: 'B', label: 'Basement', zMin: -53.48, zMax: -1.51 },
    { key: '1F', label: '1st Floor', zMin: -1.51, zMax: 2.99 },
    { key: '2F', label: '2nd Floor', zMin: 2.99, zMax: 6.08 },
    { key: 'R', label: 'Roof', zMin: 6.08, zMax: 207.58 },
  ];

  it('cuts a basement band that is open below (it was left unclipped: the whole map from the sky)', () => {
    const s = new Map<FloorKey, number>([['B', -3.5]]);
    expect(clipZForFloor(learned, 'B', s)).toBeCloseTo(-3.5 + CUT_HEIGHT, 5);
    // no samples: at the band top
    expect(clipZForFloor(learned, 'B')).toBeCloseTo(-1.51, 5);
    // the open top band stays unclipped
    expect(clipZForFloor(learned, 'R', s)).toBe(Number.POSITIVE_INFINITY);
    const noRoof = learned.slice(0, 3).map((f) => (f.key === '2F' ? { ...f, zMax: 204.49 } : f));
    expect(clipZForFloor(noRoof, '2F')).toBe(Number.POSITIVE_INFINITY);
  });

  it('dims the ground under an open-below basement (lower terrain outside)', () => {
    const s = new Map<FloorKey, number>([['B', -3.5]]);
    expect(dimZForFloor(learned, 'B', s)).toBeCloseTo(-3.5 - 1.2, 5);
    expect(dimZForFloor(learned, 'B')).toBeCloseTo(-1.51 - CUT_HEIGHT - 1.2, 5);
    expect(dimZForFloor(learned, '1F', s)).toBe(-1.51);
  });

  it('dims everything below the viewed band (nothing for the lowest floor)', () => {
    expect(dimZForFloor(MOCK_FLOORS, '2F')).toBe(2.2);
    expect(dimZForFloor(MOCK_FLOORS, '1F')).toBe(-1.2);
    expect(dimZForFloor(MOCK_FLOORS, 'B')).toBe(Number.NEGATIVE_INFINITY);
    expect(dimZForFloor(MOCK_FLOORS, undefined)).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe('isBelowGround', () => {
  it('marks basements (the exterior sheet dims the outdoor ground under their cut)', () => {
    expect(isBelowGround('B')).toBe(true);
    expect(isBelowGround('B2')).toBe(true);
    for (const k of ['1F', '2F', '3F', 'R'] as FloorKey[]) expect(isBelowGround(k)).toBe(false);
    expect(isBelowGround(undefined)).toBe(false);
  });
});
