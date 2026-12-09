import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { programSort, programSortFlags } from './EngineSort';

describe('programSort', () => {
  it('groups opaque draws by program before material id, render order first', () => {
    const programs = new Map<THREE.Material, number>();
    const renderer = {
      properties: { get: (m: THREE.Material) => ({ currentProgram: { id: programs.get(m) ?? 0 } }) },
    } as unknown as THREE.WebGLRenderer;
    const mats = [0, 1, 2, 3].map(() => new THREE.MeshStandardMaterial());
    // material ids ascending, programs alternating
    for (const [i, m] of mats.entries()) programs.set(m, i % 2 === 0 ? 5 : 9);
    const item = (m: THREE.Material, id: number, renderOrder = 0, z = 0) => ({
      groupOrder: 0,
      renderOrder,
      material: m,
      z,
      id,
    });
    const sort = programSort(renderer);
    const list = [
      item(mats[0], 1),
      item(mats[1], 2),
      item(mats[2], 3),
      item(mats[3], 4),
      item(mats[1], 5, -1),
    ];
    list.sort(sort);
    expect(list.map((i) => i.id)).toEqual([5, 1, 3, 2, 4]);
    // same material: near to far
    const near = [item(mats[0], 1, 0, 9), item(mats[0], 2, 0, 3)].sort(sort);
    expect(near.map((i) => i.id)).toEqual([2, 1]);
    programSortFlags.on = false;
    list.sort(sort);
    expect(list.map((i) => i.id)).toEqual([5, 1, 2, 3, 4]);
    programSortFlags.on = true;
  });
});
