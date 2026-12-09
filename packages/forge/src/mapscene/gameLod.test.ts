import { describe, expect, it } from 'vitest';
import type { DecodedMesh } from '../contracts';
import { parseLodSelector } from '../world/scan';
import { mergeParts } from './merge';
import { gameLodFactors, packDecodedMesh, scaledRadius } from './pack';

/** A real LOD selector payload (Chalet's tree preset, 0x4C8AE0A78): ratio / distance / ? per LOD. */
const TREE_SELECTOR = Uint8Array.from(
  (
    '36 94 0c 15 03 00 00 00 00 00 f8 fb 00 00 00 00 ab 58 77 58 00 00 80 3f 00 00 80 40 00 00 00 40 ' +
    '01 00 f8 fb 00 00 00 00 ab 58 77 58 c3 f5 a8 3e 00 00 00 41 00 00 40 40 ' +
    '02 00 f8 fb 00 00 00 00 ab 58 77 58 00 00 00 3e 00 00 80 41 00 00 80 40 01 01'
  )
    .split(' ')
    .map((h) => Number.parseInt(h, 16)),
);

/** A strip of `n` quads (2n triangles) along x; LOD k keeps the first `tris[k]` triangles. */
function stripMesh(tris: number[]): DecodedMesh {
  const n = Math.max(...tris) / 2;
  const positions = new Float32Array((n + 1) * 2 * 3);
  for (let i = 0; i <= n; i++) {
    positions.set([i, 0, 0], i * 6);
    positions.set([i, 1, 0], i * 6 + 3);
  }
  const all: number[] = [];
  for (let i = 0; i < n; i++) all.push(i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 1, i * 2 + 2, i * 2 + 3);
  const indices: number[] = [];
  const lods = tris.map((t) => {
    const start = indices.length;
    indices.push(...all.slice(0, t * 3));
    return { submeshes: [{ start, count: t * 3, slot: 0 }] };
  });
  return {
    uid: 1n,
    vertexCount: (n + 1) * 2,
    positions,
    indices: Uint32Array.from(indices),
    lods,
    bounds: { min: [0, 0, 0], max: [n, 1, 0] },
  };
}

const PACK = { maxLods: 4, lodScale: 12, minLodDistance: 10 };
const stats = () => ({ degenerate: 0, outOfRange: 0, prunedLods: 0 });

describe('game LOD selector', () => {
  it('parses ratio and switch distance per LOD', () => {
    const sel = parseLodSelector(TREE_SELECTOR);
    expect(sel?.map((x) => x.distance)).toEqual([4, 8, 16]);
    expect(sel?.map((x) => Math.round(x.ratio * 100) / 100)).toEqual([1, 0.33, 0.13]);
    // an unknown layout is rejected
    const bad = TREE_SELECTOR.slice();
    bad[10] = 0;
    expect(parseLodSelector(bad)).toBeUndefined();
  });

  it('maps the selector onto the kept LODs: a pruned LOD folds into the one before it', () => {
    // LOD1 has 95 % of LOD0's triangles: pruned; kept LODs come from game LODs 0, 2, 3
    const pm = packDecodedMesh(stripMesh([40, 38, 20, 10]), PACK, stats());
    if (!pm) throw new Error('packs');
    expect(pm.lods.map((l) => l.src)).toEqual([0, 2, 3]);
    // kept LOD0 ends where game LOD1 (pruned) ends; kept LOD1 (game 2) where game LOD2 ends
    expect(gameLodFactors(pm, [3, 6, 10, 15], 0)).toEqual([6, 10]);
    // from a base LOD (backdrop): the LODs from there on
    expect(gameLodFactors(pm, [3, 6, 10, 15], 1)).toEqual([10]);
    // no selector, a selector too short, or a zero distance: none
    expect(gameLodFactors(pm, undefined, 0)).toBeUndefined();
    expect(gameLodFactors(pm, [3], 0)).toBeUndefined();
    expect(gameLodFactors(pm, [3, 0, 10], 0)).toBeUndefined();
  });

  it('gives merged chunks distances (in chunk radii) that keep every part at or finer than its own LOD', () => {
    const pm = packDecodedMesh(stripMesh([8, 4]), PACK, stats());
    if (!pm) throw new Error('packs');
    const at = (x: number) => Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1]);
    const parts = [0, 20].map((x) => ({
      mesh: pm,
      matrix: at(x),
      det: 1,
      slot: 0,
      baseLod: 0,
      lodDistances: [3, 6],
    }));
    const [chunk] = mergeParts(parts, 1 << 16, 'm');
    const r = scaledRadius(pm.bounds, at(0));
    const R = Math.hypot(24, 1, 0) / 2; // chunk bounds 24 × 1 × 0
    const off = Math.hypot(2 - 12, 0.5 - 0.5); // each part's centre from the chunk centre
    expect(chunk.gameLod?.length).toBe(1);
    expect(chunk.gameLod?.[0]).toBeCloseTo((3 * r + off) / R, 4);
    // a part without a selector: the chunk keeps the builder's distances only
    const [plain] = mergeParts([parts[0], { ...parts[1], lodDistances: undefined }], 1 << 16, 'm');
    expect(plain.gameLod).toBeUndefined();
  });
});
