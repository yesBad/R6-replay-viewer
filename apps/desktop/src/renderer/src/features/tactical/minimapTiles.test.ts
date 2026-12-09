import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_NEW_PER_FRAME,
  MAX_TILES,
  MinimapTileCache,
  STALE_REFRESH_MS,
  TILE_M,
  type TileFrame,
  tilePixels,
  tilesAround,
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
    renderTile: (_t, x0, y0) => {
      renders.push(`${x0 / TILE_M},${y0 / TILE_M}`);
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
