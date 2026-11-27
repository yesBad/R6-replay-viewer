/**
 * Rig reconstruction: merge the skeleton resources of a model (main skeleton + attachment /
 * sub-skeletons, e.g. a thigh holster rooted at Root or a finger skeleton rooted at Spine2) into one
 * node hierarchy keyed by bone hash, and give every node a model-space bind matrix.
 *
 * - Hierarchy: parent links come from the skeleton node graph (parent object uid → node hash). Bones
 *   shared between skeletons are merged by hash; a sub-skeleton root takes its parent from the
 *   skeleton that has one. Joints missing from every skeleton become roots.
 * - Bind matrices: skeleton poses are authoritative (that is what the game skins with: pose × inverse
 *   bind × vertex). Each skeleton's model transforms are mapped into the rig frame through a node it
 *   shares with an already placed skeleton (F = W(anchor) · model(anchor)⁻¹). The main skeleton
 *   matches inverse(inverse bind) to < 0.1 mm; some meshes are authored in another frame (bone-local
 *   holsters, a rotated headgear piece), which `bakeBindPose` resolves. Joints that no skeleton
 *   contains use inverse(inverse bind).
 */
import type { BoneInfo } from '@r6/shared';
import { boneName } from './boneNames';
import {
  compose,
  decompose,
  identity,
  invert,
  type Mat4,
  multiply,
  type Q4,
  translationOf,
  type V3,
} from './math';
import type { BindingRecord, SkeletonNode, SkeletonRecord } from './records';

export interface RigNode {
  hash: number;
  name: string;
  /** Index into `Rig.nodes`, -1 = root. */
  parent: number;
  /** Model-space bind matrix (column-major). */
  world: Mat4;
  /** Parent-relative TRS (glTF node transform). */
  t: V3;
  q: Q4;
  s: V3;
  /** True if any binding skins to this node. */
  isJoint: boolean;
}

export interface Rig {
  /** Parents precede children. */
  nodes: RigNode[];
  byHash: Map<number, number>;
  stats: { skeletons: number; skeletonNodes: number; orphanJoints: number };
}

interface Proto {
  hash: number;
  parentHash?: number;
  world?: Mat4;
}

/**
 * Build a rig from bindings (main binding first) and skeleton records. Skeletons decide hierarchy
 * and bind pose; bindings mark joints (and place joints missing from every skeleton).
 */
export function buildRig(bindings: BindingRecord[], skeletons: SkeletonRecord[]): Rig {
  const jointIB = new Map<number, Mat4>();
  for (const b of bindings)
    for (const bone of b.bones) if (!jointIB.has(bone.hash)) jointIB.set(bone.hash, bone.inverseBind);

  // The main skeleton defines hierarchy and frame. Rank: model-space poses that agree with the most
  // inverse binds, then skeletons that are not sub-skeletons (whose roots are a child bone in another
  // skeleton, poses relative to that root), then most joints / nodes.
  const jointPos = new Map<number, V3>();
  for (const [h, ib] of jointIB) {
    const w = invert(ib);
    if (w) jointPos.set(h, translationOf(w));
  }
  const childHashes = new Set<number>();
  for (const s of skeletons) {
    const uids = new Set(s.nodes.map((n) => n.uid));
    for (const n of s.nodes) if (n.parentUid !== undefined && uids.has(n.parentUid)) childHashes.add(n.hash);
  }
  const ranked = skeletons
    .map((s, i) => {
      const uids = new Set(s.nodes.map((n) => n.uid));
      const roots = s.nodes.filter((n) => n.parentUid === undefined || !uids.has(n.parentUid));
      const sub = roots.length > 0 && roots.every((n) => childHashes.has(n.hash)) ? 1 : 0;
      let hits = 0;
      let agree = 0;
      for (const x of s.nodes) {
        if (!jointIB.has(x.hash)) continue;
        hits++;
        const jp = jointPos.get(x.hash);
        const d = jp ? Math.hypot(jp[0] - x.modelPos[0], jp[1] - x.modelPos[1], jp[2] - x.modelPos[2]) : 1;
        if (d < 0.05) agree++;
      }
      return { s, i, sub, hits, agree };
    })
    .sort(
      (a, b) =>
        b.agree - a.agree ||
        a.sub - b.sub ||
        b.hits - a.hits ||
        b.s.nodes.length - a.s.nodes.length ||
        a.i - b.i,
    )
    .map((x) => x.s);

  const protos = new Map<number, Proto>();
  const wouldCycle = (hash: number, parent: number) => {
    for (let h: number | undefined = parent, n = 0; h !== undefined && n < 4096; n++) {
      if (h === hash) return true;
      h = protos.get(h)?.parentHash;
    }
    return false;
  };
  let skeletonNodes = 0;
  // place the best-ranked skeleton first, then always the best one sharing a placed node (anchor)
  const pending = [...ranked];
  while (pending.length) {
    let pick = pending.findIndex((s) => s.nodes.some((n) => protos.get(n.hash)?.world));
    if (pick < 0) pick = 0;
    const sk = pending.splice(pick, 1)[0];
    const byUid = new Map(sk.nodes.map((n) => [n.uid, n]));
    const depth = (n: SkeletonNode) => {
      let d = 0;
      for (let p = n.parentUid; p !== undefined && d < 512; d++) p = byUid.get(p)?.parentUid;
      return d;
    };
    // frame of this skeleton in rig space, via its shallowest already-placed node
    let frame: Mat4 = identity();
    const anchors = sk.nodes.filter((n) => n.hasTransform && protos.get(n.hash)?.world);
    if (anchors.length) {
      const a = anchors.reduce((best, n) => (depth(n) < depth(best) ? n : best), anchors[0]);
      const inv = invert(compose(a.modelPos, a.modelRot));
      if (inv) frame = multiply(protos.get(a.hash)?.world as Mat4, inv);
    }
    for (const n of sk.nodes) {
      skeletonNodes++;
      let ph = n.parentUid !== undefined ? byUid.get(n.parentUid)?.hash : undefined;
      if (ph === n.hash) ph = undefined;
      let cur = protos.get(n.hash);
      if (!cur) {
        cur = { hash: n.hash };
        protos.set(n.hash, cur);
      }
      if (cur.parentHash === undefined && ph !== undefined && !wouldCycle(n.hash, ph)) cur.parentHash = ph;
      cur.world ??= n.hasTransform ? multiply(frame, compose(n.modelPos, n.modelRot)) : undefined;
    }
  }
  for (const p of protos.values())
    if (p.parentHash !== undefined && !protos.has(p.parentHash)) p.parentHash = undefined;

  let orphanJoints = 0;
  for (const [hash, ib] of jointIB) {
    const p = protos.get(hash);
    if (p?.world) continue;
    const w = invert(ib) ?? identity();
    if (p) p.world = w;
    else {
      protos.set(hash, { hash, world: w });
      orphanJoints++;
    }
  }

  // topological order (parents first), keeping first-seen order among siblings
  const children = new Map<number | undefined, number[]>();
  for (const p of protos.values()) {
    const list = children.get(p.parentHash);
    if (list) list.push(p.hash);
    else children.set(p.parentHash, [p.hash]);
  }
  const nodes: RigNode[] = [];
  const byHash = new Map<number, number>();
  const usedNames = new Set<string>();
  const stack: { hash: number; parent: number }[] = (children.get(undefined) ?? [])
    .map((hash) => ({ hash, parent: -1 }))
    .reverse();
  while (stack.length) {
    const { hash, parent } = stack.pop() as { hash: number; parent: number };
    if (byHash.has(hash)) continue;
    const p = protos.get(hash) as Proto;
    const parentWorld = parent >= 0 ? nodes[parent].world : undefined;
    const world = p.world ?? parentWorld ?? identity();
    const localM = parentWorld ? multiply(invert(parentWorld) ?? identity(), world) : world;
    const { t, q, s } = decompose(localM);
    let name = boneName(hash);
    while (usedNames.has(name)) name += '_';
    usedNames.add(name);
    byHash.set(hash, nodes.length);
    nodes.push({ hash, name, parent, world, t, q, s, isJoint: jointIB.has(hash) });
    const kids = children.get(hash) ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ hash: kids[i], parent: nodes.length - 1 });
  }
  return { nodes, byHash, stats: { skeletons: skeletons.length, skeletonNodes, orphanJoints } };
}

