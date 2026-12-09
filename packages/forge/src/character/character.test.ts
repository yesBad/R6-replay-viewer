/**
 * Synthetic-record tests for unit 13 (characters): record parsers, rig reconstruction, GLB writing
 * and the full `buildCharacter` flow against an in-memory fake forge.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Node as GltfNode, NodeIO } from '@gltf-transform/core';
import type { CharacterAsset } from '@r6/shared';
import { afterAll, describe, expect, it } from 'vitest';
import type { DecodedMesh, JobContext } from '../contracts';
import type { SubFile } from '../core/container';
import type { Forge } from '../core/forge';
import { boneHash, boneName, knownBoneName } from './boneNames';
import { readSub } from './forgeRead';
import {
  bakeBindPose,
  buildRigidGlb,
  buildSkinnedGlb,
  extractLod,
  extractLod0,
  lodCount,
  skinWeights,
} from './glb';
import { buildCharacter, type CharacterBuildInfo } from './index';
import { characterColor, isPlaceholderTexture, MaterialLoader, NEUTRAL_CHARACTER_COLOR } from './materials';
import { compose, invert, type Mat4, multiply, type Q4, transformPoint, type V3 } from './math';
import { writeCharacterPreviews } from './preview';
import {
  BONE_TAG,
  KIND,
  parseAppearance,
  parseBinding,
  parseItemAppearance,
  parseOperator,
  parseSkeleton,
  SKELETON_NODE_TAG,
  SKELETON_XFORM_TAG,
  SLOT_TAG,
  scanU64Refs,
} from './records';
import { collectModel, parseHeroName, resolveOperator } from './resolve';
import { bindPoseMatrices, buildRig, manifestBones, rigInverseBinds } from './rig';

// ─────────────── byte builders ───────────────

class W {
  private b: number[] = [];
  private put(n: number, f: (d: DataView) => void) {
    const d = new DataView(new ArrayBuffer(n));
    f(d);
    this.b.push(...new Uint8Array(d.buffer));
    return this;
  }
  u8(v: number) {
    this.b.push(v & 255);
    return this;
  }
  u32(v: number) {
    return this.put(4, (d) => d.setUint32(0, v >>> 0, true));
  }
  u64(v: bigint) {
    return this.put(8, (d) => d.setBigUint64(0, v, true));
  }
  f32(...v: number[]) {
    for (const x of v) this.put(4, (d) => d.setFloat32(0, x, true));
    return this;
  }
  pad(n: number) {
    for (let i = 0; i < n; i++) this.b.push(0);
    return this;
  }
  padTo(n: number) {
    while (this.b.length < n) this.b.push(0);
    return this;
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.b);
  }
}

function operatorPayload(nameUid: bigint, slots: { slot: number; item: bigint }[], deps: bigint[] = []) {
  const w = new W().u32(KIND.operator).u32(deps.length);
  for (const d of deps) w.u64(d);
  const base = 8 + deps.length * 8;
  for (let s = 0; s < 23; s++) {
    w.padTo(base + 32 + s * 37);
    const sl = slots[s];
    w.u32(SLOT_TAG)
      .u64(sl?.item ?? 0n)
      .u8(sl?.slot ?? s);
  }
  return w
    .padTo(base + 888)
    .u64(nameUid)
    .pad(16)
    .bytes();
}

function itemPayload(kind: number, appearance: bigint) {
  return new W().u32(kind).u32(0).u64(appearance).pad(8).bytes();
}

function appearancePayload(groups: bigint[][]) {
  const w = new W().u32(KIND.appearance).padTo(79);
  for (let g = 0; g < 7; g++) {
    const uids = groups[g] ?? [];
    w.u32(uids.length);
    for (const u of uids) w.u64(u);
  }
  return w.pad(4).bytes();
}

function modelPayload(refs: bigint[]) {
  const w = new W().u32(KIND.model).u32(refs.length);
  for (const r of refs) w.u32(0x5eed).u64(r);
  return w.pad(4).bytes();
}

function bindingPayload(bones: { hash: number; ib: Mat4 }[], meshUid?: bigint, materials: bigint[] = []) {
  const w = new W().u32(KIND.binding).u32(0).u32(bones.length).padTo(20);
  for (const b of bones)
    w.u32(BONE_TAG)
      .u32(b.hash)
      .f32(...b.ib)
      .pad(8);
  w.u8(0)
    .u64(meshUid ?? 0n)
    .u32(materials.length);
  for (const m of materials) w.u64(m);
  return w.bytes();
}

interface SkNode {
  uid: bigint;
  name: string;
  parent?: bigint;
  pos: V3;
  rot?: Q4;
}

function skeletonPayload(nodes: SkNode[]) {
  const w = new W().u32(KIND.skeleton).u32(0).u32(nodes.length).padTo(16);
  for (const n of nodes) {
    w.u64(n.uid).u32(SKELETON_NODE_TAG).u32(boneHash(n.name));
    if (n.parent !== undefined) w.u8(2).u64(n.parent);
    else w.u8(3);
    const q = n.rot ?? [0, 0, 0, 1];
    w.pad(3)
      .u32(SKELETON_XFORM_TAG)
      .f32(n.pos[0], n.pos[1], n.pos[2], 1, ...q)
      .f32(0, 0, 0, 1, 0, 0, 0, 1);
  }
  return w.pad(8).bytes();
}

const T = (p: V3): Mat4 => compose(p, [0, 0, 0, 1]);
const IB = (p: V3): Mat4 => invert(T(p)) as Mat4;

// ─────────────── a small humanoid ───────────────

const HUMAN: [string, string | undefined, V3][] = [
  ['Root', undefined, [0, 0, 0]],
  ['Hips', 'Root', [0, 0, 1.0]],
  ['Spine2', 'Hips', [0, 0, 1.3]],
  ['Neck', 'Spine2', [0, 0, 1.5]],
  ['Head', 'Neck', [0, 0, 1.6]],
  ['LeftArm', 'Spine2', [-0.2, 0, 1.4]],
  ['LeftHand', 'LeftArm', [-0.5, 0, 1.4]],
  ['RightArm', 'Spine2', [0.2, 0, 1.4]],
  ['RightHand', 'RightArm', [0.5, 0, 1.4]],
  ['LeftUpLeg', 'Hips', [-0.1, 0, 0.95]],
  ['LeftFoot', 'LeftUpLeg', [-0.1, 0, 0.1]],
  ['RightUpLeg', 'Hips', [0.1, 0, 0.95]],
  ['RightFoot', 'RightUpLeg', [0.1, 0, 0.1]],
];
const POS = new Map(HUMAN.map(([n, , p]) => [n, p]));
const nodeUid = (name: string) => 0x9000n + BigInt(HUMAN.findIndex((h) => h[0] === name));
const humanSkeleton = (): SkNode[] =>
  HUMAN.map(([name, parent, pos]) => ({
    uid: nodeUid(name),
    name,
    parent: parent ? nodeUid(parent) : undefined,
    pos,
  }));
const HOLSTER = 0xabcdef01;
/** A sub-skeleton stored relative to its root (Spine2 at identity), like the game's attachment rigs. */
const holsterSkeleton = (): SkNode[] => [
  { uid: 0x7001n, name: 'Spine2', pos: [0, 0, 0] },
  { uid: 0x7002n, name: boneName(HOLSTER), parent: 0x7001n, pos: [0.15, 0.1, -0.2] },
];
const BODY_JOINTS = [
  'Hips',
  'Spine2',
  'LeftArm',
  'LeftHand',
  'RightArm',
  'RightHand',
  'LeftUpLeg',
  'LeftFoot',
  'RightUpLeg',
  'RightFoot',
];
const jointsOf = (names: string[]) => names.map((n) => ({ hash: boneHash(n), ib: IB(POS.get(n) as V3) }));

