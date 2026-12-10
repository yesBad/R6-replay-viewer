import { WORLD_ROOT_ROTATION_X } from '@r6/shared';
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChunkRt } from '../engine/map/culling';
import type { DepthBatches } from '../engine/map/depthBatch';
import { addPrepass } from '../engine/map/foliagePrepass';
import { EXTERIOR_DIM, GROUND_CAP_COLOR, SCAN_EVERY, SectionCaps, sortMembers, twinZRange } from './caps';
import { overheadSwitches } from './overheadFlags';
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
    // a depth-only draw (the map's depth pre-pass child) is no surface
    const depthOnly = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ colorWrite: false }));
    root.add(wall, glass, fence, leaves, sheet, canopy, depthOnly);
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

describe('ground caps', () => {
  /** One 10 × 10 m house (four breakable walls) at the origin, plus a scene with one wall mesh. */
  function setup() {
    const w = world();
    const root = new THREE.Group();
    const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    root.add(wall);
    w.add(root);
    const caps = new SectionCaps();
    w.add(caps.group);
    const b = (x0: number, y0: number, x1: number, y1: number) => ({
      kind: 'wall' as const,
      bounds: { min: [x0, y0, 0] as [number, number, number], max: [x1, y1, 3] as [number, number, number] },
    });
    const breakables = [b(0, 0, 10, 0.3), b(0, 9.7, 10, 10), b(0, 0, 0.3, 10), b(9.7, 0, 10, 10)];
    caps.sync(root, w, false, breakables);
    return { w, root, caps, breakables };
  }

  /** The cap material's compiled shader source and uniforms (three's basic shader through onBeforeCompile). */
  function compiled(caps: SectionCaps) {
    const twin = caps.group.children.find((o) => o.name === 'cap') as THREE.Mesh;
    const mat = twin.material as THREE.MeshBasicMaterial;
    const shader = {
      uniforms: THREE.UniformsUtils.clone(THREE.ShaderLib.basic.uniforms),
      vertexShader: THREE.ShaderLib.basic.vertexShader,
      fragmentShader: THREE.ShaderLib.basic.fragmentShader,
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    mat.onBeforeCompile(shader, undefined as unknown as THREE.WebGLRenderer);
    return { mat, shader, u: shader.uniforms as Record<string, THREE.IUniform> };
  }

  it('tints caps outside the building footprint in the ground tone, per fragment', () => {
    const { caps } = setup();
    expect(caps.footprint).not.toBeNull();
    // inside the house: a wall cap; the hillside 30 m away: ground
    expect(caps.isWallAt(5, 5)).toBe(true);
    expect(caps.isWallAt(30, 5)).toBe(false);
    caps.show(Number.NEGATIVE_INFINITY, null, 0.5);
    const { mat, shader, u } = compiled(caps);
    expect(mat.customProgramCacheKey()).toBe('r6-section-cap');
    expect(shader.vertexShader).toContain('vR6Xy = ( r6ReplayFromWorld * ( modelMatrix * r6p ) ).xy;');
    expect(shader.vertexShader).toContain('r6p = instanceMatrix * r6p;');
    expect(shader.fragmentShader).toContain('mix( r6Ground, diffuseColor.rgb');
    expect(u.r6FpOn.value).toBe(1);
    expect(u.r6Fp.value).toBeInstanceOf(THREE.DataTexture);
    expect((u.r6Ground.value as THREE.Color).getHexString()).toBe(
      new THREE.Color(GROUND_CAP_COLOR).getHexString(),
    );
    // r6ReplayFromWorld undoes the world root (z-up replay frame → three's y-up)
    const replay = new THREE.Vector3(3, -4, 1.5);
    const back = replay
      .clone()
      .applyMatrix4(caps.group.matrixWorld)
      .applyMatrix4(u.r6ReplayFromWorld.value as THREE.Matrix4);
    expect(back.x).toBeCloseTo(3, 5);
    expect(back.y).toBeCloseTo(-4, 5);
    // the rect maps replay xy onto the mask: the house centre lands on a building texel
    const fp = caps.footprint;
    if (!fp) throw new Error('no footprint');
    const r = u.r6FpRect.value as THREE.Vector4;
    const uv = [(5 - r.x) * r.z, (5 - r.y) * r.w];
    const tex = u.r6Fp.value as THREE.DataTexture;
    const texel = (Math.floor(uv[1] * fp.h) * fp.w + Math.floor(uv[0] * fp.w)) * 2;
    expect((tex.image.data as Uint8Array)[texel]).toBe(255);
    expect((tex.image.data as Uint8Array)[texel + 1]).toBe(0);

    // style switch (A/B): every cap in the wall tone again
    caps.style.ground = false;
    caps.show(Number.NEGATIVE_INFINITY, null, 0.5);
    expect(u.r6FpOn.value).toBe(0);
    expect(caps.isWallAt(30, 5)).toBe(true);
    caps.dispose();
  });

  it('without breakables every cap keeps the wall tone and there is no exterior sheet', () => {
    const { caps, root, w } = setup();
    caps.sync(root, w, false, null);
    expect(caps.footprint).toBeNull();
    caps.show(Number.NEGATIVE_INFINITY, null, 0.5, true);
    expect(caps.isWallAt(30, 5)).toBe(true);
    expect(caps.exterior.visible).toBe(false);
    // undefined keeps the current footprint (the overhead passes the manifest's list every frame)
    const { caps: c2, root: r2, w: w2 } = setup();
    c2.sync(r2, w2);
    expect(c2.footprint).not.toBeNull();
    caps.dispose();
    c2.dispose();
  });

  it('dims the outdoor ground under the cut on basement floors only', () => {
    const { caps } = setup();
    const bounds = { min: [-40, -40, -10], max: [60, 60, 20] } as {
      min: [number, number, number];
      max: [number, number, number];
    };
    caps.show(-5, bounds, -2.1, false);
    expect(caps.exterior.visible).toBe(false);
    caps.show(-5, bounds, Number.POSITIVE_INFINITY, true);
    expect(caps.exterior.visible).toBe(false);
    caps.show(-5, bounds, -2.1, true);
    expect(caps.exterior.visible).toBe(true);
    expect(caps.exterior.position.z).toBeCloseTo(-2.2, 6);
    // below the markers (renderOrder 20+), above the under-floor dimmer
    expect(caps.exterior.renderOrder).toBeGreaterThan(caps.dimmer.renderOrder);
    const mat = caps.exterior.material as THREE.MeshBasicMaterial;
    expect(mat.opacity).toBeCloseTo(EXTERIOR_DIM, 6);
    expect(mat.alphaMap).toBeInstanceOf(THREE.DataTexture);
    // the sheet's uv maps through the texture transform onto the footprint grid
    const fp = caps.footprint;
    const tex = mat.alphaMap;
    if (!fp || !tex) throw new Error('no footprint');
    const sheetUv = (x: number, y: number) => {
      const s = caps.exterior.scale;
      const p = caps.exterior.position;
      return new THREE.Vector2((x - p.x) / s.x + 0.5, (y - p.y) / s.y + 0.5).applyMatrix3(tex.matrix);
    };
    const inside = sheetUv(5, 5);
    expect(inside.x * fp.w * fp.cell + fp.x0).toBeCloseTo(5, 4);
    expect(inside.y * fp.h * fp.cell + fp.y0).toBeCloseTo(5, 4);
    // the style can switch it off
    caps.style.exterior = 0;
    caps.show(-5, bounds, -2.1, true);
    expect(caps.exterior.visible).toBe(false);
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

describe('exterior sheet: walked ground', () => {
  it('keeps the ground the round walked at the viewed level bright', () => {
    const w = world();
    const root = new THREE.Group();
    root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()));
    w.add(root);
    const caps = new SectionCaps();
    w.add(caps.group);
    const wall = (x0: number, y0: number, x1: number, y1: number) => ({
      kind: 'wall' as const,
      bounds: { min: [x0, y0, 0] as [number, number, number], max: [x1, y1, 3] as [number, number, number] },
    });
    caps.sync(root, w, false, [
      wall(0, 0, 10, 0.3),
      wall(0, 9.7, 10, 10),
      wall(0, 0, 0.3, 10),
      wall(9.7, 0, 10, 10),
    ]);
    const fp = caps.footprint;
    if (!fp) throw new Error('no footprint');
    const tex = (caps.exterior.material as THREE.MeshBasicMaterial).alphaMap as THREE.DataTexture;
    const g = (x: number, y: number) =>
      (tex.image.data as Uint8Array)[
        (Math.floor((y - fp.y0) / fp.cell) * fp.w + Math.floor((x - fp.x0) / fp.cell)) * 2 + 1
      ];
    // before: all the ground outside is dimmed, the house is not
    expect(g(5, 5)).toBe(0);
    expect(g(-8, 5)).toBe(255);
    let made = 0;
    const walked = (f: typeof fp) => {
      made++;
      const m = new Uint8Array(f.w * f.h);
      m[Math.floor((5 - f.y0) / f.cell) * f.w + Math.floor((-8 - f.x0) / f.cell)] = 1;
      return m;
    };
    caps.setWalked('r1|-2.10', walked);
    expect(g(-8, 5)).toBe(0);
    expect(g(-12, 5)).toBe(255);
    expect(g(5, 5)).toBe(0);
    // same key: not rebuilt; a new key (round or cut) rebuilds, a null mask dims all the ground again
    caps.setWalked('r1|-2.10', walked);
    expect(made).toBe(1);
    caps.setWalked('r2|-2.10', () => null);
    expect(g(-8, 5)).toBe(255);
    caps.dispose();
  });
});

describe('merged caps (unit 118)', () => {
  /** A unit box chunk (merged-chunk style: its transform baked into the vertices) at replay (x, y, z). */
  function boxChunk(x: number, y: number, z: number): THREE.Mesh {
    const g = new THREE.BoxGeometry(1, 1, 1);
    g.translate(x, y, z);
    g.computeBoundingBox();
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial());
    m.name = `chunk:${x}`;
    return m;
  }

  /** A map with chunks covered by the depth batches, plus an instanced prop, and its caps. */
  function scene(n: number) {
    overheadSwitches({ capMerge: true });
    const w = world();
    const root = new THREE.Group();
    w.add(root);
    const chunks: THREE.Mesh[] = [];
    for (let i = 0; i < n; i++) {
      const c = boxChunk(i * 2, 0, 0);
      root.add(c);
      addPrepass(c);
      chunks.push(c);
    }
    const prop = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial(), 1);
    root.add(prop);
    w.updateMatrixWorld(true);
    root.userData.culler = { chunks: chunks.map((mesh) => ({ mesh }) as ChunkRt) };
    const set = root.userData.r6DepthBatches as DepthBatches;
    expect(set.build()).toBe(true);
    const caps = new SectionCaps();
    w.add(caps.group);
    caps.sync(root, w);
    const cam = new THREE.OrthographicCamera();
    setOrthoFrustum(cam, 20, 1, 0.1, 100);
    placeTopDown(cam, w, 4, 0, 20, 0);
    cam.updateMatrixWorld(true);
    return { w, root, chunks, prop, set, caps, cam };
  }

  function fakeRenderer() {
    const multi: number[][] = [];
    const gl = { TRIANGLES: 4, UNSIGNED_INT: 5125, drawElements: () => undefined };
    const ext = {
      multiDrawElementsWEBGL: (
        _m: number,
        counts: Int32Array,
        _co: number,
        _t: number,
        offs: Int32Array,
        _oo: number,
        k: number,
      ) => multi.push([...counts.subarray(0, k), ...offs.subarray(0, k)]),
    };
    const renderer = {
      info: { update: () => undefined },
      getContext: () => gl,
      extensions: { has: () => true, get: () => ext },
    } as unknown as THREE.WebGLRenderer;
    return { renderer, multi };
  }

  /** Draw a merged cap mesh: its first range and the extra ranges. */
  function draw(mesh: THREE.Mesh, cam: THREE.Camera, f: ReturnType<typeof fakeRenderer>) {
    f.multi.length = 0;
    const s = new THREE.Scene();
    const mat = mesh.material as THREE.Material;
    mesh.onBeforeRender(f.renderer, s, cam, mesh.geometry, mat, null as unknown as THREE.Group);
    const first = { start: mesh.geometry.drawRange.start, count: mesh.geometry.drawRange.count };
    mesh.onAfterRender(f.renderer, s, cam, mesh.geometry, mat, null as unknown as THREE.Group);
    return { first, extra: f.multi.map((x) => [...x]) };
  }

  afterEach(() => {
    overheadSwitches({ reset: true });
  });

  it('draws the covered chunks’ caps in one merged draw over the depth batch, the rest as twins', () => {
    const { chunks, prop, set, caps, cam } = scene(3);
    expect(caps.twinCount).toBe(4);
    caps.show(Number.NEGATIVE_INFINITY, null, 0.2);
    expect(caps.shown).toBe(4);
    expect(caps.merged).toBe(3);
    expect(caps.draws).toBe(2); // the prop's twin + one merged draw
    const twins = caps.group.children.filter((o) => o.name === 'cap');
    const twinOf = (src: THREE.Object3D) => twins.find((t) => t.userData.source === src.name);
    for (const c of chunks) expect(twinOf(c)?.visible).toBe(false);
    expect(twins.find((t) => (t as THREE.InstancedMesh).isInstancedMesh)?.visible).toBe(true);
    const [mesh] = caps.batchMeshes;
    expect(mesh.visible).toBe(true);
    expect(mesh.name).toBe('cap-batch');
    // the batch's own buffers, the caps' material, the twins' matrix
    expect(mesh.geometry).toBe(set.batchGeometry(0));
    expect(mesh.material).toBe((twinOf(prop) as THREE.Mesh).material);
    expect(mesh.matrix.equals((twinOf(chunks[0]) as THREE.Mesh).matrix)).toBe(true);
    expect(mesh.raycast(new THREE.Raycaster(), [])).toBeUndefined();
    // all three adjacent segments (36 indices each) in one range
    const f = fakeRenderer();
    expect(draw(mesh, cam, f)).toEqual({ first: { start: 0, count: 108 }, extra: [] });

    // the middle chunk is hidden by the culler: two ranges, the second through the multi-draw
    chunks[1].visible = false;
    caps.show(Number.NEGATIVE_INFINITY, null, 0.2);
    expect(caps.merged).toBe(2);
    expect(draw(mesh, cam, f)).toEqual({ first: { start: 0, count: 36 }, extra: [[36, 72 * 4]] });
    chunks[1].visible = true;

    // outside the camera's frustum: no range for it (three culls a twin there)
    placeTopDown(cam, caps.group.parent as THREE.Object3D, 100, 0, 20, 0);
    cam.updateMatrixWorld(true);
    caps.show(Number.NEGATIVE_INFINITY, null, 0.2);
    expect(draw(mesh, cam, f)).toEqual({ first: { start: 0, count: 0 }, extra: [] });

    // a cut that misses them: no caps, the merged draw hidden
    caps.show(Number.NEGATIVE_INFINITY, null, 3);
    expect([caps.shown, caps.merged, caps.draws, mesh.visible]).toEqual([0, 0, 0, false]);
    caps.dispose();
  });

  it('switch off, batches not built or the map unloaded: every cap is a twin again', () => {
    const { root, chunks, caps } = scene(2);
    overheadSwitches({ capMerge: false });
    caps.show(Number.NEGATIVE_INFINITY, null, 0.2);
    expect([caps.shown, caps.merged, caps.draws]).toEqual([3, 0, 3]);
    expect(caps.batchMeshes.every((m) => !m.visible)).toBe(true);
    overheadSwitches({ capMerge: true });
    caps.show(Number.NEGATIVE_INFINITY, null, 0.2);
    expect([caps.merged, caps.draws]).toEqual([2, 2]);
    // the map's root cleared on unload (the batch buffers are gone): back to twins until the next root
    root.clear();
    caps.show(Number.NEGATIVE_INFINITY, null, 0.2);
    expect(caps.merged).toBe(0);
    expect(chunks.length).toBe(2);
    caps.dispose();
  });

  it('drops the merged draws when the batch geometry is disposed (map unload)', () => {
    const { set, caps } = scene(2);
    caps.show(Number.NEGATIVE_INFINITY, null, 0.2);
    expect(caps.batchMeshes).toHaveLength(1);
    const mesh = caps.batchMeshes[0];
    set.batchGeometry(0)?.dispose();
    expect(caps.batchMeshes).toHaveLength(0);
    expect(mesh.parent).toBeNull();
    caps.dispose();
  });

  it('counts the twins the rescans add and remove', () => {
    const { root, prop, caps, w } = scene(1);
    expect([caps.added, caps.removed]).toEqual([2, 0]);
    root.remove(prop);
    caps.sync(root, w, true);
    expect([caps.added, caps.removed, caps.twinCount]).toEqual([2, 1, 1]);
    caps.dispose();
  });

  it('sortMembers orders the first n by segment in place', () => {
    const b = { members: [{ seg: 30 }, { seg: 0 }, { seg: 12 }, { seg: 6 }, { seg: 99 }], n: 4 };
    sortMembers(b);
    expect(b.members.map((m) => m.seg)).toEqual([0, 6, 12, 30, 99]);
  });
});