/** Rig-consistent inverse bind matrices (inverse of each joint's rig bind matrix), binding order. */
export function rigInverseBinds(rig: Rig, binding: BindingRecord): Mat4[] {
  return binding.bones.map((b) => {
    const idx = rig.byHash.get(b.hash);
    return idx === undefined ? b.inverseBind : (invert(rig.nodes[idx].world) ?? b.inverseBind);
  });
}

/**
 * Per-joint bind-pose skinning matrices `W(joint) · inverseBind` (identity when the mesh is authored
 * in the rig frame).
 */
export function bindPoseMatrices(rig: Rig, binding: BindingRecord): Mat4[] {
  return binding.bones.map((b) => {
    const idx = rig.byHash.get(b.hash);
    return idx === undefined ? identity() : multiply(rig.nodes[idx].world, b.inverseBind);
  });
}

/**
 * Manifest skeleton: the main binding's joints, plus the rig nodes needed for `required` bones
 * (sockets such as Head) and to keep every chain connected, in rig order (parents precede children,
 * like the mock skeleton). Parents point at the nearest included ancestor. Inverse binds are
 * rig-consistent (the same matrices as in the GLB skins); map to GLB joints by name or hash.
 */
export function manifestBones(
  rig: Rig,
  main: BindingRecord | undefined,
  required: number[] = [],
): BoneInfo[] {
  const order: number[] = [];
  const included = new Set<number>();
  const add = (idx: number | undefined) => {
    if (idx === undefined || included.has(idx)) return false;
    included.add(idx);
    order.push(idx);
    return true;
  };
  for (const b of main?.bones ?? []) add(rig.byHash.get(b.hash));
  for (const h of required) add(rig.byHash.get(h));
  // connect: for each included node walk up; if an included ancestor exists add the path between
  for (let changed = true; changed; ) {
    changed = false;
    for (const idx of [...order]) {
      const path: number[] = [];
      let p = rig.nodes[idx].parent;
      while (p >= 0 && !included.has(p)) {
        path.push(p);
        p = rig.nodes[p].parent;
      }
      if (p >= 0 && path.length) for (const x of path) changed = add(x) || changed;
    }
  }
  order.sort((a, b) => a - b); // rig nodes are topologically ordered
  const pos = new Map(order.map((idx, i) => [idx, i]));
  return order.map((idx) => {
    const n = rig.nodes[idx];
    let p = n.parent;
    while (p >= 0 && !pos.has(p)) p = rig.nodes[p].parent;
    const ib = invert(n.world) ?? identity();
    const bp = translationOf(n.world);
    return {
      hash: n.hash >>> 0,
      name: n.name,
      parent: p >= 0 ? (pos.get(p) as number) : -1,
      inverseBind: ib.map((v) => Math.fround(v)),
      bindPos: [Math.fround(bp[0]), Math.fround(bp[1]), Math.fround(bp[2])],
    };
  });
}