function near(a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-4) {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(eps);
}

// ─────────────── records ───────────────

describe('character records', () => {
  it('parses an operator record (deps, slots, name uid)', () => {
    const p = operatorPayload(
      423855929n,
      [
        { slot: 0, item: 0x100000001n },
        { slot: 1, item: 0x100000002n },
        { slot: 2, item: 0x100000003n },
      ],
      [0x55n, 0x66n],
    );
    const rec = parseOperator(p);
    expect(rec?.depCount).toBe(2);
    expect(rec?.deps).toEqual([0x55n, 0x66n]);
    expect(rec?.nameUid).toBe(423855929n);
    expect(rec?.slots).toEqual([
      { slot: 0, itemUid: 0x100000001n },
      { slot: 1, itemUid: 0x100000002n },
      { slot: 2, itemUid: 0x100000003n },
    ]);
    expect(parseOperator(new Uint8Array(8))).toBeUndefined();
  });

  it('parses items, appearances and bindings', () => {
    expect(parseItemAppearance(itemPayload(KIND.itemBody, 0x123456789n))).toBe(0x123456789n);
    expect(parseItemAppearance(itemPayload(KIND.itemBody, 0n))).toBeUndefined();
    const groups = parseAppearance(appearancePayload([[0x10000000an], [], [0x10000000bn, 0x10000000cn]]));
    expect(groups?.length).toBe(7);
    expect(groups?.[0]).toEqual([0x10000000an]);
    expect(groups?.[2]).toEqual([0x10000000bn, 0x10000000cn]);
    const b = parseBinding(bindingPayload(jointsOf(['Hips', 'Head']), 0x2000000aan, [0x2000000bbn]));
    expect(b?.bones.map((x) => x.hash)).toEqual([0xded10611, 0x07c159a2]);
    near(b?.bones[1].inverseBind ?? [], IB([0, 0, 1.6]));
    expect(b?.meshUid).toBe(0x2000000aan);
    expect(b?.materialUids).toEqual([0x2000000bbn]);
    // a bad bone tag rejects the record
    const bad = bindingPayload(jointsOf(['Hips']));
    bad[20] ^= 0xff;
    expect(parseBinding(bad)).toBeUndefined();
  });

  it('parses skeleton nodes with parent links and transforms', () => {
    const sk = parseSkeleton(skeletonPayload(humanSkeleton()));
    expect(sk?.declaredCount).toBe(HUMAN.length);
    expect(sk?.nodes.length).toBe(HUMAN.length);
    const hips = sk?.nodes.find((n) => n.hash === boneHash('Hips'));
    expect(hips?.parentUid).toBe(nodeUid('Root'));
    expect(hips?.hasTransform).toBe(true);
    near(hips?.modelPos ?? [], [0, 0, 1]);
    expect(sk?.nodes[0].parentUid).toBeUndefined();
  });

  it('scans u64 references with a filter', () => {
    const p = new W().u32(7).u64(0x100000001n).u8(1).u64(0x100000002n).u64(5n).bytes();
    const all = scanU64Refs(p, (v) => v === 0x100000001n || v === 0x100000002n);
    expect(all).toEqual([0x100000001n, 0x100000002n]);
    expect(scanU64Refs(p, () => true, 0x100000001n)).not.toContain(0x100000001n);
  });

  it('names bones by CRC32 (Mixamo names)', () => {
    expect(boneHash('Hips')).toBe(0xded10611);
    expect(boneHash('Root')).toBe(0xb6c65665);
    expect(knownBoneName(0x75f94d30)).toBe('RightHand');
    expect(knownBoneName(0x12345678)).toBeUndefined();
    expect(boneName(0x0000abcd)).toBe('b_0000ABCD');
    expect(parseHeroName('0x10')).toBe(16n);
    expect(() => parseHeroName('Thermite')).toThrow();
  });
});

// ─────────────── rig ───────────────

