import { describe, expect, it } from 'vitest';
import { bandFor, discCovers, HoleAtlas, surfaceFrame, texelFor, toSurface } from './holes';

// a 0.3 m thick wall in the x = 0 plane, y ∈ [4, 9.7], z ∈ [0, 3.1]
const wallBounds = {
  min: [-0.15, 4, 0] as [number, number, number],
  max: [0.15, 9.7, 3.1] as [number, number, number],
};

describe('surfaceFrame', () => {
  it('walls: normal across, u horizontal, v up, extent and thickness from the bounds', () => {
    const f = surfaceFrame(wallBounds);
    expect(f.n).toEqual([1, 0, 0]);
    expect(Math.abs(f.u[1])).toBeCloseTo(1, 6);
    expect(f.v[2]).toBeCloseTo(1, 6);
    expect(f.width).toBeCloseTo(5.7, 6);
    expect(f.height).toBeCloseTo(3.1, 6);
    expect(f.thickness).toBeCloseTo(0.3, 6);
    // the frame origin is a corner: every bounds corner maps into [0, w] × [0, h]
    for (const p of [
      [0, 4, 0],
      [0, 9.7, 3.1],
      [0.15, 4, 3.1],
    ] as [number, number, number][]) {
      const [s, t] = toSurface(f, p);
      expect(s).toBeGreaterThanOrEqual(-1e-6);
      expect(s).toBeLessThanOrEqual(f.width + 1e-6);
      expect(t).toBeGreaterThanOrEqual(-1e-6);
      expect(t).toBeLessThanOrEqual(f.height + 1e-6);
    }
  });

  it('floors: normal up, the surface plane given by the scene wins', () => {
    const f = surfaceFrame(
      { min: [-13, -9, 3.1], max: [-8, -4, 3.4] },
      { center: [-10.5, -6.5, 3.25], normal: [0, 0, 1], size: [5, 5], thickness: 0.3 },
    );
    expect(f.n).toEqual([0, 0, 1]);
    expect(f.u[0]).toBeCloseTo(1, 6);
    expect(f.width).toBeCloseTo(5, 6);
    expect(f.thickness).toBeCloseTo(0.3, 6);
    expect(discCovers(f, [-10.5, -6.5, 3.4], 3.6)).toBe(true);
    expect(discCovers(f, [-10.5, -6.5, 3.4], 3.5)).toBe(false);
  });
});

