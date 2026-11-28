/**
 * Rig skeleton resolution: maps a CharacterAsset skeleton (Mixamo-named bones, CRC32 hashes, parents
 * first) onto the 23 canonical bones the procedural rig drives. Non-canonical bones (fingers, twist
 * bones, face) are "driven" by their nearest canonical ancestor. Missing data falls back to the mock /
 * research bind pose (A-pose, Hips z = 1.010, Head 1.641, hands ±0.489).
 *
 * GLB joints are matched to manifest bones by NAME or HASH, never by index (unit 13 contract).
 */
import { type BoneInfo, crc32, MOCK_SKELETON, type Quat, type Vec3 } from '@r6/shared';
import { vdist } from './math3';

export const CANON = [
  'Hips',
  'Spine',
  'Spine1',
  'Spine2',
  'Neck',
  'Head',
  'HeadTop_End',
  'LeftShoulder',
  'LeftArm',
  'LeftForeArm',
  'LeftHand',
  'RightShoulder',
  'RightArm',
  'RightForeArm',
  'RightHand',
  'LeftUpLeg',
  'LeftLeg',
  'LeftFoot',
  'LeftToeBase',
  'RightUpLeg',
  'RightLeg',
  'RightFoot',
  'RightToeBase',
] as const;
export type CanonBone = (typeof CANON)[number];

/** Canonical bone → index into CANON (and into RigPose.deltas). */
export const B = Object.fromEntries(CANON.map((n, i) => [n, i])) as Record<CanonBone, number>;

const MOCK_BY_NAME = new Map(MOCK_SKELETON.map((b) => [b[0], b]));
export const CANON_PARENT: number[] = CANON.map((n) => {
  const p = MOCK_BY_NAME.get(n)?.[1];
  return p ? (B[p as CanonBone] ?? -1) : -1;
});
const DEFAULT_BIND: Vec3[] = CANON.map((n) => {
  const p = MOCK_BY_NAME.get(n)?.[2] ?? [0, 0, 0];
  return [p[0], p[1], p[2]];
});

/** Normalise a bone name: drop namespaces / `mixamorig` prefixes, separators and case. */
export function normBoneName(s: string): string {
  return s
    .replace(/^.*[:|]/, '')
    .replace(/^mixamorig_?/i, '')
    .replace(/[\s_.-]/g, '')
    .toLowerCase();
}

const CANON_BY_NORM = new Map<string, number>(CANON.map((n, i) => [normBoneName(n), i]));
const CANON_BY_HASH = new Map<number, number>(CANON.map((n, i) => [crc32(n), i]));

/** Bone hash encoded in a joint name ("0x07C159A2", "bone_07c159a2", "130111906"), if any. */
export function hashFromName(name: string): number | undefined {
  const s = name.trim();
  let m = /^0x([0-9a-f]{1,8})$/i.exec(s);
  if (m) return Number.parseInt(m[1], 16) >>> 0;
  if (/^\d{5,10}$/.test(s)) {
    const v = Number(s);
    return v <= 0xffffffff ? v >>> 0 : undefined;
  }
  m = /(?:^|[_:-])([0-9a-f]{8})$/i.exec(s);
  return m ? Number.parseInt(m[1], 16) >>> 0 : undefined;
}

export interface RigBone {
  name?: string;
  hash: number;
  parent: number;
  /** Bind-pose position (model frame). */
  bind: Vec3;
  /** Bind-pose orientation (model frame; identity without an inverse bind). Used by game clips (anim.ts). */
  bindQ: Quat;
  /** Canonical index, or −1. */
  canon: number;
  /** Canonical bone whose delta moves this bone. */
  driver: number;
}

export interface RigSkeleton {
  bones: RigBone[];
  /** Bind pivots of the canonical bones (always complete). */
  canon: Vec3[];
  /** Canonical bone present in the asset skeleton. */
  present: boolean[];
  /** Bind-pose eye point (model frame). */
  eye: Vec3;
  /** True when the canonical pivots come from the asset (sane heights). */
  fromAsset: boolean;
  byName: Map<string, number>;
  byHash: Map<number, number>;
}

