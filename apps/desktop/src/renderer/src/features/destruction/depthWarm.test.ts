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

describe('compileShadowDepth: direct (unit 130)', () => {
  type Prog = { id: number; isReady(): boolean };
  function stub(withShadow: boolean) {
    const compiled: { target: unknown; clip: unknown; fog: unknown; env: unknown; n: number }[] = [];
    const programs: Prog[] = [{ id: 0, isReady: () => true }];
    const current = new Map<THREE.Material, Prog>();
    let target: unknown = 'main';
    const r = {
      shadowMap: { enabled: true },
      clippingPlanes: ['floor'],
      info: { programs },
      properties: { get: (m: THREE.Material) => ({ currentProgram: current.get(m) }) },
      getRenderTarget: () => target,
      getActiveCubeFace: () => 0,
      getActiveMipmapLevel: () => 0,
      setRenderTarget: (t: unknown) => {
        target = t;
      },
      compile(this: { clippingPlanes: unknown }, root: THREE.Object3D, _c: unknown, sc: THREE.Scene) {
        let n = 0;
        root.traverse((o) => {
          const m = (o as THREE.Mesh).material as THREE.Material | undefined;
          if (!m) return;
          n++;
          // the first stand-in finds a program built before, the others build new ones
          if (n === 1) current.set(m, programs[0]);
          else {
            const p = { id: programs.length, isReady: () => false };
            programs.push(p);
            current.set(m, p);
          }
        });
        compiled.push({ target, clip: this.clippingPlanes, fog: sc.fog, env: sc.environment, n });
      },
      compileAsync: () => {
        throw new Error('not through the engine wrapper');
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
    return { r: r as unknown as THREE.WebGLRenderer, raw: r, scene, compiled, programs };
  }

  const items = (gpu: DestructionGpu) =>
    new ShadowDepthWarm(gpu).items(
      [
        {
          mesh: caster(new THREE.MeshStandardMaterial()),
          material: new THREE.MeshStandardMaterial(),
          mode: 'solid',
        },
        {
          mesh: caster(new THREE.MeshStandardMaterial()),
          material: new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }),
          mode: 'holes',
        },
      ],
      false,
    );

  it("compiles with three's compile under the pass state and waits for exactly its programs", async () => {
    const { r, raw, scene, compiled, programs } = stub(true);
    const gpu = new DestructionGpu(4, 2);
    let waited: unknown[] = [];
    await compileShadowDepth(r, items(gpu), new THREE.Camera(), scene, {
      waitLinked: (p) => {
        waited = p;
        return Promise.resolve();
      },
    });
    expect(compiled).toEqual([{ target: shadowTarget(scene), clip: [], fog: null, env: null, n: 2 }]);
    // the program found in the cache and the one built
    expect(new Set(waited)).toEqual(new Set([programs[0], programs[1]]));
    expect(raw.getRenderTarget()).toBe('main');
    expect(raw.clippingPlanes).toEqual(['floor']);
    expect(scene.fog).toBeInstanceOf(THREE.FogExp2);
  });

  it('without a shadow map yet, compiles into the fallback target (none: nothing)', async () => {
    const { r, scene, compiled } = stub(false);
    const gpu = new DestructionGpu(4, 2);
    const fallback = new THREE.WebGLRenderTarget(1, 1);
    const waitLinked = () => Promise.resolve();
    await compileShadowDepth(r, items(gpu), new THREE.Camera(), scene, { fallback, waitLinked });
    expect(compiled.map((c) => c.target)).toEqual([fallback]);
    await compileShadowDepth(r, items(gpu), new THREE.Camera(), scene, { waitLinked });
    expect(compiled).toHaveLength(1);
  });
});
