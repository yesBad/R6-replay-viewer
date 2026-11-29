import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CharacterMuzzles, type FlashSpriteProvider, nearest, setFlashSpriteProvider } from './muzzle';

/** The characters system's scene: a third-person flash sprite (depth-tested) and a viewmodel one (not). */
function scene() {
  const world = new THREE.Group();
  const chars = new THREE.Group();
  chars.name = 'characters';
  world.add(chars);
  const sprite = (depthTest: boolean, x: number) => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ depthTest }));
    s.name = 'muzzle-flash';
    s.position.set(x, 2, 1.4);
    chars.add(s);
    return s;
  };
  return { world, third: sprite(true, 1), view: sprite(false, 5) };
}

describe('character muzzles (unit 52)', () => {
  it('lists the visible flash sprites and hides only the third-person ones while fx draws the flash', () => {
    const { world, third, view } = scene();
    const m = new CharacterMuzzles();
    const out: [number, number, number][] = [];
    m.collect(world, 0, out);
    expect(out).toEqual([
      [1, 2, 1.4],
      [5, 2, 1.4],
    ]);
    m.setHidden(true);
    expect(third.material.visible).toBe(false);
    expect(view.material.visible).toBe(true);
    // the hidden sprite still marks the weapon model's muzzle
    m.collect(world, 10, out);
    expect(nearest(out, [1.1, 2, 1.4], 1)).toEqual([1, 2, 1.4]);
    // a sprite of a character added later is hidden on the next scan
    const late = new THREE.Sprite(new THREE.SpriteMaterial({ depthTest: true }));
    late.name = 'muzzle-flash';
    world.getObjectByName('characters')?.add(late);
    m.collect(world, 2000, out);
    expect(late.material.visible).toBe(false);
    m.release();
    expect(third.material.visible).toBe(true);
    expect(late.material.visible).toBe(true);
  });

  it('skips sprites the characters system is not showing', () => {
    const { world, third } = scene();
    third.visible = false;
    const out: [number, number, number][] = [];
    new CharacterMuzzles().collect(world, 0, out);
    expect(out).toEqual([[5, 2, 1.4]]);
  });
});

describe('flash sprite provider (unit 59)', () => {
  it('takes the sprites from a registered provider instead of the scan by name, and hands them back', () => {
    const { world, third } = scene();
    const m = new CharacterMuzzles();
    const out: [number, number, number][] = [];
    m.collect(world, 0, out);
    m.setHidden(true);
    expect(third.material.visible).toBe(false);
    // a provider: only its sprites, its own hide switch; the scanned sprite is given back
    const own = new THREE.Object3D();
    own.position.set(3, 4, 1.5);
    world.add(own);
    const calls: boolean[] = [];
    const p: FlashSpriteProvider = { thirdPerson: () => [own], setHidden: (h) => void calls.push(h) };
    setFlashSpriteProvider(p);
    try {
      m.collect(world, 10, out);
      expect(out).toEqual([[3, 4, 1.5]]);
      expect(third.material.visible).toBe(true);
      expect(calls).toEqual([true]);
      m.setHidden(false);
      m.setHidden(true);
      expect(calls).toEqual([true, false, true]);
      // removed: back to the scan, the provider's sprites shown again
      setFlashSpriteProvider(null);
      m.collect(world, 20, out);
      expect(calls).toEqual([true, false, true, false]);
      expect(out).toEqual([
        [1, 2, 1.4],
        [5, 2, 1.4],
      ]);
      expect(third.material.visible).toBe(false);
    } finally {
      setFlashSpriteProvider(null);
      m.release();
    }
  });
});