/** Translation of the inverse of a column-major affine matrix (= bind position of an inverse bind). */
export function inverseBindPosition(m: ArrayLike<number>): Vec3 {
  const a = m[0];
  const b = m[4];
  const c = m[8];
  const d = m[1];
  const e = m[5];
  const f = m[9];
  const g = m[2];
  const h = m[6];
  const i = m[10];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) return [-m[12], -m[13], -m[14]];
  const inv = [
    (e * i - f * h) / det,
    (c * h - b * i) / det,
    (b * f - c * e) / det,
    (f * g - d * i) / det,
    (a * i - c * g) / det,
    (c * d - a * f) / det,
    (d * h - e * g) / det,
    (b * g - a * h) / det,
    (a * e - b * d) / det,
  ];
  const tx = m[12];
  const ty = m[13];
  const tz = m[14];
  return [
    -(inv[0] * tx + inv[1] * ty + inv[2] * tz),
    -(inv[3] * tx + inv[4] * ty + inv[5] * tz),
    -(inv[6] * tx + inv[7] * ty + inv[8] * tz),
  ];
}

/**
 * Rotation of the inverse of a column-major affine inverse-bind matrix (= bind orientation of the bone),
 * re-orthonormalised; identity for a degenerate matrix.
 */
export function inverseBindRotation(m: ArrayLike<number>): Quat {
  // inverse of a rotation = transpose: rows of the IB 3×3 are the bind axes
  const c0 = [m[0], m[4], m[8]];
  const c1 = [m[1], m[5], m[9]];
  const l0 = Math.hypot(c0[0], c0[1], c0[2]);
  const l1 = Math.hypot(c1[0], c1[1], c1[2]);
  if (l0 < 1e-9 || l1 < 1e-9) return [0, 0, 0, 1];
  const x = [c0[0] / l0, c0[1] / l0, c0[2] / l0];
  let y = [c1[0] / l1, c1[1] / l1, c1[2] / l1];
  const d = x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
  y = [y[0] - d * x[0], y[1] - d * x[1], y[2] - d * x[2]];
  const ly = Math.hypot(y[0], y[1], y[2]) || 1;
  y = [y[0] / ly, y[1] / ly, y[2] / ly];
  const z = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  // matrix with columns x, y, z → quaternion
  const [m00, m10, m20] = x;
  const [m01, m11, m21] = y;
  const [m02, m12, m22] = z;
  const tr = m00 + m11 + m22;
  let q: Quat;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

export function boneBindPosition(b: BoneInfo): Vec3 {
  if (b.bindPos) return [b.bindPos[0], b.bindPos[1], b.bindPos[2]];
  if (b.inverseBind?.length === 16) return inverseBindPosition(b.inverseBind);
  return [0, 0, 0];
}

function canonOf(name: string | undefined, hash: number): number {
  if (name) {
    const c = CANON_BY_NORM.get(normBoneName(name));
    if (c !== undefined) return c;
  }
  return CANON_BY_HASH.get(hash >>> 0) ?? -1;
}

/** Nearest canonical pivot to a bind position. */
export function nearestCanon(canon: readonly Vec3[], p: Readonly<Vec3>): number {
  let best = 0;
  let bestD = Number.POSITIVE_INFINITY;
  for (let i = 0; i < canon.length; i++) {
    const d = vdist(canon[i], p);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/**
 * Resolve a skeleton. `bones` undefined/empty → the default (mock/research) A-pose skeleton.
 * `eyeHeight` = CharacterAsset.heights.eye when known (Thermite: 1.728).
 */
export function resolveSkeleton(bones?: readonly BoneInfo[], eyeHeight?: number): RigSkeleton {
  const list = bones?.length ? bones : undefined;
  const rig: RigBone[] = (list ?? []).map((b) => {
    const canon = canonOf(b.name, b.hash);
    return {
      name: b.name,
      hash: b.hash >>> 0,
      parent: b.parent,
      bind: boneBindPosition(b),
      bindQ: b.inverseBind?.length === 16 ? inverseBindRotation(b.inverseBind) : [0, 0, 0, 1],
      canon,
      driver: canon,
    };
  });
  const present = CANON.map(() => false);
  const assetCanon: (Vec3 | undefined)[] = CANON.map(() => undefined);
  for (const b of rig) {
    if (b.canon >= 0 && !present[b.canon]) {
      present[b.canon] = true;
      assetCanon[b.canon] = b.bind;
    }
  }
  const hips = assetCanon[B.Hips];
  const head = assetCanon[B.Head];
  const sane = !!hips && !!head && hips[2] > 0.5 && hips[2] < 1.6 && head[2] > hips[2] + 0.3 && head[2] < 2.4;
  const s = sane && hips ? hips[2] / DEFAULT_BIND[B.Hips][2] : 1;
  const canon: Vec3[] = CANON.map((_, i) => {
    const a = sane ? assetCanon[i] : undefined;
    if (a) return [a[0], a[1], a[2]];
    const d = DEFAULT_BIND[i];
    return [d[0] * s, d[1] * s, d[2] * s];
  });
  // drivers: canonical → itself; others → parent's driver (parents first), else nearest pivot
  for (let i = 0; i < rig.length; i++) {
    const b = rig[i];
    if (b.canon >= 0) continue;
    const p = b.parent;
    b.driver = p >= 0 && p < i && rig[p].driver >= 0 ? rig[p].driver : nearestCanon(canon, b.bind);
  }
  const byName = new Map<string, number>();
  const byHash = new Map<number, number>();
  rig.forEach((b, i) => {
    if (b.name) {
      if (!byName.has(b.name)) byName.set(b.name, i);
      const n = normBoneName(b.name);
      if (!byName.has(n)) byName.set(n, i);
    }
    if (!byHash.has(b.hash)) byHash.set(b.hash, i);
  });
  const h = canon[B.Head];
  const eye: Vec3 = [
    h[0],
    h[1] + 0.085 * s,
    eyeHeight && eyeHeight > h[2] - 0.2 ? eyeHeight : h[2] + 0.087 * s,
  ];
  return { bones: rig, canon, present, eye, fromAsset: sane, byName, byHash };
}

/**
 * Canonical driver for a GLB joint (by node name; the name may also carry the CRC32 hash).
 * Returns −1 when the joint is unknown (caller falls back to `nearestCanon`).
 */
export function jointDriver(sk: RigSkeleton, jointName: string): number {
  const exact = sk.byName.get(jointName) ?? sk.byName.get(normBoneName(jointName));
  if (exact !== undefined) return sk.bones[exact].driver;
  const c = CANON_BY_NORM.get(normBoneName(jointName));
  if (c !== undefined) return c;
  const h = hashFromName(jointName);
  if (h !== undefined) {
    const i = sk.byHash.get(h);
    if (i !== undefined) return sk.bones[i].driver;
    const ch = CANON_BY_HASH.get(h);
    if (ch !== undefined) return ch;
  }
  const byCrc = sk.byHash.get(crc32(jointName));
  if (byCrc !== undefined) return sk.bones[byCrc].driver;
  return -1;
}

/** Leg / arm segment lengths from the canonical bind pivots. */
export function limbLengths(sk: RigSkeleton, side: 'Left' | 'Right') {
  const c = sk.canon;
  const L = side === 'Left';
  return {
    thigh: vdist(c[L ? B.LeftUpLeg : B.RightUpLeg], c[L ? B.LeftLeg : B.RightLeg]),
    shin: vdist(c[L ? B.LeftLeg : B.RightLeg], c[L ? B.LeftFoot : B.RightFoot]),
    upperArm: vdist(c[L ? B.LeftArm : B.RightArm], c[L ? B.LeftForeArm : B.RightForeArm]),
    foreArm: vdist(c[L ? B.LeftForeArm : B.RightForeArm], c[L ? B.LeftHand : B.RightHand]),
  };
}
