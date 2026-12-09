import type { Box3, MapBreakable } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { buildingFootprint, CLOSE_M, inFootprint, MARGIN_M, WALKED_M, walkedMask } from './footprint';

const box = (x0: number, y0: number, x1: number, y1: number, z0 = 0, z1 = 3): Box3 => ({
  min: [x0, y0, z0],
  max: [x1, y1, z1],
});
const el = (kind: string, bounds: Box3): Pick<MapBreakable, 'kind' | 'bounds'> => ({
  kind: kind as MapBreakable['kind'],
  bounds,
});

/** A 20 × 12 m house: four walls (0.3 m thick) with a doorway gap and one window, no floor elements. */
function house(ox = 0, oy = 0) {
  return [
    el('wall', box(ox, oy, ox + 8, oy + 0.3)),
    // 2 m doorway between x 8 and 10
    el('wall', box(ox + 10, oy, ox + 20, oy + 0.3)),
    el('wall', box(ox, oy + 11.7, ox + 20, oy + 12)),
    el('wall', box(ox, oy, ox + 0.3, oy + 12)),
    el('window', box(ox + 19.7, oy, ox + 20, oy + 12)),
  ];
}

describe('buildingFootprint', () => {
  it('is null without building elements (old scenes, mock maps): every cap stays a wall cap', () => {
    expect(buildingFootprint(undefined)).toBeNull();
    expect(buildingFootprint([])).toBeNull();
    // props stand outdoors as often as indoors
    expect(buildingFootprint([el('prop', box(0, 0, 1, 1)), el('other', box(5, 5, 6, 6))])).toBeNull();
  });

  it('fills the rooms enclosed by walls, closes doorways and keeps a margin past the outer walls', () => {
    const fp = buildingFootprint(house());
    expect(fp).not.toBeNull();
    if (!fp) return;
    // the middle of the room has no element of its own
    expect(inFootprint(fp, 10, 6)).toBe(true);
    expect(inFootprint(fp, 2, 2)).toBe(true);
    // the doorway is closed
    expect(inFootprint(fp, 9, 0.1)).toBe(true);
    // the margin covers the outer wall's foundation, just outside the wall
    expect(inFootprint(fp, -MARGIN_M + 0.6, 6)).toBe(true);
    expect(inFootprint(fp, 10, 12 + MARGIN_M - 0.6)).toBe(true);
    // the ground beyond the margin is outside
    expect(inFootprint(fp, -MARGIN_M - 1.5, 6)).toBe(false);
    expect(inFootprint(fp, 10, -MARGIN_M - 1.5)).toBe(false);
    expect(inFootprint(fp, 40, 6)).toBe(false);
    // the grid's border cells are outside (texture clamping extends them over the whole map)
    for (let x = 0; x < fp.w; x++) {
      expect(fp.data[x]).toBe(0);
      expect(fp.data[(fp.h - 1) * fp.w + x]).toBe(0);
    }
  });

  it('keeps separate buildings apart: the hillside between them is ground', () => {
    const fp = buildingFootprint([...house(0, 0), ...house(40, 0)]);
    if (!fp) throw new Error('no footprint');
    expect(inFootprint(fp, 10, 6)).toBe(true);
    expect(inFootprint(fp, 50, 6)).toBe(true);
    // 20 m between the houses: well past twice the closing radius
    expect(40 - 20).toBeGreaterThan(2 * CLOSE_M);
    expect(inFootprint(fp, 30, 6)).toBe(false);
  });

  it('closes gaps between nearby elements but not wide open ground', () => {
    // two wall stubs 3 m apart are one building; 12 m apart are two
    const near = buildingFootprint([el('wall', box(0, 0, 0.3, 4)), el('wall', box(3.3, 0, 3.6, 4))]);
    if (!near) throw new Error('no footprint');
    expect(inFootprint(near, 1.8, 2)).toBe(true);
    const far = buildingFootprint([el('wall', box(0, 0, 0.3, 4)), el('wall', box(12.3, 0, 12.6, 4))]);
    if (!far) throw new Error('no footprint');
    expect(inFootprint(far, 6.3, 2)).toBe(false);
  });

  it('ignores implausibly large elements and non-finite bounds', () => {
    expect(buildingFootprint([el('floor', box(-200, -200, 200, 200))])).toBeNull();
    expect(buildingFootprint([el('wall', box(Number.NaN, 0, 1, 1))])).toBeNull();
  });

  it('coarsens the cells for buildings spread over a huge area', () => {
    const fp = buildingFootprint([el('wall', box(0, 0, 1, 1)), el('wall', box(3000, 0, 3001, 1))]);
    if (!fp) throw new Error('no footprint');
    expect(fp.cell).toBeGreaterThan(1);
    expect(fp.w).toBeLessThanOrEqual(1025);
    expect(fp.data.length).toBe(fp.w * fp.h);
  });
});

describe('walkedMask', () => {
  it("marks the ground within WALKED_M of the players' feet at the viewed level only", () => {
    const fp = buildingFootprint(house());
    if (!fp) throw new Error('no footprint');
    const at = (x: number, y: number, m: Uint8Array) =>
      m[Math.floor((y - fp.y0) / fp.cell) * fp.w + Math.floor((x - fp.x0) / fp.cell)];
    // one player walks a tunnel along y = −3 at basement level (z −3); another stands in the house up on 1F
    const pos: number[] = [];
    for (let x = 0; x <= 20; x += 0.5) pos.push(x, -3, -3);
    const upstairs = [10, 6, 1, 10, 6, 1];
    const m = walkedMask(fp, [{ pos }, { pos: upstairs }], -4.5, -1.5, 1);
    expect(at(10, -3, m)).toBe(1);
    expect(at(10, -3 + WALKED_M - 0.6, m)).toBe(1);
    expect(at(10, -3 + WALKED_M + 1.5, m)).toBe(0);
    // samples above the level (1F) do not count
    expect(at(10, 6, m)).toBe(0);
    // samples outside the grid and non-finite z are skipped
    expect(() => walkedMask(fp, [{ pos: [1e6, 1e6, -3, 0, 0, Number.NaN] }], -4.5, -1.5)).not.toThrow();
  });
});