describe('character rig', () => {
  const human = parseSkeleton(skeletonPayload(humanSkeleton()));
  const holster = parseSkeleton(skeletonPayload(holsterSkeleton()));
  const body = parseBinding(bindingPayload(jointsOf(BODY_JOINTS)));
  if (!human || !holster || !body) throw new Error('synthetic records failed to parse');

  it('merges skeletons into one hierarchy and maps sub-skeleton frames through shared nodes', () => {
    const holsterBinding = parseBinding(bindingPayload([{ hash: HOLSTER, ib: IB([0, 0, 0]) }]));
    const rig = buildRig([body, holsterBinding as NonNullable<typeof holsterBinding>], [holster, human]);
    expect(rig.nodes.length).toBe(HUMAN.length + 1);
    const at = (name: string) => rig.nodes[rig.byHash.get(boneHash(name)) as number];
    // parents precede children
    rig.nodes.forEach((n, i) => {
      expect(n.parent).toBeLessThan(i);
    });
    expect(rig.nodes[at('Hips').parent].name).toBe('Root');
    expect(rig.nodes[at('LeftHand').parent].name).toBe('LeftArm');
    near(at('LeftHand').world.slice(12, 15), [-0.5, 0, 1.4]);
    // holster: relative (0.15, 0.1, -0.2) under Spine2 (z 1.3) → model (0.15, 0.1, 1.1)
    const h = rig.nodes[rig.byHash.get(HOLSTER) as number];
    expect(rig.nodes[h.parent].name).toBe('Spine2');
    near(h.world.slice(12, 15), [0.15, 0.1, 1.1]);
    // local TRS composes back to world
    const w = multiply(rig.nodes[h.parent].world, compose(h.t, h.q, h.s));
    near(w, h.world);
    expect(at('Hips').isJoint).toBe(true);
    expect(at('Root').isJoint).toBe(false);
  });

  it('prefers the skeleton whose poses agree with the inverse binds as the main frame', () => {
    // relative arm skeleton (root Spine2 at identity) with MORE joint hits than the model-space one
    const arms = parseSkeleton(
      skeletonPayload([
        { uid: 0x8001n, name: 'Spine2', pos: [0, 0, 0] },
        { uid: 0x8002n, name: 'LeftArm', parent: 0x8001n, pos: [-0.2, 0, 0.1] },
        { uid: 0x8003n, name: 'LeftHand', parent: 0x8002n, pos: [-0.5, 0, 0.1] },
        { uid: 0x8004n, name: 'RightArm', parent: 0x8001n, pos: [0.2, 0, 0.1] },
        { uid: 0x8005n, name: 'RightHand', parent: 0x8004n, pos: [0.5, 0, 0.1] },
      ]),
    );
    const trunk = parseSkeleton(
      skeletonPayload([
        { uid: 0x9001n, name: 'Root', pos: [0, 0, 0] },
        { uid: 0x9002n, name: 'Hips', parent: 0x9001n, pos: [0, 0, 1] },
        { uid: 0x9003n, name: 'Spine2', parent: 0x9002n, pos: [0, 0, 1.3] },
      ]),
    );
    const fp = parseBinding(
      bindingPayload(jointsOf(['Hips', 'Spine2', 'LeftArm', 'LeftHand', 'RightArm', 'RightHand'])),
    );
    if (!arms || !trunk || !fp) throw new Error('parse');
    const rig = buildRig([fp], [arms, trunk]);
    const at = (name: string) => rig.nodes[rig.byHash.get(boneHash(name)) as number];
    near(at('LeftHand').world.slice(12, 15), [-0.5, 0, 1.4]);
    near(at('RightHand').world.slice(12, 15), [0.5, 0, 1.4]);
    expect(rig.nodes[at('LeftArm').parent].name).toBe('Spine2');
    // the rig agrees with the binding: W · IB = identity for every joint
    for (const m of bindPoseMatrices(rig, fp)) near(m, compose([0, 0, 0], [0, 0, 0, 1]));
  });

  it('places joints missing from every skeleton from their inverse bind', () => {
    const extra = parseBinding(bindingPayload([{ hash: 0x0badf00d, ib: IB([1, 2, 3]) }]));
    const rig = buildRig([body, extra as NonNullable<typeof extra>], [human]);
    const n = rig.nodes[rig.byHash.get(0x0badf00d) as number];
    expect(rig.stats.orphanJoints).toBe(1);
    expect(n.parent).toBe(-1);
    near(n.world.slice(12, 15), [1, 2, 3]);
  });

  it('builds a manifest skeleton: main joints first, then sockets and connecting chains', () => {
    const rig = buildRig([body], [human]);
    const main = parseBinding(bindingPayload(jointsOf(['Hips', 'LeftHand'])));
    const bones = manifestBones(rig, main, [boneHash('Head')]);
    expect(bones.map((b) => b.name)).toEqual(['Hips', 'Spine2', 'Neck', 'Head', 'LeftArm', 'LeftHand']);
    const idx = (n: string) => bones.findIndex((b) => b.name === n);
    expect(bones[idx('Hips')].parent).toBe(-1);
    expect(bones[idx('LeftHand')].parent).toBe(idx('LeftArm'));
    expect(bones[idx('Head')].parent).toBe(idx('Neck'));
    expect(bones[idx('Neck')].parent).toBe(idx('Spine2'));
    expect(bones[idx('Spine2')].parent).toBe(idx('Hips'));
    near(bones[idx('Head')].bindPos ?? [], [0, 0, 1.6]);
    near(bones[idx('Head')].inverseBind, IB([0, 0, 1.6]));
    expect(bones[0].hash).toBe(0xded10611);
  });
});

// ─────────────── geometry / GLB ───────────────

