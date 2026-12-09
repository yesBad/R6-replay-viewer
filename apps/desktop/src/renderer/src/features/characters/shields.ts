/**
 * Unit 83: carried shields (Blitz's G52, Montagne's Le Roc, Fuze's ballistic shield) on the left hand, in
 * first and third person. docs/units/83-shields.md has the measurements.
 *
 *  - Item (data): fpanim.json `items[]` kind 'shield' (forge character/shields.ts): the held prefab
 *    (`shield.held`, a skinned gadget model) and Montagne's fold / unfold clips.
 *  - Grip (data): the attach constraint "Shield_To_SOCKET_FP_Shield" names `SOCKET_FP_Shield`
 *    (b_59B3A6EA). In every clip that keys it (Blitz's FP hip, aim, bash, reload; the 3P one-handed
 *    sweep) it is the left hand times one constant transform, `SHIELD_GRIP` (within 1.5 mm and 0.3°). The
 *    shield therefore follows the posed left hand: the FP pose's LeftHand, the 3P pose's LeftHand delta.
 *  - Mount: the held skeletons share one root frame (their handle bones b_AC29D80B / b_6864078F sit at the
 *    same place in Blitz's and Montagne's). The point of Blitz's plate bone in it (`SHIELD_PLATE`, data)
 *    sits on the socket, the root's axes turned by `SHIELD_MOUNT` (judgement: of the 24 axis-aligned
 *    turns, the only one that puts the viewport window in front of the eye in the FP hip and aim clips,
 *    with the plate around it; level at the hip). The held bind on the socket as authored lays the plate
 *    flat (unit 71).
 *  - Fold (data): Montagne's held skeleton is bound extended; the carried shield is the fold clip's last
 *    frame. The replay's switch to the shield's gadget slot unfolds it (the unfold clip from the switch),
 *    the switch away folds it (the fold clip from that switch). Blitz's and Fuze's have no fold clips.
 *  - State: drawn while a carrier is alive and not down and holds a weapon or the shield's slot; hidden
 *    while another gadget, the drone or the phone is in the hands (the game hangs it on the back: the
 *    holster frame is not decoded), after death and while down.
 *  - Model: the held model's meshes, skinned on the CPU to the pose (once per pose; the carried and
 *    extended poses stay cached, the fold steps are quantized to 0.1 s), in the plate bone's frame. The
 *    window (the only texture-less material) is drawn as glass (`shieldGlass`).
 *  - Unit 83b, Clash's CCE (data + judgement): a pawn-rooted shield (forge `shield.carry` / `shield.hold`).
 *    The model is baked at its own machine's carry clip (Idle, extended at its end). In first person her
 *    arms play the CCE hold clip (`shield.hold`) and the shield follows the left hand like the others, on
 *    its own mount and anchor (`SHIELD_MOUNTS` / `SHIELD_ANCHORS`, solved from that clip: both of its grip
 *    bones on her hands). In third person no clip holds it, so it stands in the pawn frame where her FP
 *    hold puts it (`CCE_PAWN`), turned with her chest and lowered with her hips (`shieldFramePawn3p`). The
 *    replay logs no switch to it: it is in the hands unless the CCE is deployed in the world (its device)
 *    or her secondary is in use (shots, reloads; `pawnShieldStateAt`).
 */
import type { AnimClipData, FpItemAnims, Quat, RoundData, Vec3, WeaponSwitchEvent } from '@r6/shared';
import { crc32 } from '@r6/shared';
import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { gadgetModel, loadGadgets, readyGadgetModel } from '../../data/gadgets';
import { clipSkeleton, qmulInto, qrotInto, samplePosInto, sampleRotInto } from './anim';
import type { LoadedWeapon, RigidSource } from './assets';
import { type FpPose, type FpRig, fpAnims } from './fpanim';
import type { RigPose } from './rig';
import { B, type RigSkeleton } from './skeleton';

/** crc32("LeftHand"). */
export const LEFT_HAND = crc32('LeftHand') >>> 0;

/** LeftHand → SOCKET_FP_Shield, constant in every shield clip (data; Blitz FP hip 0x10A607F7D). */
export const SHIELD_GRIP: { q: Quat; p: Vec3 } = {
  q: [0.71404, 0.69945, -0.01924, -0.02336],
  p: [0.03363, 0.00814, -0.00268],
};

