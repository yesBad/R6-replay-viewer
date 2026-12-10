import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AddedRoots,
  InstancedChangeWatch,
  isUnder,
  onSceneChange,
  SAFETY_SCAN_MS,
  scanFlags,
  sceneChangeStats,
} from './sceneScans';

afterEach(() => {
  scanFlags.events = true;
});

describe('sceneScans (unit 106)', () => {
  it('reports add / attach / remove once each, also for several objects at once and clear()', () => {
    const seen: string[] = [];
    const off = onSceneChange((p, c, added) => seen.push(`${added ? '+' : '-'}${c.name}@${p.name}`));
    const a = new THREE.Group();
    a.name = 'a';
    const b = new THREE.Group();
    b.name = 'b';
    const x = new THREE.Object3D();
    x.name = 'x';
    const y = new THREE.Object3D();
    y.name = 'y';
    a.add(x, y);
    b.attach(x); // leaves a
    a.add(a); // three refuses: nothing reported
    a.remove(x); // not a child of a: nothing
    a.clear();
    b.remove(x);
    off();
    a.add(x);
    expect(seen).toEqual(['+x@a', '+y@a', '-x@a', '+x@b', '-y@a', '-x@b']);
    expect(x.parent).toBe(a);
    expect(sceneChangeStats.adds).toBeGreaterThanOrEqual(3);
  });

  it('isUnder: below the root, not through a skipped object', () => {
    const scene = new THREE.Scene();
    const map = new THREE.Group();
    const prop = new THREE.Mesh();
    const other = new THREE.Group();
    scene.add(map, other);
    map.add(prop);
    expect(isUnder(prop, scene)).toBe(true);
    expect(isUnder(prop, scene, [map])).toBe(false);
    expect(isUnder(other, scene, [map, null])).toBe(true);
    expect(isUnder(new THREE.Group(), scene)).toBe(false);
  });

  it('AddedRoots: a full walk first and every SAFETY_SCAN_MS, else the subtrees added and still in the scene', () => {
    const scene = new THREE.Scene();
    const map = new THREE.Group();
    scene.add(map);
    const r = new AddedRoots();
    expect(r.take(scene, [map], 0)).toBeNull();
    const a = new THREE.Mesh();
    const b = new THREE.Mesh();
    const c = new THREE.Mesh();
    const detached = new THREE.Group();
    scene.add(a);
    map.add(b); // under the map: the scan never walks it
    detached.add(c); // not in the scene
    const gone = new THREE.Mesh();
    scene.add(gone);
    scene.remove(gone);
    expect(r.take(scene, [map], 100)).toEqual([a]);
    expect(r.take(scene, [map], 200)).toEqual([]);
    // the detached group joins the scene: its whole subtree is new
    scene.add(detached);
    expect(r.take(scene, [map], 300)).toEqual([detached]);
    expect(r.take(scene, [map], SAFETY_SCAN_MS + 1)).toBeNull();
    // switched off: always a full walk
    scanFlags.events = false;
    scene.add(new THREE.Mesh());
    expect(r.take(scene, [map], SAFETY_SCAN_MS + 2)).toBeNull();
    scanFlags.events = true;
    expect(r.take(scene, [map], SAFETY_SCAN_MS + 3)).toBeNull(); // starts over with a full walk
    expect(r.take(scene, [map], SAFETY_SCAN_MS + 4)).toEqual([]);
    // after dispose nothing is recorded: taken again, it walks everything
    r.dispose();
    scene.add(new THREE.Mesh());
    expect(r.take(scene, [map], SAFETY_SCAN_MS + 5)).toBeNull();
    expect(r.take(scene, [map], SAFETY_SCAN_MS + 6)).toEqual([]);
    r.dispose();
  });

  it('AddedRoots: an overflow of added objects falls back to a full walk', () => {
    const scene = new THREE.Scene();
    const r = new AddedRoots();
    expect(r.take(scene, [], 0)).toBeNull();
    for (let i = 0; i < 5000; i++) scene.add(new THREE.Object3D());
    expect(r.take(scene, [], 10)).toBeNull();
    expect(r.take(scene, [], 20)).toEqual([]);
    r.dispose();
  });

  it('InstancedChangeWatch: dirty for instanced meshes and meshes with their materials, in its scene only', () => {
    const scene = new THREE.Scene();
    const shared = new THREE.MeshStandardMaterial();
    const w = new InstancedChangeWatch(scene);
    w.reset(new Set([shared]));
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    expect(w.dirty).toBe(false);
    new THREE.Scene().add(new THREE.InstancedMesh(new THREE.BoxGeometry(), shared, 1));
    expect(w.dirty).toBe(false);
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.BoxGeometry(), [new THREE.MeshBasicMaterial(), shared]));
    scene.add(g);
    expect(w.dirty).toBe(true);
    w.reset(new Set([shared]));
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 1);
    scene.add(inst);
    expect(w.dirty).toBe(true);
    w.reset(new Set());
    scene.remove(inst);
    expect(w.dirty).toBe(true);
    // still recorded with the switch off: switched back on, the change rescans without waiting for the safety scan
    w.reset(new Set());
    scanFlags.events = false;
    scene.add(new THREE.InstancedMesh(new THREE.BoxGeometry(), shared, 1));
    expect(w.dirty).toBe(true);
    w.dispose();
  });
});
