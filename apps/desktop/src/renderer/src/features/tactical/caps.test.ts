import { WORLD_ROOT_ROTATION_X } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { SCAN_EVERY, SectionCaps, twinZRange } from './caps';
import { placeTopDown, setClipPlane, setOrthoFrustum } from './view';

function world(): THREE.Group {
  const scene = new THREE.Scene();
  const w = new THREE.Group();
  w.rotation.x = WORLD_ROOT_ROTATION_X;
  scene.add(w);
  w.updateMatrixWorld(true);
  return w;
}

describe('SectionCaps', () => {
  it('twins opaque map meshes (shared geometry + instances), skips glass and cards, never raycasts', () => {
    const w = world();
    const root = new THREE.Group();
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const wall = new THREE.InstancedMesh(geo, new THREE.MeshStandardMaterial(), 3);
    wall.position.set(2, 0, 0);
    const glass = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.3 }));
    // cards have no inside to cap, and their back faces are visible surfaces
    const fence = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ alphaTest: 0.5, transparent: true }));
    const leaves = new THREE.Mesh(
      geo,
      new THREE.MeshStandardMaterial({ alphaTest: 0.5, side: THREE.DoubleSide }),
    );
    const sheet = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
    // opaque single-sided but open (MapMesh.openEdges from the loader): a tree canopy
    const canopy = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
    canopy.userData.openEdges = 0.42;
    wall.userData.openEdges = 0.05;
    root.add(wall, glass, fence, leaves, sheet, canopy);
    w.add(root);
    w.updateMatrixWorld(true);

    const caps = new SectionCaps();
    w.add(caps.group);
    caps.sync(root, w);
    expect(caps.twinCount).toBe(1);
    const twins = caps.group.children.filter((o) => o.name === 'cap') as THREE.Mesh[];
    const iw = twins.find((t) => (t as THREE.InstancedMesh).isInstancedMesh) as THREE.InstancedMesh;
    expect(iw.geometry).toBe(geo);
    expect(iw.instanceMatrix).toBe(wall.instanceMatrix);
    expect(iw.count).toBe(3);
    expect((iw.material as THREE.MeshBasicMaterial).side).toBe(THREE.BackSide);
    // same placement as the source, relative to the world root
    const p = new THREE.Vector3().setFromMatrixPosition(iw.matrix);
    expect(p.x).toBeCloseTo(2, 6);
    const hits: THREE.Intersection[] = [];
    iw.raycast(new THREE.Raycaster(), hits);
    expect(hits).toHaveLength(0);

    // mirrors visibility / count, places the under-floor dimmer
    wall.count = 2;
    // the unit boxes (replay z −0.5 … 0.5) straddle a cut at 0.2
    caps.show(2.2, { min: [-10, -10, -5], max: [10, 10, 7] }, 0.2);
    expect(caps.group.visible).toBe(true);
    expect(iw.visible).toBe(true);
    expect(iw.count).toBe(2);
    expect(caps.shown).toBe(1);
    // wholly below or above the cut, or no cut: nothing to cap (no draw)
    caps.show(2.2, null, 1.5);
    expect(iw.visible).toBe(false);
    caps.show(2.2, null, -2);
    expect(iw.visible).toBe(false);
    caps.show(2.2, null);
    expect(iw.visible).toBe(false);
    expect(caps.shown).toBe(0);
    root.visible = false;
    caps.show(2.2, { min: [-10, -10, -5], max: [10, 10, 7] }, 0.2);
    expect(iw.visible).toBe(false);
    root.visible = true;
    expect(caps.dimmer.visible).toBe(true);
    expect(caps.dimmer.position.z).toBeCloseTo(2.15, 6);
    expect(caps.dimmer.scale.x).toBeGreaterThanOrEqual(60);
    caps.show(Number.NEGATIVE_INFINITY, null);
    expect(caps.dimmer.visible).toBe(false);
    caps.hide();
    expect(caps.group.visible).toBe(false);

    caps.dispose();
  });

  it('rescans incrementally: streamed-in nested meshes, moves and removals', () => {
    const w = world();
    const root = new THREE.Group();
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const wall = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
    root.add(wall);
    w.add(root);
    const caps = new SectionCaps();
    w.add(caps.group);
    caps.sync(root, w);
    expect(caps.twinCount).toBe(1);
    const first = caps.group.children.find((o) => o.name === 'cap');

    // a chunk streams in deep in the tree: picked up within SCAN_EVERY syncs, existing twins kept
    const chunk = new THREE.Group();
    const deep = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
    deep.position.set(0, 7, 0);
    chunk.add(deep);
    root.add(chunk);
    caps.sync(root, w);
    expect(caps.twinCount).toBe(1); // not rescanned yet
    for (let i = 0; i < SCAN_EVERY; i++) caps.sync(root, w);
    expect(caps.twinCount).toBe(2);
    expect(caps.group.children.find((o) => o.name === 'cap')).toBe(first);
    const twinOf = (y: number) =>
      caps.group.children.find(
        (o) => o.name === 'cap' && Math.abs(new THREE.Vector3().setFromMatrixPosition(o.matrix).y - y) < 1e-6,
      );
    expect(twinOf(7)).toBeDefined();

    // moved placement + removal, applied on a forced sync
    wall.position.set(0, 3, 0);
    chunk.remove(deep);
    caps.sync(root, w, true);
    expect(caps.twinCount).toBe(1);
    expect(twinOf(3)).toBe(first);
    expect(caps.group.children.filter((o) => o.name === 'cap')).toHaveLength(1);

    // switching / dropping the map root clears all twins
    caps.sync(null, w);
    expect(caps.twinCount).toBe(0);
    expect(caps.group.children.filter((o) => o.name === 'cap')).toHaveLength(0);
    caps.dispose();
  });
});

