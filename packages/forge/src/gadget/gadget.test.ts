/**
 * Unit 36: gadget chain on synthetic resources (item → appearance → prefab refs → entities → wrappers /
 * breakable pieces), the name table, matrix helpers and wheel detection.
 */
import { OPERATORS } from '@r6/game-data';
import { describe, expect, it } from 'vitest';
import type { LodGeometry, SkinnedPartMesh } from '../character/glb';
import type { Rig } from '../character/rig';
import { memoryWorldSource } from '../world/source';
import { bakeMatrix, detectSpins, gadgetKey } from './build';
import { gadgetInfo, UID_NAMES } from './names';
import {
  GKIND,
  identity,
  invertAffine,
  isIdentity,
  mul,
  readEntityMatrix,
  SCATTER_MARKER,
  xformPoint,
} from './records';
import { type ResolvedGadget, resolveGadget, worldParts } from './resolve';

/** Little-endian byte builder. */
class Bytes {
  private a: number[] = [];
  u8(...v: number[]): this {
    this.a.push(...v);
    return this;
  }
  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    return this.u8(...b);
  }
  u64(v: bigint): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    return this.u8(...b);
  }
  f32(...v: number[]): this {
    for (const x of v) {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setFloat32(0, x, true);
      this.u8(...b);
    }
    return this;
  }
  zeros(n: number): this {
    for (let i = 0; i < n; i++) this.a.push(0);
    return this;
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.a);
  }
}

const MESH = 0xabeb2dfb;
const MATERIAL = 0x505a2021;
const U = {
  item: 0x5e00000001n,
  app: 0x5e00000002n,
  ref0: 0x5e00000003n,
  ref1: 0x5e00000004n,
  root: 0x5e00000005n,
  child: 0x5e00000006n,
  held: 0x5e00000007n,
  w1: 0x5e00000008n,
  w2: 0x5e00000009n,
  w3: 0x5e0000000an,
  wScatter: 0x5e0000000bn,
  m1: 0x5e00000010n,
  m2: 0x5e00000011n,
  m3: 0x5e00000012n,
  m4: 0x5e00000013n,
  mat: 0x5e00000020n,
  category: 0x5e00000030n,
  proj: 0x5e00000040n,
  desc: 0x5e00000041n,
  app2: 0x5e00000042n,
  ref2: 0x5e00000043n,
  wall: 0x5e00000044n,
  group: 0x5e00000045n,
};

/** Entity payload: kind, 4×4 matrix (translation t), then the referenced uids as components. */
function entity(t: [number, number, number], refs: bigint[], kind: number = GKIND.entity): Uint8Array {
  const b = new Bytes().u32(kind).f32(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1);
  for (const r of refs) b.u32(0x11111111).u64(r);
  return b.bytes();
}

/** Rigid mesh wrapper (no bones): mesh @21, material count @29, materials @33. */
function wrapper(mesh: bigint, mats: bigint[]): Uint8Array {
  const b = new Bytes().u32(GKIND.wrapper).u32(4).zeros(13).u64(mesh).u32(mats.length);
  for (const m of mats) b.u64(m);
  return b.zeros(8).bytes();
}

/** A record that references uids (item, appearance, prefab ref, descriptor). */
function record(kind: number, refs: bigint[]): Uint8Array {
  const b = new Bytes().u32(kind).u32(0);
  for (const r of refs) b.u64(r);
  return b.bytes();
}

function source() {
  const r: [bigint, { kind: number; payload: Uint8Array }][] = [];
  const add = (uid: bigint, kind: number, payload: Uint8Array) => r.push([uid, { kind, payload }]);
  add(U.item, GKIND.itemObject, record(GKIND.itemObject, [U.app, U.category]));
  add(U.category, GKIND.category, record(GKIND.category, []));
  add(U.app, GKIND.appearance, record(GKIND.appearance, [U.ref0, U.ref1]));
  add(U.ref0, GKIND.prefabRef, record(GKIND.prefabRef, [U.root]));
  add(U.ref1, GKIND.prefabRef, record(GKIND.prefabRef, [U.held]));
  // the root sits at an editor offset (2.5, 0, 0); the child 0.3 m above it
  const root = new Bytes().u8(...entity([2.5, 0, 0], [U.w1, U.child]));
  // a scatter list's wrapper is placed by the list, never by the entity
  root.u32(SCATTER_MARKER).u64(U.wScatter);
  add(U.root, GKIND.entity, root.bytes());
  add(U.child, GKIND.entity, entity([2.5, 0, 0.3], [U.w2]));
  add(U.held, GKIND.entity, entity([0, 0, 0], [U.w3]));
  add(U.w1, GKIND.wrapper, wrapper(U.m1, [U.mat]));
  add(U.w2, GKIND.wrapper, wrapper(U.m2, [U.mat]));
  add(U.w3, GKIND.wrapper, wrapper(U.m3, [U.mat]));
  add(U.wScatter, GKIND.wrapper, wrapper(U.m4, [U.mat]));
  for (const m of [U.m1, U.m2, U.m3, U.m4]) add(m, MESH, new Bytes().u32(MESH).bytes());
  add(U.mat, MATERIAL, new Bytes().u32(MATERIAL).bytes());
  // projectile: item → descriptor → appearance → a wall whose only visual is a breakable group
  add(U.proj, GKIND.itemProjectile, record(GKIND.itemProjectile, [U.desc]));
  add(U.desc, GKIND.projectileDesc, record(GKIND.projectileDesc, [U.app2]));
  add(U.app2, GKIND.appearance, record(GKIND.appearance, [U.ref2]));
  add(U.ref2, GKIND.prefabRef, record(GKIND.prefabRef, [U.wall]));
  add(U.wall, GKIND.entity, entity([0, 0, 0], [U.group]));
  const g = new Bytes().u32(GKIND.breakable).zeros(4);
  for (const m of [U.m1, U.m2]) g.u8(...wrapper(m, [U.mat])).zeros(16);
  add(U.group, GKIND.breakable, g.bytes());
  return memoryWorldSource(r);
}

