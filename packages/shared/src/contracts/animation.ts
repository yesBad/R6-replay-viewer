/**
 * Animation library (phase 4, unit 45; additive contract). The game's character animation clips (forge
 * kind 0x47B2697D) that the replay viewer plays on operator skeletons, picked from the game's animation
 * graphs by state name and extracted once per install into the asset cache:
 *
 *   anims/library.json   AnimLibrary (written last)
 *   anims/clips.bin      packed clips, back to back (layout: `decodeAnimClip`)
 *
 * Clips are skeleton-independent: tracks are keyed by bone hash (CRC32 of the Mixamo-style bone name, the
 * same hashes as `BoneInfo.hash`). Rotation keys are parent-relative local rotations in the skeleton's
 * bind frames (local bind rotation = rotation of inverse(parent inverseBind) · inverse(inverseBind)),
 * translation keys parent-relative positions (Hips root motion and prop / IK helper bones), scalar keys
 * game curves (ids 0xFFFFFFxx; e.g. 0xFFFFFF0C fades the clip in and out). Model frame: metres, Z up,
 * +Y forward (the CharacterAsset frame). Ids are decimal-string u64.
 */
import { buildCacheUrl, cacheUrl } from './assets';
import type { U64 } from './common';

/** Cache-relative directory of the animation library. */
export const ANIM_LIBRARY_DIR = 'anims';

/** r6asset URL of an animation library file (default: the library manifest). */
export function animLibraryUrl(file = 'library.json'): string {
  return cacheUrl(`${ANIM_LIBRARY_DIR}/${file}`);
}

/** Unit 145: r6asset URL of an animation library file of game build `buildKey` (= `animLibraryUrl` for live). */
export function buildAnimLibraryUrl(buildKey: string | undefined, file = 'library.json'): string {
  return buildCacheUrl(buildKey, `${ANIM_LIBRARY_DIR}/${file}`);
}

/** Magic of a packed clip ('R6AC'). */
export const ANIM_CLIP_MAGIC = 0x43413652;
/** Key ticks per second (the game's clip time base). */
export const ANIM_TICK_RATE = 120;

/** Melee move (the melee state machine's state families). */
export type AnimMeleeKind = 'knife' | 'punch' | 'gunButt' | 'gunButtOneHanded' | 'shieldBash';
/** Body posture a clip is authored for (prone = on the belly, proneBack = on the back). */
export type AnimPosture = 'stand' | 'prone' | 'proneBack';
export type AnimMeleeOutcome = 'hit' | 'miss';

export interface AnimClipInfo {
  /** Forge uid of the clip (decimal U64). */
  uid: U64;
  /** Game state name that plays the clip, e.g. "Knife_Hit". */
  name: string;
  /** Seconds. */
  duration: number;
  /** Byte range of the packed clip in `AnimLibrary.bin`. */
  offset: number;
  length: number;
  tracks: number;
  /**
   * Start times (s) of the clip's phases from the game's phase-marker curve (0xFFFFFFD0, values 1, 2, 3…),
   * first = 0. Melee clips: phases[1] is the impact (hit test) moment.
   */
  phases: number[];
  /**
   * Unit 54: gameplay events keyed in the clip (curve 0xFFFFFFA0): time (s) and event id. Reload clips key
   * 54525971 when the ammo refills (`ANIM_EVENT_AMMO`), the moment the replay's reload event records.
   */
  events?: { t: number; id: number }[];
}

/** Unit 54: event id of a reload clip's ammo refill. */
export const ANIM_EVENT_AMMO = 54525971;

export interface AnimMeleeClip {
  kind: AnimMeleeKind;
  posture: AnimPosture;
  outcome: AnimMeleeOutcome;
  /** Index into `AnimLibrary.clips`. */
  clip: number;
}

/** Locomotion clip set (unit 49): the body posture the clip is authored in. */
export type AnimLocoSet = 'stand' | 'crouch' | 'prone';
/** Locomotion gait (unit 49). `idle` clips stand still; the others are in-place cycles. */
export type AnimLocoGait = 'idle' | 'walk' | 'run' | 'sprint' | 'crawl';