/**
 * Shield root axes → socket (judgement): x → z, y → −x, z → −y, about `SHIELD_PLATE`. Of the 24
 * axis-aligned turns this is the only one that puts the viewport window in front of the eye in the FP
 * clips (Blitz hip: the centre ray through the window at 0.19 m, the lower corners on the plate at
 * 0.20–0.23 m; ADS: window at 0.15 m), as the game's first person shows it: the plate stands up (root y →
 * up), faces forward, the handle towards the body. Its roll about the view: −0.7° at the hip, −14° aimed
 * (the clips roll the socket 13° between the two; with the plate bone's own 19° bind turn it would be
 * 17.6° / 4.9°).
 */
export const SHIELD_MOUNT: Quat = [0.5, -0.5, 0.5, 0.5];

/** Montagne's held prefab (Le Roc, item 238373641701). */
export const MONTAGNE_HELD = '199595513874';

/**
 * The plate's own axes in the held skeleton's root frame (data: principal axes of the plate geometry at
 * the bind pose; Blitz's and Montagne's agree within 2°): the long axis (`up`, the plate's height) and the
 * face normal towards the handle side. The long axis is not root y: it leans 30° towards root z.
 */
export const SHIELD_PLATE_UP: Vec3 = [0.1604, 0.8619, 0.4811];
export const SHIELD_PLATE_NORMAL: Vec3 = [0.9832, -0.1824, -0.001];

/**
 * Per-shield mounts, for heroes whose own clips hold the grip differently from Blitz's (derived, see
 * docs/units/83-shields.md § Montagne's mount). Montagne's FP hip (0x28741125) and 3P ready pose hold the
 * left forearm level under the pistol: on Blitz's `SHIELD_MOUNT` his plate normal points up and the plate
 * lies flat at the waist, FP and 3P alike. His mount stands the plate up from his own clips, as the game
 * carries it: the plate's long axis (`SHIELD_PLATE_UP`) vertical and its handle side (`SHIELD_PLATE_NORMAL`)
 * towards the body. Solved exactly in his FP hip socket (view frame) and in his 3P ready socket (body
 * frame), the two mounts are 22° apart; this is their midpoint (slerp ½), which leaves the plate rolled −7°
 * at the FP hip and +7° in the 3P ready pose, facing forward within 8° in both.
 */
/** Unit 83b: Clash's CCE held prefab (item 415620825710, appearance prefab 1, entity 0x60C4EE7E36). */
export const CCE_HELD = '415620824630';

export const SHIELD_MOUNTS: Readonly<Record<string, Quat>> = {
  [MONTAGNE_HELD]: [0.2988, -0.3038, -0.5218, 0.739],
  // unit 83b (data): the inverse of her socket's turn in the CCE FP hold 0x628B9F7F86 at 0 s (the shield's
  // axes are the pawn's there: upright, facing forward)
  [CCE_HELD]: [-0.2248, 0.1009, 0.6066, 0.7558],
};

/** Test-hook overrides of the per-shield mounts (A/B: `SHIELD_MOUNT` for Montagne = before the fix). */
export const shieldMountOverride: Record<string, Quat | undefined> = {};

/** The mount of a held shield model (its prefab entity uid): its own when listed, else Blitz's. */
export function shieldMount(uid: string | undefined): Quat {
  if (uid === undefined) return SHIELD_MOUNT;
  return shieldMountOverride[uid] ?? SHIELD_MOUNTS[uid] ?? SHIELD_MOUNT;
}

/**
 * The point of Blitz's plate bone b_80643B9A in the held skeleton's root frame (data: its bind position;
 * the joint carrying the plate). Every shield model is drawn about this point, so the shields that share
 * the root frame (the handle bones in one place) hang the same way in the hand.
 */
export const SHIELD_PLATE: Vec3 = [0.021369, 0.056473, 0.075376];

/**
 * Unit 83b: the CCE's root-frame point on the socket (data). In her FP hold 0x628B9F7F86 at 0 s the CCE's
 * grip bones b_C84EB665 / b_F129073E (bind) sit on her LeftHand / RightHand with the shield's root at
 * `CCE_PAWN` in the pawn frame and unturned (residual 6 mm per hand); this is the socket's position
 * (LeftHand × `SHIELD_GRIP`) in that root frame.
 */
export const SHIELD_ANCHORS: Readonly<Record<string, Vec3>> = {
  [CCE_HELD]: [-0.1171, -0.0507, 1.1046],
};