describe('gadget chain (synthetic)', () => {
  it('item → appearance → deployed prefab: wrapper parts, child entities relative to the root', () => {
    const g = resolveGadget(source(), U.item);
    expect(g.error).toBeUndefined();
    expect(g.kind).toBe(GKIND.itemObject);
    expect(g.appearanceUid).toBe(U.app);
    expect(g.categoryUid).toBe(U.category);
    expect(g.prefabs).toHaveLength(2);
    expect(g.world).toEqual({ prefab: 0, from: 'parts' });
    const parts = worldParts(g);
    expect(parts.map((p) => p.meshUid)).toEqual([U.m1, U.m2]); // scatter wrapper skipped
    expect(parts[0].materialUids).toEqual([U.mat]);
    expect(isIdentity(parts[0].matrix)).toBe(true);
    expect(parts[1].matrix.slice(12, 15).map((v) => Math.round(v * 1000) / 1000)).toEqual([0, 0, 0.3]);
    expect(g.prefabs[1].parts.map((p) => p.meshUid)).toEqual([U.m3]);
  });

  it('projectile items go through their descriptor; a pieces-only prefab draws its pieces', () => {
    const g = resolveGadget(source(), U.proj);
    expect(g.appearanceUid).toBe(U.app2);
    expect(g.world).toEqual({ prefab: 0, from: 'pieces' });
    expect(worldParts(g).map((p) => [p.meshUid, p.source])).toEqual([
      [U.m1, 'piece'],
      [U.m2, 'piece'],
    ]);
  });

  it('reports unresolvable uids', () => {
    expect(resolveGadget(source(), 0n).error).toBe('no spawn resource uid');
    expect(resolveGadget(source(), 0x5effffffffn).error).toBe('not in the forge index');
    expect(resolveGadget(source(), U.mat).error).toMatch(/no appearance/);
  });

  it('cache keys are canonical decimal uids', () => {
    expect(gadgetKey(' 406076330092 ')).toBe('406076330092');
    expect(gadgetKey('0x10')).toBe('16');
    expect(gadgetKey('../x')).toBe('.._x');
  });
});

describe('gadget names', () => {
  const g = (o: Partial<ResolvedGadget>): ResolvedGadget => ({ assetUid: 1n, prefabs: [], skins: 0, ...o });

  it('exact uids and the reinforcement family', () => {
    expect(gadgetInfo(g({}), '406076330092')).toMatchObject({
      name: 'Barricade',
      category: 'barricade',
      source: 'table',
    });
    expect(gadgetInfo(g({}), '417911065301')).toMatchObject({
      name: 'Reinforcement',
      category: 'reinforcement',
    });
    expect(gadgetInfo(g({}), String(417911065301n - 623n * 3n)).name).toBe('Reinforcement');
    expect(gadgetInfo(g({}), String(417911065301n - 5n)).name).not.toBe('Reinforcement');
    expect(Object.values(UID_NAMES).every(([n]) => n.length > 0)).toBe(true);
  });

  it('operator unique gadgets by slot 5, general gadgets by category, generic fallbacks', () => {
    const thermite = OPERATORS.find((o) => o.key === 'thermite')?.heroNames?.[0];
    expect(thermite).toBeDefined();
    const unique = gadgetInfo(
      g({ kind: GKIND.itemGadget, operatorName: BigInt(thermite ?? '0'), slot: 5 }),
      '7',
    );
    expect(unique).toMatchObject({
      name: 'Exothermic Charge',
      operatorKey: 'thermite',
      role: 'unique',
      source: 'table',
    });
    const frag = gadgetInfo(g({ kind: GKIND.itemGadget, categoryUid: 248730238871n }), '8');
    expect(frag).toMatchObject({ name: 'Frag Grenade', category: 'grenade', role: 'general' });
    const drone = gadgetInfo(
      g({ kind: GKIND.itemGadget, operatorName: BigInt(thermite ?? '0'), slot: 8 }),
      '9',
    );
    expect(drone).toMatchObject({ role: 'drone' });
    expect(gadgetInfo(g({}), '10', { deviceKind: 'projectile' })).toMatchObject({
      name: 'Projectile',
      source: 'kind',
    });
    expect(gadgetInfo(g({}), '11', { gadget: 'black_eye' })).toMatchObject({
      name: 'Black Eye',
      category: 'blackEye',
    });
    // owner survey: a generic object only one operator deploys
    expect(gadgetInfo(g({ kind: GKIND.itemObject }), '391794754080')).toMatchObject({
      name: 'Pest',
      operatorKey: 'mozzie',
    });
    expect(gadgetInfo(g({ kind: GKIND.itemObject }), '424122402879')).toMatchObject({
      operatorKey: 'denari',
    });
  });
});