/** One triangle per entry, each fully weighted to `joint`. */
function triMesh(uid: bigint, tris: { p: V3[]; joint: number }[], extraIndices: number[] = []): DecodedMesh {
  const n = tris.length * 3;
  const positions = new Float32Array(n * 3);
  const normals = new Float32Array(n * 3);
  const uv0 = new Float32Array(n * 2);
  const joints = new Uint16Array(n * 4);
  const weights = new Float32Array(n * 4);
  const min: V3 = [Infinity, Infinity, Infinity];
  const max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const [ti, t] of tris.entries())
    for (const [k, p] of t.p.entries()) {
      const v = ti * 3 + k;
      positions.set(p, v * 3);
      normals.set([0, 0, 2], v * 3); // not unit on purpose
      uv0.set([k * 0.5, 0.25], v * 2);
      joints[v * 4] = t.joint;
      weights[v * 4] = 1;
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], p[a]);
        max[a] = Math.max(max[a], p[a]);
      }
    }
  const indices = Uint32Array.from([...Array.from({ length: n }, (_, i) => i), ...extraIndices]);
  return {
    uid,
    vertexCount: n,
    positions,
    normals,
    uv0,
    joints,
    weights,
    indices,
    lods: [{ submeshes: [{ start: 0, count: indices.length, slot: 0 }] }],
    bounds: { min, max },
  };
}

const tri = (c: V3, joint: number, s = 0.05) => ({
  p: [c, [c[0] + s, c[1], c[2]] as V3, [c[0], c[1], c[2] + s] as V3],
  joint,
});

describe('character geometry', () => {
  it('extracts LOD0: drops degenerate / out-of-range triangles, compacts vertices, flips V', () => {
    const m = triMesh(1n, [tri([0, 0, 0], 0), tri([1, 0, 0], 0)], [0, 0, 1, 0, 1, 99]);
    m.lods = [
      {
        submeshes: [
          { start: 0, count: 3, slot: 2 },
          { start: 3, count: 9, slot: 0 },
        ],
      },
    ];
    const g = extractLod0(m);
    expect(g.triangles).toBe(2);
    expect(g.groups.map((x) => x.slot)).toEqual([0, 2]);
    expect(g.vertexCount).toBe(6);
    expect(g.uv0?.[1]).toBeCloseTo(0.75);
    expect(g.normals?.[2]).toBeCloseTo(1);
    near(g.bounds.max, [1.05, 0, 0.05]);
  });

  it('extracts a later LOD: its own island range over the shared vertex buffer', () => {
    const m = triMesh(1n, [tri([0, 0, 0], 0), tri([1, 0, 0], 0), tri([2, 0, 0], 0)]);
    m.lods = [
      { submeshes: [{ start: 0, count: 9, slot: 0 }] },
      { submeshes: [{ start: 3, count: 3, slot: 1 }] },
      { submeshes: [] },
    ];
    expect(lodCount(m)).toBe(2);
    const g = extractLod(m, 1);
    expect(g.triangles).toBe(1);
    expect(g.groups.map((x) => x.slot)).toEqual([1]);
    expect(Array.from(g.source)).toEqual([3, 4, 5]);
    near(g.bounds.min, [1, 0, 0]);
    expect(extractLod(m, 2).vertexCount).toBe(0);
    expect(extractLod(m, 0).triangles).toBe(extractLod0(m).triangles);
  });

  it('maps skin weights through the bone palette, merges duplicates and normalises', () => {
    const m = triMesh(1n, [tri([0, 0, 0], 0)]);
    m.joints?.set([1, 1, 0, 0], 0);
    m.weights?.set([0.25, 0.25, 0.25, 0], 0);
    m.weights?.set([0, 0, 0, 0], 4); // vertex 1 unbound
    m.bonePalette = [boneHash('LeftHand'), boneHash('Hips')];
    const binding = parseBinding(bindingPayload(jointsOf(['Hips', 'LeftHand'])));
    const s = skinWeights(m, extractLod0(m), binding as NonNullable<typeof binding>);
    expect(s?.unbound).toBe(1);
    expect(Array.from(s?.joints.slice(0, 2) ?? [])).toEqual([0, 1]); // Hips (palette 1), LeftHand (0)
    expect(s?.weights[0]).toBeCloseTo(2 / 3);
    expect(s?.weights[1]).toBeCloseTo(1 / 3);
    expect(s?.weights[4]).toBe(1);
  });

  it('bakes meshes authored in another frame to the rig bind pose', () => {
    const human = parseSkeleton(skeletonPayload(humanSkeleton()));
    const holster = parseSkeleton(skeletonPayload(holsterSkeleton()));
    const hb = parseBinding(bindingPayload([{ hash: HOLSTER, ib: IB([0, 0, 0]) }]));
    if (!human || !holster || !hb) throw new Error('parse');
    const rig = buildRig([hb], [human, holster]);
    const m = triMesh(1n, [tri([0, 0, 0], 0)]);
    const geo = extractLod0(m);
    const skin = skinWeights(m, geo, hb);
    const moved = bakeBindPose(geo, skin as NonNullable<typeof skin>, bindPoseMatrices(rig, hb));
    expect(moved).toBeCloseTo(Math.hypot(0.15, 0.1, 1.1), 4);
    near(geo.positions.slice(0, 3), [0.15, 0.1, 1.1]);
    near(geo.bounds.min, [0.15, 0.1, 1.1]);
    // already in the rig frame → no-op
    expect(bakeBindPose(geo, skin as NonNullable<typeof skin>, [compose([0, 0, 0], [0, 0, 0, 1])])).toBe(0);
  });

  it('writes skinned GLBs that re-read with a valid skin and an identity bind pose', async () => {
    const human = parseSkeleton(skeletonPayload(humanSkeleton()));
    const body = parseBinding(bindingPayload(jointsOf(BODY_JOINTS)));
    if (!human || !body) throw new Error('parse');
    const rig = buildRig([body], [human]);
    const m = triMesh(
      1n,
      BODY_JOINTS.map((n, j) => tri(POS.get(n) as V3, j)),
    );
    const geo = extractLod0(m);
    const skin = skinWeights(m, geo, body);
    const res = await buildSkinnedGlb(
      rig,
      [{ name: 'body_0', geo, skin, binding: body, inverseBinds: rigInverseBinds(rig, body), materials: [] }],
      { heroName: 'test' },
    );
    expect(res.joints).toBe(BODY_JOINTS.length);
    expect(res.triangles).toBe(BODY_JOINTS.length);
    const doc = await new NodeIO().readBinary(res.glb);
    const root = doc.getRoot();
    const skins = root.listSkins();
    expect(skins.length).toBe(1);
    const joints = skins[0].listJoints();
    expect(joints.map((j) => j.getName())).toEqual(BODY_JOINTS);
    expect((joints[0].getExtras() as { hash: number }).hash).toBe(0xded10611);
    const ibm = skins[0].getInverseBindMatrices()?.getArray() as Float32Array;
    expect(ibm.length).toBe(16 * BODY_JOINTS.length);
    const prim = root.listMeshes()[0].listPrimitives()[0];
    const pos = prim.getAttribute('POSITION')?.getArray() as Float32Array;
    const jnt = prim.getAttribute('JOINTS_0')?.getArray() as Uint8Array;
    const wgt = prim.getAttribute('WEIGHTS_0')?.getArray() as Float32Array;
    const idx = prim.getIndices()?.getArray() as Uint16Array;
    expect(Math.max(...idx)).toBeLessThan(pos.length / 3);
    // bind pose: Σ w · (jointWorld · IBM) · p == p
    const world = (n: GltfNode) => n.getWorldMatrix() as unknown as Mat4;
    for (let v = 0; v < pos.length / 3; v++) {
      let ws = 0;
      const acc = [0, 0, 0];
      for (let k = 0; k < 4; k++) {
        const w = wgt[v * 4 + k];
        if (!w) continue;
        ws += w;
        const j = jnt[v * 4 + k];
        const mm = multiply(world(joints[j]), Array.from(ibm.subarray(j * 16, j * 16 + 16)));
        const q = transformPoint(mm, [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]]);
        for (let a = 0; a < 3; a++) acc[a] += w * q[a];
      }
      expect(ws).toBeCloseTo(1, 5);
      near(acc, pos.subarray(v * 3, v * 3 + 3), 1e-4);
    }
    // every rig node is in the document (hierarchy rebuilt), Root at the scene root
    expect(root.listNodes().filter((n) => !n.getMesh()).length).toBe(HUMAN.length);
    expect(
      root
        .listScenes()[0]
        .listChildren()
        .some((n) => n.getName() === 'Root'),
    ).toBe(true);
  });

  it('writes rigid GLBs (weapons) with default materials', async () => {
    const m = triMesh(1n, [tri([0, -0.4, 0], 0, 0.8)]);
    const res = await buildRigidGlb([
      { name: 'w', geo: extractLod0(m), materials: [] },
      { name: 'w2', geo: extractLod0(m), materials: [] },
    ]);
    const doc = await new NodeIO().readBinary(res.glb);
    expect(doc.getRoot().listSkins().length).toBe(0);
    expect(doc.getRoot().listMaterials().length).toBe(1); // one shared default per slot
    expect(res.triangles).toBe(2);
  });

  it('embeds a texture shared by several materials once', async () => {
    const m = triMesh(1n, [tri([0, 0, 0], 0)]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const res = await buildRigidGlb([
      { name: 'a', geo: extractLod0(m), materials: [{ name: 'a', color: [1, 1, 1, 1], baseColorPng: png }] },
      { name: 'b', geo: extractLod0(m), materials: [{ name: 'b', color: [1, 0, 0, 1], baseColorPng: png }] },
    ]);
    const doc = await new NodeIO().readBinary(res.glb);
    expect(doc.getRoot().listMaterials().length).toBe(2);
    expect(doc.getRoot().listTextures().length).toBe(1);
  });

  it('loads materials with rgba8 textures as embedded PNGs', async () => {
    const rgba = new Uint8Array(4 * 4 * 4).fill(200);
    rgba[4] = 90; // not a flat placeholder
    const loader = new MaterialLoader({} as Forge, 2, {
      readMaterial: async (_f, uid) =>
        uid === 1n
          ? { uid, albedo: 5n, color: [1, 1, 1, 1], alphaMode: 'mask', alphaCutoff: 0.3 }
          : undefined,
      readTextureMap: async (_f, uid) => ({
        uid,
        tier: 0,
        format: 'rgba8',
        width: 4,
        height: 4,
        srgb: true,
        data: rgba,
        mips: [{ byteOffset: 0, byteLength: rgba.length, width: 4, height: 4 }],
      }),
    });
    const [a, b] = await loader.slots([1n, 2n], 'x');
    expect(a?.alphaMode).toBe('mask');
    expect(Array.from(a?.baseColorPng?.subarray(1, 4) ?? [])).toEqual([0x50, 0x4e, 0x47]); // "PNG"
    expect(b).toBeUndefined();
    expect(loader.stats).toMatchObject({ materials: 2, defined: 1, textures: 1 });
  });
});

