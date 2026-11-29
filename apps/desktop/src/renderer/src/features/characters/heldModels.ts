/**
 * Unit 71: held models besides the weapon and the gadget on the socket: the melee knife (first and third
 * person) and the drone phone's model. docs/units/71-held-models.md has the measurements.
 *
 *  - Knife (data): the operator's slot-12 item (fpanim version 7, `items[]` kind 'knife'). Every melee
 *    clip keys the left hand's attach bone b_D5ADDA99 = crc32("SOCKET_ATT_LHand") (child of LeftHand in
 *    the FP / combined skeleton 0x5BAB946D) to the knife grip: 3P Knife_Hit 0x75683002 pos (0.072, 0.030,
 *    0.054) rot (0.450, 0.484, −0.483, 0.575), FP 0x7568227D (0.067, 0.030, 0.051) (0.502, 0.421, −0.507,
 *    0.561), constant over the clip; the bind is (0.053, 0.028, 0.005) (0.714, 0.699, −0.019, −0.023)
 *    (bone names: crc32 of the attach names in record 50757935782). The knife mesh is bound to its
 *    Root with an identity inverse bind, so its model frame is that bone's frame. Drawn while a melee clip
 *    plays (the replay's melee events, unit 45), nowhere else: the replay has no other knife trigger.
 *    First person: the bone from the FP pose (`FpPose.world`, view frame). Third person: LeftHand of the
 *    clip pose × the clip's b_D5ADDA99 key, carried by the hand of the layered pose (the melee layer blends
 *    the clip in and re-roots it at the posed spine).
 *  - Drone phone (data + judgement): the operator's phone object (forge fpitems.ts `PAWN_PHONE`; unit 58
 *    drew the rappel's carabiner). Drawn on the socket like the other socket items (fpItems.ts
 *    `SOCKET_MODELS` has the FP and 3P frames); that its frame is the socket's is the judgement.
 *  - Shield: not drawn. Its attach bone is named (b_59B3A6EA = crc32("SOCKET_FP_Shield"), constraint
 *    "Shield_To_SOCKET_FP_Shield"), but the held shield skeleton on it lies flat in every Blitz clip
 *    (unit 71 report, known gaps).
 */
import type { AnimClipData, FpItemKind, Quat, Vec3 } from '@r6/shared';
import {
  clipSkeleton,
  type MeleePlay,
  qmulInto,
  qrotInto,
  sampleClipWorld,
  samplePosInto,
  sampleRotInto,
} from './anim';
import type { LoadedWeapon } from './assets';
import { type FpPose, type FpRig, fpAnims } from './fpanim';
import { itemWeapon, SOCKET_MODELS } from './fpItems';
import type { Delta } from './math3';
import type { RigPose } from './rig';
import { B, type RigSkeleton } from './skeleton';

/** The left hand's item bone (child of LeftHand) that the melee clips key to the knife grip. */
export const KNIFE_BONE = 0xd5adda99;

/** Unit 71 switches (e2e A/B): false = no knife / no phone model (units 58 / 61: the phone's clips only). */
export const heldFlags = { knife: true, phone: true };

/** Whether an item kind's model is drawn on the socket (FP and 3P): `SOCKET_MODELS`, the phone switchable. */
export function socketModel(kind: FpItemKind): boolean {
  return SOCKET_MODELS.has(kind) && (kind !== 'phone' || heldFlags.phone);
}

export interface HeldStats {
  /** Frames with the knife drawn (FP viewmodel / 3P characters). */
  knifeFp: number;
  knife3p: number;
  /** Melee frames without a knife (no model yet, or no knife bone key in the clip). */
  knifeMissing: number;
  /** 3P frames with the drone phone drawn. */
  phoneFrames: number;
  /** Time spent on the knife frames (ms). */
  ms: number;
  /** Last knife frame per player (`fp` for the viewmodel): clip time, weight, frame. */
  last: Record<
    string,
    { t: number; u: number; w?: number; p: number[]; q: number[]; uid: string; pos?: number[]; yaw?: number }
  >;
}
export const heldStats: HeldStats = {
  knifeFp: 0,
  knife3p: 0,
  knifeMissing: 0,
  phoneFrames: 0,
  ms: 0,
  last: {},
};

export function resetHeldStats(): void {
  Object.assign(heldStats, { knifeFp: 0, knife3p: 0, knifeMissing: 0, phoneFrames: 0, ms: 0, last: {} });
}