/** The model point a held shield model hangs from (its own anchor when listed, else Blitz's plate). */
export function shieldAnchor(uid: string | undefined): Vec3 {
  return (uid !== undefined ? SHIELD_ANCHORS[uid] : undefined) ?? SHIELD_PLATE;
}

/**
 * Unit 83b: the CCE's root in the pawn frame in Clash's FP hold (data, the solve above): 0.37 m in front of
 * the pawn, 4 cm down. Its bind stands the extended shield 0.31–1.77 m up there, the window at the eye.
 */
export const CCE_PAWN: Vec3 = [-0.0019, 0.3676, -0.0361];
/** The held skeleton's root bone (crc32 "Root"). */
const ROOT_HASH = 0xb6c65665;

/** Unit 83 switches (e2e A/B): false = no shield drawn. */
export const shieldFlags: {
  on: boolean;
  fold: boolean;
  force?: ShieldPose['state'];
  /** Unit 83b: force a pawn-rooted shield's state (test hook). */
  pawn?: PawnShieldState;
} = {
  on: true,
  fold: true,
};

export interface ShieldStats {
  /** Frames with the shield drawn (FP viewmodel / 3P characters). */
  fp: number;
  tp: number;
  /** Carrier frames without a drawn shield (no model yet, no left hand). */
  missing: number;
  /** Frames per fold state. */
  carried: number;
  extended: number;
  moving: number;
  /** Unit 83b: pawn-rooted shield (CCE) frames per state. */
  pawn: Record<PawnShieldState, number>;
  /** CPU-skinned poses built and their time (ms). */
  bakes: number;
  bakeMs: number;
  /** Frame-placement time (ms). */
  ms: number;
  /** Last frame per player (`fp`: the viewmodel). */
  last: Record<
    string,
    { t: number; p: number[]; q: number[]; uid: string; state: string; pos?: number[]; yaw?: number }
  >;
}
export const shieldStats: ShieldStats = {
  fp: 0,
  tp: 0,
  missing: 0,
  carried: 0,
  extended: 0,
  moving: 0,
  pawn: { equipped: 0, secondary: 0, world: 0 },
  bakes: 0,
  bakeMs: 0,
  ms: 0,
  last: {},
};
export function resetShieldStats(): void {
  Object.assign(shieldStats, {
    fp: 0,
    tp: 0,
    missing: 0,
    carried: 0,
    extended: 0,
    moving: 0,
    pawn: { equipped: 0, secondary: 0, world: 0 },
    bakes: 0,
    bakeMs: 0,
    ms: 0,
    last: {},
  });
}

// ── frames ──

const tq = new Float64Array(4);
const tq2 = new Float64Array(4);
const tv = new Float64Array(3);

/** hand ⊗ grip ⊗ mount (parent frame of the hand). */
export function shieldFrameFrom(
  handQ: ArrayLike<number>,
  handP: ArrayLike<number>,
  mount: Quat = SHIELD_MOUNT,
): { q: Quat; p: Vec3 } {
  qmulInto(tq, 0, handQ, 0, SHIELD_GRIP.q, 0);
  qrotInto(tv, 0, handQ, 0, SHIELD_GRIP.p[0], SHIELD_GRIP.p[1], SHIELD_GRIP.p[2]);
  qmulInto(tq2, 0, tq, 0, mount, 0);
  return { q: [tq2[0], tq2[1], tq2[2], tq2[3]], p: [handP[0] + tv[0], handP[1] + tv[1], handP[2] + tv[2]] };
}

/** The shield frame in the viewmodel's view frame from an FP pose (null: no left hand in the rig). */
export function shieldFrameFp(
  rig: FpRig,
  pose: FpPose,
  mount: Quat = SHIELD_MOUNT,
): { q: Quat; p: Vec3 } | null {
  const k = rig.index.get(LEFT_HAND);
  if (k === undefined) return null;
  const { q, p } = pose.world;
  return shieldFrameFrom(
    [q[4 * k], q[4 * k + 1], q[4 * k + 2], q[4 * k + 3]],
    [p[3 * k], p[3 * k + 1], p[3 * k + 2]],
    mount,
  );
}

/**
 * The shield frame (body frame) of a 3P pose: the posed left hand is its delta applied to the clip
 * skeleton's bind hand (the frame the clips key). Null without a clip skeleton.
 */
