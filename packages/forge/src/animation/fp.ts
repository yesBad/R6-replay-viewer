/**
 * First-person animation data (unit 54): the FP skeleton, the generic clips of the game's FP machines
 * and the per-weapon animation sets.
 *
 * One skeleton carries both views. The camera bone b_A9CEFD4A hangs off the root (Root → b_22E53C03) and
 * holds the FP weapon socket b_DF9A0D3A (through b_88A408A0); the arms hang off the body chain
 * (Hips → Spine2), and the third-person weapon socket b_02325860 hangs off Spine2. The FP clips pose
 * the body so that the arms sit in front of the camera, and the right hand stays rigidly on the weapon
 * socket. The weapon model's frame (+Y barrel, +Z up) is the socket frame.
 *
 * Weapon-specific clips: the FP machines reference placeholder clips; a weapon's animation set (kind
 * 0x4E940857, "Weapons_ReplaceIDBased", all 1011 of them in datapc64.forge) lists `from → to` pairs that
 * substitute the weapon's own clips. Entry layout:
 *   02 00 CF C0 23 71 05 78 00 0A <u64 from> 00 0A <u64 to> <f32 0.2> 00
 * The weapon item's appearance record (kind 0x7FE5F877, the u64 at item payload +8) references exactly
 * the `to` clips of its set, so the set of a weapon is the one whose `to` side the appearance holds.
 */
import type {
  AnimFpClipKind,
  AnimMeleeKind,
  AnimMeleeOutcome,
  FpItemRole,
  FpWeaponRole,
  TpItemRole,
  TpWeaponRole,
} from '@r6/shared';
import { forEachSubOfForge, kindOf, readSub } from '../character/forgeRead';
import { parseSkeleton, type SkeletonNode } from '../character/records';
import type { Forge } from '../core/forge';
import { machineVariables, stateNames } from './actions';
import { KIND_ANIM_CLIP } from './clip';
import { namedClipRefs } from './graph';
import { meleeStateOf } from './library';

export const KIND_ANIM_SET = 0x4e940857;
const KIND_APPEARANCE = 0x7fe5f877;

/** The animation skeleton of the FP clips (Thermite's FP arms bind to the same bones). */
export const FP_SKELETON = 0x5bab946dn;
export const FP_BONES = { camera: 0xa9cefd4a, weapon: 0xdf9a0d3a, weapon3p: 0x02325860 } as const;

/** The FP machines (datapc64.forge) the generic clips are read from. */
export const FP_NAV_MACHINE = 0x3465067c3en;
export const FP_FIRE_MACHINE = 0x3465067c44n;
export const FP_EQUIP_MACHINE = 0x3465067c3fn;
export const FP_MELEE_MACHINE = 0x4ce9c05f8bn;
export const FP_THROW_MACHINE = 0x3a46030d56n;
export const FP_RELOAD_MACHINE = 0x4ce9c05f8cn;

/**
 * Generic FP clips by role: the machine and state that play them (state = first name after the clip
 * reference; names follow their clips in the graph). Measured on the FP skeleton (docs/research/
 * animation.md § first person):
 *   fireHip   ShootA, 1.5 s: weapon 27 mm back at the kick, back to rest by 0.5 s
 *   fireAds   ShootA (sight on the camera axis), 1.067 s, 17 mm
 *   nav       Normal_Nav, 1.0 s cycle: the weapon sways ±22 mm sideways and dips 11 mm twice (two steps)
 *   idle      Idle, 8.5 s: breathing, 4 mm
 *   sprint    Regular Sprint_Start / Sprint, 9.8 s: high ready (barrel 66° up), then carried across the
 *             chest in the right hand
 *   draw      FP_Nav_Default_Draw, 1.133 s: the weapon rises from below the view
 *   throw     Throw / High, 0.6 s
 *   reload    Reload (3.2 s) and tactical Reload_Tactical (2.6 s): the placeholders the weapon sets
 *             replace, played when a weapon has no set
 */