/**
 * A locomotion cycle (unit 49). The game's locomotion clips are authored in place (the Hips do not
 * travel); travel speed and direction are measured from the planted foot's slide on the reference
 * skeleton (`AnimLibrary.reference`), because the blend-tree parameters of the locomotion graph are not
 * decoded (docs/research/animation.md).
 */
export interface AnimLocoClip {
  set: AnimLocoSet;
  gait: AnimLocoGait;
  /** Travel direction in the body frame, degrees: 0 = forward (+Y), +90 = right (+X), ±180 = backward. */
  dir: number;
  /** Travel speed (m/s) on the reference skeleton (0 for idle). */
  speed: number;
  /** Normalised clip time (0..1) where the left foot leads furthest along the travel direction. */
  lead: number;
  /** Metres to raise the clip so it stands on the ground like the standing idle (reference skeleton). */
  lift: number;
  /** Index into `AnimLibrary.clips`. */
  clip: number;
}

/**
 * One-shot or state clip triggered by a replay event (unit 49: `death` = DefaultDeath). Unit 51 adds the
 * down-but-not-out states of the game's DBNO machine: `dbnoEntry` (going down, per posture, random
 * variants of one state), `dbnoIdle` (lying on the back), `dbnoCrawl` (in-place crawl cycles, `dir`), and
 * `revive` (the revived player getting up; `AnimClipInfo.phases`).
 */
export type AnimActionKind = 'death' | 'dbnoEntry' | 'dbnoIdle' | 'dbnoCrawl' | 'revive';

export interface AnimActionClip {
  action: AnimActionKind;
  /** Index into `AnimLibrary.clips`. */
  clip: number;
  /** Unit 51: posture the clip starts in (`dbnoEntry`). */
  posture?: AnimDeathPosture;
  /** Unit 51: body-frame direction (deg; 0 forward, +90 right): `dbnoCrawl` travel. */
  dir?: number;
  /** Unit 51: the game state path, leaf first, e.g. "Stand/Entry_Oriented". */
  state?: string;
}

/** Unit 51: what killed the player, as the death machine's branches (HitReaction_DamageType / _Context). */
export type AnimDeathCause = 'bullet' | 'shotgun' | 'explosion' | 'melee';
/** Unit 51: body posture of a death clip (PawnPosture_Posture_Type; `dbno` = finished while down). */
export type AnimDeathPosture = 'stand' | 'crouch' | 'prone' | 'proneBack' | 'dbno';
/**
 * Unit 51: side the hit came from (HitReaction_HitSide: 1 front, 2 back, 3 left, 4 right). For `dbno`
 * deaths it is the side the body lies on (`back` starts at the DBNO idle pose).
 */
export type AnimHitSide = 'front' | 'back' | 'left' | 'right';
/** Unit 51: body part hit (HitReaction_HitZone). `upperBody` / `legs` are the standing groups. */
export type AnimHitZone = 'head' | 'upperBody' | 'chest' | 'legs' | 'leftArm' | 'rightArm';
/** Unit 51: the Moving branch (PawnSpeed_CachedHighSpeed / PawnRotation_Move_yaw), `still` below it. */
export type AnimDeathMotion = 'still' | 'slow' | 'fast' | 'backward';

/**
 * Unit 51: a death clip of the game's death machine. Fields left out match anything (e.g. the Explosion
 * branch has no posture split). Clips sharing every field are the game's random variants (equal weights).
 */
export interface AnimDeathClip {
  cause?: AnimDeathCause;
  posture?: AnimDeathPosture;
  side?: AnimHitSide;
  zone?: AnimHitZone;
  motion?: AnimDeathMotion;
  /**
   * Measured from the clip's Hips track: body-frame heading (deg; 0 forward, +90 right) and distance (m)
   * the Hips travel from the first to the last key, and their final height (m).
   */
  fall: number;
  travel: number;
  rest: number;
  /** The game state path, leaf first, e.g. "Head/Cr_Front/Crouch/StandingStill/Bullets". */
  state: string;
  /** Index into `AnimLibrary.clips`. */
  clip: number;
}

