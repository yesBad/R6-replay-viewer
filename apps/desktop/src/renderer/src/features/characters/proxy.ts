/**
 * Procedural proxy geometry (used when no game GLB is available, e.g. mock mode):
 *   - mannequin: one merged SKINNED geometry of capsules/spheres rigidly bound to the canonical bones
 *     (skinIndex = canonical index) in the bind pose, vertex-coloured (suit, vest, gloves, boots, helmet)
 *   - weapons: rifle / pistol built from boxes + cylinders in the weapon frame (origin = grip, +Y barrel)
 *   - T0 capsule
 * All geometry is in the game model frame (metres, Z up, +Y forward).
 */
import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DEFAULT_SIGHT_HEIGHT, type WeaponKind } from './rig';
import { B, type RigSkeleton } from './skeleton';

const COL = {
  suit: 0x7a818b,
  pants: 0x676d76,
  vest: 0x50565f,
  gloves: 0x3a3e44,
  boots: 0x40444a,
  helmet: 0x4c525a,
  face: 0xb09078,
  metal: 0x5a5e66,
  polymer: 0x3c3f45,
  accent: 0x6a6f78,
  reticle: 0xff3a2e,
} as const;

/** Normalise a geometry to position/normal/uv + skin + colour attributes (for merging). */
function finishPart(geo: THREE.BufferGeometry, bone: number, color: number): THREE.BufferGeometry {
  const n = geo.getAttribute('position').count;
  const si = new Uint16Array(n * 4);
  const sw = new Float32Array(n * 4);
  const col = new Float32Array(n * 3);
  const c = new THREE.Color(color);
  for (let i = 0; i < n; i++) {
    si[i * 4] = bone;
    sw[i * 4] = 1;
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  if (!geo.getAttribute('uv'))
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(n * 2), 2));
  return geo;
}

/** Capsule spanning a → b (extended by `ext` at both ends), cross-section scaled by (sx, sz). */
function segment(
  a: Readonly<Vec3>,
  b: Readonly<Vec3>,
  r: number,
  opts: { ext?: number; sx?: number; sz?: number; side?: Readonly<Vec3> } = {},
): THREE.BufferGeometry {
  const va = new THREE.Vector3(...a);
  const vb = new THREE.Vector3(...b);
  const dir = vb.clone().sub(va);
  const len = Math.max(1e-3, dir.length());
  dir.divideScalar(len);
  const ext = opts.ext ?? 0;
  const h = Math.max(0.005, len + 2 * ext - 2 * r);
  const g = new THREE.CapsuleGeometry(r, h, 4, 12);
  g.scale(opts.sx ?? 1, 1, opts.sz ?? 1);
  const side = new THREE.Vector3(...(opts.side ?? [1, 0, 0]));
  const x = side.sub(dir.clone().multiplyScalar(side.dot(dir)));
  if (x.lengthSq() < 1e-6) x.set(0, 1, 0).sub(dir.clone().multiplyScalar(dir.y));
  x.normalize();
  const z = new THREE.Vector3().crossVectors(x, dir);
  const m = new THREE.Matrix4().makeBasis(x, dir, z);
  m.setPosition(va.clone().add(vb).multiplyScalar(0.5));
  g.applyMatrix4(m);
  return g;
}

function ellipsoid(c: Readonly<Vec3>, r: number, s: Readonly<Vec3> = [1, 1, 1]): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(r, 16, 12);
  g.scale(s[0], s[1], s[2]);
  g.translate(c[0], c[1], c[2]);
  return g;
}

const off = (p: Readonly<Vec3>, d: Readonly<Vec3>): Vec3 => [p[0] + d[0], p[1] + d[1], p[2] + d[2]];
const ext = (a: Readonly<Vec3>, b: Readonly<Vec3>, k: number): Vec3 => [
  b[0] + (b[0] - a[0]) * k,
  b[1] + (b[1] - a[1]) * k,
  b[2] + (b[2] - a[2]) * k,
];

/**
 * Skinned mannequin in the bind pose. `only` restricts to some canonical bones (first-person arms).
 * Bone indices = CANON indices (bind matrices are identity → bone matrix = delta).
 */