export const FP_GENERIC: readonly { role: AnimFpClipKind; uid: bigint; machine: bigint; state: string }[] = [
  { role: 'fireHip', uid: 0x5b9464cen, machine: FP_FIRE_MACHINE, state: 'ShootA' },
  { role: 'fireAds', uid: 0xbbe535ecn, machine: FP_FIRE_MACHINE, state: 'ShootA' },
  { role: 'nav', uid: 0x2d32c5f66bn, machine: FP_NAV_MACHINE, state: 'Normal_Nav' },
  { role: 'idle', uid: 0x2d42721893n, machine: FP_NAV_MACHINE, state: 'Idle' },
  { role: 'sprint', uid: 0x59213952d5n, machine: FP_NAV_MACHINE, state: 'Sprint_Start' },
  { role: 'draw', uid: 0x94a44ddbn, machine: FP_EQUIP_MACHINE, state: 'FP_Nav_Default_Draw' },
  { role: 'throw', uid: 0x7624ebn, machine: FP_THROW_MACHINE, state: 'High' },
  { role: 'reload', uid: 0x5b946b93n, machine: FP_RELOAD_MACHINE, state: 'Reload' },
  { role: 'tactical', uid: 0x5b94678bn, machine: FP_RELOAD_MACHINE, state: 'Reload_Tactical' },
];

/**
 * Placeholders the weapon sets replace → role. `hip` replaces Default_PlacementShoulder (machine
 * 0x30ACF40876: the weapon at the shoulder, 9.6 cm right of the view axis); `ads` replaces FP_Stand_Base
 * (machine 0x38359F0347: the sight line on the camera axis), so the game's base pose is the aimed one and
 * the placement layer moves it to the hip.
 */
export const FP_WEAPON_ROLES: ReadonlyMap<bigint, FpWeaponRole> = new Map<bigint, FpWeaponRole>([
  [0x6a128f4cn, 'hip'],
  [0x6c327547n, 'ads'],
  [0x5b946b93n, 'reload'],
  [0x5b94678bn, 'tactical'],
  [0x5b9464cen, 'fireHip'],
  [0xbbe535ecn, 'fireAds'],
  [0x94a44ddbn, 'draw'],
]);

/**
 * Unit 58: placeholders of the FP gadget machine 0x3A46030D56 that the gadgets' animation sets replace
 * → role; the comment is the machine state that plays the placeholder (the first state name after the
 * reference). Throwables (Mute's / Tubarão's nitro cell set 0xBD168A40E) and deployables (Ash's claymore
 * set 0xBD168A428) use different placeholders.
 */
export const FP_ITEM_ROLES: ReadonlyMap<bigint, FpItemRole> = new Map<bigint, FpItemRole>([
  [0x7624e7n, 'equip'], // Equip, Equip_Settle (1.5 s)
  [0x7624f3n, 'hold'], // Cook (4.733 s)
  [0x7624ebn, 'throw'], // High (0.6 s)
  [0x7624efn, 'throwLow'], // Low
  [0x329604405n, 'throwProne'], // Prone
  [0x94a45126n, 'trigger'], // Trigger, PostTrigger
  [0x6d761c9fn, 'equip'], // Equip, Equip1 (deployables, 1.2 s)
  [0x6d761cabn, 'hold'], // NullState, Cook (3.333 s)
  [0x762262n, 'deploy'], // StandDeployFloor (2.5 s)
  [0xb1c599c9n, 'deployCrouch'], // CrouchDeployFloor
  [0xb1c5a5b9n, 'deployProne'], // ProneDeployFloor
  [0xb1c5abfan, 'deployWall'], // StandDeployWall
  [0x94d940b8n, 'toDeploy'], // Idle_tr_Deploy
  [0x94d940c0n, 'fromDeploy'], // Deploy_tr_Idle
]);

