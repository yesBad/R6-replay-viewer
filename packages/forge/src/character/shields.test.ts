/**
 * Unit 83: carried-shield detection (handle bones, not rooted at the pawn), the held model's rest frame
 * (bind × inverse bind of its root) and the fold clips (only when they key the held skeleton).
 */
import { describe, expect, it } from 'vitest';
import type { GadgetPart, ResolvedGadget, ResolvedPrefab } from '../gadget/resolve';
import type { WorldSource } from '../world/source';
import { boneHash } from './boneNames';
import { compose, invert, type Mat4, multiply, type Q4, type V3 } from './math';
import { KIND, parseSkeleton, SKELETON_NODE_TAG, SKELETON_XFORM_TAG } from './records';
import { hasShieldHandle, SHIELD_FOLD_CLIPS, SHIELD_HANDLE_BONES, shieldOf } from './shields';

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

interface SkNode {
  uid: bigint;
  hash: number;
  parent?: bigint;
  pos: V3;
  rot?: Q4;
}

function skeletonPayload(nodes: SkNode[]) {
  const w = new W().u32(KIND.skeleton).u32(0).u32(nodes.length).padTo(16);
  for (const n of nodes) {
    w.u64(n.uid).u32(SKELETON_NODE_TAG).u32(n.hash);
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

const ROOT = boneHash('Root');
const [HANDLE, STRAP] = SHIELD_HANDLE_BONES;
const PLATE = 0x6a4404d0;
const PAWN = 0x22e53c03;
// a plate turn about the root, as Blitz's held skeleton (normalised)
const TURN: Q4 = ((q: Q4): Q4 => {
  const n = Math.hypot(...q);
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
})([-0.335, 0.386, 0.555, 0.656]);

function source(skeletons: Record<string, SkNode[]>): WorldSource {
  const res = new Map<bigint, Uint8Array>();
  for (const [uid, nodes] of Object.entries(skeletons)) res.set(BigInt(uid), skeletonPayload(nodes));
  return {
    read: (u) => {
      const p = res.get(u);
      return p ? { kind: KIND.skeleton, payload: p, forge: 'test.forge' } : undefined;
    },
    has: (u) => res.has(u),
    kindOf: (u) => (res.has(u) ? KIND.skeleton : undefined),
    forgeOf: () => 'test.forge',
  };
}

const part = (skel: bigint, bones: GadgetPart['bones']): GadgetPart => ({
  meshUid: 1n,
  materialUids: [],
  bones,
  skeletonUids: [skel],
  matrix: compose([0, 0, 0], [0, 0, 0, 1]),
  entityUid: 0n,
  source: 'wrapper',
});
const prefab = (entityUid: bigint, parts: GadgetPart[]): ResolvedPrefab => ({
  refUid: 0n,
  entityUid,
  parts,
  pieces: [],
  breakableGroups: [],
  entities: 1,
});
const gadget = (prefabs: ResolvedPrefab[]): ResolvedGadget => ({ assetUid: 9n, prefabs, skins: 0 });

// world skeleton: plate bones at identity; held: the plate turned about the root (the attach frame)
const WORLD: SkNode[] = [
  { uid: 100n, hash: ROOT, pos: [0, 0, 0] },
  { uid: 101n, hash: HANDLE, parent: 100n, pos: [0.088, 0.064, 0.302] },
  { uid: 102n, hash: STRAP, parent: 100n, pos: [0.103, 0.058, 0.159] },
];
const HELD: SkNode[] = [
  { uid: 200n, hash: ROOT, pos: [0, 0, 0] },
  { uid: 201n, hash: HANDLE, parent: 200n, pos: [-0.019, 0.313, 0.071], rot: TURN },
  { uid: 202n, hash: STRAP, parent: 200n, pos: [-0.027, 0.196, -0.015], rot: TURN },
  { uid: 203n, hash: PLATE, parent: 200n, pos: [0.022, 0.388, 0.225], rot: TURN },
];

describe('carried shields', () => {
  const src = source({
    10: WORLD,
    20: HELD,
    30: [...WORLD, { uid: 103n, hash: PAWN, parent: 100n, pos: [0, 0, 1.2] }],
  });

  it('a skeleton with both handle bones, not rooted at the pawn, is a shield', () => {
    const k = (uid: bigint) => parseSkeleton(src.read(uid)?.payload ?? new Uint8Array());
    expect(hasShieldHandle(k(10n))).toBe(true);
    expect(hasShieldHandle(k(30n))).toBe(false);
    expect(hasShieldHandle(undefined)).toBe(false);
  });

  it('reads the held prefab, its rest (bind × inverse bind of the root) and only the fold clips that key it', () => {
    // the held mesh is in the model frame: its inverse bind undoes a model-frame bind, not the held one
    const turned = compose([-0.047, -0.057, -0.02], TURN);
    const inverseBind = invert(compose([0, 0, 0], [0, 0, 0, 1])) as Mat4;
    const rootBind = multiply(invert(compose([0, 0, 0], [0, 0, 0, 1])) as Mat4, turned);
    const g = gadget([
      prefab(1000n, [part(10n, [])]),
      prefab(2000n, [part(20n, [{ hash: ROOT, inverseBind: multiply(inverseBind, rootBind) }])]),
    ]);
    const keys = new Map<bigint, ReadonlySet<number>>([
      [SHIELD_FOLD_CLIPS.fold, new Set([ROOT, PLATE])],
      [SHIELD_FOLD_CLIPS.unfold, new Set([ROOT])],
    ]);
    const s = shieldOf(src, g, (u) => keys.get(u));
    expect(s?.held).toBe(2000n);
    // bind(root) = identity, so rest = the inverse bind as given
    const want = multiply(inverseBind, rootBind);
    s?.rest?.forEach((v, i) => {
      expect(v).toBeCloseTo(want[i], 5);
    });
    expect(s?.fold).toBe(SHIELD_FOLD_CLIPS.fold);
    // the unfold clip keys only the root: not this shield's
    expect(s?.unfold).toBeUndefined();
  });

  it('is undefined for an item without the handle bones, or rooted at the pawn', () => {
    const none = (k: bigint) => shieldOf(src, gadget([prefab(1n, [part(k, [])])]), () => undefined);
    expect(none(30n)).toBeUndefined();
    expect(
      shieldOf(
        source({ 40: [{ uid: 1n, hash: ROOT, pos: [0, 0, 0] }] }),
        gadget([prefab(1n, [part(40n, [])])]),
        () => undefined,
      ),
    ).toBeUndefined();
    // a shield without a skinned held prefab: no held model
    expect(none(10n)).toEqual({});
  });
});
