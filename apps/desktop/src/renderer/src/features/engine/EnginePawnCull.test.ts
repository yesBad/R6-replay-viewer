/** Player-model frustum culling (EnginePawnCull.ts). */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { PawnCull } from './EnginePawnCull';

/**
 * Pawns under a plain world root (the sphere centre is 1 m along each pawn's local Z, here towards the
 * camera). Camera at the origin looking along -Z: 70° vertical fov at 16:9 is 51.2° each side, so at 9 m
 * the view is 11.2 m wide each side and the side planes lean 51.2° (cos 0.626).
 */
function setup() {
  const world = new THREE.Group();
  const characters = new THREE.Group();
  characters.name = 'characters';
  world.add(characters);
  const pawn = (i: number, x: number, z: number) => {
    const p = new THREE.Group();
    p.name = `pawn${i}`;
    p.userData.playerIndex = i;
    p.position.set(x, 0, z);
    p.add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.8, 0.5)));
    characters.add(p);
    return p;
  };
  const pawns = [
    pawn(0, 0, -10), // ahead
    pawn(1, 0, 10), // behind
    pawn(2, -13.5, -10), // feet just outside the left edge, sphere 1.4 m from its plane: kept
    pawn(3, -20, -10), // 5.5 m outside: hidden
  ];
  const other = new THREE.Group(); // not a pawn: never touched
  characters.add(other);
  world.updateMatrixWorld(true);
  const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 500);
  cam.lookAt(0, 0, -1);
  cam.updateMatrixWorld();
  return { world, characters, pawns, other, cam };
}

describe('PawnCull', () => {
  it('hides only pawns whose sphere is entirely outside the frustum, for one render', () => {
    const { world, pawns, other, cam } = setup();
    const c = new PawnCull();
    expect(c.apply(cam, world, false)).toBe(true);
    expect(pawns.map((p) => p.visible)).toEqual([true, false, true, false]);
    expect(other.visible).toBe(true);
    expect(c.stats).toMatchObject({ pawns: 4, hidden: 2, renders: 1 });
    c.restore();
    expect(pawns.every((p) => p.visible)).toBe(true);
  });

  it('follows the world scale', () => {
    const { world, pawns, cam } = setup();
    // everything twice as far: pawn 2's sphere is 2.9 m from the plane, inside the doubled 5 m radius
    world.scale.setScalar(2);
    world.updateMatrixWorld(true);
    const c = new PawnCull();
    c.apply(cam, world, false);
    expect(pawns.map((p) => p.visible)).toEqual([true, false, true, false]);
    c.restore();
  });

  it('does nothing when disabled, during a shadow refresh, or with hidden or missing characters', () => {
    const { world, characters, pawns, cam } = setup();
    const c = new PawnCull();
    expect(c.apply(cam, world, true)).toBe(false);
    c.enabled = false;
    expect(c.apply(cam, world, false)).toBe(false);
    c.enabled = true;
    characters.visible = false;
    expect(c.apply(cam, world, false)).toBe(false);
    expect(c.apply(cam, new THREE.Group(), false)).toBe(false);
    expect(pawns.every((p) => p.visible)).toBe(true);
  });

  it('leaves pawns that were already hidden hidden', () => {
    const { world, pawns, cam } = setup();
    pawns[1].visible = false;
    pawns[3].visible = false;
    const c = new PawnCull();
    expect(c.apply(cam, world, false)).toBe(false);
    c.restore();
    expect(pawns[1].visible).toBe(false);
  });
});
