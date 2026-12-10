import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyDeviceMerge,
  deviceDrawFlags,
  mergeDeviceTemplate,
  mergedDeviceSource,
  mergeParts,
  prepareDeviceInstance,
  setDeviceMerge,
} from './deviceMerge';

/** A quad (2 triangles) at height z. */
function quad(z: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([0, 0, z, 1, 0, z, 1, 1, z, 0, 1, z]), 3),
  );
  g.setAttribute(
    'normal',
    new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3),
  );
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
  g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
  return g;
}

/** A reinforcement-like model: `n` parts of material a, 2 of material b, all at identity. */
function model(n: number) {
  const a = new THREE.MeshStandardMaterial({ name: 'a' });
  const b = new THREE.MeshStandardMaterial({ name: 'b' });
  const root = new THREE.Group();
  root.name = 'gadget-1';
  for (let i = 0; i < n; i++) {
    const m = new THREE.Mesh(quad(i), a);
    m.name = `part_${i}`;
    m.castShadow = true;
    root.add(m);
  }
  for (let i = 0; i < 2; i++) {
    const m = new THREE.Mesh(quad(10 + i), b);
    m.castShadow = true;
    root.add(m);
  }
  return { root, a, b };
}

const merged = (o: THREE.Object3D) => o.children.filter((c) => c.userData.r6DeviceMerged) as THREE.Mesh[];
const visibleMeshes = (o: THREE.Object3D) => {
  const out: THREE.Mesh[] = [];
  o.traverseVisible((x) => {
    if ((x as THREE.Mesh).isMesh) out.push(x as THREE.Mesh);
  });
  return out;
};

afterEach(() => setDeviceMerge(true));