/** The knife model of a hero (undefined until its fpanim.json and the model have loaded; requests both). */
export function knifeModel(hero: string | undefined): LoadedWeapon | undefined {
  if (!heldFlags.knife || !hero) return undefined;
  fpAnims.poll(hero);
  const it = fpAnims.item(hero, (x) => x.kind === 'knife' && !!x.model)?.item;
  return it?.model ? itemWeapon(it.model) : undefined;
}

/** The knife frame in the viewmodel's view frame from an FP pose with the melee clip on (null: none). */
export function knifeFrameFp(rig: FpRig, pose: FpPose): { q: Quat; p: Vec3 } | null {
  if (!(pose.layers.melee > 0)) return null;
  const k = rig.index.get(KNIFE_BONE);
  if (k === undefined) return null;
  const { q, p } = pose.world;
  return {
    q: [q[4 * k], q[4 * k + 1], q[4 * k + 2], q[4 * k + 3]],
    p: [p[3 * k], p[3 * k + 1], p[3 * k + 2]],
  };
}

const lq = new Float64Array(4);
const lt = new Float64Array(3);
const kq = new Float64Array(4);
const kp = new Float64Array(3);
const rq = new Float64Array(4);
const rp = new Float64Array(3);
const tmp = new Float64Array(3);

function trackOf(clip: AnimClipData, bone: number, kind: 'rot' | 'pos') {
  return clip.tracks.find((t) => t.bone >>> 0 === bone && t.kind === kind);
}

/**
 * The knife frame (body frame) of a 3P melee play over the layered pose `pose` (the melee layer's
 * output): null when the clip has no knife bone key or the skeleton cannot play clips.
 */
export function knifeFrame3p(sk: RigSkeleton, play: MeleePlay, pose: RigPose): { q: Quat; p: Vec3 } | null {
  const cs = clipSkeleton(sk);
  const clip = play.clip.data;
  const rot = trackOf(clip, KNIFE_BONE, 'rot');
  const pos = trackOf(clip, KNIFE_BONE, 'pos');
  const h = cs?.canonBone[B.LeftHand] ?? -1;
  if (!cs || h < 0 || !rot || !pos) return null;
  const world = sampleClipWorld(cs, clip, play.t);
  sampleRotInto(lq, 0, rot, play.t);
  samplePosInto(lt, 0, pos, play.t);
  // clip pose: knife = LeftHand · local key
  qmulInto(kq, 0, world.q, 4 * h, lq, 0);
  qrotInto(tmp, 0, world.q, 4 * h, lt[0], lt[1], lt[2]);
  kp[0] = world.p[3 * h] + tmp[0];
  kp[1] = world.p[3 * h + 1] + tmp[1];
  kp[2] = world.p[3 * h + 2] + tmp[2];
  // relative to the clip's hand delta (bind space), then carried by the layered hand
  const bq = [-cs.bindQ[4 * h], -cs.bindQ[4 * h + 1], -cs.bindQ[4 * h + 2], cs.bindQ[4 * h + 3]];
  const cq = new Float64Array(4);
  qmulInto(cq, 0, world.q, 4 * h, bq, 0);
  const cInv = [-cq[0], -cq[1], -cq[2], cq[3]];
  qmulInto(rq, 0, cInv, 0, kq, 0);
  qrotInto(rp, 0, cInv, 0, kp[0] - world.p[3 * h], kp[1] - world.p[3 * h + 1], kp[2] - world.p[3 * h + 2]);
  rp[0] += cs.bindP[3 * h];
  rp[1] += cs.bindP[3 * h + 1];
  rp[2] += cs.bindP[3 * h + 2];
  const d: Delta = pose.deltas[B.LeftHand];
  const oq = new Float64Array(4);
  qmulInto(oq, 0, d.q, 0, rq, 0);
  qrotInto(tmp, 0, d.q, 0, rp[0] - d.b[0], rp[1] - d.b[1], rp[2] - d.b[2]);
  return { q: [oq[0], oq[1], oq[2], oq[3]], p: [tmp[0] + d.p[0], tmp[1] + d.p[1], tmp[2] + d.p[2]] };
}

/** Stats record of a knife frame. */
export function recordKnife(
  key: string,
  t: number,
  u: number,
  frame: { q: Quat; p: Vec3 },
  uid: string,
  w?: number,
  root?: { pos: Readonly<Vec3>; yaw: number },
) {
  const r3 = (v: readonly number[]) => v.map((x) => Math.round(x * 1000) / 1000);
  heldStats.last[key] = {
    t,
    u: Math.round(u * 1000) / 1000,
    w,
    p: r3(frame.p),
    q: r3(frame.q),
    uid,
    ...(root ? { pos: r3(root.pos), yaw: Math.round(root.yaw * 1000) / 1000 } : {}),
  };
}