export function shieldFrame3p(
  sk: RigSkeleton,
  pose: RigPose,
  mount: Quat = SHIELD_MOUNT,
): { q: Quat; p: Vec3 } | null {
  const cs = clipSkeleton(sk);
  const h = cs?.canonBone[B.LeftHand] ?? -1;
  const d = pose.deltas[B.LeftHand];
  if (!cs || h < 0 || !d) return null;
  const hq = new Float64Array(4);
  qmulInto(hq, 0, d.q, 0, cs.bindQ, 4 * h);
  qrotInto(
    tv,
    0,
    d.q,
    0,
    cs.bindP[3 * h] - d.b[0],
    cs.bindP[3 * h + 1] - d.b[1],
    cs.bindP[3 * h + 2] - d.b[2],
  );
  return shieldFrameFrom(hq, [tv[0] + d.p[0], tv[1] + d.p[1], tv[2] + d.p[2]], mount);
}

/**
 * Unit 83b: a pawn-rooted shield's frame (body frame) in third person: its root at `offset` in the pawn
 * frame (`CCE_PAWN`), turned about the vertical with the chest (Spine2's delta yaw) and lowered with the
 * hips (crouch; −0.45…+0.05 m). Returned as a holder frame about `anchor`. Null without a clip skeleton.
 */
export function shieldFramePawn3p(
  sk: RigSkeleton,
  pose: RigPose,
  anchor: Vec3 = shieldAnchor(CCE_HELD),
  offset: Vec3 = CCE_PAWN,
): { q: Quat; p: Vec3 } | null {
  const cs = clipSkeleton(sk);
  const hi = cs?.canonBone[B.Hips] ?? -1;
  const dh = pose.deltas[B.Hips];
  const ds = pose.deltas[B.Spine2];
  if (!cs || hi < 0 || !dh || !ds) return null;
  qrotInto(
    tv,
    0,
    dh.q,
    0,
    cs.bindP[3 * hi] - dh.b[0],
    cs.bindP[3 * hi + 1] - dh.b[1],
    cs.bindP[3 * hi + 2] - dh.b[2],
  );
  const dz = Math.min(0.05, Math.max(-0.45, tv[2] + dh.p[2] - cs.bindP[3 * hi + 2]));
  qrotInto(tv, 0, ds.q, 0, 0, 1, 0);
  return pawnShieldFrame(Math.atan2(-tv[0], tv[1]), dz, anchor, offset);
}

/** The holder frame of a pawn-rooted shield turned by `yaw` (about +z) and raised by `dz`. */
export function pawnShieldFrame(
  yaw: number,
  dz: number,
  anchor: Vec3 = shieldAnchor(CCE_HELD),
  offset: Vec3 = CCE_PAWN,
): { q: Quat; p: Vec3 } {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const x = anchor[0] + offset[0];
  const y = anchor[1] + offset[1];
  return {
    q: [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)],
    p: [c * x - s * y, s * x + c * y, anchor[2] + offset[2] + dz],
  };
}

// ── replay state ──

/** Fold state at t: the clip to sample (none: the bind, extended) and its time. */
export interface ShieldPose {
  state: 'carried' | 'extended' | 'unfolding' | 'folding';
  /** Clip time (unfolding / folding). */
  t: number;
}

const SWITCHES = new WeakMap<RoundData, { t: number; slot?: number }[][]>();

function switchesOf(round: RoundData): { t: number; slot?: number }[][] {
  let s = SWITCHES.get(round);
  if (s) return s;
  s = round.players.map(() => []);
  for (const e of round.events) {
    if (e.kind !== 'weaponSwitch') continue;
    const w = e as WeaponSwitchEvent & { slot?: number };
    s[w.player]?.push({ t: w.t, slot: w.slot });
  }
  for (const l of s) l.sort((a, b) => a.t - b.t);
  SWITCHES.set(round, s);
  return s;
}

/** Times of a player's switches to the shield slot (none without a slot). */
export function shieldSwitchTimes(round: RoundData, i: number, slot: number | undefined): number[] {
  if (slot === undefined) return [];
  return (switchesOf(round)[i] ?? []).filter((s) => s.slot === slot).map((s) => s.t);
}

