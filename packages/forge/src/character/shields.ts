/**
 * Unit 83: carried shields (Blitz's G52 "Flash Shield", Montagne's Le Roc, Fuze's ballistic shield).
 *
 *  - Which items (data): an operator gadget item in slot 5 or 7 whose model skeleton has the shield's
 *    handle bones `b_6864078F` and `b_AC29D80B` (every ballistic shield's world and held skeletons have
 *    both: Blitz 151769669599 / 3312494874, Montagne and Fuze 35440543599, Montagne's held 34331655333).
 *    Clash's CCE shield (slot 5, skeleton 423193332030) has both but is rooted at the pawn (`b_22E53C03`),
 *    and Osa's Talon (a deployable) has neither, so neither is a carried shield here.
 *  - Held model (data): the item's held prefab (appearance prefab 1, skinned). Its vertices are in the
 *    model frame; every bone's bind × inverse bind is one matrix `rest` (Blitz and Montagne share its
 *    rotation x (0.085, 0.470, −0.878), y (−0.987, 0.159, −0.011), z (0.135, 0.868, 0.478)).
 *  - Fold (data): Montagne's held skeleton is bound extended (1.95 m). Clip 0xCFD4AB08 folds it (its
 *    first frame is the bind, its last frame the carried shield), 0x108D8EA85 unfolds it, 0xCFD4AB04 holds
 *    the bind. Blitz's and Fuze's skeletons have no bone these clips key, so they get none.
 */
import { parseClip } from '../animation/clip';
import type { Forge } from '../core/forge';
import type { ResolvedGadget } from '../gadget/resolve';
import type { WorldSource } from '../world/source';
import { readSub } from './forgeRead';
import { compose, type Mat4, multiply } from './math';
import { parseSkeleton, type SkeletonRecord } from './records';

/** Operator record slots that can hold a carried shield (5: Blitz, Montagne; 7: Fuze's shield). */
export const SHIELD_SLOTS: readonly number[] = [5, 7];
/** Handle bones every ballistic shield skeleton has (world and held). */
export const SHIELD_HANDLE_BONES: readonly number[] = [0x6864078f, 0xac29d80b];
/** The skeleton root bone (crc32 "Root"). */
const ROOT = 0xb6c65665;
/** Montagne's fold / unfold clips (keyed bones of the held skeleton beyond the root, checked per item). */
export const SHIELD_FOLD_CLIPS = { fold: 0xcfd4ab08n, unfold: 0x108d8ea85n } as const;

export interface ShieldSource {
  /** Held prefab entity (gadget model uid). */
  held?: bigint;
  /** Held bind relative to the model frame (column-major). */
  rest?: number[];
  fold?: bigint;
  unfold?: bigint;
}

function skeletonOf(src: WorldSource, uid: bigint, cache: Map<bigint, SkeletonRecord | undefined>) {
  if (!cache.has(uid)) {
    const r = src.read(uid);
    cache.set(uid, r ? parseSkeleton(r.payload) : undefined);
  }
  return cache.get(uid);
}

/**
 * The pawn's `b_22E53C03` (parent of the FP camera). Clash's CCE shield skeleton is rooted at it (its
 * bind is in the pawn frame, 0.35–1.8 m up, and her own clips drive it), so it is not a hand-held shield.
 */
const PAWN_BONE = 0x22e53c03;

/** Whether a skeleton has every handle bone and is not rooted at the pawn. */
export function hasShieldHandle(sk: SkeletonRecord | undefined): boolean {
  if (!sk) return false;
  const hs = new Set(sk.nodes.map((n) => n.hash >>> 0));
  return SHIELD_HANDLE_BONES.every((h) => hs.has(h)) && !hs.has(PAWN_BONE);
}

/** bind × inverse bind of a skinned part's root bone (undefined: no root bone or no bind). */
export function restOf(
  sk: SkeletonRecord,
  bones: readonly { hash: number; inverseBind: number[] }[],
): Mat4 | undefined {
  const b = bones.find((x) => x.hash >>> 0 === ROOT) ?? bones[0];
  const n = b ? sk.nodes.find((x) => x.hash >>> 0 === b.hash >>> 0) : undefined;
  if (!b || !n || b.inverseBind.length !== 16) return undefined;
  return multiply(compose(n.modelPos, n.modelRot), b.inverseBind);
}

/**
 * The carried-shield data of a resolved item (undefined: not a shield). `clipBones` returns the bones a
 * clip keys (undefined: no such clip).
 */
export function shieldOf(
  src: WorldSource,
  g: ResolvedGadget,
  clipBones: (uid: bigint) => ReadonlySet<number> | undefined,
): ShieldSource | undefined {
  const cache = new Map<bigint, SkeletonRecord | undefined>();
  const shieldSkel = (uids: readonly bigint[]) =>
    uids.map((u) => skeletonOf(src, u, cache)).find((k) => hasShieldHandle(k));
  if (!g.prefabs.some((p) => p.parts.some((x) => shieldSkel(x.skeletonUids)))) return undefined;
  const out: ShieldSource = {};
  for (let i = 1; i < g.prefabs.length && out.held === undefined; i++) {
    const p = g.prefabs[i];
    const part = p.parts.find((x) => x.bones.length && shieldSkel(x.skeletonUids));
    const sk = part ? shieldSkel(part.skeletonUids) : undefined;
    if (!part || !sk) continue;
    const rest = restOf(sk, part.bones);
    if (!rest) continue;
    out.held = p.entityUid;
    out.rest = rest.map((v) => Math.round(v * 1e6) / 1e6);
    const own = new Set(sk.nodes.map((n) => n.hash >>> 0).filter((h) => h !== ROOT));
    for (const [role, uid] of Object.entries(SHIELD_FOLD_CLIPS) as [
      keyof typeof SHIELD_FOLD_CLIPS,
      bigint,
    ][]) {
      const keyed = clipBones(uid);
      if (keyed && [...keyed].some((h) => own.has(h))) out[role] = uid;
    }
  }
  return out;
}

/** Bones a clip keys (forge reader; undefined when the clip is missing). */
export function forgeClipBones(forge: Forge): (uid: bigint) => ReadonlySet<number> | undefined {
  const memo = new Map<bigint, ReadonlySet<number> | undefined>();
  return (uid) => {
    if (!memo.has(uid)) {
      const r = readSub(forge, uid);
      const c = r ? parseClip(r.payload) : undefined;
      memo.set(uid, c ? new Set(c.tracks.map((t) => t.bone >>> 0)) : undefined);
    }
    return memo.get(uid);
  };
}