/** Unit 51: thresholds of the death machine's transition conditions. */
export interface AnimDeathParams {
  /** PawnSpeed_CachedHighSpeed (m/s) at or above which the Moving branch plays. */
  moving: number;
  /** PawnSpeed_CachedHighSpeed (m/s) at or above which death_Forward plays its Fast clips. */
  fast: number;
  /** |PawnRotation_Move_yaw| (deg) above which death_Backward plays. */
  backward: number;
}

/**
 * Unit 54: the skeleton the first-person clips are authored on (the game's combined first / third-person
 * animation skeleton). The camera bone hangs off the root and carries the FP weapon socket; the arms
 * hang off the body chain (Hips → Spine2), so a clip poses the arms relative to the camera through the
 * body. Bones are parents first; `t` (3 per bone) / `q` (4 per bone, x y z w) are the bind-local
 * transforms (parent frame), the frames the clips' local keys are in.
 */
export interface AnimFpSkeleton {
  /** Forge uid of the skeleton record (decimal U64). */
  uid: U64;
  hash: number[];
  parent: number[];
  t: number[];
  q: number[];
}

/** Unit 54: generic first-person clips (the game's FP machines; per-weapon clips are in `FpAnimAsset`). */
export type AnimFpClipKind =
  | 'fireHip'
  | 'fireAds'
  | 'nav'
  | 'idle'
  | 'sprint'
  | 'draw'
  | 'throw'
  | 'reload'
  | 'tactical';

/** Unit 127: rappel stance (the replay's body frame says which, `RappelSpan.stances`). */
export type AnimRappelStance = 'seated' | 'aussie';
/** Unit 127: rappel navigation roles (the Aussie stance has one up and one down cycle: `upFast`, `downFast`). */
export type AnimRappelRole =
  | 'idle'
  | 'upSlow'
  | 'upFast'
  | 'downSlow'
  | 'downFast'
  | 'left'
  | 'right'
  | 'fastDescent';

/**
 * Unit 127: the rappel clips (machine 0x2BA06426E7), by stance and role → clip index. The clips are authored
 * in the pawn frame on the rope (+Y along the wall, +Z out of it), which the replay's body quaternion carries.
 */
export interface AnimRappelLibrary {
  seated: Partial<Record<AnimRappelRole, number>>;
  aussie: Partial<Record<AnimRappelRole, number>>;
}

export interface AnimFpLibrary {
  skeleton: AnimFpSkeleton;
  /** Bone hashes: the view camera, the first-person weapon socket and the third-person weapon socket. */
  bones: { camera: number; weapon: number; weapon3p: number };
  /** Indices into `AnimLibrary.clips` (absent = not found in this build). */
  clips: Partial<Record<AnimFpClipKind, number>>;
  /** The first-person melee machine's clips (posture `stand`). */
  melee: AnimMeleeClip[];
  /** PawnSpeed_Speed (m/s) at which the FP nav machine enters Sprint_Start. */
  sprintSpeed?: number;
}

/** Unit 54: per-weapon first-person animation of a character (`characters/<hero>/fpanim.json`). */
export const FP_ANIM_FILE = 'fpanim.json';
/** Per-weapon clip roles: the clips a weapon's animation set substitutes for the FP machines' placeholders. */
export type FpWeaponRole = 'hip' | 'ads' | 'reload' | 'tactical' | 'fireHip' | 'fireAds' | 'draw';

export interface FpWeaponAnims {
  itemUid: U64;
  slot?: number;
  /** Forge uid of the weapon's animation set (kind 0x4E940857). */
  set?: U64;
  /** Indices into `FpAnimAsset.clips`. */
  clips: Partial<Record<FpWeaponRole, number>>;
  /** Unit 64 (version 5): third-person clips, indices into `FpAnimAsset.clips`. */
  clips3p?: Partial<Record<TpWeaponRole, number>>;
}

