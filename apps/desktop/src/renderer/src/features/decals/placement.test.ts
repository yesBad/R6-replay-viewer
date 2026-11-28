import type { MapTexture, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ConformJob, conformCells, conformDecal, type RaycastFn } from './conform';
import {
  atlasCell,
  decalFrame,
  frameMatrix,
  framePoint,
  referenceAxis,
  SURFACE_LIFT,
  seedAngle,
} from './frame';
import { planDecalMaterial } from './material';

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const close = (a: Vec3, b: Vec3, d = 6) => {
  for (let i = 0; i < 3; i++) expect(a[i]).toBeCloseTo(b[i], d);
};

describe('decalFrame', () => {
  it('builds a right-handed orthonormal frame facing the normal, sized by definition × scale', () => {
    for (const n of [
      [1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
      [0.6, 0.8, 0],
      [0.3, -0.2, 0.93],
    ] as Vec3[]) {
      for (const seed of [0, 0x12345678, 0xffffffff]) {
        const f = decalFrame({ pos: [1, 2, 3], normal: n, scale: [1.5, 2], seed }, 0.06);
        const nn = Math.hypot(...n);
        close(f.n, [n[0] / nn, n[1] / nn, n[2] / nn]);
        expect(dot(f.u, f.v)).toBeCloseTo(0, 6);
        expect(dot(f.u, f.n)).toBeCloseTo(0, 6);
        expect(Math.hypot(...f.u)).toBeCloseTo(1, 6);
        close(cross(f.u, f.v), f.n); // quad front (+Z) faces the normal
        expect(f.width).toBeCloseTo(0.09, 6);
        expect(f.height).toBeCloseTo(0.12, 6);
        close(f.center, [1 + f.n[0] * SURFACE_LIFT, 2 + f.n[1] * SURFACE_LIFT, 3 + f.n[2] * SURFACE_LIFT]);
      }
    }
  });

  it('puts the replay tangent on V (scale[1] runs along the shot direction)', () => {
    const f = decalFrame(
      { pos: [0, 0, 0], normal: [0, 0, 1], tangent: [1, 0, 0.2], scale: [1.04, 5.15], seed: 7 },
      1,
    );
    close(f.v, [1, 0, 0]);
    close(f.u, [0, -1, 0]);
    expect(f.height).toBeCloseTo(5.15, 6);
  });

  it('uses world up on walls and +Y on floors at seed angle 0', () => {
    expect(seedAngle(0)).toBe(0);
    close(referenceAxis([1, 0, 0]), [0, 0, 1]);
    close(referenceAxis([0, 0, 1]), [0, 1, 0]);
    close(decalFrame({ pos: [0, 0, 0], normal: [0, 1, 0], scale: [1, 1], seed: 0 }, 1).v, [0, 0, 1]);
  });

  it('the instance matrix maps the unit quad onto the frame', () => {
    const f = decalFrame({ pos: [4, 5, 6], normal: [0.6, 0.8, 0], scale: [1, 1.6], seed: 0xabcdef }, 1.5);
    const m = new THREE.Matrix4().fromArray(Array.from({ length: 16 }, () => 0));
    const arr = new Float32Array(16);
    frameMatrix(f, arr);
    m.fromArray(arr);
    for (const [x, y] of [
      [-0.5, -0.5],
      [0.5, 0.25],
      [0, 0],
    ]) {
      const p = new THREE.Vector3(x, y, 0).applyMatrix4(m);
      close([p.x, p.y, p.z], framePoint(f, x, y), 5);
    }
    const nz = new THREE.Vector3(0, 0, 1).transformDirection(m);
    close([nz.x, nz.y, nz.z], f.n, 5);
  });
});

describe('atlasCell', () => {
  it('picks a seeded cell of the cols × rows grid', () => {
    expect(atlasCell([1, 1], 123)).toEqual([0, 0, 1, 1]);
    const seen = new Set<string>();
    for (let s = 0; s < 64; s++) {
      const c = atlasCell([2, 2], s);
      expect(c[2]).toBe(0.5);
      expect(c[3]).toBe(0.5);
      seen.add(`${c[0]},${c[1]}`);
    }
    expect(seen.size).toBe(4);
    expect(atlasCell([4, 1], 3)).toEqual([0.75, 0, 0.25, 1]);
    expect(atlasCell([0, Number.NaN], 3)).toEqual([0, 0, 1, 1]);
  });
});

/** Ray vs a z = h(x) height field made of horizontal planes (floor with a step). */
function stepFloor(step: (x: number, y: number) => number | null): RaycastFn {
  return (o, d, far) => {
    // only straight-down rays in these tests
    expect(d[2]).toBeCloseTo(-1, 6);
    const h = step(o[0], o[1]);
    if (h === null) return null;
    const dist = o[2] - h;
    return dist >= 0 && dist <= far ? { distance: dist, point: [o[0], o[1], h] } : null;
  };
}

describe('conformDecal', () => {
  const frame = decalFrame({ pos: [0, 0, 0], normal: [0, 0, 1], scale: [1, 1], seed: 0 }, 1);

  it('covers a flat floor completely', () => {
    const g = conformDecal(
      frame,
      1,
      stepFloor(() => 0),
      0.002,
    );
    const n = conformCells(1);
    expect(g?.triangles).toBe(n * n * 2);
    expect(g?.dropped).toBe(0);
    expect(g?.hits).toBe((n + 1) ** 2);
    for (let k = 2; k < (g?.positions.length ?? 0); k += 3) expect(g?.positions[k]).toBeCloseTo(0.002, 5);
  });

  it('cuts at an edge (rays that miss) and across a step', () => {
    const edge = conformDecal(
      frame,
      1,
      stepFloor((x) => (x < 0.05 ? 0 : null)),
      0.002,
    );
    expect(edge && edge.triangles > 0 && edge.dropped > 0).toBe(true);
    const step = conformDecal(
      frame,
      1,
      stepFloor((x) => (x < 0.05 ? 0 : -0.3)),
      0.002,
    );
    expect(step?.dropped).toBeGreaterThan(0);
    // both sides still drawn (on their own level)
    const zs = new Set(
      Array.from(step?.positions ?? [])
        .filter((_, i) => i % 3 === 2)
        .map((z) => z.toFixed(3)),
    );
    expect(zs).toEqual(new Set(['0.002', '-0.298']));
  });

  it('resumes across frames within a time budget and gives the same result', () => {
    const job = new ConformJob(frame, 1, 0.002);
    let clock = 0;
    let rays = 0;
    const ray: RaycastFn = (o, d, far) => {
      rays++;
      clock += 0.1; // 0.1 ms per ray
      return stepFloor(() => 0)(o, d, far);
    };
    let frames = 0;
    while (!job.step(ray, clock + 3, () => clock)) frames++;
    expect(frames).toBeGreaterThan(2);
    expect(rays).toBe(job.rays);
    expect(job.result()?.triangles).toBe(
      conformDecal(
        frame,
        1,
        stepFloor(() => 0),
        0.002,
      )?.triangles,
    );
  });

  it('treats something in front of the surface as a miss, and gives up with no hits', () => {
    const occl = conformDecal(
      frame,
      1,
      stepFloor(() => 0.2),
      0.002,
    );
    expect(occl).toBeNull();
    expect(conformDecal(frame, 1, () => null, 0.002)).toBeNull();
  });
});

describe('planDecalMaterial', () => {
  const tex = (format: MapTexture['format']): MapTexture =>
    ({ id: 0, uri: 'x', format, width: 4, height: 4, srgb: true, mips: [] }) as unknown as MapTexture;
  const mat = (o: object) => ({
    id: 0,
    uid: '1',
    color: [1, 1, 1, 1] as [number, number, number, number],
    alphaMode: 'blend' as const,
    ...o,
  });

  it('chooses albedo / mask / tint shading from the definition and textures', () => {
    expect(
      planDecalMaterial({ tinted: false }, mat({ albedo: 0, normal: 1 }), [tex('bc3'), tex('bc5')]),
    ).toMatchObject({
      map: 0,
      normal: 1,
      shading: 'albedo',
    });
    expect(planDecalMaterial({ tinted: true }, mat({ albedo: 0 }), [tex('bc1')])?.shading).toBe('tint-luma');
    expect(planDecalMaterial({ tinted: true }, mat({ albedo: 0 }), [tex('bc3')])?.shading).toBe('tint');
    expect(planDecalMaterial({ tinted: false }, mat({ mask: 0 }), [tex('bc3')])?.shading).toBe('mask');
    expect(planDecalMaterial({ tinted: false }, mat({ normal: 0 }), [tex('bc5')])).toBeUndefined();
    expect(planDecalMaterial({ tinted: false }, undefined, [])).toBeUndefined();
  });

  it('alpha-tests masked materials at their cutoff only', () => {
    expect(
      planDecalMaterial({ tinted: false }, mat({ albedo: 0, alphaMode: 'mask', alphaCutoff: 0.5 }), [
        tex('bc3'),
      ])?.alphaTest,
    ).toBe(0.5);
    expect(
      planDecalMaterial({ tinted: false }, mat({ albedo: 0, alphaMode: 'mask', alphaCutoff: 0 }), [
        tex('bc3'),
      ])?.alphaTest,
    ).toBeLessThan(0.01);
  });
});