/** Unit 58: the FP gadget machine's own drone clips (FP_Nav_Stand_Drone_Equip / _Idle, High). */
export const FP_DRONE_CLIPS: Readonly<Partial<Record<FpItemRole, bigint>>> = {
  equip: 0x254cd79dn,
  hold: 0x254cd7a1n,
  throw: 0x254cd7a5n,
};
/** Unit 58: the drone phone's (FP_Nav_Stand_DroneTablet_Equip / _Idle / _Unequip). */
export const FP_PHONE_CLIPS: Readonly<Partial<Record<FpItemRole, bigint>>> = {
  equip: 0x254ce812n,
  hold: 0x254ce1a2n,
  unequip: 0x254ce1a6n,
};

/**
 * Unit 61: third-person placeholders that the gadgets' animation sets replace → role. The comment is the
 * 3P machine and state that play the placeholder (graph root 0xBD168A52D, datapc64.forge). The aim
 * sweeps are 0.667 s (80 ticks) pitch sweeps, frame 0 a reference pose, the crouched one with the socket
 * 0.55 m lower. Claymore set 0xBD168A428: aim 0x30ACF6DA40, equip 0x909E05536, deploy 0x909E05252;
 * Tubarão's canister set 0x5D5EB3BDB3 (item 399508320710): aim 0x5D5EB3C4F0, throw 0x5D5EB3C505.
 */
export const TP_ITEM_ROLES: ReadonlyMap<bigint, TpItemRole> = new Map<bigint, TpItemRole>([
  [0x2354181c07n, 'aim'], // 0x30ACF6CC19 GadgetAim / Throwable / EHealMonitor; 0x2BA06426E5 Nav_FragGrenade_Cook
  [0x30acf6cc1bn, 'aimCrouch'], // 0x30ACF6CC19 GadgetAim (crouched)
  [0x654ec1a5n, 'equip'], // 0x2BA06426E5 Default / Equip
  [0x10c70b84c9n, 'throw'], // 0x2BA06426E5 ThrowHigh
  [0x10c70b84cen, 'throwLow'], // 0x2BA06426E5 ThrowLow
  [0x76225cn, 'deploy'], // 0x28C22BBC68 DeployGroundStand
  [0x654ed34an, 'deployCrouch'], // 0x28C22BBC68 DeployGroundCrouch
  [0x654ed346n, 'deployProne'], // 0x28C22BBC68 DeployGroundProne
]);

/**
 * Unit 61: the 3P drone-use clips (machine 0x2BA06426E5 state group "Drone": Idle / StartUsing /
 * StopUsing → Stand_Cr_ProneBelly 0x254CCDE3 8.6 s, prone 0x3296094F8 2.667 s), played while the player
 * is on the drone phone. The 3P camera-device machine 0x3465065303 (Equipping_Camera 0x254CEE2B) turns
 * the weapon socket 60–85° sideways: not the phone hold.
 */
export const TP_PHONE_CLIPS: Readonly<Partial<Record<TpItemRole, bigint>>> = {
  hold: 0x254ccde3n,
  holdProne: 0x3296094f8n,
};

/**
 * Unit 61: the 3P machine 0x2BA06426E5's own standing throws (ThrowHigh 0x10C70B84C9, ThrowLow
 * 0x10C70B84CE, both 0.5 s). They are real throws: the right hand is 0.76 m from the socket at 0.2 s,
 * like Tubarão's substitute 0x5D5EB3C505 (0.70 m). The nitro cell set 0xBD168A40E substitutes the 3P aim,
 * the trigger and the prone throws but not these, so its standing throw plays them.
 */
export const TP_THROW_CLIPS: Readonly<Partial<Record<TpItemRole, bigint>>> = {
  throw: 0x10c70b84c9n,
  throwLow: 0x10c70b84cen,
};

/**
 * Unit 61: role → 3P clip of a set (the first pair per role, `TP_ITEM_ROLES`). A `throwable` whose set
 * substitutes any 3P clip but leaves a standing throw alone gets the machine's own (`TP_THROW_CLIPS`).
 */