export function buildMannequin(sk: RigSkeleton, only?: readonly number[]): THREE.BufferGeometry {
  const C = sk.canon;
  const s = C[B.Hips][2] / 1.01;
  const parts: THREE.BufferGeometry[] = [];
  const want = (bone: number) => !only || only.includes(bone);
  const add = (bone: number, color: number, g: THREE.BufferGeometry) => {
    if (want(bone)) parts.push(finishPart(g, bone, color));
    else g.dispose();
  };
  // torso
  add(
    B.Hips,
    COL.pants,
    segment(off(C[B.Hips], [0, 0, -0.05 * s]), C[B.Spine], 0.15 * s, { sx: 1.22, sz: 0.85 }),
  );
  add(B.Spine1, COL.suit, segment(C[B.Spine], C[B.Spine2], 0.135 * s, { ext: 0.03, sx: 1.15, sz: 0.85 }));
  add(
    B.Spine2,
    COL.vest,
    segment(C[B.Spine2], off(C[B.Neck], [0, 0, -0.04 * s]), 0.158 * s, { ext: 0.02, sx: 1.25, sz: 1.0 }),
  );
  add(B.Spine2, COL.accent, ellipsoid(off(C[B.Spine2], [0, 0.13 * s, 0.1 * s]), 0.07 * s, [1.6, 0.6, 1.1]));
  add(B.Neck, COL.face, segment(C[B.Neck], C[B.Head], 0.055 * s, { ext: 0.02 }));
  // head + helmet
  add(B.Head, COL.face, ellipsoid(off(C[B.Head], [0, 0.025 * s, 0.085 * s]), 0.102 * s, [0.9, 1.05, 1.08]));
  add(B.Head, COL.helmet, ellipsoid(off(C[B.Head], [0, -0.005 * s, 0.13 * s]), 0.118 * s, [1.0, 1.12, 0.78]));
  for (const side of ['Left', 'Right'] as const) {
    const L = side === 'Left';
    const sh = C[L ? B.LeftShoulder : B.RightShoulder];
    const arm = C[L ? B.LeftArm : B.RightArm];
    const fore = C[L ? B.LeftForeArm : B.RightForeArm];
    const hand = C[L ? B.LeftHand : B.RightHand];
    add(L ? B.LeftShoulder : B.RightShoulder, COL.vest, segment(sh, arm, 0.07 * s, { ext: 0.02 }));
    add(L ? B.LeftArm : B.RightArm, COL.suit, segment(arm, fore, 0.058 * s, { ext: 0.02 }));
    add(L ? B.LeftForeArm : B.RightForeArm, COL.suit, segment(fore, hand, 0.047 * s, { ext: 0.01 }));
    add(
      L ? B.LeftHand : B.RightHand,
      COL.gloves,
      segment(hand, ext(fore, hand, 0.38), 0.043 * s, { sx: 1.15, sz: 0.75 }),
    );
    const up = C[L ? B.LeftUpLeg : B.RightUpLeg];
    const leg = C[L ? B.LeftLeg : B.RightLeg];
    const foot = C[L ? B.LeftFoot : B.RightFoot];
    const toe = C[L ? B.LeftToeBase : B.RightToeBase];
    add(L ? B.LeftUpLeg : B.RightUpLeg, COL.pants, segment(up, leg, 0.085 * s, { ext: 0.02 }));
    add(
      L ? B.LeftLeg : B.RightLeg,
      COL.accent,
      ellipsoid(off(leg, [0, 0.055 * s, 0]), 0.055 * s, [1, 0.6, 1.1]),
    );
    add(L ? B.LeftLeg : B.RightLeg, COL.pants, segment(leg, foot, 0.066 * s, { ext: 0.01 }));
    add(
      L ? B.LeftFoot : B.RightFoot,
      COL.boots,
      segment(off(foot, [0, -0.06 * s, -0.045 * s]), off(toe, [0, 0.05 * s, 0]), 0.055 * s, {
        sx: 1.0,
        sz: 0.85,
      }),
    );
  }
  if (!parts.length) return new THREE.BufferGeometry();
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeBoundingSphere();
  return merged;
}

// ── weapons ──

function box(w: number, l: number, h: number, at: Vec3, rotX = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, l, h);
  if (rotX) g.rotateX(rotX);
  g.translate(at[0], at[1], at[2]);
  return g;
}

function tube(r: number, l: number, at: Vec3): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r, r, l, 12);
  g.translate(at[0], at[1], at[2]);
  return g;
}

export interface WeaponModelInfo {
  /** Muzzle point (weapon frame). */
  muzzle: Vec3;
  /** Sight line height above the grip origin. */
  sightHeight: number;
  /** Unit 55: real sight aim point (weapon frame), magnification and rear-lens Y, when known. */
  aim?: Vec3;
  magnification?: number;
  eyepiece?: number;
  /** A suppressor on the barrel: no muzzle flash (the game's muzzle set for it has no flash mesh). */
  suppressed?: boolean;
}

