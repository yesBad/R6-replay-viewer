import type { Box3, MapBreakable, MapPlacementGroup } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { buildBreakableIndex, guessKind, placementIsProcedural } from './batchingBreakables';

const view = { buffer: 0, byteOffset: 0, byteLength: 64 };
const box = (min: [number, number, number], max: [number, number, number]): Box3 => ({ min, max });

function placement(count: number, extra: Partial<MapPlacementGroup> = {}): MapPlacementGroup {
  return {
    mesh: 0,
    materials: [0],
    instances: { ...view, byteLength: 64 * count },
    count,
    kind: 'breakable',
    bounds: box([0, 0, 0], [1, 1, 1]),
    ...extra,
  };
}

/** Instance i of placement pg spans [pg*10 + i, …+1]³ (distinct, easy to check). */
const bounds = (pg: number, i: number): Box3 => box([pg * 10 + i, 0, 0], [pg * 10 + i + 1, 1, 1]);

describe('buildBreakableIndex (manifest table)', () => {
  const placements = [
    placement(1, { kind: 'static' }), // 0: ordinary
    placement(3), // 1: three barricades sharing a mesh
    placement(6, { fragment: true }), // 2: pieces of barricade 0 (4) and 1 (2)
    placement(2, { fragment: true }), // 3: orphan pieces
    placement(1), // 4: soft wall
  ];
  const breakables: MapBreakable[] = [
    {
      id: 10,
      entityUid: '111',
      kind: 'barricade',
      procedural: false,
      intact: [1, 0],
      fragments: [2, 0, 2, 1, 2, 2, 2, 3],
      bounds: box([0, 0, 0], [1, 1, 1]),
    },
    {
      id: 11,
      entityUid: '222',
      kind: 'barricade',
      procedural: false,
      intact: [1, 1],
      fragments: [2, 4, 2, 5],
      bounds: box([0, 0, 0], [1, 1, 1]),
    },
    {
      id: 12,
      entityUid: '333',
      kind: 'wall',
      procedural: true,
      intact: [4, 0, 1, 0, 9, 0, 1, 7], // duplicate (1,0), bad placement 9, bad instance 7
      bounds: box([40, 0, 0], [41, 1, 1]),
    },
  ];
  const idx = buildBreakableIndex({ placements, breakables }, bounds);

  it('maps intact and piece pairs to dense element ids, in piece order', () => {
    expect(idx.source).toBe('manifest');
    expect(idx.objects.map((o) => o.id)).toEqual([10, 11, 12]);
    const [a, b, w] = idx.objects;
    expect(a.intact).toHaveLength(1);
    expect(a.pieces).toHaveLength(4);
    expect(b.pieces).toHaveLength(2);
    expect(w.intact).toHaveLength(1);
    // element → (placement, instance), object, piece
    const e = a.pieces[2];
    expect([idx.elemPlacement[e], idx.elemInstance[e], idx.elemObject[e], idx.elemPiece[e]]).toEqual([
      2, 2, 0, 2,
    ]);
    expect(idx.elemPiece[a.intact[0]]).toBe(-1);
    // per-placement lookup
    expect([...(idx.byPlacement.get(1) ?? [])]).toEqual([a.intact[0], b.intact[0], -1]);
    expect(idx.byPlacement.has(0)).toBe(false);
    expect([...(idx.byPlacement.get(2) ?? [])]).toEqual([...a.pieces, ...b.pieces]);
    expect(idx.byUid.get('222')).toBe(1);
    expect(idx.elemCount).toBe(1 + 4 + 1 + 2 + 1);
  });

  it('counts bad, duplicate and orphan pairs instead of failing', () => {
    expect(idx.issues.duplicatePairs).toBe(1);
    expect(idx.issues.badPairs).toBe(2);
    expect(idx.issues.orphanFragments).toBe(2);
    expect(idx.fragmentPlacements).toEqual(new Set([2, 3]));
  });

  it('flags placements holding procedural objects', () => {
    expect(placementIsProcedural(idx, 4)).toBe(true);
    expect(placementIsProcedural(idx, 1)).toBe(false);
  });
});

describe('buildBreakableIndex (derived, pre-phase-4 scenes)', () => {
  it('groups breakable instances by entity uid, then breakableGroup, then instance', () => {
    const placements = [
      placement(2, { entityUids: ['7', '8'] }),
      placement(1, { entityUids: ['7'] }), // second visual of entity 7
      placement(2, { breakableGroup: 3 }),
      placement(1),
      placement(1, { kind: 'prop' }),
    ];
    const idx = buildBreakableIndex({ placements }, bounds, (m) => m === 5);
    expect(idx.source).toBe('derived');
    expect(idx.objects).toHaveLength(4); // uid 7, uid 8, group 3, lone instance
    const o7 = idx.objects[idx.byUid.get('7') as number];
    expect(o7.intact).toHaveLength(2);
    expect(o7.derived).toBe(true);
    // bounds grow over all the object's instances
    expect(o7.bounds.min[0]).toBe(0);
    expect(o7.bounds.max[0]).toBe(11);
    expect(idx.objects.find((o) => !o.uid && o.intact.length === 2)).toBeDefined();
    expect(idx.byPlacement.has(4)).toBe(false);
  });

  it('guesses wall / floor / glass / prop from the shape', () => {
    expect(guessKind(box([0, 0, 0], [0.2, 3, 2.5]), false)).toEqual({ kind: 'wall', procedural: true });
    expect(guessKind(box([0, 0, 0], [4, 3, 0.25]), false)).toEqual({ kind: 'floor', procedural: true });
    expect(guessKind(box([0, 0, 0], [0.6, 0.6, 0.9]), false)).toEqual({ kind: 'prop', procedural: false });
    expect(guessKind(box([0, 0, 0], [0.02, 1, 1]), true)).toEqual({ kind: 'glass', procedural: false });
  });

  it('is empty for scenes without breakables', () => {
    const idx = buildBreakableIndex({ placements: [placement(2, { kind: 'static' })] }, bounds);
    expect(idx.source).toBe('none');
    expect(idx.elemCount).toBe(0);
  });
});