export function tpItemRoles(
  pairs: readonly [bigint, bigint][],
  throwable = false,
): Partial<Record<TpItemRole, bigint>> {
  const out: Partial<Record<TpItemRole, bigint>> = {};
  for (const [from, to] of pairs) {
    const r = TP_ITEM_ROLES.get(from);
    if (r && out[r] === undefined) out[r] = to;
  }
  if (throwable && Object.keys(out).length)
    for (const [r, u] of Object.entries(TP_THROW_CLIPS) as [TpItemRole, bigint][]) out[r] ??= u;
  return out;
}

/**
 * Unit 64: the 3P aim clips of a gun. The 3P aim machine 0x404D72D69C's "Master_PitchSweep" tree plays the
 * master sweep 0x224C47D2FF (4 nodes, two 0 / 1 blends) and the right-lean sweep 0x235418A05B (2 nodes);
 * `PawnLean_Lean_Angle` is tested against 0 there and the left side runs mirrored ("Leaning_Mirrored",
 * `PawnWeapon_MirrorDampTime`). Of these the weapon sets substitute only the master sweep (556xi
 * 0x23541BAD9E, MPX 0x23541BAE2A) and the handgrips sweep 0x224C47CAAE. The prone tree
 * ("Master_PitchSweep_prone") plays 0x279FB8CDF6 / EF / E8 / E1; E8 lies like the prone idle 0x962D3E58
 * (Hips 0.50 m behind the root, head in front). `adsOffset`: the Match Replay (theater) machine
 * 0x5EB9FAC77A's "ADS_adjustement_and_tilt" / "Theater_ADS_Offset" clip. Over its 40 ticks the 3P socket
 * moves 48 mm in the Spine2 frame (+20, −44, −1 mm) and nothing else moves but the right index finger;
 * the machine's own variables are the hand-to-gun IK weights. Of 1011 sets, 180 substitute the master
 * sweep, 10 the lean sweep, 8 the prone sweep and none the ADS offset.
 *
 * Unit 68: the holster / draw machine 0x3465065304. Every Holster / Draw state's play node binds
 * `PawnWeapon_Anim_Total_Time` (the clip runs over the game's switch time); `PawnWeapon_EquipState == 1`
 * enters "Holster", transitions blend 0.1 s. "Holster" plays 0xBDBCB102, "Holster_Pistol" 0xBDBCB0FA,
 * "Holster_Mac11" 0xBDBCB102 (each with a twin that differs only in helper bones and curves); "Draw",
 * "Draw_Pistol" and "Draw_Mac11" 0xBDBCB106, "Draw_Shield_Equipped" 0x3DEE7F0680; the "_M" states are the
 * mirrored side. Sets: 21 replace the draw (11 with the thigh draw 0xBDBCB0FE), 6 the rifle holster (the
 * launcher set 0xBD168A3FD with the back holster 0x8D174628B), 2 the pistol holster. The aim tree's
 * one-handed sweep 0x23541B7C6B ("Master_PitchSweep", next to the master sweep): 16 sets.
 */
export const TP_WEAPON_CLIPS: Readonly<Record<TpWeaponRole, bigint>> = {
  ready: 0x224c47d2ffn,
  leanRight: 0x235418a05bn,
  readyProne: 0x279fb8cde8n,
  adsOffset: 0x60946d67bcn,
  holster: 0xbdbcb102n,
  holsterPistol: 0xbdbcb0fan,
  draw: 0xbdbcb106n,
  drawShield: 0x3dee7f0680n,
  oneHand: 0x23541b7c6bn,
};

/**
 * Unit 68: 3P roles kept only where the weapon's set substitutes the placeholder. The one-handed sweep
 * 0x23541B7C6B turns the socket −90…+90° with both hands still (the game sets the hands by IK); the sets
 * that replace it hold the gun in the right hand (Blitz's P12 set 0xBD168A2D5 → 0x243CA791BE, the hand
 * 74 mm from the socket over the whole sweep). 16 sets substitute it.
 */
export const TP_SET_ONLY: ReadonlySet<TpWeaponRole> = new Set<TpWeaponRole>(['oneHand']);

