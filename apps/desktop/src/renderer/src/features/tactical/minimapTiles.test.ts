import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_NEW_PER_FRAME,
  MAX_TILES,
  MinimapTileCache,
  quarterStop,
  RESCALE_STOPS,
  SETTLE_RESCALE_STOPS,
  SETTLED_REFRESH_MS,
  STALE_REFRESH_MS,
  TILE_M,
  TILE_TUNING,
  type TileFrame,
  tilePixels,
  tileStale,
  tileStaleWhy,
  tilesAround,
  tilesSplit,
  tileTuning,
} from './minimapTiles';

describe('tilesAround', () => {
  it('covers the disc, nearest tile first', () => {
    const t = tilesAround(10, 10, 5);
    expect(t).toEqual([{ ix: 0, iy: 0 }]);
    const r = tilesAround(TILE_M, TILE_M, 10); // a corner of four tiles
    expect(r).toHaveLength(4);
    const big = tilesAround(0, 0, TILE_M * 1.5);
    // every tile touching the disc, none outside it
    for (const { ix, iy } of big) {
      const dx = Math.max(ix * TILE_M, 0, -(ix + 1) * TILE_M);
      const dy = Math.max(iy * TILE_M, 0, -(iy + 1) * TILE_M);
      expect(Math.hypot(dx, dy)).toBeLessThanOrEqual(TILE_M * 1.5);
    }
    expect(big.length).toBeGreaterThanOrEqual(12);
  });
});

describe('tilePixels', () => {
  it('next power of two, 64–512', () => {
    expect(tilePixels(220 / 60)).toBe(256); // the default minimap: 3.7 px/m → 176 px → 256
    expect(tilePixels(1)).toBe(64);
    expect(tilePixels(3)).toBe(256);
    expect(tilePixels(0.01)).toBe(64);
    expect(tilePixels(100)).toBe(512);
  });
});

function frame(o: Partial<TileFrame> = {}): TileFrame & { renders: string[] } {
  const renders: string[] = [];
  return {
    key: 'map|1|F1|3|128|1',
    epoch: 1,
    px: 128,
    eyeZ: 13,
    quadZ: 3,
    placeCamera: (cam, cx, cy, half) => {
      cam.left = -half;
      cam.right = half;
      cam.top = half;
      cam.bottom = -half;
      cam.position.set(cx, cy, 13);
      cam.lookAt(cx, cy, 0);
      cam.updateMatrixWorld();
    },
    renderTile: (_t, x0, y0, _size, display) => {
      renders.push(`${x0 / TILE_M},${y0 / TILE_M}`);
      return { display: display !== undefined, residual: false };
    },
    renders,
    ...o,
  };
}

