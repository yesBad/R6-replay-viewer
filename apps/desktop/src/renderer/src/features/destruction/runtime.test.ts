/**
 * Mock scene + mock round through the loader and the destruction runtime (happy-dom, stub renderer):
 * per-time states, seek both ways, raycasts through holes / broken objects, chunk gating.
 */
import { createMockMapScene, createMockRound, MOCK_BARRICADE_ENTITIES, MOCK_BREAKABLES } from '@r6/shared';
import type * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadMapSceneGroup, type MapSceneHandle } from '../engine/mapLoader';
import { shadowStateKey } from './depthWarm';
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

  it('unit 134: the soft wall gets its breach as the soot disc, in surface coordinates, exact on seek back', () => {
    const o = byUid(MOCK_BREAKABLES.softWall.uid);
    const rec = () => [...h.destruction.gpu.objRecord(o)];
    summary(MOCK_BREAKABLES.softWall.uid, 62); // bullets, pellets, melee: no soot
    expect(rec()[0]).toBeGreaterThan(0); // a tile
    expect(rec().slice(16, 20)).toEqual([0, 0, 0, 0]);
    expect(rec()[20]).toBe(0); // wall class
    summary(MOCK_BREAKABLES.softWall.uid, 67);
    const breach = rt.fold.events.find((e) => e.subject === o && e.action === 'hole' && e.cause === 'breach');
    expect(breach?.scorch).toBe(1);
    const [s, t, r, k] = rec().slice(16, 20);
    expect(k).toBe(1);
    expect(r).toBeCloseTo(breach?.radius ?? 0, 5);
    const f = rt.frameOf(o);
    const p = breach?.pos ?? [0, 0, 0];
    const rel = [p[0] - f.origin[0], p[1] - f.origin[1], p[2] - f.origin[2]];
    expect(s).toBeCloseTo(rel[0] * f.u[0] + rel[1] * f.u[1] + rel[2] * f.u[2], 4);
    expect(t).toBeCloseTo(rel[0] * f.v[0] + rel[1] * f.v[1] + rel[2] * f.v[2], 4);
    summary(MOCK_BREAKABLES.softWall.uid, 62);
    expect(rec().slice(16, 20)).toEqual([0, 0, 0, 0]);
    // the rubble source: the wall's blast-sized holes (melee, breach), not the bullets
    const wall = rt.holedSurfaces(0.3).find((sf) => sf.seed === o);
    expect(wall?.holes.length).toBeGreaterThan(0);
    expect(wall?.holes.every((x) => x.radius >= 0.3)).toBe(true);
    expect(wall?.holes.some((x) => x.scorch === 1)).toBe(true);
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

describe('DestructionRuntime: upload budget and round plans (unit 101)', () => {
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
  });

  /** FNV-1a over an array's bytes (deep-comparing the big state textures is slow). */
  const hash = (a: ArrayBufferView | null) => {
    if (!a) return 'none';
    const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    let x = 0x811c9dc5;
    for (let i = 0; i < u.length; i++) x = Math.imul(x ^ u[i], 0x01000193);
    return `${u.length}:${(x >>> 0).toString(16)}`;
  };
  /** Everything the renderer reads from the runtime. */
  const snapshot = () => {
    const d = h.destruction;
    const gpu = d.gpu as unknown as { elems: { data: Float32Array }; objs: { data: Float32Array } };
    return {
      visible: hash(d.visible),
      elems: hash(gpu.elems.data),
      objs: hash(gpu.objs.data),
      atlas: hash(rt.atlas.data),
      hidden: d.chunks.map((c) => (c.rt.stateHidden ? 1 : 0)).join(''),
      materials: d.chunks.map((c) => (c.rt.mesh.material as { id: number }).id).join(','),
    };
  };
  /** The state a plain seek to `t` gives (fresh bind, no budget). */
  const fresh = (t: number) => {
    rt.bindRound(round);
    rt.update(t);
    expect(rt.pendingCount).toBe(0);
    return snapshot();
  };

  it('a long forward jump with a budget writes over several updates and ends exactly where a seek does', () => {
    const want = fresh(200);
    rt.bindRound(round);
    rt.update(0);
    // budget 0: one map object per update
    const first = rt.update(200, undefined, 0);
    expect(first).toBeGreaterThan(0);
    expect(rt.pendingCount).toBeGreaterThan(0);
    let steps = 1;
    while (rt.pendingCount > 0 && steps < 100) {
      expect(rt.update(200, undefined, 0)).toBeGreaterThan(0);
      steps++;
    }
    expect(steps).toBeGreaterThan(2);
    expect(rt.pendingCount).toBe(0);
    expect(rt.update(200, undefined, 0)).toBe(0); // nothing left
    expect(snapshot()).toEqual(want);
  }, 60_000);

  it('a drag back and forth with a budget, then one update without: exactly the seek state', () => {
    for (const end of [143.2, 66]) {
      const want = fresh(end);
      rt.bindRound(round);
      rt.update(0);
      for (const t of [150, 30, 90, 60, 145, 20, 200, 64.1, 91, 143.1]) rt.update(t, undefined, 0);
      expect(rt.pendingCount).toBeGreaterThan(0);
      rt.update(end); // the first frame after the drag
      expect(rt.pendingCount).toBe(0);
      expect(snapshot(), `drag ending at ${end}`).toEqual(want);
    }
  }, 60_000);

  it('planRound leaves the bound state alone; bindRound reuses the plan of the same round', () => {
    rt.bindRound(round);
    rt.update(100);
    const before = snapshot();
    const barricades = rt.barricades;
    const next = createMockRound(2);
    const plan = rt.planRound(next);
    expect(plan.events.length).toBeGreaterThan(0);
    expect(snapshot()).toEqual(before);
    expect(rt.barricades).toBe(barricades);
    // the variants the planned round will draw are the ones its bind assigns
    const variants = rt.plannedVariants(plan);
    expect(variants.length).toBeGreaterThan(0);
    rt.bindRound(next);
    expect(rt.stats).toBe(plan.stats);
    for (const v of variants) expect(v.mesh.material).toBe(v.material);
    expect(rt.variantMeshes().length).toBe(variants.length);
    // a plan of another round object is not reused
    const other = rt.planRound(createMockRound(2));
    rt.bindRound(round);
    expect(rt.stats).not.toBe(other.stats);
    expect(rt.stats.unresolved).toBe(0);
  }, 60_000);
});