/** Replay loadout slot of the shield item (its UI ids), undefined when the player's loadout lacks it. */
export function shieldSlot(round: RoundData, i: number, ui: readonly string[]): number | undefined {
  if (!ui.length) return undefined;
  for (const l of round.loadouts ?? []) {
    if (l.playerIndex !== i) continue;
    for (const it of l.items)
      if ((it.itemUid && ui.includes(it.itemUid)) || (it.weaponHash && ui.includes(it.weaponHash)))
        return it.slot;
  }
  return undefined;
}

/**
 * Fold state of a carrier at t from the replay's switches to and from the shield's slot (`slot`).
 * `unfold` / `fold` = the clips' durations (0: no fold clips, the shield is shown as carried).
 */
export function shieldPoseAt(
  round: RoundData,
  i: number,
  t: number,
  slot: number | undefined,
  unfold: number,
  fold: number,
): ShieldPose {
  if (slot === undefined || (!unfold && !fold)) return { state: 'carried', t: 0 };
  const sw = switchesOf(round)[i] ?? [];
  let k = -1;
  for (let j = 0; j < sw.length && sw[j].t <= t; j++) k = j;
  if (k < 0) return { state: 'carried', t: 0 };
  if (sw[k].slot === slot) {
    const since = t - sw[k].t;
    return unfold && since < unfold ? { state: 'unfolding', t: since } : { state: 'extended', t: 0 };
  }
  // the switch away from the shield slot folds it
  if (k > 0 && sw[k - 1].slot === slot) {
    const since = t - sw[k].t;
    if (fold && since < fold) return { state: 'folding', t: since };
  }
  return { state: 'carried', t: 0 };
}

/**
 * Unit 83b: where a pawn-rooted shield (Clash's CCE) is at t. `world`: deployed (its device, the item's
 * uid, from spawn to despawn: the replay's deploy, pickup and destroy); `secondary`: her secondary is in
 * use (judgement: from `PAWN_SHIELD_SECONDARY.before` s before a shot or a reload start to `.after` s after
 * the shot or the reload end; the replay logs no switch to the shield); else `equipped`.
 */
export type PawnShieldState = 'equipped' | 'secondary' | 'world';
export const PAWN_SHIELD_SECONDARY = { before: 1, after: 3 } as const;

export function pawnShieldStateAt(
  round: RoundData,
  i: number,
  t: number,
  items: readonly string[],
  use: { shots?: ArrayLike<number>; reloads?: readonly { start: number; end: number }[] } = {},
): PawnShieldState {
  if (shieldFlags.pawn) return shieldFlags.pawn;
  for (const d of round.devices) {
    const uid = (d as { assetUid?: string }).assetUid;
    if (d.ownerPlayerIndex !== i || !uid || !items.includes(uid)) continue;
    if (d.spawn <= t && t < (d.despawn ?? Number.POSITIVE_INFINITY)) return 'world';
  }
  const { before, after } = PAWN_SHIELD_SECONDARY;
  const shots = use.shots;
  if (shots)
    for (let k = 0; k < shots.length; k++)
      if (shots[k] - before <= t && t <= shots[k] + after) return 'secondary';
  for (const r of use.reloads ?? []) if (r.start - before <= t && t <= r.end + after) return 'secondary';
  return 'equipped';
}

/** Unit 83b: the spans of each state over [from, to] (sampled every `step` s; test hook, e2e). */
export function pawnShieldSpans(
  state: (t: number) => PawnShieldState,
  from: number,
  to: number,
  step = 0.25,
): Record<PawnShieldState, [number, number][]> {
  const out: Record<PawnShieldState, [number, number][]> = { equipped: [], secondary: [], world: [] };
  let cur: PawnShieldState | undefined;
  let start = from;
  for (let t = from; t <= to + 1e-9; t += step) {
    const s = state(t);
    if (s !== cur) {
      if (cur) out[cur].push([start, t]);
      cur = s;
      start = t;
    }
  }
  if (cur) out[cur].push([start, to]);
  return out;
}

// ── model ──

/** The hero's shield item (undefined until its fpanim.json has loaded, or none). */
export function shieldItem(hero: string | undefined): FpItemAnims | undefined {
  if (!hero) return undefined;
  fpAnims.poll(hero);
  return fpAnims.item(hero, (x) => x.kind === 'shield')?.item;
}

interface Baked {
  weapon: LoadedWeapon;
  /** Geometries this module owns (CPU-skinned copies). */
  owned: THREE.BufferGeometry[];
}

const baked = new Map<string, Baked | null>();
const requested = new Set<string>();

/** Fold steps (s). */
const FOLD_STEP = 0.1;