/**
 * Unit 64: third-person weapon clip roles (the weapon set's substitute, else the machine's own clip).
 * `ready`, `leanRight`, `readyProne`: 80-tick pitch sweeps at 2.25°/tick about tick 40: the 3P aim
 * machine 0x404D72D69C's "Master_PitchSweep" master sweep 0x224C47D2FF, its right-lean sweep
 * 0x235418A05B (the left lean is its mirror, `FpAnimAsset.mirror`) and "Master_PitchSweep_prone"'s
 * 0x279FB8CDE8. `adsOffset`: the Match Replay (theater) machine 0x5EB9FAC77A's "Theater_ADS_Offset"
 * 0x60946D67BC (40 ticks, hip → ADS), which moves only the 3P socket; the hands follow it by IK.
 *
 * Unit 68 (fpanim version 6), the holster / draw machine 0x3465065304 (0.833 s clips, played over the
 * game's `PawnWeapon_Anim_Total_Time`): `holster` (state "Holster", 0xBDBCB102: the gun stays on the chest,
 * the right hand leaves for the hip), `holsterPistol` ("Holster_Pistol", 0xBDBCB0FA: the gun swings down to
 * the right thigh), `draw` ("Draw" / "Draw_Pistol", 0xBDBCB106: from a low ready to the master rest pose),
 * `drawShield` ("Draw_Shield_Equipped", 0x3DEE7F0680). `oneHand`: the aim tree's one-handed (shield)
 * pitch sweep 0x23541B7C6B, only where the set substitutes it (the placeholder turns the socket alone).
 */
export type TpWeaponRole =
  | 'ready'
  | 'leanRight'
  | 'readyProne'
  | 'adsOffset'
  | 'holster'
  | 'holsterPistol'
  | 'draw'
  | 'drawShield'
  | 'oneHand';

/**
 * Unit 64: the game's bone mirror table (skeleton 0x63E98316, linked to the 3P anim skeleton 0x5BAB9657
 * by the pawn animation record 0x5C7752AD). Entry: bone hash, mirror bone hash, mode (1: Root, camera
 * and b_22E53C03; 2: Hips; 4: every other bone). Bones not listed mirror onto themselves.
 */
export interface AnimMirrorTable {
  skeleton: U64;
  pairs: [number, number, number][];
}

/**
 * Unit 58: first-person clip roles of a held item. Gadgets: the clips the item's animation set
 * substitutes for the placeholders of the FP gadget machine 0x3A46030D56 (role = the state that plays
 * the placeholder: Equip, Cook, High, Low, Prone, Trigger, StandDeployFloor, …); the drone and the drone
 * phone: the machine's own FP_Nav_Stand_Drone_* / FP_Nav_Stand_DroneTablet_* clips.
 */
export type FpItemRole =
  | 'equip'
  | 'hold'
  | 'throw'
  | 'throwLow'
  | 'throwProne'
  | 'trigger'
  | 'deploy'
  | 'deployCrouch'
  | 'deployProne'
  | 'deployWall'
  | 'toDeploy'
  | 'fromDeploy'
  | 'unequip';

/**
 * Unit 61: third-person clip roles of a held item. Gadgets: the clips the item's animation set substitutes
 * for the placeholders of the 3P action machines (role = the state that plays the placeholder: `aim` /
 * `aimCrouch` the GadgetAim pitch sweeps of machine 0x30ACF6CC19, `equip` the gadget Equip of
 * 0x2BA06426E5, `throw` / `throwLow` its ThrowHigh / ThrowLow, `deploy*` the DeployGround* states of
 * 0x28C22BBC68). The drone phone: the 3P "Drone" use states' own clips (`hold`, `holdProne`).
 */
