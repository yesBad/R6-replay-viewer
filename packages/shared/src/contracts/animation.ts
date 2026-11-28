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
import { cacheUrl } from './assets';
import type { U64 } from './common';

/** Cache-relative directory of the animation library. */
export const ANIM_LIBRARY_DIR = 'anims';

/** r6asset URL of an animation library file (default: the library manifest). */
export function animLibraryUrl(file = 'library.json'): string {
  return cacheUrl(`${ANIM_LIBRARY_DIR}/${file}`);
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
}

export interface AnimMeleeClip {
  kind: AnimMeleeKind;
  posture: AnimPosture;
  outcome: AnimMeleeOutcome;
  /** Index into `AnimLibrary.clips`. */
  clip: number;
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
  stats?: Record<string, number>;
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
