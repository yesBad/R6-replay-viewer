import { describe, expect, it } from 'vitest';
import { ATLAS_GRID, ATLAS_PX, AtlasBuilder, buildAtlas, TILE_PX, tilePainters } from './atlas';
import { TILE } from './recipes';

function tileAlpha(data: Uint8Array, k: number): { sum: number; border: number } {
  const tx = (k % ATLAS_GRID) * TILE_PX;
  const ty = Math.floor(k / ATLAS_GRID) * TILE_PX;
  let sum = 0;
  let border = 0;
  for (let y = 0; y < TILE_PX; y++)
    for (let x = 0; x < TILE_PX; x++) {
      const a = data[((ty + y) * ATLAS_PX + tx + x) * 4 + 3];
      sum += a;
      if (x < 2 || y < 2 || x >= TILE_PX - 2 || y >= TILE_PX - 2) border += a;
    }
  return { sum, border };
}

describe('fallback sprite atlas', () => {
  const atlas = buildAtlas();

  it('is one 512² RGBA texture of 16 tiles, each painted with a clean border', () => {
    expect(atlas.length).toBe(ATLAS_PX * ATLAS_PX * 4);
    expect(tilePainters()).toHaveLength(ATLAS_GRID * ATLAS_GRID);
    for (let k = 0; k < 16; k++) {
      const { sum, border } = tileAlpha(atlas, k);
      expect(sum, `tile ${k}`).toBeGreaterThan(TILE_PX * TILE_PX * 4);
      expect(border, `tile ${k} border`).toBe(0);
    }
  });

  it('recipe tile indices stay inside the atlas', () => {
    for (const v of Object.values(TILE)) {
      const [a, b] = Array.isArray(v) ? v : [v, v];
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(16);
    }
  });

  it('the incremental builder paints the same atlas', () => {
    const b = new AtlasBuilder();
    let steps = 0;
    while (!b.done && steps < 100) {
      b.step(1);
      steps++;
    }
    expect(b.done).toBe(true);
    expect(steps).toBeGreaterThan(1);
    expect(Buffer.from(b.data).equals(Buffer.from(atlas))).toBe(true);
  });
});