export type TpItemRole =
  | 'aim'
  | 'aimCrouch'
  | 'equip'
  | 'throw'
  | 'throwLow'
  | 'deploy'
  | 'deployCrouch'
  | 'deployProne'
  | 'hold'
  | 'holdProne';

/**
 * Unit 58: what a held item is (from its clip roles and operator slot). Unit 71 (fpanim version 7):
 * `knife`, the melee knife (operator slot 12; no clips of its own, the melee clips are the library's).
 */
export type FpItemKind = 'throwable' | 'deployable' | 'gadget' | 'drone' | 'phone' | 'knife' | 'shield';

/**
 * Unit 83 (fpanim version 8): a carried shield (Blitz, Montagne, Fuze; operator slot 5 or 7). In every
 * shield clip the shield socket `SOCKET_FP_Shield` is the left hand times one constant grip.
 */
export interface FpShieldInfo {
  /**
   * Held model: the shield's held prefab entity, a uid for `assets:ensureGadgets`. It is skinned, and its
   * vertices are baked to the held skeleton's bind, which is `rest` × the model frame.
   */
  held?: U64;
  /** The held bind relative to the model frame (bind × inverse bind of the root bone; 16 floats, column-major). */
  rest?: number[];
  /** Fold clip (Montagne: extended → carried; its last frame is the carried pose), index into `FpAnimAsset.clips`. */
  fold?: number;
  /** Unfold clip (carried → extended), index into `FpAnimAsset.clips`. */
  unfold?: number;
  /**
   * Unit 83b (version 9): a pawn-rooted shield (Clash's CCE). Its own machine's carry clip (Idle: retracted
   * → extended; its last frame is the carried shield), index into `FpAnimAsset.clips`.
   */
  carry?: number;
  /** Unit 83b (version 9): the FP hold of the arms with that shield, index into `FpAnimAsset.clips`. */
  hold?: number;
}

/** Unit 58: one held item of a character (gadget, drone or drone phone). */
export interface FpItemAnims {
  /** Operator item (forge uid). */
  itemUid: U64;
  /**
   * Operator record slot (5 / 6 gadgets, 8 drone, 12 knife, 16 drone phone; unit 71: the phone is the
   * slot-16 object or the pawn's own phone, slot 10 is the rappel that unit 58 read).
   */
  slot?: number;
  kind: FpItemKind;
  /** Loadout ids of the item (replay `loadout[].itemUid` / `weaponHash`, kind 0x87CE3D94 records). */
  ui: U64[];
  /**
   * Gadget model to draw in the hands: a uid for `assets:ensureGadgets` (its model frame = the FP weapon
   * socket, like a weapon's). Absent: no model found.
   */
  model?: U64;
  /** Forge uid of the item's animation set (kind 0x4E940857). */
  set?: U64;
  /** Indices into `FpAnimAsset.clips`. */
  clips: Partial<Record<FpItemRole, number>>;
  /** Unit 61 (version 4): third-person clips, indices into `FpAnimAsset.clips`. */
  clips3p?: Partial<Record<TpItemRole, number>>;
  /** Unit 83 (version 8): kind 'shield' only, the held model and its fold clips. */
  shield?: FpShieldInfo;
}

export interface FpAnimAsset {
  format: 'r6-fpanim';
  /** Builder version; a reader treats another value as stale. */
  version: number;
  builtAt: string;
  /** Packed clip file next to the manifest (layout: `decodeAnimClip`). */
  bin: string;
  clips: AnimClipInfo[];
  weapons: FpWeaponAnims[];
  /** Unit 58 (version 3): the held items (gadgets, drone, drone phone). */
  items?: FpItemAnims[];
  /** Unit 64 (version 5): the bone mirror table the 3P left lean uses. */
  mirror?: AnimMirrorTable;
}