// ─────────────── buildCharacter on a fake forge ───────────────

function fakeForge(subs: { uid: bigint; kind: number; payload: Uint8Array }[]): Forge {
  const files = subs.map(
    (s) => ({ offset: 0, size: s.payload.length, nameLen: 0, name: new Uint8Array(), ...s }) as SubFile,
  );
  const at = new Map(files.map((f, i) => [f.uid, i]));
  const index = {
    forges: [{ name: 'datapc64.forge', size: 1, mtimeMs: 0 }],
    has: (uid: bigint) => at.has(uid),
    // the hinted sub index is deliberately wrong (like the core u16 wrap); readSub must verify uids
    locations: (uid: bigint) =>
      at.has(uid)
        ? [{ entry: 0, forge: 0, forgeName: 'datapc64.forge', offset: 0, sub: 0, size: 0, asset: 0 }]
        : [],
    forgeIndexOf: (n: string) => (n.toLowerCase() === 'datapc64.forge' ? 0 : -1),
    d: { assetForge: Uint16Array.of(0) },
  };
  return { gameDir: '', index, reader: { readAsset: () => ({ subs: files }) } } as unknown as Forge;
}

const U = (n: number) => 0x100000000n + BigInt(n);
const ID = {
  op: U(1),
  body: U(2),
  head: U(3),
  gun: U(4),
  appBody: U(10),
  appHead: U(11),
  appGun: U(12),
  mBody: U(20),
  mHead: U(21),
  mGun: U(22),
  mFp: U(23),
  bBody: U(30),
  bHolster: U(31),
  bHead: U(32),
  bGun: U(33),
  bFp: U(34),
  skHuman: U(40),
  skHolster: U(41),
  meshBody: U(50),
  meshHolster: U(51),
  meshHead: U(52),
  meshGun: U(53),
  meshFp: U(54),
  bBarrel: U(35),
  meshBarrel: U(55),
};
const HERO = 423855929n;