/** Unit 64: role → 3P weapon clip: the set's substitute of the role's placeholder, else the placeholder. */
export function tpWeaponRoles(pairs: readonly [bigint, bigint][]): Record<TpWeaponRole, bigint> {
  const out = { ...TP_WEAPON_CLIPS };
  for (const role of Object.keys(TP_WEAPON_CLIPS) as TpWeaponRole[]) {
    const hit = pairs.find(([from]) => from === TP_WEAPON_CLIPS[role]);
    if (hit) out[role] = hit[1];
  }
  return out;
}

/**
 * Unit 64: the skeleton that holds the 3P mirror table. The pawn animation record 0x5C7752AD (kind
 * 0x3ADFCF6C, next to the graph root 0xBD168A52D) names it right before the 3P anim skeleton 0x5BAB9657.
 */
export const MIRROR_SKELETON = 0x63e98316n;
/** Object type of a mirror table entry: `<type> <bone hash> <mirror bone hash> <u32 mode>`. */
const MIRROR_ENTRY = 0x0c8755fc;

/** Unit 64: the bone mirror pairs of a skeleton payload (empty: none). */
export function parseMirrorTable(p: Uint8Array): [number, number, number][] {
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out: [number, number, number][] = [];
  for (let o = 0; o + 16 <= p.length; o++) {
    if (d.getUint32(o, true) !== MIRROR_ENTRY) continue;
    const mode = d.getUint32(o + 12, true);
    if (mode > 0xff) continue;
    out.push([d.getUint32(o + 4, true), d.getUint32(o + 8, true), mode]);
    o += 15;
  }
  return out;
}

/** Unit 58: role → item clip of a set (the first pair per role, `FP_ITEM_ROLES`). */
export function itemRoles(pairs: readonly [bigint, bigint][]): Partial<Record<FpItemRole, bigint>> {
  const out: Partial<Record<FpItemRole, bigint>> = {};
  for (const [from, to] of pairs) {
    const r = FP_ITEM_ROLES.get(from);
    if (r && out[r] === undefined) out[r] = to;
  }
  return out;
}

/** `from → to` clip pairs of an animation set payload. */
export function parseAnimSet(p: Uint8Array): [bigint, bigint][] {
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out: [bigint, bigint][] = [];
  for (let o = 0; o + 28 <= p.length; o++) {
    if (p[o] !== 0x02 || p[o + 1] !== 0x00 || d.getUint32(o + 2, true) !== 0x7123c0cf) continue;
    if (p[o + 9] !== 0x0a || p[o + 19] !== 0x0a) continue;
    out.push([d.getBigUint64(o + 10, true), d.getBigUint64(o + 20, true)]);
    o += 27;
  }
  return out;
}

export interface AnimSetIndex {
  sets: Map<bigint, [bigint, bigint][]>;
  /** `to` clip → sets that substitute it. */
  byTo: Map<bigint, bigint[]>;
}

const setCache = new WeakMap<Forge, AnimSetIndex>();

/** Every animation set of the install (datapc64.forge; ~0.3 s, cached per Forge). */
export function animSetIndex(forge: Forge): AnimSetIndex {
  let idx = setCache.get(forge);
  if (idx) return idx;
  const sets = new Map<bigint, [bigint, bigint][]>();
  const byTo = new Map<bigint, bigint[]>();
  forEachSubOfForge(forge, 'datapc64.forge', (s) => {
    if (s.kind !== KIND_ANIM_SET || sets.has(s.uid)) return;
    const pairs = parseAnimSet(s.payload);
    sets.set(s.uid, pairs);
    for (const [, to] of pairs) {
      const l = byTo.get(to);
      if (l) l.push(s.uid);
      else byTo.set(to, [s.uid]);
    }
  });
  idx = { sets, byTo };
  setCache.set(forge, idx);
  return idx;
}