/** Bone pose of a clip at t on a cloned template (bones by their glTF `extras.hash`). */
function poseBones(root: THREE.Object3D, clip: AnimClipData, t: number) {
  const byHash = new Map<number, THREE.Object3D>();
  root.traverse((o) => {
    const h = (o.userData as { hash?: number }).hash;
    if (typeof h === 'number') byHash.set(h >>> 0, o);
  });
  const q = new Float64Array(4);
  const p = new Float64Array(3);
  for (const tr of clip.tracks) {
    const b = byHash.get(tr.bone >>> 0);
    if (!b) continue;
    if (tr.kind === 'rot') {
      sampleRotInto(q, 0, tr, t);
      b.quaternion.set(q[0], q[1], q[2], q[3]);
    } else if (tr.kind === 'pos') {
      samplePosInto(p, 0, tr, t);
      b.position.set(p[0], p[1], p[2]);
    }
  }
  root.updateMatrixWorld(true);
}

/** A skinned mesh's geometry skinned on the CPU to its skeleton's current pose (mesh-local frame). */
export function skinGeometry(mesh: THREE.SkinnedMesh): THREE.BufferGeometry {
  const src = mesh.geometry;
  const geo = src.clone();
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const nrm = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const tan = geo.getAttribute('tangent') as THREE.BufferAttribute | undefined;
  const si = src.getAttribute('skinIndex') as THREE.BufferAttribute;
  const sw = src.getAttribute('skinWeight') as THREE.BufferAttribute;
  const sk = mesh.skeleton;
  const bones = sk.bones.map((b, k) =>
    new THREE.Matrix4().multiplyMatrices(b.matrixWorld, sk.boneInverses[k]),
  );
  const m = new THREE.Matrix4();
  const acc = new THREE.Matrix4();
  const v = new THREE.Vector3();
  const n3 = new THREE.Matrix3();
  for (let i = 0; i < pos.count; i++) {
    acc.set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    for (let c = 0; c < 4; c++) {
      const w = sw.getComponent(i, c);
      if (!w) continue;
      const e = bones[si.getComponent(i, c)]?.elements;
      if (!e) continue;
      for (let j = 0; j < 16; j++) acc.elements[j] += w * e[j];
    }
    // mesh-local → skinned (bind matrix) → mesh-local
    m.multiplyMatrices(mesh.bindMatrixInverse, acc).multiply(mesh.bindMatrix);
    v.fromBufferAttribute(pos, i).applyMatrix4(m);
    pos.setXYZ(i, v.x, v.y, v.z);
    if (nrm || tan) n3.getNormalMatrix(m);
    if (nrm) {
      v.fromBufferAttribute(nrm, i).applyMatrix3(n3).normalize();
      nrm.setXYZ(i, v.x, v.y, v.z);
    }
    if (tan) {
      v.set(tan.getX(i), tan.getY(i), tan.getZ(i)).applyMatrix3(n3).normalize();
      tan.setXYZ(i, v.x, v.y, v.z);
    }
  }
  geo.deleteAttribute('skinIndex');
  geo.deleteAttribute('skinWeight');
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/**
 * The shield's viewport window as glass (judgement): the held models' only texture-less material (a flat
 * grey, double-sided, over the window cut-out: Blitz's 0.33 × 0.43 m viewport) is a glass shader the
 * material build does not translate, so it came out an opaque grey wall in front of the eye in first
 * person (the FP clips hold the window at the eye). Drawn see-through, faintly tinted, no depth write.
 */
const glassOf = new WeakMap<THREE.Material, THREE.Material>();
export function shieldGlass(m: THREE.Material): THREE.Material {
  const std = m as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.map || std.transparent) return m;
  let g = glassOf.get(m);
  if (!g) {
    const c = std.clone();
    c.transparent = true;
    c.opacity = 0.12;
    c.depthWrite = false;
    c.roughness = 0.05;
    c.metalness = 0;
    c.side = THREE.DoubleSide;
    c.name = `${std.name}:glass`;
    c.userData.shieldGlass = true;
    glassOf.set(m, c);
    g = c;
  }
  return g;
}

/**
 * The held model at a pose → a holder source in the skeleton root's frame about its anchor (`SHIELD_PLATE`,
 * the CCE's own; a folding shield's segments move, the root stays in the hand). Always CPU-skinned, so the
 * bind pose and the clip poses share one path.
 */