function syntheticGame() {
  const sub = (uid: bigint, kind: number, payload: Uint8Array) => ({ uid, kind, payload });
  const forge = fakeForge([
    sub(U(99), 0x12345678, new Uint8Array(64)),
    sub(
      ID.op,
      KIND.operator,
      operatorPayload(HERO, [
        { slot: 0, item: ID.body },
        { slot: 1, item: ID.head },
        { slot: 2, item: ID.gun },
      ]),
    ),
    sub(ID.body, KIND.itemBody, itemPayload(KIND.itemBody, ID.appBody)),
    sub(ID.head, KIND.itemHead, itemPayload(KIND.itemHead, ID.appHead)),
    sub(ID.gun, KIND.itemWeapon, itemPayload(KIND.itemWeapon, ID.appGun)),
    sub(ID.appBody, KIND.appearance, appearancePayload([[ID.mBody], [], [ID.mFp]])),
    sub(ID.appHead, KIND.appearance, appearancePayload([[ID.mHead]])),
    sub(ID.appGun, KIND.appearance, appearancePayload([[ID.mGun], [ID.mGun]])),
    sub(ID.mBody, KIND.model, modelPayload([ID.bBody, ID.bHolster, ID.skHuman, ID.skHolster])),
    sub(ID.mHead, KIND.model, modelPayload([ID.bHead, ID.skHuman])),
    sub(ID.mGun, KIND.model, modelPayload([ID.bGun, ID.bBarrel])),
    sub(ID.mFp, KIND.model, modelPayload([ID.bFp, ID.skHuman])),
    sub(ID.bBody, KIND.binding, bindingPayload(jointsOf(BODY_JOINTS), ID.meshBody, [U(60)])),
    sub(ID.bHolster, KIND.binding, bindingPayload([{ hash: HOLSTER, ib: IB([0, 0, 0]) }], ID.meshHolster)),
    sub(ID.bHead, KIND.binding, bindingPayload(jointsOf(['Head', 'Neck']), ID.meshHead)),
    sub(ID.bGun, KIND.binding, bindingPayload([{ hash: 0x1234, ib: IB([0, 0, 0]) }], ID.meshGun)),
    sub(ID.bBarrel, KIND.binding, bindingPayload([{ hash: 0x1234, ib: IB([0, 0, 0]) }], ID.meshBarrel)),
    sub(ID.bFp, KIND.binding, bindingPayload(jointsOf(['LeftHand', 'RightHand']), ID.meshFp)),
    sub(ID.skHuman, KIND.skeleton, skeletonPayload(humanSkeleton())),
    sub(ID.skHolster, KIND.skeleton, skeletonPayload(holsterSkeleton())),
    ...[ID.meshBody, ID.meshHolster, ID.meshHead, ID.meshGun, ID.meshBarrel, ID.meshFp].map((u) =>
      sub(u, KIND.mesh, new Uint8Array(16)),
    ),
  ]);
  const meshes = new Map<bigint, DecodedMesh>([
    [
      ID.meshBody,
      triMesh(
        ID.meshBody,
        BODY_JOINTS.map((n, j) => tri(POS.get(n) as V3, j)),
      ),
    ],
    [ID.meshHolster, triMesh(ID.meshHolster, [tri([0, 0, 0], 0)])],
    [
      ID.meshHead,
      triMesh(ID.meshHead, [{ p: [POS.get('Head') as V3, [0.1, 0, 1.6], [0, 0, 1.8]], joint: 0 }]),
    ],
    [
      ID.meshGun,
      triMesh(ID.meshGun, [
        {
          p: [
            [0, -0.4, 0],
            [0.05, 0.4, 0],
            [0, 0.4, 0.1],
          ],
          joint: 0,
        },
      ]),
    ],
    // a second weapon mesh continuing the first along +Y: the length spans both
    [
      ID.meshBarrel,
      triMesh(ID.meshBarrel, [
        {
          p: [
            [0, 0.4, 0],
            [0.02, 0.6, 0],
            [0, 0.6, 0.02],
          ],
          joint: 0,
        },
      ]),
    ],
    [ID.meshFp, triMesh(ID.meshFp, [tri([-0.5, 0, 1.4], 0), tri([0.5, 0, 1.4], 1)])],
  ]);
  const decodeMesh = async (_f: Forge, uid: bigint) => meshes.get(uid);
  return { forge, decodeMesh };
}

