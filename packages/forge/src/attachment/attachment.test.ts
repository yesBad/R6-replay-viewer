import { describe, expect, it } from 'vitest';
import type { LodGeometry } from '../character/glb';
import type { SkeletonRecord } from '../character/records';
import {
  bakeColumnMajor,
  groupShape,
  isIdMaterial,
  isLensGroup,
  isTubeGroup,
  mountOf,
  mul4,
  quadUvMap,
  xformMatrix,
} from './build';
import { isNoneName, magnificationOf, NODE, recordStrings, sightCategory } from './records';
import { mergeSkeletons, mountInWeapon, nodesInMount } from './resolve';
import { xapply, xcompose, xinverse } from './xform';

function tagged(...strings: string[]): Uint8Array {
  const parts: number[] = [0xcc, 0x9c, 0xec, 0xd0, 0, 0, 0, 0];
  for (const s of strings) {
    const b = new TextEncoder().encode(s);
    const h = new Uint8Array(8);
    const d = new DataView(h.buffer);
    d.setUint32(0, 0x5fc9ce4d, true);
    d.setUint32(4, b.length, true);
    parts.push(...h, ...b, 0, 0, 0);
  }
  return Uint8Array.from(parts);
}

function geo(positions: number[], normals: number[], uv?: number[]): LodGeometry {
  const n = positions.length / 3;
  const p = new Float32Array(positions);
  const g: LodGeometry = {
    vertexCount: n,
    positions: p,
    normals: new Float32Array(normals),
    uv0: uv ? new Float32Array(uv) : undefined,
    source: new Uint32Array(n),
    groups: [{ slot: 0, indices: Uint32Array.from({ length: n }, (_, i) => i) }],
    triangles: Math.floor(n / 3),
    bounds: { min: [0, 0, 0], max: [0, 0, 0] },
  };
  return g;
}

function node(hash: number, p: [number, number, number], q: [number, number, number, number] = [0, 0, 0, 1]) {
  return { uid: BigInt(hash), hash, modelPos: p, modelRot: q, localPos: p, localRot: q, hasTransform: true };
}

describe('attachment records', () => {
  it('reads tagged strings (length = characters, no NUL)', () => {
    expect(recordStrings(tagged('EosHolo', '', 'Description'))).toEqual(['EosHolo', 'Description']);
    expect(recordStrings(tagged('SCOPE 2.5x B [PLACEHOLDER]'))).toEqual(['SCOPE 2.5x B [PLACEHOLDER]']);
  });

  it('maps categories and magnification from the names', () => {
    expect(sightCategory('Magnifying')).toBe('magnifying');
    expect(sightCategory('Non-Magnifying')).toBe('nonMagnifying');
    expect(sightCategory('IRON SIGHT [PLACEHOLDER]')).toBe('iron');
    expect(sightCategory('Foo')).toBeUndefined();
    expect(magnificationOf('SCOPE 2.5x B [PLACEHOLDER]', 'magnifying')).toBe(2.5);
    expect(magnificationOf('SCOPE 3.5x A', 'magnifying')).toBe(3.5);
    expect(magnificationOf('EosHolo', 'nonMagnifying')).toBe(1);
    expect(magnificationOf('Mystery', 'magnifying')).toBeUndefined();
    expect(isNoneName('REMOVE')).toBe(true);
    expect(isNoneName('Suppressor')).toBe(false);
  });
});

