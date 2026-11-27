/**
 * Mock CharacterAsset: a Mixamo-named skeleton (CRC32 bone hashes, as in the game and the replay IK
 * targets) with bind positions from docs/research/characters.md. No GLB parts — renderers fall back to
 * procedural proxies (capsule / box limbs) driven by this skeleton.
 */
import type { BoneInfo, CharacterAsset } from '../contracts/character';
import { crc32 } from '../util';

type B = [name: string, parent: string | null, pos: [number, number, number]];

/** Bind pose (A-pose, model frame: metres, Z up, +Y forward). */
export const MOCK_SKELETON: B[] = [
  ['Hips', null, [0, 0, 1.01]],
  ['Spine', 'Hips', [0, 0.01, 1.09]],
  ['Spine1', 'Spine', [0, 0.01, 1.16]],
  ['Spine2', 'Spine1', [0, 0.0, 1.222]],
  ['Neck', 'Spine2', [0, -0.01, 1.53]],
  ['Head', 'Neck', [0, 0.0, 1.641]],
  ['HeadTop_End', 'Head', [0, 0.02, 1.82]],
  ['LeftShoulder', 'Spine2', [-0.07, 0.0, 1.486]],
  ['LeftArm', 'LeftShoulder', [-0.18, -0.01, 1.47]],
  ['LeftForeArm', 'LeftArm', [-0.34, 0.03, 1.29]],
  ['LeftHand', 'LeftForeArm', [-0.489, 0.154, 1.138]],
  ['RightShoulder', 'Spine2', [0.07, 0.0, 1.486]],
  ['RightArm', 'RightShoulder', [0.18, -0.01, 1.47]],
  ['RightForeArm', 'RightArm', [0.34, 0.03, 1.29]],
  ['RightHand', 'RightForeArm', [0.489, 0.154, 1.138]],
  ['LeftUpLeg', 'Hips', [-0.1, 0.0, 0.95]],
  ['LeftLeg', 'LeftUpLeg', [-0.17, 0.01, 0.53]],
  ['LeftFoot', 'LeftLeg', [-0.228, -0.014, 0.114]],
  ['LeftToeBase', 'LeftFoot', [-0.24, 0.12, 0.03]],
  ['RightUpLeg', 'Hips', [0.1, 0.0, 0.95]],
  ['RightLeg', 'RightUpLeg', [0.17, 0.01, 0.53]],
  ['RightFoot', 'RightLeg', [0.228, -0.014, 0.114]],
  ['RightToeBase', 'RightFoot', [0.24, 0.12, 0.03]],
];

/** Bone hash constants used across the app (CRC32 of the Mixamo name). */
export const BONE_HASH = {
  LeftFoot: 0x58988870,
  RightFoot: 0x9b14362c,
  Head: 0x07c159a2,
} as const;

export function mockBones(): BoneInfo[] {
  const index = new Map(MOCK_SKELETON.map(([n], i) => [n, i]));
  return MOCK_SKELETON.map(([name, parent, pos]) => ({
    hash: crc32(name),
    name,
    parent: parent ? (index.get(parent) ?? -1) : -1,
    // inverse bind of a pure translation, column-major
    inverseBind: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -pos[0], -pos[1], -pos[2], 1],
    bindPos: pos,
  }));
}

export function createMockCharacter(heroName = '423855929', operatorKey = 'thermite'): CharacterAsset {
  return {
    format: 'r6-character',
    version: 1,
    heroName,
    operatorKey,
    name: operatorKey.toUpperCase(),
    weapons: [],
    skeleton: { bones: mockBones() },
    sockets: { rightHand: 'RightHand', leftHand: 'LeftHand', head: 'Head' },
    heights: { eye: 1.64, head: 1.82 },
    builtAt: '2026-01-01T00:00:00.000Z',
  };
}