describe('buildCharacter (synthetic game)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-char-'));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const logs: string[] = [];
  const ctx = (forge: Forge, force = false): JobContext => ({
    forge,
    cacheDir: tmp,
    jobId: 't',
    kind: 'characters',
    force,
    textureTier: 2,
    progress: () => {},
    log: (m) => logs.push(m),
  });
  const deps = (decodeMesh: (f: Forge, u: bigint) => Promise<DecodedMesh | undefined>) => ({
    decodeMesh,
    readMaterial: async () => undefined,
    readTextureMap: async () => undefined,
  });

  it('resolves the record chain (with uid-verified reads)', () => {
    const { forge } = syntheticGame();
    expect(readSub(forge, ID.op)?.kind).toBe(KIND.operator);
    const op = resolveOperator(forge, HERO.toString());
    expect(op?.operatorUid).toBe(ID.op);
    expect(op?.items.map((i) => [i.slot, i.itemKind])).toEqual([
      [0, KIND.itemBody],
      [1, KIND.itemHead],
      [2, KIND.itemWeapon],
    ]);
    expect(op?.items[0].groups[2]).toEqual([ID.mFp]);
    const m = collectModel(forge, [ID.mBody]);
    expect(m.bindings.map((b) => b.uid)).toEqual([ID.bBody, ID.bHolster]);
    expect(m.skeletons.map((s) => s.uid)).toEqual([ID.skHuman, ID.skHolster]);
    expect(resolveOperator(forge, '12345')).toBeUndefined();
  });

  let asset: CharacterAsset;
  it('builds skinned parts, weapons and the manifest', async () => {
    const { forge, decodeMesh } = syntheticGame();
    asset = await buildCharacter(ctx(forge, true), HERO.toString(), {
      deps: deps(decodeMesh),
      previews: true,
    });
    const dir = path.join(tmp, 'characters', HERO.toString());
    expect(asset.format).toBe('r6-character');
    expect(asset.heroName).toBe(HERO.toString());
    expect(asset.body).toMatchObject({ bones: BODY_JOINTS.length, triangles: BODY_JOINTS.length + 1 });
    expect(asset.head?.triangles).toBe(1);
    expect(asset.fpArms?.triangles).toBe(2);
    expect(asset.body?.url).toBe(`r6asset://cache/characters/${HERO}/body.glb`);
    // manifest: body joints + Head (socket) and its chain, parents first
    const names = asset.skeleton.bones.map((b) => b.name);
    expect(names).toEqual(['Hips', 'Spine2', 'Neck', 'Head', ...BODY_JOINTS.slice(2)]);
    for (const [i, b] of asset.skeleton.bones.entries()) expect(b.parent).toBeLessThan(i);
    expect(asset.skeleton.bones.find((b) => b.name === 'Hips')?.bindPos?.[2]).toBeCloseTo(1.0, 5);
    expect(asset.sockets).toEqual({ rightHand: 'RightHand', leftHand: 'LeftHand', head: 'Head' });
    expect(asset.heights).toEqual({ head: 1.8, eye: 1.685 });
    expect(asset.weapons).toEqual([
      {
        slot: 2,
        itemUid: ID.gun.toString(),
        url: `r6asset://cache/characters/${HERO}/weapon_2.glb`,
        lengthM: 1.0,
      },
    ]);
    for (const f of ['manifest.json', 'build.json', 'body.glb', 'head.glb', 'fparms.glb', 'weapon_2.glb'])
      expect(fs.existsSync(path.join(dir, f))).toBe(true);
    expect(fs.statSync(path.join(dir, 'preview_front.png')).size).toBeGreaterThan(100);
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'build.json'), 'utf8')) as CharacterBuildInfo;
    expect(info.complete).toBe(true);
    expect(info.parts.body).toMatchObject({ bindings: 2, decoded: 2, failed: 0, joints: BODY_JOINTS.length });
    expect(info.parts.weapon_2).toMatchObject({ bindings: 2, decoded: 2, triangles: 2 });
    // the holster mesh (authored bone-local) was re-posed onto the holster bone
    expect(logs.some((l) => l.includes('body_1 re-posed'))).toBe(true);
    const doc = await new NodeIO().readBinary(new Uint8Array(fs.readFileSync(path.join(dir, 'body.glb'))));
    const holster = doc
      .getRoot()
      .listMeshes()
      .find((m) => m.getName() === 'body_1');
    const hp = holster?.listPrimitives()[0].getAttribute('POSITION')?.getArray() as Float32Array;
    near(hp.subarray(0, 3), [0.15, 0.1, 1.1]);
    expect(
      doc
        .getRoot()
        .listSkins()
        .map((s) => s.listJoints().length),
    ).toEqual([BODY_JOINTS.length, 1]);
  });

  it('serves the cache on a second request (still rewriting manifest.json last)', async () => {
    const { forge, decodeMesh } = syntheticGame();
    const manifest = path.join(tmp, 'characters', HERO.toString(), 'manifest.json');
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(manifest, past, past);
    logs.length = 0;
    const again = await buildCharacter(ctx(forge), HERO.toString(), {
      deps: deps(decodeMesh),
      previews: true,
    });
    expect(logs).toEqual([`character ${HERO}: cached`]);
    expect(again).toEqual(JSON.parse(JSON.stringify(asset)));
    expect(fs.statSync(manifest).mtimeMs).toBeGreaterThan(past.getTime() + 1000);
  });

  it('rebuilds when the texture tier changes and drops stale previews', async () => {
    const { forge, decodeMesh } = syntheticGame();
    const dir = path.join(tmp, 'characters', HERO.toString());
    logs.length = 0;
    await buildCharacter({ ...ctx(forge), textureTier: 3 }, HERO.toString(), { deps: deps(decodeMesh) });
    expect(logs.some((l) => l.endsWith('cached'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'preview_front.png'))).toBe(false);
    // previews requested again → not served from the preview-less build
    logs.length = 0;
    await buildCharacter({ ...ctx(forge), textureTier: 3 }, HERO.toString(), {
      deps: deps(decodeMesh),
      previews: true,
    });
    expect(logs.some((l) => l.endsWith('cached'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'preview_front.png'))).toBe(true);
  });

  it('keeps the real skeleton when no geometry decodes (incomplete, no parts)', async () => {
    const { forge } = syntheticGame();
    const hex = `0x${HERO.toString(16)}`;
    const a = await buildCharacter(ctx(forge, true), hex, { deps: deps(async () => undefined) });
    expect(a.heroName).toBe(hex); // directory / URLs keep the caller's key
    expect(a.body).toBeUndefined();
    expect(a.skeleton.bones.map((b) => b.name)).toEqual(asset.skeleton.bones.map((b) => b.name));
    expect(a.heights?.head).toBeCloseTo(1.78, 5); // Head bone + 0.18
    const info = JSON.parse(
      fs.readFileSync(path.join(tmp, 'characters', hex, 'build.json'), 'utf8'),
    ) as CharacterBuildInfo;
    expect(info.complete).toBe(false);
    expect(info.parts.body).toMatchObject({ bindings: 2, decoded: 0, failed: 2 });
  });

  it('does not throw on invalid or tiny heronames (proxy skeleton, path-safe key)', async () => {
    const { forge, decodeMesh } = syntheticGame();
    for (const [name, key] of [
      ['thermite', 'thermite'],
      ['../x y', '.._x_y'],
      ['0', '0'],
    ]) {
      const a = await buildCharacter(ctx(forge, true), name, { deps: deps(decodeMesh) });
      expect(a.heroName).toBe(key);
      expect(a.body).toBeUndefined();
      expect(fs.existsSync(path.join(tmp, 'characters', key, 'manifest.json'))).toBe(true);
    }
    expect(resolveOperator(forge, '0')).toBeUndefined();
  });

  it('writes a proxy skeleton for an unknown heroname', async () => {
    const { forge, decodeMesh } = syntheticGame();
    const a = await buildCharacter(ctx(forge, true), '777777777', { deps: deps(decodeMesh) });
    expect(a.format).toBe('r6-character');
    expect(a.skeleton.bones.length).toBeGreaterThan(10);
    const info = JSON.parse(
      fs.readFileSync(path.join(tmp, 'characters', '777777777', 'build.json'), 'utf8'),
    ) as CharacterBuildInfo;
    expect(info.error).toMatch(/no operator record/);
  });

  it('writes the game LODs of body and head as <part>_lods.glb (LOD0 files unchanged)', async () => {
    const { forge, decodeMesh } = syntheticGame();
    const dir = path.join(tmp, 'characters', HERO.toString());
    const lod0 = fs.readFileSync(path.join(dir, 'body.glb'));
    // body mesh: LOD1 = its first two triangles, LOD2 = the first; holster and head: LOD0 only
    const withLods = async (f: Forge, uid: bigint) => {
      const m = await decodeMesh(f, uid);
      if (!m || uid !== ID.meshBody) return m;
      return {
        ...m,
        lods: [
          m.lods[0],
          { submeshes: [{ start: 0, count: 6, slot: 0 }] },
          { submeshes: [{ start: 0, count: 3, slot: 0 }] },
        ],
      };
    };
    const a = await buildCharacter(ctx(forge, true), HERO.toString(), { deps: deps(withLods) });
    expect(fs.readFileSync(path.join(dir, 'body.glb')).equals(lod0)).toBe(true);
    // the holster (one level) counts its LOD0 at every level
    expect(a.body?.lods).toEqual({
      url: `r6asset://cache/characters/${HERO}/body_lods.glb`,
      triangles: [3, 2],
    });
    expect(a.head?.lods).toBeUndefined();
    expect(a.fpArms?.lods).toBeUndefined();
    expect(fs.existsSync(path.join(dir, 'head_lods.glb'))).toBe(false);
    const doc = await new NodeIO().readBinary(
      new Uint8Array(fs.readFileSync(path.join(dir, 'body_lods.glb'))),
    );
    const nodes = doc
      .getRoot()
      .listNodes()
      .filter((n) => n.getMesh());
    expect(nodes.map((n) => [n.getName(), n.getExtras()])).toEqual([
      ['body_0_lod1', { r6lod: { level: 1, node: 'body_0' } }],
      ['body_0_lod2', { r6lod: { level: 2, node: 'body_0' } }],
    ]);
    // same skin joints as LOD0, no textures
    expect(nodes.map((n) => n.getSkin()?.listJoints().length)).toEqual([
      BODY_JOINTS.length,
      BODY_JOINTS.length,
    ]);
    expect(doc.getRoot().listTextures()).toHaveLength(0);
    // a build without LODs removes a stale LOD file
    await buildCharacter(ctx(forge, true), HERO.toString(), { deps: deps(decodeMesh) });
    expect(fs.existsSync(path.join(dir, 'body_lods.glb'))).toBe(false);
  });

  it('renders bind-pose previews', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'pv-'));
    const files = writeCharacterPreviews(
      dir,
      [
        {
          positions: new Float32Array([0, 0, 0, 0.5, 0, 0, 0, 0, 1.8]),
          indices: new Uint32Array([0, 1, 2]),
          color: [200, 200, 200],
        },
      ],
      asset.skeleton.bones,
      { prefix: 'x_', size: 128 },
    );
    expect(Object.values(files).every((f) => fs.statSync(f).size > 100)).toBe(true);
  });
});

