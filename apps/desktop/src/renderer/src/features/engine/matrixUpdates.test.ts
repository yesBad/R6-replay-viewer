import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installChangeOnlyMatrices } from './matrixUpdates';

const pos = (o: THREE.Object3D) => new THREE.Vector3().setFromMatrixPosition(o.matrixWorld);

function graph() {
  const scene = new THREE.Scene();
  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2;
  scene.add(world);
  const map = new THREE.Group();
  world.add(map);
  const meshes = [1, 2, 3].map((x) => {
    const m = new THREE.Mesh();
    m.matrixAutoUpdate = false;
    m.matrix.makeTranslation(x, 0, 0);
    map.add(m);
    return m;
  });
  return { scene, world, map, meshes };
}

afterEach(() => installChangeOnlyMatrices(false));

describe('change-only matrix updates', () => {
  it('stock three recomputes every descendant of an auto-updating group on every update', () => {
    installChangeOnlyMatrices(false);
    const { scene, meshes } = graph();
    scene.updateMatrixWorld();
    const spy = vi.spyOn(THREE.Matrix4.prototype, 'multiplyMatrices');
    scene.updateMatrixWorld();
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(meshes.length + 2);
    spy.mockRestore();
  });

  it('nothing moved: no world matrix is recomputed', () => {
    installChangeOnlyMatrices(true);
    const { scene, meshes } = graph();
    scene.updateMatrixWorld();
    expect(pos(meshes[1]).x).toBeCloseTo(2);
    expect(pos(meshes[1]).z).toBeCloseTo(0);
    const spy = vi.spyOn(THREE.Matrix4.prototype, 'multiplyMatrices');
    scene.updateMatrixWorld();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('a moved ancestor recomputes its subtree; a flagged leaf recomputes alone', () => {
    installChangeOnlyMatrices(true);
    const { scene, world, meshes } = graph();
    scene.updateMatrixWorld();
    world.scale.set(-1, 1, 1);
    scene.updateMatrixWorld();
    expect(pos(meshes[2]).x).toBeCloseTo(-3);
    meshes[0].matrix.makeTranslation(9, 0, 0);
    meshes[0].matrixWorldNeedsUpdate = true;
    const spy = vi.spyOn(THREE.Matrix4.prototype, 'multiplyMatrices');
    scene.updateMatrixWorld();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(pos(meshes[0]).x).toBeCloseTo(-9);
  });

  it('an object moved to another parent with the same local matrix gets the new parent frame', () => {
    installChangeOnlyMatrices(true);
    const { scene, world, meshes } = graph();
    const other = new THREE.Group();
    other.position.set(0, 0, 100);
    scene.add(other);
    scene.updateMatrixWorld();
    other.add(meshes[0]);
    scene.updateMatrixWorld();
    expect(pos(meshes[0]).z).toBeCloseTo(100);
    expect(pos(meshes[0]).x).toBeCloseTo(1);
    // attach keeps the world position
    world.attach(meshes[0]);
    scene.updateMatrixWorld();
    expect(pos(meshes[0]).z).toBeCloseTo(100);
  });

  it('a flag set before updateMatrix survives an unchanged compose', () => {
    installChangeOnlyMatrices(true);
    const o = new THREE.Object3D();
    o.updateMatrix();
    o.matrixWorldNeedsUpdate = true;
    o.updateMatrix();
    expect(o.matrixWorldNeedsUpdate).toBe(true);
    o.matrixWorldNeedsUpdate = false;
    o.updateMatrix();
    expect(o.matrixWorldNeedsUpdate).toBe(false);
    o.position.x = 1;
    o.updateMatrix();
    expect(o.matrixWorldNeedsUpdate).toBe(true);
  });

  it('off restores the stock methods', () => {
    const stock = THREE.Object3D.prototype.updateMatrix;
    installChangeOnlyMatrices(true);
    expect(THREE.Object3D.prototype.updateMatrix).not.toBe(stock);
    installChangeOnlyMatrices(false);
    expect(THREE.Object3D.prototype.updateMatrix).toBe(stock);
  });
});
