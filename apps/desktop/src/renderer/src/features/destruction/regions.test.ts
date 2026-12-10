import { describe, expect, it } from 'vitest';
import { freshState, type SubjectState } from './fold';
import { MAX_REGIONS, noteRegions, REGION_MARGIN_M, RegionTiles } from './regions';
import { BLAST_MIN } from './runtime';

const box = (x0: number, y0: number, x1: number, y1: number) => ({
  bounds: { min: [x0, y0, 0] as [number, number, number], max: [x1, y1, 3] as [number, number, number] },
});

/** A standing object with holes of these radii. */
function holed(...radii: number[]): SubjectState {
  const s = freshState();
  s.holes = radii.map((radius, i) => ({ t: i, pos: [0, 0, 0], radius }));
  return s;
}

describe('destruction regions (unit 115)', () => {
  it('logs small holes in standing objects as widened x / y boxes', () => {
    const log = { boxes: [] as number[], overflow: 0 };
    const ok = noteRegions(
      {
        written: [1],
        objects: [box(0, 0, 1, 1), box(10, 20, 12, 21)],
        fold: { states: [freshState(), holed(0.4, 0.02)] }, // an old blast hole, then a bullet
      },
      log,
    );
    const m = REGION_MARGIN_M;
    expect(ok).toBe(true);
    expect(log.boxes).toEqual([10 - m, 20 - m, 12 + m, 21 + m]);
  });

  it('a break, a removed surface, a blast hole or a barricade is not local: nothing logged', () => {
    const objects = [box(0, 0, 1, 1)];
    const broken = holed(0.02);
    broken.broken = true;
    const removed = holed(0.02);
    removed.removed = true;
    for (const st of [broken, removed, holed(BLAST_MIN), freshState()]) {
      const log = { boxes: [] as number[], overflow: 0 };
      expect(noteRegions({ written: [0], objects, fold: { states: [st] } }, log)).toBe(false);
      expect(log.boxes).toHaveLength(0);
    }
    // a barricade subject (past the map objects)
    const log = { boxes: [] as number[], overflow: 0 };
    expect(noteRegions({ written: [0, 1], objects, fold: { states: [holed(0.02), holed(0.02)] } }, log)).toBe(
      false,
    );
    expect(log.boxes).toHaveLength(0);
  });

  it('a full log is dropped and counts as an overflow (every tile)', () => {
    const log = { boxes: [] as number[], overflow: 0 };
    const written = Array.from({ length: MAX_REGIONS + 1 }, () => 0);
    noteRegions({ written, objects: [box(0, 0, 1, 1)], fold: { states: [holed(0.02)] } }, log);
    expect(log.overflow).toBe(1);
    expect(log.boxes.length).toBe(4); // the one after the drop
  });

  it('counts the boxes per tile they touch, and drains the log', () => {
    const log = { boxes: [1, 1, 2, 2, 47, 10, 49, 11], overflow: 3 };
    const r = new RegionTiles();
    const a = r.take(48, log);
    expect(log.boxes).toHaveLength(0);
    expect(a.overflow).toBe(3);
    expect(a.tile?.(0, 0)).toBe(2); // both boxes
    expect(a.tile?.(1, 0)).toBe(1); // the second crosses x = 48
    expect(a.tile?.(0, 1)).toBe(0);
    // counts persist: a later box in (0, 0) makes it 3
    log.boxes.push(5, 5, 6, 6);
    expect(r.take(48, log).tile?.(0, 0)).toBe(3);
  });

  it('nothing logged yet: no per-tile part', () => {
    expect(new RegionTiles().take(48, { boxes: [], overflow: 0 }).tile).toBeUndefined();
  });
});
