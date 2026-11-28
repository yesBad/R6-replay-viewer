/**
 * Mock scene + mock round through the loader and the destruction runtime (happy-dom, stub renderer):
 * per-time states, seek both ways, raycasts through holes / broken objects, chunk gating.
 */
import { createMockMapScene, createMockRound, MOCK_BARRICADE_ENTITIES, MOCK_BREAKABLES } from '@r6/shared';
import type * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadMapSceneGroup, type MapSceneHandle } from '../engine/mapLoader';
import { DestructionRuntime, type SubjectSummary } from './runtime';

function stubRenderer(): THREE.WebGLRenderer {
  return {
    getContext: () => ({ getExtension: () => null }),
    capabilities: { getMaxAnisotropy: () => 16 },
  } as unknown as THREE.WebGLRenderer;
}

describe('DestructionRuntime (mock scene + mock round)', () => {
  const mock = createMockMapScene();
  const round = createMockRound(1);
  let h: MapSceneHandle;
  let rt: DestructionRuntime;

  beforeAll(async () => {
    h = await loadMapSceneGroup(mock.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(),
      fetchBytes: async (uri) => {
        const f = mock.files[uri];
        return f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer;
      },
    });
    while (!h.raycaster.prebuild(50));
    rt = new DestructionRuntime(h.destruction);
    rt.bindRound(round);
  });

  const byUid = (uid: string) => h.destruction.index.byUid.get(uid) as number;
  const summary = (uid: string, t: number): SubjectSummary => {
    rt.update(t);
    return rt.subjectSummary(byUid(uid), t);
  };
  const entity = (id: string, t: number): SubjectSummary => {
    rt.update(t);
    const s = rt.barricades.find((b) => b.entityId === id)?.subject as number;
    return rt.subjectSummary(s, t);
  };

  it('loads the breakables table: pieces start hidden, procedural surfaces get destruction chunks', () => {
    const d = h.destruction;
    expect(d.index.source).toBe('manifest');
    expect(d.index.objects).toHaveLength(5);
    expect(d.index.issues).toEqual({
      badPairs: 0,
      duplicatePairs: 0,
      orphanFragments: 0,
      intactOnFragment: 0,
    });
    const cab = d.index.objects[byUid(MOCK_BREAKABLES.cabinet.uid)];
    expect(cab.pieces).toHaveLength(12);
    for (const e of cab.pieces) expect(d.visible[e]).toBe(0);
    for (const e of cab.intact) expect(d.visible[e]).toBe(1);
    const pieceChunks = d.chunks.filter((c) => c.pieces);
    expect(pieceChunks.length).toBeGreaterThan(0);
    for (const c of pieceChunks) {
      expect(c.rt.stateHidden).toBe(true);
      expect(c.rt.mesh.castShadow).toBe(false);
    }
    const wall = d.chunks.find((c) =>
      c.elems.includes(d.index.objects[byUid(MOCK_BREAKABLES.softWall.uid)].intact[0]),
    );
    expect(wall).toBeDefined();
    const geo = wall?.rt.mesh.geometry as THREE.BufferGeometry;
    expect(geo.getAttribute('r6Elem')).toBeDefined();
    // the round cuts holes in the wall: its chunk uses the holes variant (double-sided cavity shading)
    const mat = wall?.rt.mesh.material as THREE.Material;
    expect(mat.userData.destruction).toBe('holes');
    expect(mat.side).toBe(2); // THREE.DoubleSide
    expect(wall?.rt.mesh.customDepthMaterial?.name).toBe('destruction-depth-holes');
    expect(wall?.base).not.toBe(mat);
    // the cabinet only breaks: solid (no hole test); piece chunks are always solid
    const cabChunk = d.chunks.find((c) => !c.pieces && c.elems.includes(cab.intact[0]));
    const cabMat = cabChunk?.rt.mesh.material as THREE.Material | undefined;
    expect(cabMat?.userData.destruction).toBe('solid');
    for (const c of pieceChunks)
      expect((c.rt.mesh.material as THREE.Material).userData.destruction).toBe('solid');
    expect(rt.chunkModes.holes).toBeGreaterThan(0);
    expect(h.stats.breakables?.objects).toBe(5);
  });

  it('resolves every mock destruction event (barricade A aliases the map barricade)', () => {
    expect(rt.stats.unresolved).toBe(0);
    expect(rt.stats.events).toBeGreaterThan(20);
    expect(rt.barricades.map((b) => b.entityId)).toEqual([MOCK_BARRICADE_ENTITIES.B.entityId]);
    expect(rt.stats.melee).toBeGreaterThanOrEqual(6);
  });

  it('soft wall: intact → bullet holes → shotgun → melee → breach, exact on seek back', () => {
    const uid = MOCK_BREAKABLES.softWall.uid;
    expect(summary(uid, 55).state).toBe('intact');
    expect(summary(uid, 56.5)).toMatchObject({ state: 'holes', holes: 6 });
    expect(summary(uid, 58.1).holes).toBe(15);
    expect(summary(uid, 62).holes).toBe(18);
    const breach = summary(uid, 67);
    expect(breach.holes).toBe(19);
    expect(breach.coverage).toBeGreaterThan(0.05);
    expect(breach.coverage).toBeLessThan(0.5);
    expect(summary(uid, 40).state).toBe('intact');
    expect(summary(uid, 58.1).holes).toBe(15);
  });

  it('raycasts pass through holes and broken objects, never through intact ones', () => {
    const from = [-2, 5.3, 1.1];
    rt.update(55);
    const blocked = h.raycaster.raycast(from, [1, 0, 0], 10);
    expect(blocked?.distance).toBeGreaterThan(1.7);
    expect(blocked?.distance).toBeLessThan(2);
    rt.update(67);
    const through = h.raycaster.raycast(from, [1, 0, 0], 10);
    expect(through === null || through.distance > 2.2).toBe(true);
    // a bullet hole is too small for a ray beside it
    rt.update(67);
    expect(h.raycaster.raycast([-2, 8.9, 2.8], [1, 0, 0], 10)?.distance).toBeLessThan(2);
    rt.update(40);
    expect(h.raycaster.raycast(from, [1, 0, 0], 10)?.distance).toBeLessThan(2);
  });

  it('hatch is removed by the covering blast; floor keeps melee holes', () => {
    expect(summary(MOCK_BREAKABLES.hatch.uid, 89).state).toBe('intact');
    expect(summary(MOCK_BREAKABLES.hatch.uid, 90.1).state).toBe('removed');
    const hatch = h.destruction.index.objects[byUid(MOCK_BREAKABLES.hatch.uid)];
    expect(h.destruction.visible[hatch.intact[0]]).toBe(0);
    // looking down through the hatch reaches the 1F floor
    const down = h.raycaster.raycast([-10.5, -6.5, 5], [0, 0, -1], 10);
    expect(down?.point[2]).toBeLessThan(1);
    expect(summary(MOCK_BREAKABLES.floor.uid, 93).holes).toBe(2);
    rt.update(89);
    expect(h.destruction.visible[hatch.intact[0]]).toBe(1);
    expect(h.raycaster.raycast([-10.5, -6.5, 5], [0, 0, -1], 10)?.point[2]).toBeGreaterThan(3);
  });

  it('cabinet: pieces swap in at the break, fly, settle; the intact visual hides', () => {
    const uid = MOCK_BREAKABLES.cabinet.uid;
    const cab = h.destruction.index.objects[byUid(uid)];
    expect(summary(uid, 142.9)).toMatchObject({ state: 'intact', piecesShown: 0 });
    const mid = summary(uid, 143.2);
    expect(mid).toMatchObject({ state: 'broken', piecesShown: 12, piecesFlying: 12, tBreak: 143 });
    expect(h.destruction.visible[cab.intact[0]]).toBe(0);
    const e = cab.pieces[0];
    const rec = h.destruction.gpu.elemRecord(e);
    expect(rec[0]).toBe(2); // flying
    expect(rec[1]).toBe(143);
    const tLand = rec[7];
    expect(tLand).toBeGreaterThan(0);
    expect(tLand).toBeLessThan(3);
    // its piece chunk is now drawn
    expect(h.destruction.chunks.some((c) => c.pieces && c.elems.includes(e) && !c.rt.stateHidden)).toBe(true);
    // back before the break: intact again, piece chunks gated off
    rt.update(100);
    expect(h.destruction.visible[cab.intact[0]]).toBe(1);
    expect(h.destruction.gpu.elemRecord(e)[0]).toBe(0);
    // (the map barricade, broken at 64 s, still shows its planks)
    const cabChunks = h.destruction.chunks.filter(
      (c) => c.pieces && c.elems.some((x) => cab.pieces.includes(x)),
    );
    const plankChunks = h.destruction.chunks.filter((c) => c.pieces && !cabChunks.includes(c));
    expect(cabChunks.every((c) => c.rt.stateHidden)).toBe(true);
    expect(plankChunks.some((c) => !c.rt.stateHidden)).toBe(true);
    rt.update(10);
    expect(h.destruction.chunks.filter((c) => c.pieces).every((c) => c.rt.stateHidden)).toBe(true);
  });

  it('barricades: map barricade breaks at 64 s, replay-only barricade spawns and breaks at 50.6 s', () => {
    expect(summary(MOCK_BREAKABLES.barricade.uid, 63.9).state).toBe('intact');
    expect(summary(MOCK_BREAKABLES.barricade.uid, 64.1)).toMatchObject({ state: 'broken', tBreak: 64 });
    const b = MOCK_BARRICADE_ENTITIES.B.entityId;
    const spawn = rt.barricades[0].spawn;
    expect(entity(b, spawn - 0.5).state).toBe('unspawned');
    expect(entity(b, 50.5).state).toBe('intact');
    expect(entity(b, 51)).toMatchObject({ state: 'broken', tBreak: 50.6 });
    expect(entity(b, 40).state).toBe(spawn > 40 ? 'unspawned' : 'intact');
  });

  it('rebinding a round (or none) resets every object to intact and restores plain materials', () => {
    rt.update(200);
    rt.bindRound(null);
    rt.update(200);
    const d = h.destruction;
    for (const c of d.chunks) if (!c.pieces) expect(c.rt.mesh.material).toBe(c.base);
    expect(rt.chunkModes).toMatchObject({ solid: 0, holes: 0 });
    for (const o of d.index.objects) {
      for (const e of o.intact) expect(d.visible[e]).toBe(1);
      for (const e of o.pieces) if (e >= 0) expect(d.visible[e]).toBe(0);
    }
    rt.bindRound(round);
  });

  it('a blast on a pre-fractured object breaks the pieces it touches and opens the layers the shot crossed', () => {
    const cabUid = MOCK_BREAKABLES.cabinet.uid;
    const cab = byUid(cabUid);
    const wall = byUid(MOCK_BREAKABLES.softWall.uid);
    const [cx, cy, cz] = MOCK_BREAKABLES.cabinet.center;
    const [wx, wy, wz] = MOCK_BREAKABLES.softWall.center;
    const r = createMockRound(1);
    r.events = r.events.filter((e) => e.kind !== 'destruction' && e.kind !== 'melee');
    r.events.push(
      // a 0.4 m blast (no piece) at one corner of the cabinet: only the pieces inside the sphere break
      { kind: 'destruction', t: 10, action: 'hole', target: cabUid, pos: [cx, cy, cz + 0.5], radius: 0.4 },
      // pellet-size hit (no piece): nothing
      { kind: 'destruction', t: 11, action: 'hole', target: cabUid, pos: [cx, cy, cz], radius: 0.01 },
      // a pellet on the wall layer, and a blast on the (fractured) cabinet at the same point and time:
      // the layer gets the blast's radius
      {
        kind: 'destruction',
        t: 20,
        action: 'hole',
        target: MOCK_BREAKABLES.softWall.uid,
        pos: [wx, wy, wz],
        radius: 0.01,
      },
      { kind: 'destruction', t: 20.05, action: 'hole', target: cabUid, pos: [wx, wy, wz], radius: 0.4 },
      // a later pellet far from any blast stays small
      {
        kind: 'destruction',
        t: 30,
        action: 'hole',
        target: MOCK_BREAKABLES.softWall.uid,
        pos: [wx, wy + 1, wz],
        radius: 0.01,
      },
    );
    rt.bindRound(r);
    rt.update(15);
    const s = rt.subjectSummary(cab, 15);
    expect(s.state).not.toBe('intact');
    expect(s.piecesShown).toBe(h.destruction.index.objects[cab].pieces.length);
    expect(s.piecesFlying).toBeGreaterThan(0);
    expect(s.piecesFlying).toBeLessThan(h.destruction.index.objects[cab].pieces.length);
    expect(rt.stats.blastPieces).toBe(s.piecesFlying);
    expect(rt.stats.blastHoles).toBe(1);
    rt.update(40);
    expect(rt.subjectSummary(wall, 40).holes).toBe(3); // pellet, blast-size copy, far pellet
    rt.bindRound(round);
  });

  it('an event naming a uid the map does not list falls back to the breakable at its position', () => {
    const wall = byUid(MOCK_BREAKABLES.softWall.uid);
    const [x, y, z] = MOCK_BREAKABLES.softWall.center;
    const r = createMockRound(1);
    r.events = r.events.filter((e) => e.kind !== 'destruction' && e.kind !== 'melee');
    r.events.push(
      // runtime uid (not in the map index) at the wall: matched by position
      { kind: 'destruction', t: 10, action: 'hole', target: '4418420999', pos: [x, y, z], radius: 0.3 },
      // a replicated entity is never map geometry: stays unresolved
      { kind: 'destruction', t: 11, action: 'hole', entityId: '0xfeed', pos: [x, y, z], radius: 0.3 },
    );
    rt.bindRound(r);
    rt.update(20);
    expect(rt.stats).toMatchObject({ byPosition: 1, unresolved: 1 });
    expect(rt.subjectSummary(wall, 20).holes).toBe(1);
    rt.bindRound(round);
  });
});