/** Proxy rifle holo-sight line height above the grip (centre of the open sight window). */
export const RIFLE_SIGHT_HEIGHT = DEFAULT_SIGHT_HEIGHT;

export const PROXY_WEAPON: Record<Exclude<WeaponKind, 'none'>, WeaponModelInfo> = {
  rifle: { muzzle: [0, 0.61, 0.055], sightHeight: RIFLE_SIGHT_HEIGHT },
  pistol: { muzzle: [0, 0.165, 0.045], sightHeight: 0.065 },
};

function coloured(geo: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const n = geo.getAttribute('position').count;
  const c = new THREE.Color(color);
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.deleteAttribute('uv');
  return geo;
}

export function buildWeaponGeometry(kind: Exclude<WeaponKind, 'none'>): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] =
    kind === 'pistol'
      ? [
          coloured(box(0.03, 0.19, 0.035, [0, 0.065, 0.045]), COL.metal),
          coloured(box(0.028, 0.15, 0.025, [0, 0.05, 0.02]), COL.polymer),
          coloured(box(0.03, 0.045, 0.11, [0, 0.0, -0.03], 0.25), COL.polymer),
          coloured(box(0.012, 0.012, 0.012, [0, 0.15, 0.068]), COL.accent),
        ]
      : [
          coloured(box(0.045, 0.3, 0.085, [0, 0.07, 0.045]), COL.metal),
          coloured(box(0.05, 0.2, 0.06, [0, 0.3, 0.05]), COL.polymer),
          coloured(tube(0.011, 0.18, [0, 0.48, 0.055]), COL.metal),
          coloured(tube(0.016, 0.05, [0, 0.585, 0.055]), COL.polymer),
          coloured(box(0.028, 0.065, 0.15, [0, 0.11, -0.05], -0.25), COL.polymer),
          coloured(box(0.03, 0.04, 0.09, [0, -0.005, -0.035], 0.3), COL.polymer),
          coloured(box(0.04, 0.2, 0.07, [0, -0.18, 0.03]), COL.polymer),
          ...opticParts(PROXY_RAIL_TOP, RIFLE_SIGHT_HEIGHT, 0.06),
        ];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeBoundingSphere();
  return merged;
}

/** Receiver top of the proxy rifle (the holo riser stands on it). */
const PROXY_RAIL_TOP = 0.087;

/**
 * Holo sight on a riser (weapon frame): base on the rail at `railTop`, an open window centred on the sight
 * line at `sightHeight` with a red dot, at `y` along the barrel, so ADS looks through it.
 */
function opticParts(railTop: number, sightHeight: number, y: number): THREE.BufferGeometry[] {
  const S = sightHeight;
  const riser = Math.max(0.004, S - 0.028 - railTop);
  return [
    coloured(box(0.03, 0.06, riser, [0, y, S - 0.028 - riser / 2]), COL.accent),
    coloured(box(0.046, 0.05, 0.008, [0, y + 0.005, S - 0.024]), COL.polymer),
    coloured(box(0.006, 0.012, 0.046, [-0.02, y + 0.015, S - 0.005]), COL.polymer),
    coloured(box(0.006, 0.012, 0.046, [0.02, y + 0.015, S - 0.005]), COL.polymer),
    coloured(box(0.046, 0.012, 0.006, [0, y + 0.015, S + 0.021]), COL.polymer),
    coloured(box(0.0025, 0.002, 0.0025, [0, y + 0.02, S]), COL.reticle),
  ];
}

/** The rail optic drawn on real weapon models (unit 13 exports them without attachments). */
export function buildOpticGeometry(railTop: number, sightHeight: number, y: number): THREE.BufferGeometry {
  const parts = opticParts(railTop, sightHeight, y);
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeBoundingSphere();
  return merged;
}

// ── T0 capsule ──

export function buildCapsule(): { body: THREE.BufferGeometry; nose: THREE.BufferGeometry } {
  const body = new THREE.CapsuleGeometry(0.28, 1.24, 4, 12);
  body.rotateX(Math.PI / 2); // capsule axis Y → model Z
  body.translate(0, 0, 0.9);
  const nose = new THREE.ConeGeometry(0.08, 0.25, 8);
  nose.translate(0, 0.32, 1.55); // cone axis Y = forward
  return { body, nose };
}
