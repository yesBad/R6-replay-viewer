/**
 * Bone names: skeleton/binding bone ids are CRC32 of Mixamo-style names (characters.md). We hash a
 * dictionary of candidate names; unknown hashes get a stable `b_XXXXXXXX` name. ~61 of ~230 distinct
 * hashes over the corpus operators are named (spine, limbs, hands, fingers, feet, `*InHand*` metacarpals).
 */
import { crc32 } from '@r6/shared';

const SIDES = ['Left', 'Right'];
const CORE = [
  'Root',
  'Hips',
  'Spine',
  'Spine1',
  'Spine2',
  'Spine3',
  'Neck',
  'Neck1',
  'Head',
  'HeadTop_End',
  'Jaw',
];
const LIMBS = [
  'Shoulder',
  'Arm',
  'ForeArm',
  'Hand',
  'UpLeg',
  'Leg',
  'Foot',
  'ToeBase',
  'Toe_End',
  'Eye',
  'ArmRoll',
  'ForeArmRoll',
  'UpLegRoll',
  'LegRoll',
];
const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'];

let table: Map<number, string> | undefined;

function build(): Map<number, string> {
  const names: string[] = [...CORE];
  for (const s of SIDES) {
    for (const l of LIMBS) names.push(`${s}${l}`);
    for (const f of FINGERS) {
      names.push(`${s}InHand${f}`);
      for (let i = 1; i <= 4; i++) names.push(`${s}Hand${f}${i}`);
    }
  }
  const m = new Map<number, string>();
  for (const n of names) if (!m.has(crc32(n))) m.set(crc32(n), n);
  return m;
}

/** Known Mixamo-style name for a bone hash, if any. */
export function knownBoneName(hash: number): string | undefined {
  table ??= build();
  return table.get(hash >>> 0);
}

/** Display/node name for a bone hash: the known name or `b_XXXXXXXX` (upper-case hex). */
export function boneName(hash: number): string {
  return knownBoneName(hash) ?? `b_${(hash >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

/** Hash of a bone name (CRC32), or the value encoded in a `b_XXXXXXXX` name. */
export function boneHash(name: string): number {
  const m = /^b_([0-9A-F]{8})$/i.exec(name);
  return m ? Number.parseInt(m[1], 16) >>> 0 : crc32(name);
}

export const SOCKET_BONES = { rightHand: 'RightHand', leftHand: 'LeftHand', head: 'Head' } as const;