export interface AnimLibrary {
  format: 'r6-anims';
  /** Builder version; a reader treats another value as stale. */
  version: number;
  builtAt: string;
  gameBuild?: string;
  /** Install fingerprint the library was built from (asset-service format). */
  fingerprint?: string;
  /** Written by R6_MOCK (procedural clips, not game data). */
  mock?: boolean;
  /** Packed clip file, relative to the library directory. */
  bin: string;
  clips: AnimClipInfo[];
  melee: AnimMeleeClip[];
  /** Unit 49: locomotion cycles (absent in libraries built before version 2). */
  locomotion?: AnimLocoClip[];
  /** Unit 49: event-triggered clips (death); unit 51: DBNO entry / idle / crawl and revive. */
  actions?: AnimActionClip[];
  /** Unit 51: the death machine's clips (version 3). */
  deaths?: AnimDeathClip[];
  /** Unit 51: the death machine's speed / direction thresholds (version 3). */
  deathParams?: AnimDeathParams;
  /** Unit 54: first-person skeleton and generic FP clips (version 4). */
  fp?: AnimFpLibrary;
  /** Unit 127: the rappel navigation clips (version 5). */
  rappel?: AnimRappelLibrary;
  /**
   * Unit 49: the skeleton the locomotion speeds were measured on, by its bind Hips height (m). A skeleton
   * plays the clips with root height and speeds scaled by its own bind Hips height / this.
   */
  reference?: { hips: number };
  stats?: Record<string, number>;
  /**
   * Unit 123: the sections that came out empty or partial and why (`melee: state machine not found (…)`,
   * `locomotion: 0 of 24 clips (…)`, `reads: N assets failed to read (…)`); absent when everything built.
   */
  warnings?: string[];
}

/** Track channel of a packed clip. */
export type AnimTrackKind = 'rot' | 'pos' | 'scalar';

export interface AnimTrackData {
  /** Bone hash or curve id. */
  bone: number;
  kind: AnimTrackKind;
  /** Key times in seconds, ascending, first = 0. */
  times: Float32Array;
  /** keys × 4 (rot: x, y, z, w), × 3 (pos) or × 1 (scalar). */
  values: Float32Array;
}

export interface AnimClipData {
  duration: number;
  tracks: AnimTrackData[];
}

const KINDS: AnimTrackKind[] = ['rot', 'pos', 'scalar'];
const WIDTH = [4, 3, 1];

/**
 * Decode one packed clip (little endian):
 *   +0 u32 magic 'R6AC' · +4 f32 duration (s) · +8 u16 track count · +10 u16 tick rate (120)
 *   per track: u32 bone · u8 kind (0 rot, 1 pos, 2 scalar) · u8 0 · u16 keys K
 *              · K × u16 ticks · pad to 4 · K × width × f32 values
 */
export function decodeAnimClip(bytes: Uint8Array): AnimClipData | undefined {
  if (bytes.length < 12) return undefined;
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (d.getUint32(0, true) !== ANIM_CLIP_MAGIC) return undefined;
  const duration = d.getFloat32(4, true);
  const count = d.getUint16(8, true);
  const rate = d.getUint16(10, true) || ANIM_TICK_RATE;
  const tracks: AnimTrackData[] = [];
  let o = 12;
  for (let i = 0; i < count; i++) {
    if (o + 8 > bytes.length) return undefined;
    const bone = d.getUint32(o, true);
    const k = bytes[o + 4];
    const keys = d.getUint16(o + 6, true);
    o += 8;
    const kind = KINDS[k];
    if (!kind || keys === 0) return undefined;
    const w = WIDTH[k];
    const tEnd = o + 2 * keys;
    const vStart = (tEnd + 3) & ~3;
    const vEnd = vStart + 4 * keys * w;
    if (vEnd > bytes.length) return undefined;
    const times = new Float32Array(keys);
    for (let j = 0; j < keys; j++) times[j] = d.getUint16(o + 2 * j, true) / rate;
    const values = new Float32Array(keys * w);
    for (let j = 0; j < keys * w; j++) values[j] = d.getFloat32(vStart + 4 * j, true);
    tracks.push({ bone, kind, times, values });
    o = vEnd;
  }
  return { duration, tracks };
}