describe('character material colour', () => {
  it('textured materials use a white factor (header colours are ID colours, not tints)', () => {
    expect(characterColor([1, 0, 0.898, 1], true)).toEqual([1, 1, 1, 1]);
    expect(characterColor([0, 1, 0.353, 0.35], true)).toEqual([1, 1, 1, 0.35]);
  });

  it('untextured: near-grey paints are kept, saturated ID colours become neutral', () => {
    expect(characterColor([0.44, 0.376, 0.227, 1], false)).toEqual([0.44, 0.376, 0.227, 1]);
    expect(characterColor([1, 0, 0.898, 1], false)).toEqual([...NEUTRAL_CHARACTER_COLOR, 1]);
    expect(characterColor([0.62, 0.85, 0.84, 1], false)).toEqual([...NEUTRAL_CHARACTER_COLOR, 1]);
  });
});

describe('placeholder textures', () => {
  it('a tiny single-colour texture is a placeholder; real or large textures are not', () => {
    const flat = new Uint8Array(8 * 8 * 4).fill(128);
    expect(isPlaceholderTexture(flat, 8, 8)).toBe(true);
    const varied = flat.slice();
    varied[20] = 40;
    expect(isPlaceholderTexture(varied, 8, 8)).toBe(false);
    expect(isPlaceholderTexture(new Uint8Array(128 * 128 * 4).fill(128), 128, 128)).toBe(false);
  });
});