describe('DestructionRuntime: lean rebind (unit 110)', () => {
  const mock = createMockMapScene();
  const round1 = createMockRound(1);
  const round2 = createMockRound(2);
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
  });

  const hash = (a: ArrayBufferView | null) => {
    if (!a) return 'none';
    const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    let x = 0x811c9dc5;
    for (let i = 0; i < u.length; i++) x = Math.imul(x ^ u[i], 0x01000193);
    return `${u.length}:${(x >>> 0).toString(16)}`;
  };
  /** Everything the renderer reads from the runtime. */
  const snapshot = () => {
    const d = h.destruction;
    const gpu = d.gpu as unknown as { elems: { data: Float32Array }; objs: { data: Float32Array } };
    return {
      visible: hash(d.visible),
      elems: hash(gpu.elems.data),
      objs: hash(gpu.objs.data),
      atlas: hash(rt.atlas.data),
      hidden: d.chunks.map((c) => (c.rt.stateHidden ? 1 : 0)).join(''),
      materials: d.chunks.map((c) => (c.rt.mesh.material as { id: number }).id).join(','),
      depth: d.chunks.map((c) => c.rt.mesh.customDepthMaterial?.id ?? 0).join(','),
      modes: JSON.stringify(rt.chunkModes),
      tiles: rt.atlas.tileCount,
    };
  };
  type Round = ReturnType<typeof createMockRound>;
  /** A full rebind (every object, the whole atlas) of `round`, then an update to `t`. */
  const full = (round: Round, t: number) => {
    rt.leanRebind = false;
    rt.bindRound(round);
    const bound = snapshot();
    rt.update(t);
    rt.leanRebind = true;
    return { bound, at: snapshot() };
  };

  it('ends in exactly the state of a full rebind, from any earlier state, into either round', () => {
    const cases: [Round, number, Round, number][] = [
      [round1, 200, round1, 0],
      [round1, 67, round2, 100],
      [round2, 143.2, round1, 58.1],
      [round1, 0, round2, 200],
      [round2, 62, round2, 62],
    ];
    for (const [fromRound, from, toRound, to] of cases) {
      const want = full(toRound, to);
      rt.bindRound(fromRound);
      rt.update(from);
      rt.bindRound(toRound);
      expect(snapshot(), `bound ${from} → ${to}`).toEqual(want.bound);
      rt.update(to);
      expect(snapshot(), `${from} → ${to}`).toEqual(want.at);
    }
  }, 60_000);

  it('rayIntact sees the map as a bind leaves it, whatever the folded state', () => {
    rt.bindRound(round1);
    const from: [number, number, number] = [-2, 5.3, 1.1];
    const atBind = h.raycaster.raycast(from, [1, 0, 0], 10);
    expect(rt.rayIntact(from, [1, 0, 0], 10)).toEqual(
      atBind ? { distance: atBind.distance, point: atBind.point } : null,
    );
    rt.update(67); // the soft wall is breached
    const now = h.raycaster.raycast(from, [1, 0, 0], 10);
    expect(now?.distance ?? 99).not.toBeCloseTo(atBind?.distance ?? 99, 3);
    expect(rt.rayIntact(from, [1, 0, 0], 10)?.distance).toBeCloseTo(atBind?.distance ?? 99, 6);
    // the live filter is back
    expect(h.raycaster.raycast(from, [1, 0, 0], 10)?.distance).toBe(now?.distance);
    expect(rt.intactKnown).toBe(true);
  });

  it('plannedCasters lists the shadow casters (material, depth mode) the bind of that round draws', () => {
    rt.bindRound(round1);
    const plan = rt.planRound(round2);
    const planned = rt.plannedCasters(plan);
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.some((c) => c.mode !== null)).toBe(true);
    rt.bindRound(round2);
    const now = rt.casters();
    const view = (l: typeof now) => l.map((c) => [c.mesh.id, c.material.id, c.mode]);
    expect(view(now)).toEqual(view(planned));
    for (const c of now)
      expect(c.mesh.customDepthMaterial ?? null).toBe(
        c.mode ? h.destruction.gpu.depthMaterial(c.mode) : null,
      );
  });

  it('unit 130: mapCasters covers the caster state of every round, and of every object changing', () => {
    const key = (c: ReturnType<typeof rt.casters>[number]) =>
      shadowStateKey(c.mesh, c.material, c.mode, false);
    const all = rt.mapCasters();
    const keys = new Set(all.map(key));
    for (const r of [round1, round2]) {
      rt.bindRound(r);
      for (const c of rt.casters()) expect(keys.has(key(c))).toBe(true);
    }
    // a round where every object breaks, and one where every procedural object gets holes
    const objs = rt.objects;
    for (const holes of [false, true]) {
      const active = Uint8Array.from(objs, (o) => (holes && o.procedural ? 2 : 1));
      for (const { chunk, mode } of rt.chunkVariants(active)) {
        const c = h.destruction.chunks[chunk];
        if (!c.rt.mesh.castShadow) continue;
        const material = mode ? h.destruction.gpu.variant(c.base, mode, c.procedural) : c.base;
        expect(keys.has(shadowStateKey(c.rt.mesh, material, mode, false))).toBe(true);
      }
    }
    // holed only where an object is procedural; piece chunks (no shadow) never
    for (const c of all) {
      const chunk = h.destruction.chunks.find((x) => x.rt.mesh === c.mesh);
      expect(chunk?.pieces).toBe(false);
      if (c.mode === 'holes')
        expect(chunk?.elems.some((e) => objs[h.destruction.index.elemObject[e]].procedural)).toBe(true);
    }
    expect(all.some((c) => c.mode === 'holes')).toBe(true);
    expect(all.some((c) => c.mode === 'solid')).toBe(true);
  });

  it('writes only what the earlier round changed: its element records, its stamped atlas tiles', () => {
    rt.bindRound(round1);
    rt.update(0);
    const gpu = h.destruction.gpu;
    let writes = 0;
    const setElem = gpu.setElem.bind(gpu);
    gpu.setElem = (...a: Parameters<typeof setElem>) => {
      writes++;
      setElem(...a);
    };
    try {
      // nothing changed yet: the rebind writes nothing, leaves the atlas alone, refreshes no shadow
      rt.update(0);
      rt.atlas.takeDirty();
      rt.takeVisibilityChange();
      writes = 0;
      rt.bindRound(round1);
      expect(writes).toBe(0);
      expect(rt.atlas.takeDirty()).toEqual([]);
      expect(rt.takeVisibilityChange()).toBe(false);
      // after the soft wall's first holes: only its elements, only its tile
      rt.update(56.5);
      rt.atlas.takeDirty();
      writes = 0;
      rt.bindRound(round1);
      expect(writes).toBeGreaterThan(0);
      expect(writes).toBeLessThan(h.destruction.index.elemCount);
      const dirty = rt.atlas.takeDirty();
      expect(dirty.length).toBeGreaterThan(0);
      const size = rt.atlas.size;
      expect(dirty.some(([x, y, w, ht]) => x === 0 && y === 0 && w === size && ht === size)).toBe(false);
      expect(rt.takeVisibilityChange()).toBe(true);
      expect(rt.atlas.data?.every((v) => v === 0)).toBe(true);
    } finally {
      gpu.setElem = setElem;
    }
  }, 60_000);
});