function bake(uid: string, clip: AnimClipData | undefined, t: number, key: string): Baked {
  const t0 = performance.now();
  const m = readyGadgetModel(uid);
  if (!m) throw new Error('not loaded');
  const root = clip ? cloneSkinned(m.template) : m.template;
  if (clip) poseBones(root, clip, t);
  else root.updateMatrixWorld(true);
  let skelRoot: THREE.Object3D = root;
  root.traverse((o) => {
    if ((o.userData as { hash?: number }).hash === ROOT_HASH) skelRoot = o;
  });
  const a = shieldAnchor(uid);
  const plate = new THREE.Matrix4().makeTranslation(a[0], a[1], a[2]);
  const inv = skelRoot.matrixWorld.clone().multiply(plate).invert();
  const rigid: RigidSource[] = [];
  const owned: THREE.BufferGeometry[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const sm = mesh as THREE.SkinnedMesh;
    const geometry = sm.isSkinnedMesh ? skinGeometry(sm) : mesh.geometry;
    if (geometry !== mesh.geometry) owned.push(geometry);
    rigid.push({
      geometry,
      material: Array.isArray(mesh.material) ? mesh.material.map(shieldGlass) : shieldGlass(mesh.material),
      matrix: inv.clone().multiply(mesh.matrixWorld),
    });
  });
  shieldStats.bakes++;
  shieldStats.bakeMs += performance.now() - t0;
  return {
    owned,
    weapon: {
      slot: 0,
      itemUid: uid,
      key,
      part: { rigid, skinned: [] },
      offset: [0, 0, 0],
      muzzle: [0, 0, 0],
      sightHeight: 0,
    },
  };
}

/**
 * The shield model of a hero at a fold pose (undefined while its fpanim.json or model loads, or none).
 * The first call requests the model (`assets:ensureGadgets` on the held prefab entity).
 */
export function shieldModel(
  hero: string | undefined,
  pose: ShieldPose = { state: 'carried', t: 0 },
): LoadedWeapon | undefined {
  if (!shieldFlags.on) return undefined;
  const item = shieldItem(hero);
  const uid = item?.shield?.held ?? item?.model;
  if (!item || !uid || !hero) return undefined;
  if (!requested.has(uid)) {
    requested.add(uid);
    void loadGadgets([uid]).then(() => gadgetModel(uid));
  }
  if (!readyGadgetModel(uid)) return undefined;
  const sh = item.shield;
  const foldIdx = shieldFlags.fold ? sh?.fold : undefined;
  const unfoldIdx = shieldFlags.fold ? sh?.unfold : undefined;
  let idx: number | undefined;
  let t = 0;
  if (sh?.carry !== undefined) {
    // unit 83b: the CCE's own machine, extended (its carry clip's last frame)
    idx = sh.carry;
    t = Number.POSITIVE_INFINITY;
  } else if (foldIdx !== undefined || unfoldIdx !== undefined) {
    if (pose.state === 'carried') {
      idx = foldIdx;
      t = Number.POSITIVE_INFINITY; // the fold clip's last frame
    } else if (pose.state === 'unfolding') {
      idx = unfoldIdx;
      t = Math.floor(pose.t / FOLD_STEP) * FOLD_STEP;
    } else if (pose.state === 'folding') {
      idx = foldIdx;
      t = Math.floor(pose.t / FOLD_STEP) * FOLD_STEP;
    }
  }
  const clip = idx !== undefined ? fpAnims.clipAt(hero, idx) : undefined;
  if (idx !== undefined && !clip) return undefined;
  const ct = clip ? Math.min(t, clip.data.duration) : 0;
  const key = `shield:${uid}:${clip ? `${idx}@${ct.toFixed(2)}` : 'bind'}`;
  let b = baked.get(key);
  if (b === undefined) {
    try {
      b = bake(uid, clip?.data, ct, key);
    } catch (e) {
      console.warn(`[shields] ${uid}`, e instanceof Error ? e.message : e);
      b = null;
    }
    baked.set(key, b);
  }
  return b?.weapon;
}

/** Drop the baked poses (their CPU-skinned geometries). */
export function clearShieldCache(): void {
  for (const b of baked.values()) for (const g of b?.owned ?? []) g.dispose();
  baked.clear();
  requested.clear();
}

/** Baked pose count (stats). */
export function shieldCacheSize(): number {
  return baked.size;
}
