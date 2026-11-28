/**
 * Unit 46 frame-cost pieces (no GL): instancing variants, culling for other views, the clip-plane program
 * warm-up / first-draw tracking, and the minimap's near-plane floor cut.
 */
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { nearPlaneCut } from '../tactical/minimapRender';
import { AuxCull } from './EngineAuxCull';
import { ClipUse, ClipWarm } from './EngineClipWarm';
import { InstancingVariants, makeVariant } from './EngineVariants';
import type { MapCuller } from './map/culling';

const box = () => new THREE.BoxGeometry(1, 1, 1);

describe('makeVariant', () => {
  it('shares the material through its prototype with its own identity', () => {
    const m = new THREE.MeshStandardMaterial({ color: 0xff0000 });
    const v = makeVariant(m) as THREE.MeshStandardMaterial;
    expect(v.id).not.toBe(m.id);
    expect(v.uuid).not.toBe(m.uuid);
    expect(Object.getPrototypeOf(v)).toBe(m);
    m.color.set(0x00ff00);
    expect(v.color.getHex()).toBe(0x00ff00);
    m.roughness = 0.25;
    expect(v.roughness).toBe(0.25);
  });

  it('follows the original version, keeps its own bumps and writes side through', () => {
    const m = new THREE.MeshStandardMaterial();
    const v = makeVariant(m);
    const v0 = v.version;
    m.needsUpdate = true;
    expect(v.version).toBe(v0 + 1);
    v.needsUpdate = true;
    expect(v.version).toBe(m.version + 1);
    m.needsUpdate = true;
    expect(v.version).toBe(m.version + 1);
    v.side = THREE.BackSide;
    expect(m.side).toBe(THREE.BackSide);
    expect(Object.hasOwn(v, 'side')).toBe(true); // accessor, not a stale copy
    m.side = THREE.FrontSide;
    expect(v.side).toBe(THREE.FrontSide);
  });

  it('has its own event listeners', () => {
    const m = new THREE.MeshStandardMaterial();
    const v = makeVariant(m);
    const onM = vi.fn();
    const onV = vi.fn();
    m.addEventListener('dispose', onM);
    v.addEventListener('dispose', onV);
    v.dispose();
    expect(onV).toHaveBeenCalledTimes(1);
    expect(onM).not.toHaveBeenCalled();
  });
});

describe('InstancingVariants', () => {
  it('draws instanced users of shared materials through variants, only during apply', () => {
    const scene = new THREE.Scene();
    const shared = new THREE.MeshStandardMaterial();
    const own = new THREE.MeshStandardMaterial();
    const shader = new THREE.ShaderMaterial();
    const plain = new THREE.Mesh(box(), shared);
    const inst = new THREE.InstancedMesh(box(), shared, 2);
    const multi = new THREE.InstancedMesh(box(), [shared, own], 2);
    const sPlain = new THREE.Mesh(box(), shader);
    const sInst = new THREE.InstancedMesh(box(), shader, 2);
    scene.add(plain, inst, multi, sPlain, sInst);
    const multiMats = multi.material;
    const iv = new InstancingVariants(scene);
    iv.apply(0);
    expect(iv.stats.mixed).toBe(1); // the shader material is left alone
    expect(plain.material).toBe(shared);
    expect(inst.material).not.toBe(shared);
    expect(Object.getPrototypeOf(inst.material)).toBe(shared);
    const arr = multi.material as THREE.Material[];
    expect(arr).not.toBe(multiMats);
    expect(arr[0]).toBe(inst.material); // one variant per material
    expect(arr[1]).toBe(own);
    expect(sInst.material).toBe(shader);
    iv.restore();
    expect(inst.material).toBe(shared);
    expect(multi.material).toBe(multiMats);
  });

  it('disposes a variant with its material', () => {
    const scene = new THREE.Scene();
    const shared = new THREE.MeshStandardMaterial();
    const inst = new THREE.InstancedMesh(box(), shared, 1);
    scene.add(new THREE.Mesh(box(), shared), inst);
    const iv = new InstancingVariants(scene);
    iv.apply(0);
    const v = inst.material as THREE.Material;
    iv.restore();
    const onV = vi.fn();
    v.addEventListener('dispose', onV);
    shared.dispose();
    expect(onV).toHaveBeenCalledTimes(1);
  });
});

/** Top-down orthographic camera over (x, y), 10 m each way, looking down −Z (three frame). */
function topDown(x: number, y: number): THREE.OrthographicCamera {
  const cam = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
  cam.position.set(x, y, 50);
  cam.lookAt(x, y, 0);
  cam.updateMatrixWorld();
  return cam;
}