describe('device model merge', () => {
  it('merges the parts per material; the merged draws replace the parts', () => {
    const { root, a, b } = model(5);
    expect(mergeDeviceTemplate(root)).toBe(2);
    // idempotent
    expect(mergeDeviceTemplate(root)).toBe(2);
    const m = merged(root);
    expect(m.map((x) => x.material)).toEqual([a, b]);
    expect(m.map((x) => x.userData.r6DeviceMerged)).toEqual([5, 2]);
    // the same triangles: 5 quads → 10 triangles, positions copied as they were
    expect(m[0].geometry.index?.count).toBe(30);
    const pos = m[0].geometry.attributes.position.array as Float32Array;
    expect(Array.from(pos.subarray(12 * 4, 12 * 4 + 3))).toEqual([0, 0, 4]);
    expect(Array.from((m[0].geometry.index as THREE.BufferAttribute).array.slice(6, 12))).toEqual([
      4, 5, 6, 4, 6, 7,
    ]);
    expect(m[0].castShadow).toBe(true);
    // with the switch on only the merged meshes draw (2 draws instead of 7)
    expect(visibleMeshes(root)).toEqual(m);
  });

  it('clones carry the merge; merged copies never raycast (the hidden parts do)', () => {
    const { root } = model(3);
    mergeDeviceTemplate(root);
    const inst = root.clone(true);
    prepareDeviceInstance(inst);
    // off the quads' diagonal, so each quad is one triangle hit
    const ray = new THREE.Raycaster(new THREE.Vector3(0.3, 0.6, 20), new THREE.Vector3(0, 0, -1));
    const hits = ray.intersectObject(inst, true);
    // parts at z = 0, 1, 2 (material a) and 10, 11 (material b): one hit each, none from the merged copies
    expect(hits.length).toBe(5);
    expect(hits.every((h) => !h.object.userData.r6DeviceMerged)).toBe(true);
    // bounds unchanged by the merged copies
    expect(new THREE.Box3().setFromObject(inst).max.z).toBeCloseTo(11);
  });

  it('the switch flips templates and live instances', () => {
    const { root } = model(3);
    mergeDeviceTemplate(root);
    const inst = root.clone(true);
    prepareDeviceInstance(inst);
    setDeviceMerge(false);
    expect(deviceDrawFlags.merge).toBe(false);
    expect(visibleMeshes(inst).length).toBe(5);
    expect(visibleMeshes(root).length).toBe(5);
    // a clone made while off follows the switch too
    const later = root.clone(true);
    prepareDeviceInstance(later);
    setDeviceMerge(true);
    expect(visibleMeshes(inst).length).toBe(2);
    expect(visibleMeshes(later).length).toBe(2);
    applyDeviceMerge(inst, false);
    expect(visibleMeshes(inst).length).toBe(5);
  });

  it('leaves skinned models, spinning subtrees, mirrored and hidden parts alone', () => {
    expect(mergeDeviceTemplate(model(4).root, { skinned: true })).toBe(0);

    const { root, a } = model(2);
    const wheel = new THREE.Group();
    wheel.name = 'wheel';
    wheel.add(new THREE.Mesh(quad(20), a), new THREE.Mesh(quad(21), a));
    root.add(wheel);
    const mirrored = new THREE.Mesh(quad(30), a);
    mirrored.scale.set(-1, 1, 1);
    root.add(mirrored);
    const hidden = new THREE.Mesh(quad(31), a);
    hidden.visible = false;
    root.add(hidden);
    mergeDeviceTemplate(root, { spinNodes: ['wheel'] });
    const m = merged(root);
    // material a: the 2 top-level parts only; material b: its 2 parts
    expect(m.map((x) => x.userData.r6DeviceMerged)).toEqual([2, 2]);
    expect(wheel.children.every((c) => c.visible && !c.userData.r6DevicePart)).toBe(true);
    expect(mirrored.visible).toBe(true);
    expect(hidden.userData.r6DevicePart).toBeUndefined();
  });

  it('bakes a part transform into positions and normals', () => {
    const g = quad(0);
    const rel = new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(1, 2, 3);
    const out = mergeParts([
      { geometry: quad(0), rel: null },
      { geometry: g, rel },
    ]);
    const pos = out.attributes.position.array as Float32Array;
    // second part's vertex 2 (1, 1, 0) → rotated (1, 0, 1) + (1, 2, 3)
    const v = new THREE.Vector3().fromArray(pos, (4 + 2) * 3);
    expect(v.x).toBeCloseTo(2);
    expect(v.y).toBeCloseTo(2);
    expect(v.z).toBeCloseTo(4);
    const n = new THREE.Vector3().fromArray(out.attributes.normal.array as Float32Array, 4 * 3);
    expect(n.y).toBeCloseTo(-1);
    // the first part is copied untouched
    expect(Array.from(pos.subarray(0, 12))).toEqual(
      Array.from(quad(0).attributes.position.array as Float32Array),
    );
    expect(out.index?.array).toBeInstanceOf(Uint16Array);
  });

  it('uses 32-bit indices past 65535 vertices', () => {
    const big = new THREE.BufferGeometry();
    big.setAttribute('position', new THREE.BufferAttribute(new Float32Array(40000 * 3), 3));
    big.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2]), 1));
    const out = mergeParts([
      { geometry: big, rel: null },
      { geometry: big.clone(), rel: null },
    ]);
    expect(out.index?.array).toBeInstanceOf(Uint32Array);
    expect(Array.from((out.index as THREE.BufferAttribute).array.slice(3))).toEqual([40000, 40001, 40002]);
  });

  it('copies interleaved parts (the game models share one interleaved buffer) as plain attributes', () => {
    // two quads in one buffer: position, normal, uv per vertex (stride 8)
    const data = new Float32Array(8 * 8);
    for (let v = 0; v < 8; v++) data.set([v, v + 0.5, v >> 2, 0, 0, 1, v / 8, 1 - v / 8], v * 8);
    const buf = new THREE.InterleavedBuffer(data, 8);
    const root = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial();
    for (let q = 0; q < 2; q++) {
      const g = new THREE.BufferGeometry();
      // each part reads its own 4 vertices from the shared buffer (as the glTF loader sets up per accessor)
      const part = new THREE.InterleavedBuffer(data.subarray(q * 32, q * 32 + 32), 8);
      g.setAttribute('position', new THREE.InterleavedBufferAttribute(part, 3, 0));
      g.setAttribute('normal', new THREE.InterleavedBufferAttribute(part, 3, 3));
      g.setAttribute('uv', new THREE.InterleavedBufferAttribute(part, 2, 6));
      g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
      const m = new THREE.Mesh(g, mat);
      if (q === 1) m.position.set(0, 0, 5);
      root.add(m);
    }
    expect(buf.stride).toBe(8);
    expect(mergeDeviceTemplate(root)).toBe(1);
    const g = merged(root)[0].geometry;
    expect(
      (g.attributes.position as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute,
    ).toBeFalsy();
    const pos = Array.from(g.attributes.position.array as Float32Array);
    expect(pos.slice(0, 3)).toEqual([0, 0.5, 0]);
    // the second part's translation baked: vertex 4 = (4, 4.5, 1) + (0, 0, 5)
    expect(pos.slice(12, 15)).toEqual([4, 4.5, 6]);
    expect(Array.from(g.attributes.uv.array as Float32Array).slice(8, 10)).toEqual([0.5, 0.5]);
    expect(Array.from(g.attributes.normal.array as Float32Array).slice(12, 15)).toEqual([0, 0, 1]);
    expect(Array.from((g.index as THREE.BufferAttribute).array).slice(6)).toEqual([4, 5, 6, 4, 6, 7]);
  });

  it('world devices clone a merged copy; the shared template stays as loaded', () => {
    const { root } = model(4);
    const src = mergedDeviceSource(root);
    expect(src).not.toBeNull();
    expect(src).not.toBe(root);
    // cached per template
    expect(mergedDeviceSource(root)).toBe(src);
    // the template: no merged meshes, every part visible (held gadgets and shields build from it)
    expect(merged(root)).toEqual([]);
    expect(visibleMeshes(root).length).toBe(6);
    // the copy shares the parts' geometries and materials
    const parts = (src as THREE.Object3D).children.filter((c) => c.userData.r6DevicePart) as THREE.Mesh[];
    expect(parts.length).toBe(6);
    expect(parts[0].geometry).toBe((root.children[0] as THREE.Mesh).geometry);
    expect(merged(src as THREE.Object3D).length).toBe(2);
    // nothing to merge, or skinned: null (clone the template as before)
    const single = new THREE.Group();
    single.add(new THREE.Mesh(quad(0), new THREE.MeshStandardMaterial()));
    expect(mergedDeviceSource(single)).toBeNull();
    expect(mergedDeviceSource(model(3).root, { skinned: true })).toBeNull();
  });

  it('leaves transparent parts alone (three sorts and pair-draws those per object)', () => {
    const { root, a } = model(3);
    a.transparent = true;
    expect(mergeDeviceTemplate(root)).toBe(1);
    expect(merged(root)[0].userData.r6DeviceMerged).toBe(2);
    expect(root.children.filter((c) => c.visible && !c.userData.r6DeviceMerged).length).toBe(3);
  });
});