describe('MinimapTileCache', () => {
  it('renders missing tiles a few per refresh, then only draws', () => {
    const c = new MinimapTileCache();
    const f = frame();
    const want = tilesAround(0, 0, TILE_M).length;
    let total = 0;
    for (let i = 0; i < 10; i++) total += c.prepare(f, 0, 0, TILE_M, i * 33);
    expect(total).toBe(want);
    expect(f.renders.slice(0, MAX_NEW_PER_FRAME)).toContain('-1,-1');
    expect(c.size).toBe(want);
    expect(c.prepare(f, 0, 0, TILE_M, 1000)).toBe(0);
    // only the tiles in view are shown
    const visible = c.scene.children.filter((o) => o.visible).length;
    expect(visible).toBe(want);
    c.prepare(f, 10, 10, 5, 1033);
    expect(c.scene.children.filter((o) => o.visible).length).toBe(1);
  });

  it('a new epoch re-renders stale tiles one at a time, at most every STALE_REFRESH_MS', () => {
    const c = new MinimapTileCache();
    const f = frame();
    for (let i = 0; i < 10; i++) c.prepare(f, 10, 10, 5, i);
    expect(f.renders).toEqual(['0,0']);
    const g = frame({ epoch: 2 });
    expect(c.prepare(g, 10, 10, 5, 1000)).toBe(1);
    expect(c.prepare(g, 10, 10, 5, 1001)).toBe(0); // current again
    const h = frame({ epoch: 3 });
    expect(c.prepare(h, 10, 10, 5, 1000 + STALE_REFRESH_MS / 2)).toBe(0); // too soon
    expect(c.prepare(h, 10, 10, 5, 1000 + STALE_REFRESH_MS)).toBe(1);
  });

  it('a per-tile epoch re-renders only the tile it changed in', () => {
    const c = new MinimapTileCache();
    const f = frame();
    // two tiles in view: (0,0) and (1,0)
    for (let i = 0; i < 10; i++) c.prepare(f, TILE_M, 10, 5, i);
    expect([...f.renders].sort()).toEqual(['0,0', '1,0']);
    f.renders.length = 0;
    const g = frame({ tileEpoch: (ix) => (ix === 1 ? 7 : 0) });
    for (let i = 0; i < 4; i++) c.prepare(g, TILE_M, 10, 5, 1000 + i * STALE_REFRESH_MS);
    expect(g.renders).toEqual(['1,0']);
  });

  it('a new key (map, round, floor, clip, resolution) drops every tile', () => {
    const c = new MinimapTileCache();
    const f = frame();
    c.prepare(f, 10, 10, 5, 0);
    const dispose = vi.spyOn(THREE.WebGLRenderTarget.prototype, 'dispose');
    c.prepare(frame({ key: 'map|1|F2|6|128|1' }), 10, 10, 5, 1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(c.size).toBe(1);
    dispose.mockRestore();
  });

  it('shares one material across tiles and across a key change (no shader rebuild per follow switch)', () => {
    const c = new MinimapTileCache();
    c.prepare(frame(), 10, 10, TILE_M * 1.5, 0);
    c.prepare(frame(), 10, 10, TILE_M * 1.5, 33); // one new tile per refresh (unit 115)
    const quads = c.scene.children as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>[];
    expect(quads.length).toBeGreaterThan(1);
    const mat = quads[0].material;
    expect(quads.every((q) => q.material === mat)).toBe(true);
    // each quad binds its own tile texture just before it draws, and asks for the upload
    const bind = (q: THREE.Mesh) => (q.onBeforeRender as unknown as () => void)();
    bind(quads[0]);
    const t0 = mat.uniforms.tTile.value;
    bind(quads[1]);
    expect(mat.uniforms.tTile.value).not.toBe(t0);
    expect(mat.uniformsNeedUpdate).toBe(true);
    // dropping every tile keeps the material (and so its program) alive
    const disposeMat = vi.spyOn(mat, 'dispose');
    c.prepare(frame({ key: 'map|1|F2|6|128|1' }), 10, 10, 5, 1);
    expect(disposeMat).not.toHaveBeenCalled();
    expect((c.scene.children[0] as THREE.Mesh).material).toBe(mat);
    c.dispose();
    expect(disposeMat).toHaveBeenCalledTimes(1);
  });

  it('keeps at most MAX_TILES (least recently used dropped)', () => {
    const c = new MinimapTileCache();
    const f = frame();
    for (let i = 0; i < MAX_TILES + 10; i++) {
      const x = i * TILE_M + 1;
      c.prepare(f, x, 1, 0.5, i);
    }
    expect(c.size).toBe(MAX_TILES);
  });

  it('places each quad over its tile in the tile camera frame', () => {
    const c = new MinimapTileCache();
    const f = frame();
    c.prepare(f, 10, 10, 5, 0);
    const q = c.scene.children[0] as THREE.Mesh;
    const centre = new THREE.Vector3().setFromMatrixPosition(q.matrixWorld);
    expect(centre.x).toBeCloseTo(TILE_M / 2);
    expect(centre.y).toBeCloseTo(TILE_M / 2);
    expect(centre.z).toBeCloseTo(3); // quadZ
    const s = new THREE.Vector3().setFromMatrixScale(q.matrixWorld);
    expect(s.x).toBeCloseTo(TILE_M);
    expect(s.y).toBeCloseTo(TILE_M);
  });
});

describe('unit 115: layers, pacing, adaptation rescale', () => {
  it('the rescale is off by default (look parity), layers and one new tile per refresh on', () => {
    expect(TILE_TUNING).toEqual({ layers: true, maxNew: 1, rescaleStops: 0, settleMs: 1500, split: true });
  });

  beforeEach(() => {
    tileTuning.rescaleStops = RESCALE_STOPS; // the switch on (`tileRescale: true`)
  });
  afterEach(() => {
    Object.assign(tileTuning, TILE_TUNING);
  });

  /** Fill the view at (cx, cy) completely; returns the renders it took. */
  const fill = (c: MinimapTileCache, f: TileFrame, cx: number, cy: number, r: number, t0: number) => {
    let n = 0;
    for (let i = 0; i < 20; i++) n += c.prepare(f, cx, cy, r, t0 + i * 33);
    return n;
  };

  it('renders one missing tile per refresh (maxNew)', () => {
    const c = new MinimapTileCache();
    const f = frame();
    const want = tilesAround(0, 0, TILE_M).length;
    for (let i = 0; i < want; i++) expect(c.prepare(f, 0, 0, TILE_M, i * 33)).toBe(1);
    expect(c.prepare(f, 0, 0, TILE_M, want * 33)).toBe(0);
    tileTuning.maxNew = MAX_NEW_PER_FRAME;
    const g = new MinimapTileCache();
    expect(g.prepare(frame(), 0, 0, TILE_M, 0)).toBe(MAX_NEW_PER_FRAME);
  });

  it('keeps each layer (floor) of a key: switching floors and back renders nothing again', () => {
    const c = new MinimapTileCache();
    const f1 = frame({ layer: 'F1|3|128' });
    const f2 = frame({ layer: 'F2|6|128' });
    const n = fill(c, f1, 0, 0, TILE_M, 0);
    expect(n).toBe(tilesAround(0, 0, TILE_M).length);
    expect(fill(c, f2, 0, 0, TILE_M, 1000)).toBe(n); // a new floor: its own tiles
    expect(c.size).toBe(2 * n);
    expect(fill(c, f1, 0, 0, TILE_M, 2000)).toBe(0); // back: all kept
    // only the shown layer's quads are visible
    expect(c.scene.children.filter((o) => o.visible).length).toBe(n);
    // a new key (map, round) still drops every layer
    c.prepare(frame({ key: 'other', layer: 'F1|3|128' }), 0, 0, 1, 3000);
    expect(c.size).toBe(1);
  });

  it('back on a layer whose map changed meanwhile, its stale tiles go at the new-tile pace, once', () => {
    const c = new MinimapTileCache();
    const n = fill(c, frame({ layer: 'F1' }), 0, 0, TILE_M, 0);
    fill(c, frame({ layer: 'F2' }), 0, 0, TILE_M, 1000);
    // destruction while on F2 (new epoch): back on F1, one stale tile per refresh, not per STALE_REFRESH_MS
    const back = frame({ layer: 'F1', epoch: 2 });
    for (let i = 0; i < n; i++) expect(c.prepare(back, 0, 0, TILE_M, 2000 + i)).toBe(1);
    expect(c.prepare(back, 0, 0, TILE_M, 2000 + n)).toBe(0);
    // caught up: the next change is paced as usual again
    const later = frame({ layer: 'F1', epoch: 3 });
    expect(c.prepare(later, 0, 0, TILE_M, 5000)).toBe(1);
    expect(c.prepare(later, 0, 0, TILE_M, 5001)).toBe(0);
  });

  it('a map that keeps changing does not keep the catch-up pace past the tiles in view', () => {
    const c = new MinimapTileCache();
    const n = fill(c, frame({ layer: 'F1' }), 0, 0, TILE_M, 0);
    fill(c, frame({ layer: 'F2' }), 0, 0, TILE_M, 1000);
    let drawn = 0;
    for (let i = 0; i < 3 * n; i++)
      drawn += c.prepare(frame({ layer: 'F1', epoch: 10 + i }), 0, 0, TILE_M, 2000 + i);
    // the tiles in view once, then the usual pace (one stale tile per STALE_REFRESH_MS; these 3n ms hold one)
    expect(drawn).toBe(n + 1);
  });

  it('during a drag the adaptation makes no tile stale (rescaled instead)', () => {
    const c = new MinimapTileCache();
    fill(c, frame({ adapt: 1 }), 10, 10, 5, 0);
    expect(fill(c, frame({ adapt: 64, holdAdapt: true }), 10, 10, 5, 1000)).toBe(0);
    expect(fill(c, frame({ adapt: 64 }), 10, 10, 5, 2000)).toBe(1);
  });

  it('without layers, a new floor drops every tile (the old behaviour)', () => {
    tileTuning.layers = false;
    const c = new MinimapTileCache();
    const n = fill(c, frame({ layer: 'F1' }), 10, 10, 5, 0);
    expect(n).toBe(1);
    expect(fill(c, frame({ layer: 'F2' }), 10, 10, 5, 1000)).toBe(1);
    expect(c.size).toBe(1);
    expect(fill(c, frame({ layer: 'F1' }), 10, 10, 5, 2000)).toBe(1);
  });

  it('rescales a tile to the current adaptation and draws it again only past RESCALE_STOPS', () => {
    const c = new MinimapTileCache();
    const f = frame({ adapt: 2 });
    fill(c, f, 10, 10, 5, 0);
    const quad = c.scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    const bind = () => {
      (quad.onBeforeRender as unknown as () => void)();
      return quad.material.uniforms.uScale.value as number;
    };
    expect(bind()).toBe(1);
    // the adaptation moves 1.5 stops: no new render, the quad scales by the ratio
    const g = frame({ adapt: 2 * 2 ** 1.5 });
    expect(fill(c, g, 10, 10, 5, 1000)).toBe(0);
    expect(bind()).toBeCloseTo(2 ** 1.5);
    // past the limit: drawn again (once), at scale 1
    const h = frame({ adapt: 2 * 2 ** (RESCALE_STOPS + 0.5) });
    expect(fill(c, h, 10, 10, 5, 2000)).toBe(1);
    expect(bind()).toBe(1);
  });

  it('without the rescale a tile shows as drawn, and tiles drawn without an adaptation are stale under it', () => {
    tileTuning.rescaleStops = 0;
    tileTuning.settleMs = 0; // unit 133's settle off too: no rescale at all
    const c = new MinimapTileCache();
    fill(c, frame({ adapt: 2 }), 10, 10, 5, 0);
    expect(fill(c, frame({ adapt: 64 }), 10, 10, 5, 1000)).toBe(0);
    const quad = c.scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    (quad.onBeforeRender as unknown as () => void)();
    expect(quad.material.uniforms.uScale.value).toBe(1);
    tileTuning.rescaleStops = RESCALE_STOPS;
    expect(fill(c, frame({ adapt: 64 }), 10, 10, 5, 2000)).toBe(1);
  });

  it('tileStale: epoch first, then the adaptation', () => {
    const t = { ix: 0, iy: 0, epoch: 1, adapt: 1 };
    expect(tileStale(frame({ epoch: 2, adapt: 1 }), t)).toBe(true);
    expect(tileStale(frame({ adapt: 1 }), t)).toBe(false);
    expect(tileStale(frame({ adapt: 2 ** RESCALE_STOPS }), t)).toBe(false);
    expect(tileStale(frame({ adapt: 2 ** -(RESCALE_STOPS + 0.1) }), t)).toBe(true);
    expect(tileStale(frame({}), { ...t, adapt: Number.NaN })).toBe(false);
    expect(tileStale(frame({ adapt: 1 }), { ...t, adapt: Number.NaN })).toBe(true);
  });
});

describe('unit 133: tiles rescaled while the adaptation moves, drawn again once it settles', () => {
  beforeEach(() => {
    tileTuning.split = false; // unit 149's split makes the quarter-stop re-draw unnecessary
  });
  afterEach(() => {
    Object.assign(tileTuning, TILE_TUNING);
  });

  /** Refreshes at 100 ms (the Low preset's minimap) from t0 for `ms`; returns the renders. */
  const run = (c: MinimapTileCache, f: TileFrame, t0: number, ms: number) => {
    let n = 0;
    for (let t = 0; t < ms; t += 100) n += c.prepare(f, 10, 10, 5, t0 + t);
    return n;
  };
  const scaleOf = (c: MinimapTileCache) => {
    const quad = c.scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    (quad.onBeforeRender as unknown as () => void)();
    return quad.material.uniforms.uScale.value as number;
  };

  it('is on by default, with the quarter-stop re-draw of before once settled', () => {
    expect(tileTuning.settleMs).toBeGreaterThan(0);
    expect(tileTuning.rescaleStops).toBe(0);
    expect(quarterStop(1)).toBe(0);
    expect(quarterStop(2)).toBe(4);
    expect(quarterStop(2 ** 0.1)).toBe(0);
    expect(quarterStop(2 ** 0.2)).toBe(1);
  });

  it('a moving adaptation draws nothing again: the quads rescale', () => {
    const c = new MinimapTileCache();
    expect(run(c, frame({ adapt: 1 }), 0, 1000)).toBe(1);
    // the free camera flies out: 2.5 stops in 2 s, never settled
    let drawn = 0;
    for (let i = 1; i <= 20; i++)
      drawn += c.prepare(frame({ adapt: 2 ** (i / 8), settled: false }), 10, 10, 5, 1000 + i * 100);
    expect(drawn).toBe(0);
    expect(scaleOf(c)).toBeCloseTo(2 ** 2.5);
  });

  it('settled at another quarter stop: drawn again, then shown at scale 1', () => {
    const c = new MinimapTileCache();
    run(c, frame({ adapt: 1 }), 0, 1000);
    expect(run(c, frame({ adapt: 2, settled: false }), 1000, 1000)).toBe(0);
    expect(run(c, frame({ adapt: 2, settled: true }), 2000, 1000)).toBe(1);
    expect(scaleOf(c)).toBe(1);
    // within the same quarter stop: rescaled, not drawn again
    expect(run(c, frame({ adapt: 2 * 2 ** 0.1, settled: true }), 3000, 1000)).toBe(0);
    expect(scaleOf(c)).toBeCloseTo(2 ** 0.1);
  });

  it('past SETTLE_RESCALE_STOPS a tile is drawn again even while the adaptation moves', () => {
    const c = new MinimapTileCache();
    run(c, frame({ adapt: 1 }), 0, 1000);
    expect(run(c, frame({ adapt: 2 ** (SETTLE_RESCALE_STOPS + 0.5), settled: false }), 1000, 1000)).toBe(1);
    expect(scaleOf(c)).toBe(1);
  });

  it('settled re-draws go at SETTLED_REFRESH_MS, content changes at STALE_REFRESH_MS', () => {
    const c = new MinimapTileCache();
    const want = tilesAround(0, 0, TILE_M).length;
    const at = (f: TileFrame, t0: number, ms: number) => {
      let n = 0;
      for (let t = 0; t < ms; t += 100) n += c.prepare(f, 0, 0, TILE_M, t0 + t);
      return n;
    };
    expect(at(frame({ adapt: 1 }), 0, want * 100 + 100)).toBe(want);
    const t0 = 10_000;
    expect(at(frame({ adapt: 4, settled: true }), t0, 2000)).toBe(Math.ceil(2000 / SETTLED_REFRESH_MS));
    expect(at(frame({ adapt: 4, settled: true, epoch: 2 }), t0 + 5000, 1000)).toBe(
      Math.ceil(1000 / STALE_REFRESH_MS),
    );
  });

  it('tileStaleWhy: content first, then the adaptation (settled quarter stop or past the rescale)', () => {
    const t = { ix: 0, iy: 0, epoch: 1, adapt: 1 };
    expect(tileStaleWhy(frame({ epoch: 2, adapt: 1 }), t)).toBe('epoch');
    expect(tileStaleWhy(frame({ adapt: 2, settled: false }), t)).toBeNull();
    expect(tileStaleWhy(frame({ adapt: 2, settled: true }), t)).toBe('adapt');
    expect(tileStaleWhy(frame({ adapt: 2 }), t)).toBe('adapt'); // no settle state: settled
    expect(tileStaleWhy(frame({ adapt: 2, holdAdapt: true }), t)).toBeNull();
    expect(tileStaleWhy(frame({ adapt: 2 ** 3.5, settled: false }), t)).toBe('adapt');
    expect(tileStaleWhy(frame({}), t)).toBeNull();
    tileTuning.settleMs = 0;
    expect(tileStaleWhy(frame({ adapt: 2 ** 3.5, settled: true }), t)).toBeNull();
  });
});

describe('unit 149: split tiles (the unlit part apart) rescale exactly', () => {
  afterEach(() => {
    Object.assign(tileTuning, TILE_TUNING);
  });

  /** A frame whose renders record whether an unlit target was passed. */
  const splitFrame = (o: Partial<TileFrame> & { residual?: boolean } = {}) => {
    const displays: (THREE.WebGLRenderTarget | undefined)[] = [];
    const f = frame({
      ...o,
      renderTile: (_t, _x0, _y0, _size, display) => {
        displays.push(display);
        return { display: display !== undefined, residual: o.residual === true };
      },
    });
    return { f, displays };
  };
  const run = (c: MinimapTileCache, f: TileFrame, t0: number, ms: number) => {
    let n = 0;
    for (let t = 0; t < ms; t += 100) n += c.prepare(f, 10, 10, 5, t0 + t);
    return n;
  };
  const quadOf = (c: MinimapTileCache) => {
    const quad = c.scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    (quad.onBeforeRender as unknown as () => void)();
    return quad.material.uniforms;
  };

  it('is on by default with the settle rescale; off without a rescale', () => {
    expect(TILE_TUNING.split).toBe(true);
    expect(tilesSplit()).toBe(true);
    tileTuning.settleMs = 0;
    expect(tilesSplit()).toBe(false); // nothing is rescaled
    tileTuning.rescaleStops = 2;
    expect(tilesSplit()).toBe(true);
    tileTuning.split = false;
    expect(tilesSplit()).toBe(false);
  });

  it('draws the unlit part with the tile (sRGB 8-bit, tile size), only when an adaptation is known', () => {
    const c = new MinimapTileCache();
    const a = splitFrame({ adapt: 1 });
    run(c, a.f, 0, 100);
    expect(a.displays).toHaveLength(1);
    const d = a.displays[0] as THREE.WebGLRenderTarget;
    expect(d).toBeInstanceOf(THREE.WebGLRenderTarget);
    expect(d.width).toBe(128);
    expect(d.texture.type).toBe(THREE.UnsignedByteType);
    expect(d.texture.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(c.renderedSplit).toBe(1);
    const u = quadOf(c);
    expect(u.uSplit.value).toBe(1);
    expect(u.tDisp.value).toBe(d.texture);
    // no adaptation (tile adaptation off): no unlit part
    const c2 = new MinimapTileCache();
    const b = splitFrame({});
    run(c2, b.f, 0, 100);
    expect(b.displays).toEqual([undefined]);
    expect(quadOf(c2).uSplit.value).toBe(0);
  });

  it('a split tile is not drawn again at a settled quarter stop: its quad rescales it', () => {
    const c = new MinimapTileCache();
    run(c, frame({ adapt: 1 }), 0, 1000);
    expect(run(c, frame({ adapt: 2, settled: true }), 1000, 3000)).toBe(0);
    expect(quadOf(c).uScale.value).toBeCloseTo(2);
    // past the rescale range (half-float range) it is drawn again
    expect(run(c, frame({ adapt: 2 ** (SETTLE_RESCALE_STOPS + 0.5), settled: false }), 4000, 1000)).toBe(1);
    expect(quadOf(c).uScale.value).toBe(1);
  });

  it('switched off, split tiles show as one image and take the quarter-stop re-draw again', () => {
    const c = new MinimapTileCache();
    run(c, frame({ adapt: 1 }), 0, 1000);
    tileTuning.split = false;
    expect(quadOf(c).uSplit.value).toBe(0);
    const s = splitFrame({ adapt: 2, settled: true });
    expect(run(c, s.f, 1000, 1000)).toBe(1);
    expect(s.displays).toEqual([undefined]); // its unlit part dropped
    expect(quadOf(c).uSplit.value).toBe(0);
  });

  it('a tile with map emissive (not in the unlit part) keeps the settled quarter-stop re-draw', () => {
    const c = new MinimapTileCache();
    run(c, splitFrame({ adapt: 1, residual: true }).f, 0, 1000);
    expect(c.renderedSplit).toBe(1);
    expect(c.renderedExact).toBe(0);
    expect(quadOf(c).uSplit.value).toBe(1); // its caps still rescale right meanwhile
    expect(run(c, frame({ adapt: 2, settled: false }), 1000, 1000)).toBe(0);
    expect(run(c, frame({ adapt: 2, settled: true }), 2000, 1000)).toBe(1);
  });

  it('a render that drew no unlit part (no caps) leaves no stale unlit part in use', () => {
    const c = new MinimapTileCache();
    run(c, frame({ adapt: 1 }), 0, 100);
    expect(quadOf(c).uSplit.value).toBe(1);
    const f = frame({ adapt: 1, epoch: 2, renderTile: () => ({ display: false, residual: false }) });
    expect(run(c, f, 1000, 300)).toBe(1);
    expect(quadOf(c).uSplit.value).toBe(0);
    expect(
      tileStaleWhy(frame({ adapt: 2, epoch: 2 }), { ix: 0, iy: 0, epoch: 2, adapt: 1, split: false }),
    ).toBe('adapt');
  });

  it('tileStaleWhy: a split tile goes stale for its content or past the rescale only', () => {
    const t = { ix: 0, iy: 0, epoch: 1, adapt: 1, split: true };
    expect(tileStaleWhy(frame({ adapt: 2, settled: true }), t)).toBeNull();
    expect(tileStaleWhy(frame({ epoch: 2, adapt: 1 }), t)).toBe('epoch');
    expect(tileStaleWhy(frame({ adapt: 2 ** 3.5 }), t)).toBe('adapt');
    expect(tileStaleWhy(frame({ adapt: 2, settled: true }), { ...t, split: false })).toBe('adapt');
  });

  it('a per-tile epoch with a fraction (paused motion phase) makes the tile stale', () => {
    const c = new MinimapTileCache();
    let frac = 0;
    const f = frame({ tileEpoch: () => frac });
    run(c, f, 0, 100);
    expect(run(c, f, 1000, 1000)).toBe(0);
    frac = 0.01;
    expect(run(c, f, 2000, 300)).toBe(1);
  });
});