describe('gadget math', () => {
  it('entity matrices, inverse and composition', () => {
    const p = entity([2.5, -1, 3], []);
    const m = readEntityMatrix(p);
    expect(m?.slice(12, 15)).toEqual([2.5, -1, 3]);
    const inv = invertAffine(m ?? identity()) ?? identity();
    expect(isIdentity(mul(inv, m ?? identity()))).toBe(true);
    expect(xformPoint(inv, 2.5, -1, 3).map((v) => Math.abs(v) < 1e-6)).toEqual([true, true, true]);
    const bad = new Uint8Array(p);
    new DataView(bad.buffer).setFloat32(4 + 15 * 4, 2, true);
    expect(readEntityMatrix(bad)).toBeUndefined();
  });

  it('bakeMatrix moves positions and keeps normals unit length', () => {
    const geo: LodGeometry = {
      vertexCount: 1,
      positions: new Float32Array([1, 0, 0]),
      normals: new Float32Array([0, 0, 1]),
      source: new Uint32Array([0]),
      groups: [],
      triangles: 0,
      bounds: { min: [1, 0, 0], max: [1, 0, 0] },
    };
    // 90° about Z, then +0.5 m along Z
    bakeMatrix(geo, [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0.5, 1]);
    expect([...geo.positions].map((v) => Math.round(v * 1000) / 1000)).toEqual([0, 1, 0.5]);
    expect([...(geo.normals ?? [])]).toEqual([0, 0, 1]);
    expect(geo.bounds.max[2]).toBeCloseTo(0.5);
  });

  it('detectSpins finds disc-shaped joints (wheels) and not box-shaped ones', () => {
    const node = (name: string, hash: number, parent: number) => ({
      name,
      hash,
      parent,
      world: identity(),
      t: [0, 0, 0] as [number, number, number],
      q: [0, 0, 0, 1] as [number, number, number, number],
      s: [1, 1, 1] as [number, number, number],
      isJoint: true,
    });
    const rig: Rig = {
      nodes: [node('root', 1, -1), node('wheel', 2, 0), node('body', 3, 0)],
      byHash: new Map([
        [1, 0],
        [2, 1],
        [3, 2],
      ]),
      stats: { skeletons: 1, skeletonNodes: 3, orphanJoints: 0 },
    };
    const pos: number[] = [];
    const joints: number[] = [];
    // wheel: a ring of radius 0.06 in the YZ plane (axle X), 1 cm thick
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * Math.PI * 2;
      pos.push((i % 2) * 0.01, Math.cos(a) * 0.06, Math.sin(a) * 0.06);
      joints.push(0, 0, 0, 0);
    }
    // body: a 10 cm cube
    for (let i = 0; i < 40; i++) {
      pos.push((i % 2) * 0.1, ((i >> 1) % 2) * 0.1, ((i >> 2) % 2) * 0.1);
      joints.push(1, 0, 0, 0);
    }
    const n = pos.length / 3;
    const weights = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) weights[i * 4] = 1;
    const mesh = {
      name: 'm',
      geo: { vertexCount: n, positions: new Float32Array(pos) },
      skin: { joints: new Uint8Array(joints), weights, unbound: 0 },
      binding: { bones: [{ hash: 2 }, { hash: 3 }] },
      materials: [],
    } as unknown as SkinnedPartMesh;
    const spins = detectSpins(rig, [mesh]);
    expect(spins).toHaveLength(1);
    expect(spins[0].node).toBe('wheel');
    expect(spins[0].axis).toEqual([1, 0, 0]);
    expect(spins[0].radius).toBeCloseTo(0.06, 2);
  });
});
