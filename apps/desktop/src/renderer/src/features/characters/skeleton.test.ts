import { type BoneInfo, crc32, MOCK_SKELETON, mockBones } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  B,
  CANON,
  CANON_PARENT,
  hashFromName,
  inverseBindPosition,
  jointDriver,
  limbLengths,
  normBoneName,
  resolveSkeleton,
} from './skeleton';

/** Extra joint with only an inverse bind matrix (pure translation), as a GLB skin provides. */
function bone(name: string, parent: number, p: [number, number, number]): BoneInfo {
  return {
    name,
    hash: crc32(name),
    parent,
    inverseBind: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -p[0], -p[1], -p[2], 1],
  };
}

describe('canonical skeleton', () => {
  it('matches the shared mock skeleton (names, order, parents)', () => {
    expect([...CANON]).toEqual(MOCK_SKELETON.map((b) => b[0]));
    MOCK_SKELETON.forEach(([name, parent], i) => {
      expect(B[name as keyof typeof B]).toBe(i);
      expect(CANON_PARENT[i]).toBe(parent ? B[parent as keyof typeof B] : -1);
    });
  });

  it('normalises names and reads hashes encoded in joint names', () => {
    expect(normBoneName('mixamorig:LeftHand')).toBe('lefthand');
    expect(normBoneName('Armature|mixamorig_Right_Fore.Arm')).toBe('rightforearm');
    expect(hashFromName('0x07C159A2')).toBe(0x07c159a2);
    expect(hashFromName('bone_07c159a2')).toBe(0x07c159a2);
    expect(hashFromName('130111906')).toBe(130111906);
    expect(hashFromName('LeftHand')).toBeUndefined();
  });

  it('recovers the bind position from a general inverse bind matrix', () => {
    // bind = rotate 90° about Z, then translate (1, 2, 3): IBM = inverse of that, column-major
    const ibm = [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, -2, 1, -3, 1];
    const p = inverseBindPosition(ibm);
    expect(p[0]).toBeCloseTo(1, 9);
    expect(p[1]).toBeCloseTo(2, 9);
    expect(p[2]).toBeCloseTo(3, 9);
  });
});

describe('resolveSkeleton', () => {
  it('without an asset gives the complete default A-pose', () => {
    const sk = resolveSkeleton();
    expect(sk.fromAsset).toBe(false);
    expect(sk.canon).toHaveLength(CANON.length);
    expect(sk.canon[B.Hips][2]).toBeCloseTo(1.01, 6);
    expect(sk.eye[2]).toBeGreaterThan(sk.canon[B.Head][2]);
    const leg = limbLengths(sk, 'Left');
    expect(leg.thigh + leg.shin).toBeGreaterThan(0.75);
    expect(limbLengths(sk, 'Right').thigh).toBeCloseTo(leg.thigh, 9);
  });

  it('uses the asset pivots and the asset eye height when sane', () => {
    const sk = resolveSkeleton(mockBones(), 1.728);
    expect(sk.fromAsset).toBe(true);
    expect(sk.present.every(Boolean)).toBe(true);
    expect(sk.eye[2]).toBeCloseTo(1.728, 9);
  });

  it('scales missing canonical bones by the hips height and rejects insane skeletons', () => {
    const big = mockBones()
      .filter((b) => b.name !== 'LeftHand')
      .map((b) => ({ ...b, bindPos: b.bindPos?.map((v) => v * 1.1) as BoneInfo['bindPos'] }));
    const sk = resolveSkeleton(big);
    expect(sk.fromAsset).toBe(true);
    expect(sk.present[B.LeftHand]).toBe(false);
    expect(sk.canon[B.LeftHand][2]).toBeCloseTo(1.138 * 1.1, 6);
    // all-zero bind positions (no usable data) → the default skeleton
    const flat = mockBones().map((b) => ({ ...b, bindPos: [0, 0, 0] as BoneInfo['bindPos'] }));
    expect(resolveSkeleton(flat).fromAsset).toBe(false);
  });

  it('drives non-canonical joints by their parent (fingers follow the hand), else the nearest pivot', () => {
    const bones = mockBones();
    const hand = bones.findIndex((b) => b.name === 'LeftHand');
    const extra: BoneInfo[] = [
      bone('LeftHandIndex1', hand, [-0.53, 0.19, 1.1]),
      bone('LeftHandIndex2', bones.length, [-0.55, 0.2, 1.09]),
      bone('ProbeOrphan', -1, [0.17, 0, 0.5]),
    ];
    const sk = resolveSkeleton([...bones, ...extra]);
    expect(jointDriver(sk, 'LeftHandIndex1')).toBe(B.LeftHand);
    expect(jointDriver(sk, 'LeftHandIndex2')).toBe(B.LeftHand);
    expect(jointDriver(sk, 'ProbeOrphan')).toBe(B.RightLeg);
  });

  it('matches GLB joints by name, normalised name or hash — never by index', () => {
    const sk = resolveSkeleton(mockBones());
    expect(jointDriver(sk, 'RightForeArm')).toBe(B.RightForeArm);
    expect(jointDriver(sk, 'mixamorig:RightForeArm')).toBe(B.RightForeArm);
    expect(jointDriver(sk, `0x${crc32('Head').toString(16)}`)).toBe(B.Head);
    expect(jointDriver(sk, String(crc32('LeftFoot')))).toBe(B.LeftFoot);
    expect(jointDriver(sk, 'NotABone')).toBe(-1);
    // a skeleton with no names still resolves canonical joints by hash
    const hashed = resolveSkeleton(mockBones().map((b) => ({ ...b, name: undefined })));
    expect(jointDriver(hashed, 'Spine2')).toBe(B.Spine2);
  });
});