describe('attachment geometry', () => {
  it('classifies lens, tube and ID materials', () => {
    // a 3 cm window at y = 0.02 facing −Y
    const lens = geo(
      [-0.015, 0.02, 0.03, 0.015, 0.02, 0.03, 0.015, 0.02, 0.06],
      [0, -1, 0, 0, -1, 0, 0, -1, 0],
    );
    const s = groupShape(lens, lens.groups[0].indices);
    const glass = { color: [0.13, 0.16, 0.18, 1] as [number, number, number, number] };
    const id = { color: [0.07, 1, 1, 1] as [number, number, number, number] };
    expect(isIdMaterial(id)).toBe(true);
    expect(isIdMaterial(glass)).toBe(false);
    expect(isIdMaterial({ ...id, albedo: 5n })).toBe(false);
    expect(isLensGroup(s, glass)).toBe(true);
    expect(isLensGroup(s, id)).toBe(false);
    expect(isLensGroup(s, { ...glass, albedo: 1n })).toBe(false);
    // the same group but deep along Y (a tube wall) is no lens; black + deep + side-facing = tube
    const tube = geo([0.02, -0.01, 0.03, 0.02, 0.12, 0.03, 0.02, 0.12, 0.05], [-1, 0, 0, -1, 0, 0, -1, 0, 0]);
    const ts = groupShape(tube, tube.groups[0].indices);
    expect(isLensGroup(ts, glass)).toBe(false);
    expect(isTubeGroup(ts, { color: [0, 0, 0, 1] })).toBe(true);
    expect(isTubeGroup(ts, glass)).toBe(false);
  });

  it('fits the affine uv map of a reticle quad', () => {
    // 6 × 12 mm quad, u along +x, v along +z (game 2.5x layout)
    const q = geo(
      [-0.003, 0.04, 0.027, 0.003, 0.04, 0.027, 0.003, 0.04, 0.039, -0.003, 0.04, 0.039],
      [0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0],
      [0, 0, 1, 0, 1, 1, 0, 1],
    );
    const s = groupShape(q, q.groups[0].indices);
    const m = quadUvMap(q, q.groups[0].indices, s.min);
    expect(m).toBeDefined();
    if (!m) return;
    expect(m.origin[0]).toBeCloseTo(0, 5);
    expect(m.origin[1]).toBeCloseTo(0, 5);
    expect(m.du[0]).toBeCloseTo(1 / 0.006, 1);
    expect(m.dv[1]).toBeCloseTo(1 / 0.012, 1);
    expect(m.du[1]).toBeCloseTo(0, 5);
  });

  it('bakes column-major inverse binds and composes rigid transforms', () => {
    const g = geo([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 0, 1, 0, 0, 1, 0, 0, 1]);
    // translate by (0, 0.1, 0.2) after a 90° turn about Z
    const m = xformMatrix({ p: [0, 0.1, 0.2], q: [0, 0, Math.SQRT1_2, Math.SQRT1_2] });
    bakeColumnMajor(g, m);
    expect(g.positions[3]).toBeCloseTo(0, 5);
    expect(g.positions[4]).toBeCloseTo(1.1, 5);
    expect(g.positions[5]).toBeCloseTo(0.2, 5);
    expect(g.bounds.max[1]).toBeCloseTo(1.1, 5);
    const a = {
      p: [1, 2, 3] as [number, number, number],
      q: [0, 0, Math.SQRT1_2, Math.SQRT1_2] as [number, number, number, number],
    };
    const back = xcompose(xinverse(a), a);
    expect(back.p.map((x) => Math.abs(x) < 1e-9)).toEqual([true, true, true]);
    expect(xapply(a, [1, 0, 0])[1]).toBeCloseTo(3, 6);
    const id = mul4(xformMatrix(a), xformMatrix(xinverse(a)));
    expect(id[0]).toBeCloseTo(1, 6);
    expect(id[12]).toBeCloseTo(0, 6);
  });

  it('picks the mount from the bindings, skipping magazine rounds', () => {
    const bone = (hash: number) => ({ hash, inverseBind: [] });
    expect(
      mountOf(
        [
          { bones: [bone(NODE.bullets)], materialUids: [] },
          { bones: [bone(NODE.magazine)], materialUids: [] },
        ],
        'magazine',
      ),
    ).toBe(NODE.magazine);
    expect(mountOf([{ bones: [], materialUids: [] }], 'sight')).toBe(NODE.sightMount);
  });
});

describe('attachment skeletons', () => {
  const weapon: SkeletonRecord = {
    declaredCount: 3,
    nodes: [
      node(NODE.weaponRoot, [0, 0, 0]),
      node(NODE.sightMount, [0, 0.0725, 0.1459]),
      node(NODE.barrelMount, [0, 0.4149, 0.1099]),
    ],
  };
  // a sub-skeleton rooted at the sight mount (authored at the origin) with a child
  const sub: SkeletonRecord = {
    declaredCount: 2,
    nodes: [node(NODE.sightMount, [0, 0, 0]), node(0x1234, [0, 0.01, 0.02])],
  };
  // a pistol's second skeleton: weapon root + the iron aim node
  const iron: SkeletonRecord = {
    declaredCount: 2,
    nodes: [node(NODE.weaponRoot, [0, 0, 0]), node(NODE.aim, [0, 0.163, 0.1])],
  };

  it('merges sub-skeletons through shared nodes into the weapon frame', () => {
    const m = mergeSkeletons([sub, weapon, iron]);
    expect(m.get(NODE.sightMount)?.p).toEqual([0, 0.0725, 0.1459]); // the weapon-rooted one wins
    const child = m.get(0x1234)?.p ?? [0, 0, 0];
    expect(child[1]).toBeCloseTo(0.0825, 6);
    expect(child[2]).toBeCloseTo(0.1659, 6);
    expect(m.get(NODE.aim)?.p).toEqual([0, 0.163, 0.1]);
  });

  it('expresses attachment nodes in the mount frame', () => {
    // long-gun iron item: skeleton in the weapon frame
    const sk: SkeletonRecord = {
      declaredCount: 3,
      nodes: [
        node(NODE.weaponRoot, [0, 0, 0]),
        node(NODE.ironMount, [0, 0.66, 0.1]),
        node(NODE.aim, [0, 0.6588, 0.1319]),
      ],
    };
    const n = nodesInMount([sk], NODE.ironMount);
    const aim = n.get(NODE.aim)?.p ?? [0, 0, 0];
    expect(aim[1]).toBeCloseTo(-0.0012, 6);
    expect(aim[2]).toBeCloseTo(0.0319, 6);
    expect(mountInWeapon([sk], NODE.ironMount)?.p).toEqual([0, 0.66, 0.1]);
    expect(mountInWeapon([sub], NODE.sightMount)).toBeUndefined();
  });
});
