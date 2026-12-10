import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ClipVariants, clipVariantFlags, installClipVariants } from './EngineClipVariants';
import { installSideVariants, SideVariants } from './EngineSideVariants';

function setup() {
  const seen: THREE.Material[] = [];
  const r = {
    clippingPlanes: [] as THREE.Plane[],
    renderBufferDirect: (_c: unknown, _s: unknown, _g: unknown, m: THREE.Material) => {
      seen.push(m);
    },
  } as unknown as THREE.WebGLRenderer;
  const scene = new THREE.Scene();
  const cv = new ClipVariants();
  const off = installClipVariants(r, scene, cv);
  const geo = new THREE.BufferGeometry();
  const cam = new THREE.PerspectiveCamera();
  const draw = (m: THREE.Material, s: THREE.Scene | null = scene, o: THREE.Object3D = new THREE.Mesh(geo)) =>
    r.renderBufferDirect(cam, s as THREE.Scene, geo, m, o, null as unknown as THREE.GeometryGroup);
  return { r, seen, scene, cv, off, draw };
}

describe('clip variants (unit 121)', () => {
  it('draws the main scene clipped through one stable variant per material, unclipped as before', () => {
    const { r, seen, cv, off, draw } = setup();
    const wall = new THREE.MeshStandardMaterial({ name: 'wall' });
    draw(wall);
    r.clippingPlanes = [new THREE.Plane()];
    draw(wall);
    draw(wall);
    r.clippingPlanes = [];
    draw(wall);
    expect(seen[0]).toBe(wall);
    expect(seen[1]).not.toBe(wall);
    expect(Object.getPrototypeOf(seen[1])).toBe(wall);
    expect(seen[2]).toBe(seen[1]);
    expect(seen[3]).toBe(wall);
    expect(cv.stats.variants).toBe(1);
    // values and real updates read through
    wall.color.setRGB(0.2, 0.3, 0.4);
    expect((seen[1] as THREE.MeshStandardMaterial).color.g).toBeCloseTo(0.3);
    const v0 = seen[1].version;
    wall.needsUpdate = true;
    expect(seen[1].version).toBe(v0 + 1);
    expect(seen[1].id).not.toBe(wall.id);
    off();
    expect(Object.hasOwn(r, 'renderBufferDirect')).toBe(true);
  });

  it('leaves shadow passes, other scenes, shader materials and the switch off alone', () => {
    const { r, seen, draw } = setup();
    r.clippingPlanes = [new THREE.Plane()];
    const m = new THREE.MeshStandardMaterial();
    const shader = new THREE.ShaderMaterial();
    draw(m, null);
    draw(m, new THREE.Scene());
    draw(shader);
    clipVariantFlags.on = false;
    draw(m);
    clipVariantFlags.on = true;
    expect(seen).toEqual([m, m, shader, m]);
  });

  it('compile view: the drawables carry the clip variants the clipped draws use', () => {
    const { r, seen, cv, draw } = setup();
    const root = new THREE.Group();
    const a = new THREE.MeshStandardMaterial();
    const b = new THREE.MeshBasicMaterial();
    const shader = new THREE.ShaderMaterial();
    const geo = new THREE.BufferGeometry();
    const inst = new THREE.InstancedMesh(geo, a, 2);
    const multi = new THREE.Mesh(geo, [b, shader]);
    const light = new THREE.PointLight();
    root.add(inst, multi, light);
    const visited: THREE.Object3D[] = [];
    cv.view(root).traverse((o) => visited.push(o));
    expect(visited.length).toBe(4);
    const [, vi, vm, vl] = visited;
    expect(Object.getPrototypeOf(vi)).toBe(inst);
    expect((vi as THREE.InstancedMesh).isInstancedMesh).toBe(true);
    expect((vi as THREE.Mesh).geometry).toBe(geo);
    expect((vi as THREE.Mesh).material).toBe(cv.variantOf(a));
    expect((vm as THREE.Mesh).material).toEqual([cv.variantOf(b), shader]);
    expect(vl).toBe(light);
    // the originals are untouched
    expect(inst.material).toBe(a);
    // and a clipped draw uses the same variant
    r.clippingPlanes = [new THREE.Plane()];
    draw(a);
    expect(seen[0]).toBe(cv.variantOf(a));
    const lights: THREE.Object3D[] = [];
    cv.view(root).traverseVisible((o) => lights.push(o));
    expect(lights).toContain(light);
  });

  it('disposing the material disposes its variant', () => {
    const { r, seen, draw } = setup();
    r.clippingPlanes = [new THREE.Plane()];
    const m = new THREE.MeshStandardMaterial();
    draw(m);
    let disposed = 0;
    seen[0].addEventListener('dispose', () => disposed++);
    m.dispose();
    expect(disposed).toBe(1);
    draw(m);
    expect(seen[1]).not.toBe(seen[0]);
  });

  it('a transparent double-sided pass gets its side variant first, then that one clip variant', () => {
    const { r, seen, scene, draw } = setup();
    const list = { transparent: [] as { material: THREE.Material }[], finish: () => {} };
    (r as unknown as { renderLists: unknown }).renderLists = { get: () => list };
    installSideVariants(r, new SideVariants());
    const glass = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide });
    list.transparent = [{ material: glass }];
    r.clippingPlanes = [new THREE.Plane()];
    const pass = () => {
      r.renderLists.get(scene, 0).finish();
      glass.side = THREE.BackSide;
      glass.needsUpdate = true;
      draw(glass);
      glass.side = THREE.FrontSide;
      glass.needsUpdate = true;
      draw(glass);
      glass.side = THREE.DoubleSide;
    };
    pass();
    pass();
    const [back, front] = seen;
    expect(Object.getPrototypeOf(Object.getPrototypeOf(back))).toBe(glass);
    expect(back.side).toBe(THREE.BackSide);
    expect(front.side).toBe(THREE.FrontSide);
    // stable objects and versions across frames: no re-derivation
    expect(seen[2]).toBe(back);
    expect(seen[3]).toBe(front);
  });
});