describe('top-down view helpers', () => {
  it('clips everything above the replay-frame clip height', () => {
    const w = world();
    const plane = setClipPlane(new THREE.Plane(), w, 1.6);
    const at = (z: number) => new THREE.Vector3(3, -4, z).applyMatrix4(w.matrixWorld);
    // three keeps points with a non-negative signed distance
    expect(plane.distanceToPoint(at(1.0))).toBeGreaterThan(0);
    expect(plane.distanceToPoint(at(2.0))).toBeLessThan(0);
    expect(plane.distanceToPoint(at(1.6))).toBeCloseTo(0, 6);
    const none = setClipPlane(new THREE.Plane(), w, Number.POSITIVE_INFINITY);
    expect(none.distanceToPoint(at(500))).toBeGreaterThan(0);
  });

  it('looks straight down with the requested heading up on screen', () => {
    const w = world();
    const cam = new THREE.OrthographicCamera();
    setOrthoFrustum(cam, 10, 1, 0.1, 100);
    const ndc = (x: number, y: number, z = 0) =>
      new THREE.Vector3(x, y, z).applyMatrix4(w.matrixWorld).project(cam);
    // north-up: +Y up, +X right
    placeTopDown(cam, w, 5, 5, 20, 0);
    expect(ndc(5, 5).x).toBeCloseTo(0, 6);
    expect(ndc(5, 10).y).toBeCloseTo(0.5, 6);
    expect(ndc(10, 5).x).toBeCloseTo(0.5, 6);
    // heading east (+X) up: +X up, −Y right
    placeTopDown(cam, w, 0, 0, 20, -Math.PI / 2);
    expect(ndc(5, 0).y).toBeCloseTo(0.5, 6);
    expect(ndc(0, -5).x).toBeCloseTo(0.5, 6);
    // depth: lower points are farther away
    expect(ndc(0, 0, 0).z).toBeGreaterThan(ndc(0, 0, 5).z);
  });
});

describe('twinZRange', () => {
  it('keeps a cap whose geometry has no box and freed vertex arrays (map geometry after upload)', () => {
    const geo = new THREE.BoxGeometry(1, 1, 1);
    // the map frees uploaded arrays (three's onUploadCallback pattern)
    (geo.getAttribute('position') as unknown as { array: unknown }).array = null;
    const r = twinZRange(new THREE.Mesh(geo));
    expect(r.lo).toBe(Number.NEGATIVE_INFINITY);
    expect(r.hi).toBe(Number.POSITIVE_INFINITY);
  });

  it('spans every instance through the twin matrix', () => {
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const im = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial(), 2);
    im.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, 3));
    im.setMatrixAt(1, new THREE.Matrix4().makeTranslation(5, 0, -2));
    im.matrix.makeTranslation(0, 0, 1);
    const r = twinZRange(im);
    expect(r.lo).toBeCloseTo(-1.5, 6);
    expect(r.hi).toBeCloseTo(4.5, 6);
  });
});