describe('HoleAtlas', () => {
  const f = surfaceFrame(wallBounds);

  it('rasterizes holes as a distance band: open inside, closed outside, smooth edge', () => {
    const atlas = new HoleAtlas(512);
    const t = atlas.ensure(7, f);
    expect(t).not.toBeNull();
    if (!t) return;
    expect(t.texel).toBeCloseTo(texelFor(f), 9);
    expect(t.band).toBeCloseTo(bandFor(f, t.texel), 9);
    atlas.stamp(t, [0, 6, 1.5], 0.2);
    expect(atlas.open(t, [0.1, 6, 1.5])).toBe(true); // through the thickness too
    expect(atlas.open(t, [0, 6.15, 1.5])).toBe(true);
    expect(atlas.open(t, [0, 6.25, 1.5])).toBe(false);
    expect(atlas.open(t, [0, 8, 1.5])).toBe(false);
    // R crosses 0.5 at the radius (±1 texel)
    const r = (d: number) => atlas.sample(t, [0, 6 + d, 1.5])[0];
    expect(r(0.2 - t.texel)).toBeGreaterThan(0.5);
    expect(r(0.2 + t.texel)).toBeLessThan(0.5);
    expect(r(0.2 + t.band + 2 * t.texel)).toBe(0);
    // G carries the hole size (raggedness)
    expect(atlas.sample(t, [0, 6, 1.5])[1]).toBeCloseTo(0.2 / 0.5, 1);
    // dirty rect covers the stamp
    const d = atlas.takeDirty();
    expect(d.length).toBe(1);
    expect(atlas.takeDirty()).toEqual([]);
  });

  it('accumulates (max) and measures coverage; clear resets', () => {
    const atlas = new HoleAtlas(512);
    const t = atlas.ensure(1, f);
    if (!t) throw new Error('no tile');
    atlas.stamp(t, [0, 6, 1.5], 0.3);
    const c1 = atlas.coverage(t);
    atlas.stamp(t, [0, 8, 1.5], 0.3);
    expect(atlas.coverage(t)).toBeGreaterThan(c1 * 1.8);
    expect(atlas.open(t, [0, 6, 1.5])).toBe(true);
    atlas.stamp(t, [0, 6.85, 1.55], 4);
    expect(atlas.coverage(t)).toBe(1);
    atlas.clear(t);
    expect(atlas.coverage(t)).toBe(0);
    expect(atlas.open(t, [0, 6, 1.5])).toBe(false);
  });

  it('packs tiles without overlap and reuses an object tile', () => {
    const atlas = new HoleAtlas(512);
    const a = atlas.ensure(1, f);
    const b = atlas.ensure(2, f);
    expect(atlas.ensure(1, f)).toBe(a);
    if (!a || !b) throw new Error('no tile');
    const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    expect(overlap).toBe(false);
    // a stamp in one tile never touches the other
    atlas.stamp(a, [0, 9.6, 3.0], 0.5);
    expect(atlas.coverage(b)).toBe(0);
  });

  it('falls back to coarser texels when the atlas is full, then overflows', () => {
    const atlas = new HoleAtlas(128);
    const big = surfaceFrame({ min: [0, 0, 0], max: [0.2, 12, 3] });
    const t = atlas.ensure(1, big);
    expect(t).not.toBeNull();
    expect((t?.texel ?? 0) > texelFor(big)).toBe(true);
    for (let i = 2; i < 40; i++) atlas.ensure(i, big);
    expect(atlas.overflow).toBeGreaterThan(0);
  });

  it('plan(): every listed surface gets a non-overlapping tile up front, independent of later order', () => {
    const atlas = new HoleAtlas(512);
    const frames = Array.from({ length: 12 }, (_, i) =>
      surfaceFrame({ min: [0, 0, 0], max: [0.2, 2 + (i % 5), 2 + (i % 3)] }),
    );
    atlas.plan(frames.map((frame, obj) => ({ obj, frame })));
    expect(atlas.overflow).toBe(0);
    expect(atlas.tileCount).toBe(12);
    const tiles = frames.map((_, i) => atlas.tile(i));
    for (const t of tiles) expect(t).toBeDefined();
    for (let i = 0; i < tiles.length; i++)
      for (let j = i + 1; j < tiles.length; j++) {
        const a = tiles[i];
        const b = tiles[j];
        if (!a || !b) throw new Error('no tile');
        expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
      }
    // ensure() in any order returns the planned tiles and never allocates others
    expect(atlas.ensure(7, frames[7])).toBe(tiles[7]);
    expect(atlas.ensure(0, frames[0])).toBe(tiles[0]);
    expect(atlas.ensure(99, frames[0])).toBeNull();
    expect(atlas.tileCount).toBe(12);
  });

  it('plan(): one coarser texel for all when the set does not fit; overflow only past the coarsest', () => {
    const atlas = new HoleAtlas(256);
    const big = surfaceFrame({ min: [0, 0, 0], max: [0.2, 12, 3] });
    atlas.plan(Array.from({ length: 6 }, (_, obj) => ({ obj, frame: big })));
    expect(atlas.overflow).toBe(0);
    expect(atlas.planScale).toBeGreaterThan(1);
    expect(atlas.tile(0)?.texel).toBeCloseTo(texelFor(big) * atlas.planScale, 9);
    expect(atlas.tile(5)?.texel).toBe(atlas.tile(0)?.texel);
    // re-planning resets: old tiles and stamps are gone
    const t0 = atlas.tile(0);
    if (!t0) throw new Error('no tile');
    atlas.stamp(t0, [0.1, 6, 1.5], 0.6);
    atlas.plan([{ obj: 3, frame: big }]);
    expect(atlas.tileCount).toBe(1);
    expect(atlas.planScale).toBe(1);
    expect(atlas.tile(0)).toBeUndefined();
    const t3 = atlas.tile(3);
    if (!t3) throw new Error('no tile');
    expect(atlas.coverage(t3)).toBe(0);
    // far more than fits even at the coarsest texel: the rest overflow
    const tiny = new HoleAtlas(64);
    tiny.plan(Array.from({ length: 400 }, (_, obj) => ({ obj, frame: big })));
    expect(tiny.overflow).toBeGreaterThan(0);
    expect(tiny.tileCount + tiny.overflow).toBe(400);
  });
});