describe('AuxCull', () => {
  it('hides instanced groups outside the view, with everything drawing from their instance buffers', () => {
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    scene.add(root);
    const mat = new THREE.MeshStandardMaterial();
    const mk = (x: number) => {
      const attr = new THREE.InstancedBufferAttribute(new Float32Array(16), 16);
      const im = new THREE.InstancedMesh(box(), mat, 1);
      im.instanceMatrix = attr;
      im.frustumCulled = false;
      root.add(im);
      return { attr, im, group: { sphere: [x, 0, 0, 1], lods: [{ attr, count: 1, meshes: [im] }] } };
    };
    const near = mk(0);
    const far = mk(100);
    const twin = new THREE.InstancedMesh(box(), new THREE.MeshBasicMaterial(), 1);
    twin.instanceMatrix = far.attr;
    twin.frustumCulled = false;
    scene.add(twin);
    root.userData.culler = { groups: [near.group, far.group] } as unknown as MapCuller;
    const aux = new AuxCull(scene);
    expect(aux.apply(topDown(0, 0), root, 0)).toBe(true);
    expect(near.im.visible).toBe(true);
    expect(far.im.visible).toBe(false);
    expect(twin.visible).toBe(false);
    expect(aux.stats).toMatchObject({ groups: 2, outside: 1, hidden: 2 });
    aux.restore();
    expect(far.im.visible).toBe(true);
    expect(twin.visible).toBe(true);
    // a view over the far group keeps it
    aux.apply(topDown(100, 0), root, 0);
    expect(far.im.visible).toBe(true);
    expect(near.im.visible).toBe(false);
    aux.restore();
  });

  it('does nothing without a map culler', () => {
    const aux = new AuxCull(new THREE.Scene());
    expect(aux.apply(topDown(0, 0), new THREE.Group(), 0)).toBe(false);
  });
});

describe('ClipUse', () => {
  const list = (items: { object: THREE.Object3D; material: THREE.Material }[]) =>
    ({ opaque: items, transmissive: [], transparent: [] }) as unknown as THREE.WebGLRenderList;

  it('asks for a clipped render until everything shown was drawn clipped', () => {
    const m = new THREE.MeshStandardMaterial();
    const mesh = new THREE.Mesh(box(), m);
    const inst = new THREE.InstancedMesh(box(), m, 1);
    const u = new ClipUse();
    expect(u.track(list([{ object: mesh, material: m }]), false, [])).toBe(true);
    expect(u.track(list([{ object: mesh, material: m }]), true, [])).toBe(false);
    expect(u.track(list([{ object: mesh, material: m }]), false, [])).toBe(false);
    // instanced is another program
    expect(u.track(list([{ object: inst, material: m }]), false, [])).toBe(true);
    // a variant counts as its original
    u.track(list([{ object: inst, material: makeVariant(m) }]), true, []);
    expect(u.track(list([{ object: inst, material: m }]), false, [])).toBe(false);
    // left out of the view only for being outside its frustum
    const other = new THREE.InstancedMesh(box(), new THREE.MeshStandardMaterial(), 1);
    expect(u.track(list([]), false, [other])).toBe(true);
    u.reset();
    expect(u.track(list([{ object: mesh, material: m }]), false, [])).toBe(true);
  });
});

describe('ClipWarm', () => {
  it('compiles each new program input outside the map once', () => {
    const compileAsync = vi.fn(() => Promise.resolve());
    const renderer = { compileAsync } as unknown as THREE.WebGLRenderer;
    const scene = new THREE.Scene();
    const world = new THREE.Group();
    scene.add(world);
    const map = new THREE.Group();
    map.add(new THREE.Mesh(box(), new THREE.MeshStandardMaterial()));
    const chars = new THREE.Group();
    const g = box();
    const m = new THREE.MeshStandardMaterial();
    const a = new THREE.Mesh(g, m);
    const b = new THREE.Mesh(g, m); // same inputs as a
    const hidden = new THREE.Mesh(box(), new THREE.MeshStandardMaterial());
    hidden.visible = false;
    chars.add(a, b, hidden);
    world.add(map, chars);
    const cam = new THREE.PerspectiveCamera();
    const w = new ClipWarm(renderer, scene);
    w.tick(0, world, map, cam);
    expect(compileAsync).toHaveBeenCalledTimes(1);
    expect(compileAsync.mock.calls[0]).toEqual([a, cam, scene]);
    w.tick(100, world, map, cam); // throttled
    w.tick(600, world, map, cam); // nothing new
    expect(compileAsync).toHaveBeenCalledTimes(1);
    hidden.visible = true;
    chars.add(new THREE.InstancedMesh(g, m, 1)); // instanced: another program
    w.tick(1200, world, map, cam);
    expect(compileAsync).toHaveBeenCalledTimes(3);
    // the other slot (before minimap renders) is throttled on its own
    chars.add(new THREE.Mesh(box(), new THREE.MeshBasicMaterial()));
    w.tick(1200, world, map, cam, 1);
    expect(compileAsync).toHaveBeenCalledTimes(4);
  });
});

describe('nearPlaneCut', () => {
  /** Keeps z ≤ cut (three clips the plane's negative side). */
  const floorCut = (z: number) => new THREE.Plane(new THREE.Vector3(0, 0, -1), z);

  it('turns a horizontal floor cut under a top-down camera into its near distance', () => {
    expect(nearPlaneCut(topDown(0, 0), [floorCut(10)])).toBeCloseTo(40, 6);
  });

  it('refuses anything else', () => {
    const cam = topDown(0, 0);
    expect(nearPlaneCut(cam, [])).toBeNull();
    expect(nearPlaneCut(cam, [floorCut(10), floorCut(5)])).toBeNull();
    expect(nearPlaneCut(cam, [floorCut(60)])).toBeNull(); // eye on the kept side
    expect(nearPlaneCut(cam, [floorCut(-60)])).toBeNull(); // beyond far
    const tilted = new THREE.Plane(new THREE.Vector3(0.2, 0, -1).normalize(), 10);
    expect(nearPlaneCut(cam, [tilted])).toBeNull();
  });
});
