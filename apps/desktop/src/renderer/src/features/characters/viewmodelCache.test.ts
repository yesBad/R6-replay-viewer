/** Unit 115: the viewmodel keeps the arms rigs and weapon builds it made (`vmCacheFlags`). */
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoadedCharacter, LoadedWeapon } from './assets';
import { WeaponHolder } from './character';
import { resolveSkeleton } from './skeleton';
import { Viewmodel, VM_RIG_CACHE, vmCacheFlags } from './viewmodel';

function weapon(uid: string, decorate?: LoadedWeapon['decorate']): LoadedWeapon {
  return {
    slot: 2,
    itemUid: uid,
    part: {
      rigid: [
        {
          geometry: new THREE.BoxGeometry(),
          material: new THREE.MeshStandardMaterial(),
          matrix: new THREE.Matrix4(),
        },
      ],
      skinned: [],
    },
    offset: [0, 0, 0],
    muzzle: [0, 0.5, 0],
    sightHeight: 0.05,
    decorate,
  } as unknown as LoadedWeapon;
}

const meshes = (h: WeaponHolder) => h.group.children.filter((o) => (o as THREE.Mesh).isMesh) as THREE.Mesh[];

describe('WeaponHolder keep (unit 115)', () => {
  it('switching back reattaches the kept build: no new clone, nothing disposed', () => {
    const h = new WeaponHolder(
      true,
      (m) => m.clone(),
      1000,
      () => 4,
    );
    const a = weapon('a');
    const b = weapon('b');
    h.set('rifle', a);
    const [meshA] = meshes(h);
    const matA = meshA.material as THREE.Material;
    const dispose = vi.spyOn(matA, 'dispose');
    h.set('rifle', b);
    expect(meshes(h)).not.toContain(meshA);
    h.set('rifle', a);
    expect(meshes(h)).toEqual([meshA]);
    expect(h.builds).toBe(2);
    expect(dispose).not.toHaveBeenCalled();
    expect(h.keptBuilds).toBe(1); // b
    // the info comes back with the build
    expect(h.info.muzzle).toEqual([0, 0.5, 0]);
  });

  it('the key names the model: another source object with the same key reuses the kept build', () => {
    const h = new WeaponHolder(
      true,
      (m) => m.clone(),
      1000,
      () => 4,
    );
    h.set('rifle', weapon('a'));
    const [mesh] = meshes(h);
    const dispose = vi.spyOn(mesh.material as THREE.Material, 'dispose');
    h.set('rifle', weapon('b'));
    h.set('rifle', weapon('a')); // another player's copy of the same weapon
    expect(meshes(h)).toEqual([mesh]);
    expect(h.builds).toBe(2);
    expect(dispose).not.toHaveBeenCalled();
    // a new round drops the kept builds (its replay weapons are composed anew)
    h.forget();
    expect(h.keptBuilds).toBe(0);
  });

  it('keeps at most `keep` builds; dropped ones run their decoration undo and dispose', () => {
    const undo = vi.fn();
    const decorate = vi.fn(() => undo);
    const h = new WeaponHolder(
      true,
      (m) => m.clone(),
      1000,
      () => 1,
    );
    const a = weapon('a', decorate);
    h.set('rifle', a);
    const matA = meshes(h)[0].material as THREE.Material;
    const dispose = vi.spyOn(matA, 'dispose');
    h.set('rifle', weapon('b'));
    expect(undo).not.toHaveBeenCalled(); // kept
    h.set('rifle', weapon('c')); // a is the least recently used of two
    expect(undo).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(h.keptBuilds).toBe(1);
    h.dispose();
    expect(h.keptBuilds).toBe(0);
  });

  it('keep 0 rebuilds and disposes on every change (the third-person holders, the switch off)', () => {
    const h = new WeaponHolder(false, (m) => m.clone(), 0);
    const a = weapon('a');
    h.set('rifle', a);
    const mat = meshes(h)[0].material as THREE.Material;
    const dispose = vi.spyOn(mat, 'dispose');
    h.set('rifle', weapon('b'));
    h.set('rifle', a);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(h.builds).toBe(3);
    expect(h.keptBuilds).toBe(0);
  });

  it("'none' hides the weapon and a switch back restores it", () => {
    const h = new WeaponHolder(
      true,
      (m) => m.clone(),
      1000,
      () => 4,
    );
    const a = weapon('a');
    h.set('rifle', a);
    const [m] = meshes(h);
    h.set('none');
    expect(h.group.children).toHaveLength(0);
    h.set('rifle', a);
    expect(meshes(h)).toEqual([m]);
    expect(h.builds).toBe(1);
  });
});

function character(hero: string): LoadedCharacter {
  return { heroName: hero, skeleton: resolveSkeleton(), weapons: [] } as unknown as LoadedCharacter;
}

describe('Viewmodel arms (unit 115)', () => {
  afterEach(() => {
    vmCacheFlags.on = true;
  });

  it('a follow switch back to an operator reuses its arms rig', () => {
    const vm = new Viewmodel();
    const a = character('A');
    const b = character('B');
    const tint = new THREE.Color(1, 0, 0);
    vm.configure(a, tint);
    vm.configure(b, tint);
    vm.configure(a, tint);
    vm.configure(b, tint);
    expect(vm.rigBuilds).toBe(2);
    expect(vm.keptRigs).toBe(1);
    vm.dispose();
    expect(vm.keptRigs).toBe(0);
  });

  it('switch off: rebuilt on every change, nothing kept', () => {
    vmCacheFlags.on = false;
    const vm = new Viewmodel();
    const a = character('A');
    const b = character('B');
    const tint = new THREE.Color(1, 1, 1);
    vm.configure(a, tint);
    vm.configure(b, tint);
    vm.configure(a, tint);
    expect(vm.rigBuilds).toBe(3);
    expect(vm.keptRigs).toBe(0);
  });

  it(`keeps at most VM_RIG_CACHE (${VM_RIG_CACHE}) rigs besides the shown one`, () => {
    const vm = new Viewmodel();
    const tint = new THREE.Color(1, 1, 1);
    const chars = Array.from({ length: VM_RIG_CACHE + 5 }, (_, i) => character(`H${i}`));
    for (const c of chars) vm.configure(c, tint);
    expect(vm.keptRigs).toBe(VM_RIG_CACHE);
    // the most recent ones are kept: switching back to the one before the last builds nothing
    const n = vm.rigBuilds;
    vm.configure(chars[chars.length - 2], tint);
    expect(vm.rigBuilds).toBe(n);
    // the oldest was dropped
    vm.configure(chars[0], tint);
    expect(vm.rigBuilds).toBe(n + 1);
  });
});

describe('Viewmodel forget (unit 115)', () => {
  it('forgetHero drops the kept rig of a released operator only', () => {
    const vm = new Viewmodel();
    const tint = new THREE.Color(1, 1, 1);
    const a = character('A');
    vm.configure(a, tint);
    vm.configure(character('B'), tint);
    vm.configure(character('C'), tint);
    expect(vm.keptRigs).toBe(2);
    vm.forgetHero('A');
    expect(vm.keptRigs).toBe(1);
    vm.configure(a, tint);
    expect(vm.rigBuilds).toBe(4);
    vm.forget();
    expect(vm.keptRigs).toBe(0);
  });
});
