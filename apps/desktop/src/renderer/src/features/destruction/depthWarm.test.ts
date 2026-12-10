import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  applyShadowState,
  compileShadowDepth,
  isShadowDepth,
  ShadowDepthWarm,
  shadowStateKey,
  shadowTarget,
} from './depthWarm';
import { DestructionGpu } from './shader';

const geo = () => new THREE.BoxGeometry();

function caster(material: THREE.Material, inst = false): THREE.Mesh {
  const m = inst ? new THREE.InstancedMesh(geo(), material, 2) : new THREE.Mesh(geo(), material);
  m.castShadow = true;
  return m;
}

describe('shadow-pass state (three WebGLShadowMap getDepthMaterial)', () => {
  it('copies side (flipped unless VSM or a shadowSide is set), alpha test, maps and clipping', () => {
    const tex = new THREE.Texture();
    const m = new THREE.MeshStandardMaterial({ map: tex, alphaTest: 0.4, side: THREE.FrontSide });
    const r = new THREE.MeshDepthMaterial();
    applyShadowState(r, m, false);
    expect(r.side).toBe(THREE.BackSide);
    expect(r.alphaTest).toBe(0.4);
    expect(r.map).toBe(tex);
    applyShadowState(r, m, true);
    expect(r.side).toBe(THREE.FrontSide);
    m.shadowSide = THREE.DoubleSide;
    applyShadowState(r, m, false);
    expect(r.side).toBe(THREE.DoubleSide);
    m.alphaToCoverage = true;
    m.alphaTest = 0;
    applyShadowState(r, m, false);
    expect(r.alphaTest).toBe(0.5);
  });

  it('keys by depth mode, mesh shape, side, alpha-test class and texture channels', () => {
    const a = new THREE.MeshStandardMaterial();
    const b = new THREE.MeshStandardMaterial({ alphaTest: 0.5, map: new THREE.Texture() });
    const k = (mesh: THREE.Mesh, mat: THREE.Material, mode: 'solid' | 'holes' | null) =>
      shadowStateKey(mesh, mat, mode, false);
    const ma = caster(a);
    expect(k(ma, a, 'solid')).toBe(k(caster(new THREE.MeshStandardMaterial()), a, 'solid'));
    expect(k(ma, a, 'solid')).not.toBe(k(ma, a, 'holes'));
    expect(k(ma, a, 'solid')).not.toBe(k(ma, a, null));
    expect(k(ma, a, 'solid')).not.toBe(k(caster(a, true), a, 'solid'));
    expect(k(ma, a, 'solid')).not.toBe(k(ma, b, 'solid'));
    const c = new THREE.MeshStandardMaterial({ alphaTest: 0.2, map: new THREE.Texture() });
    expect(k(ma, b, 'solid')).toBe(k(ma, c, 'solid')); // same class, same channels
    // three's program has USE_DISPLACEMENTMAP for any displacement map, whatever its scale
    const d = new THREE.MeshStandardMaterial({ displacementMap: new THREE.Texture(), displacementScale: 0 });
    expect(k(ma, d, 'solid')).not.toBe(k(ma, a, 'solid'));
  });
});

describe('ShadowDepthWarm', () => {
  it('one stand-in per state, reused across rounds; non-casters skipped', () => {
    const gpu = new DestructionGpu(4, 2);
    const w = new ShadowDepthWarm(gpu);
    const a = new THREE.MeshStandardMaterial();
    const b = new THREE.MeshStandardMaterial({ alphaTest: 0.5, map: new THREE.Texture() });
    const off = caster(a);
    off.castShadow = false;
    const items = w.items(
      [
        { mesh: caster(a), material: a, mode: 'solid' },
        { mesh: caster(a), material: a, mode: 'solid' },
        { mesh: caster(b), material: b, mode: 'holes' },
        { mesh: caster(b), material: b, mode: null },
        { mesh: off, material: a, mode: 'holes' },
      ],
      false,
    );
    expect(items).toHaveLength(3);
    for (const it of items) expect(isShadowDepth(it)).toBe(true);
    // the destruction stand-ins compile the destruction depth programs (same defines and cache key)
    const solid = items[0].material as THREE.MeshDepthMaterial;
    const real = gpu.depthMaterial('solid');
    expect(solid).not.toBe(real);
    expect(solid.defines).toEqual(real.defines);
    expect(solid.customProgramCacheKey()).toBe(real.customProgramCacheKey());
    expect(solid.side).toBe(THREE.BackSide);
    const plain = items[2].material as THREE.MeshDepthMaterial;
    expect(plain.customProgramCacheKey()).toBe(new THREE.MeshDepthMaterial().customProgramCacheKey());
    expect(plain.alphaTest).toBe(0.5);
    // the next round with the same states reuses them
    const again = w.items([{ mesh: caster(b), material: b, mode: 'holes' }], false);
    expect(again[0].material).toBe(items[1].material);
    expect(w.size).toBe(3);
    gpu.dispose();
  });
});

describe('compileShadowDepth', () => {
  function stub(withShadow: boolean) {
    const calls: { target: unknown; clip: unknown; fog: unknown }[] = [];
    let target: unknown = 'main';
    const r = {
      shadowMap: { enabled: true },
      clippingPlanes: ['floor'],
      getRenderTarget: () => target,
      getActiveCubeFace: () => 0,
      getActiveMipmapLevel: () => 0,
      setRenderTarget: (t: unknown) => {
        target = t;
      },
      compileAsync(this: { clippingPlanes: unknown }, _g: unknown, _c: unknown, sc: THREE.Scene) {
        calls.push({ target, clip: this.clippingPlanes, fog: sc.fog });
        return Promise.resolve();
      },
    };
    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0xffffff, 0.01);
    if (withShadow) {
      const sun = new THREE.DirectionalLight();
      sun.castShadow = true;
      sun.shadow.map = new THREE.WebGLRenderTarget(4, 4);
      scene.add(sun);
    }
    return { r, scene, calls };
  }

  it('compiles under the shadow pass state (shadow map bound, no clipping planes) and restores both', async () => {
    const { r, scene, calls } = stub(true);
    const gpu = new DestructionGpu(4, 2);
    const items = new ShadowDepthWarm(gpu).items(
      [
        {
          mesh: caster(new THREE.MeshStandardMaterial()),
          material: new THREE.MeshStandardMaterial(),
          mode: 'solid',
        },
      ],
      false,
    );
    const target = shadowTarget(scene);
    expect(target).not.toBeNull();
    await compileShadowDepth(r as unknown as THREE.WebGLRenderer, items, new THREE.Camera(), scene);
    expect(calls).toEqual([{ target, clip: [], fog: null }]);
    expect(r.getRenderTarget()).toBe('main');
    expect(r.clippingPlanes).toEqual(['floor']);
    expect(scene.fog).toBeInstanceOf(THREE.FogExp2);
  });

  it('does nothing without a shadow map yet', async () => {
    const { r, scene, calls } = stub(false);
    const gpu = new DestructionGpu(4, 2);
    const items = new ShadowDepthWarm(gpu).items(
      [
        {
          mesh: caster(new THREE.MeshStandardMaterial()),
          material: new THREE.MeshStandardMaterial(),
          mode: 'solid',
        },
      ],
      false,
    );
    await compileShadowDepth(r as unknown as THREE.WebGLRenderer, items, new THREE.Camera(), scene);
    expect(calls).toHaveLength(0);
  });
});
