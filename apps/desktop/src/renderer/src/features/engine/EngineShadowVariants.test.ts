import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { installShadowVariants, ShadowVariants, shadowVariantFlags } from './EngineShadowVariants';

describe('shadow depth materials per caster kind (unit 121)', () => {
  it('draws instanced and skinned casters through stable variants, plain ones and scene draws as before', () => {
    const seen: THREE.Material[] = [];
    const r = {
      renderBufferDirect: (_c: unknown, _s: unknown, _g: unknown, m: THREE.Material) => {
        seen.push(m);
      },
    } as unknown as THREE.WebGLRenderer;
    const sv = new ShadowVariants();
    const off = installShadowVariants(r, sv);
    const depth = new THREE.MeshDepthMaterial();
    const geo = new THREE.BufferGeometry();
    const plain = new THREE.Mesh(geo);
    const inst = new THREE.InstancedMesh(geo, undefined, 1);
    const skinned = new THREE.SkinnedMesh(geo);
    const cam = new THREE.PerspectiveCamera();
    const draw = (o: THREE.Object3D, scene: THREE.Scene | null = null, m: THREE.Material = depth) =>
      r.renderBufferDirect(cam, scene as THREE.Scene, geo, m, o, null as unknown as THREE.GeometryGroup);
    for (let i = 0; i < 2; i++) {
      draw(plain);
      draw(inst);
      draw(skinned);
    }
    expect(seen[0]).toBe(depth);
    expect(seen[1]).not.toBe(depth);
    expect(Object.getPrototypeOf(seen[1])).toBe(depth);
    expect(seen[2]).not.toBe(seen[1]);
    expect(seen.slice(3)).toEqual(seen.slice(0, 3));
    expect(sv.stats.variants).toBe(2);
    // the per-caster state three writes on the original reads through; a real update reaches the variant
    depth.side = THREE.BackSide;
    expect(seen[1].side).toBe(THREE.BackSide);
    const v0 = seen[1].version;
    depth.needsUpdate = true;
    expect(seen[1].version).toBe(v0 + 1);
    // scene draws and other materials: untouched
    seen.length = 0;
    const other = new THREE.MeshStandardMaterial();
    draw(inst, new THREE.Scene());
    draw(inst, null, other);
    expect(seen).toEqual([depth, other]);
    shadowVariantFlags.on = false;
    seen.length = 0;
    draw(inst);
    expect(seen).toEqual([depth]);
    shadowVariantFlags.on = true;
    // disposing the original disposes its variants
    let disposed = 0;
    seen.length = 0;
    draw(inst);
    seen[0].addEventListener('dispose', () => disposed++);
    depth.dispose();
    expect(disposed).toBe(1);
    off();
    expect(Object.hasOwn(r, 'renderBufferDirect')).toBe(true);
  });
});