/** Clip references of a record payload (u64 uids whose kind is an animation clip). */
export function clipRefsOf(p: Uint8Array, isClip: (uid: bigint) => boolean): bigint[] {
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out: bigint[] = [];
  const seen = new Set<bigint>();
  for (let o = 0; o + 8 <= p.length; o++) {
    const v = d.getBigUint64(o, true);
    if (v < 0x100000n || v > 0xffffffffffn || seen.has(v) || !isClip(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

/** The set whose `to` side best covers a clip list (most shared clips; ties: the smaller set). */
export function pickAnimSet(
  clips: readonly bigint[],
  idx: Pick<AnimSetIndex, 'sets' | 'byTo'>,
): { uid: bigint; pairs: [bigint, bigint][]; shared: number } | undefined {
  const score = new Map<bigint, number>();
  for (const c of clips) for (const s of idx.byTo.get(c) ?? []) score.set(s, (score.get(s) ?? 0) + 1);
  let best: { uid: bigint; pairs: [bigint, bigint][]; shared: number } | undefined;
  for (const [uid, n] of score) {
    const pairs = idx.sets.get(uid) ?? [];
    if (
      !best ||
      n > best.shared ||
      (n === best.shared && pairs.length < best.pairs.length) ||
      (n === best.shared && pairs.length === best.pairs.length && uid < best.uid)
    )
      best = { uid, pairs, shared: n };
  }
  return best && best.shared >= 2 ? best : undefined;
}

/** Role → weapon clip of a set (the first pair per role). */
export function weaponRoles(pairs: readonly [bigint, bigint][]): Partial<Record<FpWeaponRole, bigint>> {
  const out: Partial<Record<FpWeaponRole, bigint>> = {};
  for (const [from, to] of pairs) {
    const r = FP_WEAPON_ROLES.get(from);
    if (r && out[r] === undefined) out[r] = to;
  }
  return out;
}

/** Item → the animation set whose `to` side its appearance's clips cover (undefined: none). */
export function itemAnimSet(
  forge: Forge,
  itemUid: bigint,
): { set: bigint; pairs: [bigint, bigint][] } | undefined {
  const item = readSub(forge, itemUid);
  if (!item || item.payload.length < 16) return undefined;
  const app = new DataView(
    item.payload.buffer,
    item.payload.byteOffset,
    item.payload.byteLength,
  ).getBigUint64(8, true);
  const ar = kindOf(forge, app) === KIND_APPEARANCE ? readSub(forge, app) : undefined;
  if (!ar) return undefined;
  const clips = clipRefsOf(ar.payload, (u) => kindOf(forge, u) === KIND_ANIM_CLIP);
  const set = pickAnimSet(clips, animSetIndex(forge));
  return set ? { set: set.uid, pairs: set.pairs } : undefined;
}

/** Weapon item → its animation set and role clips (undefined: no appearance / no set). */
export function weaponAnimSet(
  forge: Forge,
  itemUid: bigint,
):
  | { set: bigint; roles: Partial<Record<FpWeaponRole, bigint>>; roles3p: Record<TpWeaponRole, bigint> }
  | undefined {
  const set = itemAnimSet(forge, itemUid);
  return set ? { set: set.set, roles: weaponRoles(set.pairs), roles3p: tpWeaponRoles(set.pairs) } : undefined;
}

/**
 * PawnSpeed_Speed threshold of the FP nav machine's Sprint_Start conditions (4.5 m/s in the current
 * build; every sprint variant repeats it). Undefined when the variable or conditions are missing.
 */
export function fpSprintSpeed(p: Uint8Array): number | undefined {
  const v = machineVariables(p).get('PawnSpeed_Speed');
  if (v === undefined) return undefined;
  const names = stateNames(p);
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const vals: number[] = [];
  for (let o = 0; o + 28 <= p.length; o++) {
    if (p[o] !== 0x6a || p[o + 1] !== 0x4e || p[o + 2] !== 0x2d || p[o + 3] !== 0xb8) continue;
    if (p[o + 4] !== 0x03 || p[o + 5] !== 0x60 || p[o + 6] !== 0 || p[o + 7] !== 0x10) continue;
    if (d.getUint32(o + 16, true) !== v >>> 0) continue;
    const next = names.find((n) => n.at > o);
    if (next && /Sprint/.test(next.name)) vals.push(d.getFloat32(o + 8, true));
  }
  const ok = vals.filter((x) => Number.isFinite(x) && x > 0.5 && x < 15);
  if (!ok.length) return undefined;
  // the most common value (the variants share one gate)
  const count = new Map<number, number>();
  for (const x of ok) count.set(x, (count.get(x) ?? 0) + 1);
  const best = [...count].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  return Math.round(best * 1000) / 1000;
}

/**
 * Clip → owning state of a graph record: the first state name after the reference (a state's clips come
 * before its name). `namedClipRefs` only names a reference its name directly follows; the FP melee
 * machine lists several clips per state, so its Knife_Start clip has no direct name.
 */
export function clipOwners(
  p: Uint8Array,
  isClip: (uid: bigint) => boolean,
): { clip: bigint; state: string }[] {
  const names = stateNames(p);
  const out: { clip: bigint; state: string }[] = [];
  let k = 0;
  for (const r of namedClipRefs(p, isClip)) {
    while (k < names.length && names[k].at <= r.at) k++;
    if (k < names.length) out.push({ clip: r.clip, state: names[k].name });
  }
  return out;
}

/** First-person melee clips: one per (move, outcome), first occurrence, best-ranked state. */
export function fpMeleeClips(
  p: Uint8Array,
  isClip: (uid: bigint) => boolean,
): { kind: AnimMeleeKind; outcome: AnimMeleeOutcome; clip: bigint; state: string }[] {
  const best = new Map<
    string,
    { kind: AnimMeleeKind; outcome: AnimMeleeOutcome; clip: bigint; state: string; rank: number }
  >();
  for (const o of clipOwners(p, isClip)) {
    const st = meleeStateOf(o.state);
    if (!st) continue;
    const key = `${st.kind}.${st.outcome}`;
    const prev = best.get(key);
    if (!prev || st.rank < prev.rank)
      best.set(key, { kind: st.kind, outcome: st.outcome, clip: o.clip, state: o.state, rank: st.rank });
  }
  return [...best.values()].map(({ rank: _r, ...x }) => x);
}

export interface FpSkeletonData {
  uid: bigint;
  hash: number[];
  parent: number[];
  t: number[];
  q: number[];
}

/** Skeleton record → bones parents first with bind-local transforms (undefined without the camera bone). */
export function fpSkeletonFrom(uid: bigint, payload: Uint8Array): FpSkeletonData | undefined {
  const k = parseSkeleton(payload);
  if (!k?.nodes.length) return undefined;
  const at = new Map<bigint, number>();
  k.nodes.forEach((n, i) => {
    at.set(n.uid, i);
  });
  const order: number[] = [];
  const done = new Set<number>();
  const visiting = new Set<number>();
  const visit = (i: number) => {
    if (done.has(i) || visiting.has(i)) return;
    visiting.add(i);
    const pu = k.nodes[i].parentUid;
    const pi = pu !== undefined ? at.get(pu) : undefined;
    if (pi !== undefined) visit(pi);
    done.add(i);
    order.push(i);
  };
  for (let i = 0; i < k.nodes.length; i++) visit(i);
  const pos = new Map<number, number>();
  order.forEach((i, j) => {
    pos.set(i, j);
  });
  const nodes: SkeletonNode[] = order.map((i) => k.nodes[i]);
  const hash = nodes.map((n) => n.hash >>> 0);
  if (!hash.includes(FP_BONES.camera) || !hash.includes(FP_BONES.weapon)) return undefined;
  const parent = order.map((i) => {
    const pu = k.nodes[i].parentUid;
    const pi = pu !== undefined ? at.get(pu) : undefined;
    return pi !== undefined ? (pos.get(pi) ?? -1) : -1;
  });
  const r = (x: number) => Math.round(x * 1e6) / 1e6;
  return {
    uid,
    hash,
    parent,
    t: nodes.flatMap((n) => n.localPos.map(r)),
    q: nodes.flatMap((n) => n.localRot.map(r)),
  };
}
