/**
 * Unit 83: carried shields — the frame on the left hand (hand × grip × mount, FP and 3P), the fold state
 * from the replay's switches and the CPU skinning of the held model to a pose.
 */
import { mockBones, type Quat, type RoundData } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { clipSkeleton, qmulInto, qrotInto } from './anim';
import type { FpPose, FpRig } from './fpanim';
import { defaultRigInput, solveRig } from './rig';
import {
  CCE_HELD,
  CCE_PAWN,
  LEFT_HAND,
  MONTAGNE_HELD,
  PAWN_SHIELD_SECONDARY,
  pawnShieldFrame,
  pawnShieldSpans,
  pawnShieldStateAt,
  SHIELD_GRIP,
  SHIELD_MOUNT,
  SHIELD_MOUNTS,
  SHIELD_PLATE,
  SHIELD_PLATE_NORMAL,
  SHIELD_PLATE_UP,
  shieldAnchor,
  shieldFlags,
  shieldFrame3p,
  shieldFrameFp,
  shieldFrameFrom,
  shieldFramePawn3p,
  shieldGlass,
  shieldMount,
  shieldPoseAt,
  shieldSlot,
  skinGeometry,
} from './shields';
import { B, resolveSkeleton } from './skeleton';

const rot = (q: readonly number[], v: [number, number, number]) =>
  new THREE.Vector3(...v).applyQuaternion(new THREE.Quaternion(q[0], q[1], q[2], q[3]));
const qAbsDot = (a: readonly number[], b: readonly number[]) =>
  Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);

describe('shield mount and grip', () => {
  it('the mount turns the plate bone frame: x → z, y → −x, z → −y', () => {
    const x = rot(SHIELD_MOUNT, [1, 0, 0]);
    const y = rot(SHIELD_MOUNT, [0, 1, 0]);
    const z = rot(SHIELD_MOUNT, [0, 0, 1]);
    expect(x.toArray().map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0, 0, 1]);
    expect(y.toArray().map((v) => Math.round(v * 1e6) / 1e6)).toEqual([-1, 0, 0]);
    expect(z.toArray().map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0, -1, 0]);
  });

  it('the plate point is Blitz b_80643B9A in the root frame (a few cm from the root)', () => {
    expect(Math.hypot(...SHIELD_PLATE)).toBeGreaterThan(0.05);
    expect(Math.hypot(...SHIELD_PLATE)).toBeLessThan(0.15);
  });

  it('the grip rotation is a unit quaternion (the SOCKET_ATT_LHand bind rotation)', () => {
    expect(Math.hypot(...SHIELD_GRIP.q)).toBeCloseTo(1, 4);
  });

  it('is hand × grip × mount', () => {
    const hq: Quat = [0.2, -0.3, 0.1, 0.927];
    const n = Math.hypot(...hq);
    const hand: Quat = [hq[0] / n, hq[1] / n, hq[2] / n, hq[3] / n];
    const f = shieldFrameFrom(hand, [1, 2, 3]);
    const m = new THREE.Matrix4()
      .compose(new THREE.Vector3(1, 2, 3), new THREE.Quaternion(...hand), new THREE.Vector3(1, 1, 1))
      .multiply(
        new THREE.Matrix4().compose(
          new THREE.Vector3(...SHIELD_GRIP.p),
          new THREE.Quaternion(...SHIELD_GRIP.q),
          new THREE.Vector3(1, 1, 1),
        ),
      )
      .multiply(new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion(...SHIELD_MOUNT)));
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    m.decompose(p, q, new THREE.Vector3());
    for (let i = 0; i < 3; i++) expect(f.p[i]).toBeCloseTo(p.toArray()[i], 6);
    expect(qAbsDot(f.q, q.toArray())).toBeCloseTo(1, 6);
  });
});

describe('per-shield mounts (Montagne)', () => {
  const inv = (q: readonly number[]) => new THREE.Quaternion(q[0], q[1], q[2], q[3]).invert();
  const deg = (a: THREE.Vector3, b: [number, number, number]) =>
    (a.angleTo(new THREE.Vector3(...b)) * 180) / Math.PI;
  /** Root axes of the frame `socket × mount` (the frame shieldFrameFrom returns). */
  const onMount = (old: Quat, mount: Quat) => {
    // the socket = the measured frame on Blitz's mount × SHIELD_MOUNT⁻¹
    const socket = new THREE.Quaternion(...old).multiply(inv(SHIELD_MOUNT));
    return socket.multiply(new THREE.Quaternion(...mount)).toArray() as Quat;
  };

  it('Blitz (and any unlisted shield) keeps SHIELD_MOUNT; Montagne has his own', () => {
    expect(shieldMount('303618727718')).toBe(SHIELD_MOUNT);
    expect(shieldMount(undefined)).toBe(SHIELD_MOUNT);
    expect(shieldMount(MONTAGNE_HELD)).toEqual(SHIELD_MOUNTS[MONTAGNE_HELD]);
    expect(Math.hypot(...SHIELD_MOUNTS[MONTAGNE_HELD])).toBeCloseTo(1, 4);
  });

  it('the plate axes are unit and perpendicular, the long axis 30° off root y', () => {
    const up = new THREE.Vector3(...SHIELD_PLATE_UP);
    const n = new THREE.Vector3(...SHIELD_PLATE_NORMAL);
    expect(up.length()).toBeCloseTo(1, 3);
    expect(n.length()).toBeCloseTo(1, 3);
    expect(Math.abs(up.dot(n))).toBeLessThan(1e-3);
    expect(deg(up, [0, 1, 0])).toBeCloseTo(30.5, 0);
  });

  /**
   * Frames measured in the app on Blitz's mount (e2e 83, Montagne R01 t 48, unit 83's shots): hand × grip ×
   * SHIELD_MOUNT, in the view frame (FP: x right, y forward, z up) and in the body frame (3P ready).
   */
  const MONTAGNE_FP: Quat = [0.348, -0.653, 0.478, 0.473];
  const MONTAGNE_3P: Quat = [0.472, -0.513, 0.518, 0.495];

  it("lay Montagne's plate flat on Blitz's mount; stands it up, facing forward, on his own (FP and 3P)", () => {
    for (const old of [MONTAGNE_FP, MONTAGNE_3P]) {
      // before: the plate normal points up (a tray at the waist)
      expect(deg(rot(old, SHIELD_PLATE_NORMAL), [0, 0, 1])).toBeLessThan(25);
      const q = onMount(old, SHIELD_MOUNTS[MONTAGNE_HELD]);
      expect(deg(rot(q, SHIELD_PLATE_UP), [0, 0, 1])).toBeLessThan(8); // upright (roll ±7°)
      expect(deg(rot(q, SHIELD_PLATE_NORMAL), [0, -1, 0])).toBeLessThan(9); // handle side to the body
    }
  });

  it('frames take the mount', () => {
    const hand: Quat = [0, 0, 0, 1];
    const a = shieldFrameFrom(hand, [0, 0, 0]);
    const b = shieldFrameFrom(hand, [0, 0, 0], SHIELD_MOUNTS[MONTAGNE_HELD]);
    expect(qAbsDot(a.q, b.q)).toBeLessThan(0.99);
    expect(a.p).toEqual(b.p);
  });
});

describe('shieldFrameFp', () => {
  it('reads the FP pose left hand', () => {
    const rig = { index: new Map([[LEFT_HAND, 1]]) } as unknown as FpRig;
    const pose = {
      world: {
        q: Float64Array.from([0, 0, 0, 1, 0, 0, 0, 1]),
        p: Float64Array.from([0, 0, 0, -0.1, 0.3, -0.2]),
      },
    } as unknown as FpPose;
    const f = shieldFrameFp(rig, pose);
    expect(f?.p[0]).toBeCloseTo(-0.1 + SHIELD_GRIP.p[0], 6);
    expect(f?.p[1]).toBeCloseTo(0.3 + SHIELD_GRIP.p[1], 6);
    expect(f?.p[2]).toBeCloseTo(-0.2 + SHIELD_GRIP.p[2], 6);
    expect(shieldFrameFp({ index: new Map() } as unknown as FpRig, pose)).toBeNull();
  });
});

describe('shieldFrame3p', () => {
  const sk = resolveSkeleton(mockBones(), 1.728);
  const cs = clipSkeleton(sk);
  const h = cs?.canonBone[B.LeftHand] ?? -1;

  it('is the posed left hand (its delta on the clip-skeleton bind) × grip × mount', () => {
    const pose = solveRig(sk, { ...defaultRigInput(), aimPitch: 0.3, aimYaw: 0.2 });
    const f = shieldFrame3p(sk, pose);
    if (!cs || h < 0 || !f) throw new Error('no frame');
    const d = pose.deltas[B.LeftHand];
    const hq = new Float64Array(4);
    qmulInto(hq, 0, d.q, 0, cs.bindQ, 4 * h);
    const hp = new Float64Array(3);
    qrotInto(
      hp,
      0,
      d.q,
      0,
      cs.bindP[3 * h] - d.b[0],
      cs.bindP[3 * h + 1] - d.b[1],
      cs.bindP[3 * h + 2] - d.b[2],
    );
    const want = shieldFrameFrom(hq, [hp[0] + d.p[0], hp[1] + d.p[1], hp[2] + d.p[2]]);
    expect(f).toEqual(want);
    // rigid on the hand: the shield origin is the grip offset from the hand
    const len = Math.hypot(f.p[0] - hp[0] - d.p[0], f.p[1] - hp[1] - d.p[1], f.p[2] - hp[2] - d.p[2]);
    expect(len).toBeCloseTo(Math.hypot(...SHIELD_GRIP.p), 6);
  });

  it('follows the hand when the arm moves', () => {
    const a = shieldFrame3p(sk, solveRig(sk, defaultRigInput()));
    const b = shieldFrame3p(sk, solveRig(sk, { ...defaultRigInput(), aimPitch: 0.8 }));
    if (!a || !b) throw new Error('no frame');
    expect(Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1], a.p[2] - b.p[2])).toBeGreaterThan(0.01);
  });
});

function round(
  switches: { t: number; slot: number }[],
  loadout: { slot: number; itemUid: string }[],
): RoundData {
  return {
    players: [{ index: 0 }],
    events: switches.map((s) => ({ kind: 'weaponSwitch', t: s.t, player: 0, slot: s.slot })),
    loadouts: [{ playerIndex: 0, items: loadout }],
  } as unknown as RoundData;
}

describe('shieldSlot / shieldPoseAt', () => {
  const r = round(
    [
      { t: 10, slot: 4 },
      { t: 20, slot: 3 },
      { t: 30, slot: 4 },
    ],
    [
      { slot: 3, itemUid: '111' },
      { slot: 4, itemUid: '222' },
    ],
  );

  it('finds the loadout slot of the shield ids', () => {
    expect(shieldSlot(r, 0, ['222'])).toBe(4);
    expect(shieldSlot(r, 0, ['999'])).toBeUndefined();
    expect(shieldSlot(r, 1, ['222'])).toBeUndefined();
  });

  it('carried before the switch, unfolds from it, extended, folds after the switch away', () => {
    const at = (t: number) => shieldPoseAt(r, 0, t, 4, 1, 1);
    expect(at(5)).toEqual({ state: 'carried', t: 0 });
    expect(at(10.4).state).toBe('unfolding');
    expect(at(10.4).t).toBeCloseTo(0.4, 6);
    expect(at(15)).toEqual({ state: 'extended', t: 0 });
    expect(at(20.25).state).toBe('folding');
    expect(at(20.25).t).toBeCloseTo(0.25, 6);
    expect(at(25)).toEqual({ state: 'carried', t: 0 });
    expect(at(30.5).state).toBe('unfolding');
  });

  it('is always carried without fold clips or a shield slot', () => {
    expect(shieldPoseAt(r, 0, 15, 4, 0, 0)).toEqual({ state: 'carried', t: 0 });
    expect(shieldPoseAt(r, 0, 15, undefined, 1, 1)).toEqual({ state: 'carried', t: 0 });
  });
});

describe('skinGeometry', () => {
  it('skins positions and normals to the bones pose (bind: unchanged)', () => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0], 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0], 3));
    geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute([0, 0, 0, 0, 1, 0, 0, 0], 4));
    geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0], 4));
    const root = new THREE.Bone();
    const moved = new THREE.Bone();
    root.add(moved);
    const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshBasicMaterial());
    const group = new THREE.Group();
    group.add(root, mesh);
    group.updateMatrixWorld(true);
    mesh.bind(new THREE.Skeleton([root, moved]));
    const bind = skinGeometry(mesh);
    expect(Array.from(bind.getAttribute('position').array)).toEqual([1, 0, 0, 0, 1, 0]);
    expect(bind.getAttribute('skinIndex')).toBeUndefined();
    // the second bone turns 90° about z: (0, 1, 0) → (−1, 0, 0); the first vertex stays
    moved.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    group.updateMatrixWorld(true);
    const posed = skinGeometry(mesh);
    const p = posed.getAttribute('position');
    expect(p.getX(0)).toBeCloseTo(1, 6);
    expect(p.getX(1)).toBeCloseTo(-1, 6);
    expect(p.getY(1)).toBeCloseTo(0, 6);
    const n = posed.getAttribute('normal');
    expect(n.getX(1)).toBeCloseTo(-1, 6);
    // the source geometry is untouched
    expect(geo.getAttribute('position').getY(1)).toBe(1);
  });
});

describe('shield window glass', () => {
  it('a texture-less material becomes see-through glass (once per material), textured ones stay', () => {
    const window = new THREE.MeshStandardMaterial({ color: 0x4d4f4d });
    const g = shieldGlass(window) as THREE.MeshStandardMaterial;
    expect(g).not.toBe(window);
    expect(g.transparent).toBe(true);
    expect(g.opacity).toBeLessThan(0.5);
    expect(g.depthWrite).toBe(false);
    expect(g.userData.shieldGlass).toBe(true);
    expect(g.clone().userData.shieldGlass).toBe(true);
    expect(shieldGlass(window)).toBe(g);
    expect(window.transparent).toBe(false);
    const plate = new THREE.MeshStandardMaterial({ map: new THREE.Texture() });
    expect(shieldGlass(plate)).toBe(plate);
    const basic = new THREE.MeshBasicMaterial();
    expect(shieldGlass(basic)).toBe(basic);
  });
});

/** A holder frame applied to a model point: q (x − anchor) + p. */
function placePoint(
  f: { q: readonly number[]; p: readonly number[] },
  x: readonly number[],
  a: readonly number[],
) {
  const v = rot(f.q, [x[0] - a[0], x[1] - a[1], x[2] - a[2]]);
  return [v.x + f.p[0], v.y + f.p[1], v.z + f.p[2]];
}

describe("unit 83b: Clash's CCE", () => {
  // Clash's FP hold 0x628B9F7F86 at 0 s (pawn frame, forge FK): LeftHand, RightHand, and the CCE's grip
  // bones b_C84EB665 / b_F129073E at its bind (root frame)
  const LH_Q: Quat = [0.9712, 0.0975, 0.2006, -0.0839];
  const LH_P: [number, number, number] = [-0.1501, 0.32, 1.0535];
  const RH_P = [-0.0416, 0.3521, 1.2491];
  const GRIP_L = [-0.1423, -0.0471, 1.0896];
  const GRIP_R = [-0.0456, -0.0159, 1.2851];

  it('has its own mount and anchor; the other shields keep the plate point', () => {
    expect(shieldMount(CCE_HELD)).toEqual(SHIELD_MOUNTS[CCE_HELD]);
    expect(Math.hypot(...shieldMount(CCE_HELD))).toBeCloseTo(1, 3);
    expect(shieldAnchor(MONTAGNE_HELD)).toEqual(SHIELD_PLATE);
    expect(shieldAnchor(undefined)).toEqual(SHIELD_PLATE);
    expect(shieldAnchor(CCE_HELD)).not.toEqual(SHIELD_PLATE);
  });

  it('in her FP hold, hand × grip × mount stands it unturned with both grips on her hands', () => {
    const f = shieldFrameFrom(LH_Q, LH_P, shieldMount(CCE_HELD));
    // the shield's axes are the pawn's: upright, facing forward
    expect(qAbsDot(f.q, [0, 0, 0, 1])).toBeGreaterThan(0.9999);
    const a = shieldAnchor(CCE_HELD);
    const gl = placePoint(f, GRIP_L, a);
    const gr = placePoint(f, GRIP_R, a);
    expect(Math.hypot(gl[0] - LH_P[0], gl[1] - LH_P[1], gl[2] - LH_P[2])).toBeLessThan(0.01);
    expect(Math.hypot(gr[0] - RH_P[0], gr[1] - RH_P[1], gr[2] - RH_P[2])).toBeLessThan(0.01);
    // the root sits at CCE_PAWN
    const root = placePoint(f, [0, 0, 0], a);
    root.forEach((v, k) => {
      expect(v).toBeCloseTo(CCE_PAWN[k], 3);
    });
  });

  it('pawn frame: the root at CCE_PAWN turned about the vertical, raised by dz', () => {
    const a = shieldAnchor(CCE_HELD);
    const f0 = pawnShieldFrame(0, 0);
    placePoint(f0, [0, 0, 0], a).forEach((v, k) => {
      expect(v).toBeCloseTo(CCE_PAWN[k], 6);
    });
    const f = pawnShieldFrame(Math.PI / 2, -0.2);
    // +y (forward) turns to −x at +90° about +z
    const root = placePoint(f, [0, 0, 0], a);
    expect(root[0]).toBeCloseTo(-CCE_PAWN[1], 6);
    expect(root[1]).toBeCloseTo(CCE_PAWN[0], 6);
    expect(root[2]).toBeCloseTo(CCE_PAWN[2] - 0.2, 6);
    const fwd = rot(f.q, [0, 1, 0]);
    expect(fwd.x).toBeCloseTo(-1, 6);
  });

  it('3P: in front of the body, turned with the chest', () => {
    const sk = resolveSkeleton(mockBones(), 1.728);
    const a = shieldAnchor(CCE_HELD);
    const f = shieldFramePawn3p(sk, solveRig(sk, defaultRigInput()));
    if (!f) throw new Error('no frame');
    const root = placePoint(f, [0, 0, 0], a);
    expect(root[1]).toBeGreaterThan(0.25);
    expect(Math.abs(root[0])).toBeLessThan(0.15);
    const g = shieldFramePawn3p(sk, solveRig(sk, { ...defaultRigInput(), aimYaw: 0.6 }));
    if (!g) throw new Error('no frame');
    expect(qAbsDot(f.q, g.q)).toBeLessThan(0.9999);
  });

  const devRound = (devices: { assetUid: string; owner: number; spawn: number; despawn?: number }[]) =>
    ({
      players: [{ index: 0 }, { index: 1 }],
      events: [],
      devices: devices.map((d) => ({
        assetUid: d.assetUid,
        ownerPlayerIndex: d.owner,
        spawn: d.spawn,
        despawn: d.despawn,
        t: new Float32Array([d.spawn]),
        pos: new Float32Array(3),
      })),
    }) as unknown as RoundData;

  it('state: deployed in the world while its device lives, the secondary around its use, else in the hands', () => {
    const r = devRound([
      { assetUid: '415620825710', owner: 0, spawn: 30.7, despawn: 31.4 },
      { assetUid: '415620825710', owner: 0, spawn: 48.9, despawn: 98 },
      { assetUid: '415620825710', owner: 1, spawn: 5 },
      { assetUid: '417911060940', owner: 0, spawn: 8.5 },
    ]);
    const items = ['415620825710'];
    const use = { shots: new Float64Array([20.4, 22.4]), reloads: [{ start: 22.9, end: 24.3 }] };
    const at = (t: number) => pawnShieldStateAt(r, 0, t, items, use);
    expect(at(5)).toBe('equipped');
    expect(at(10)).toBe('equipped');
    expect(at(20.4 - PAWN_SHIELD_SECONDARY.before)).toBe('secondary');
    expect(at(21)).toBe('secondary');
    expect(at(24.3 + PAWN_SHIELD_SECONDARY.after)).toBe('secondary');
    expect(at(24.3 + PAWN_SHIELD_SECONDARY.after + 0.1)).toBe('equipped');
    expect(at(31)).toBe('world');
    expect(at(31.5)).toBe('equipped');
    expect(at(60)).toBe('world');
    expect(at(98)).toBe('equipped');
    // another player's CCE device, another device of hers: not hers / not the shield
    expect(pawnShieldStateAt(r, 1, 6, items)).toBe('world');
    expect(pawnShieldStateAt(r, 1, 4, items)).toBe('equipped');
    expect(pawnShieldStateAt(r, 0, 9, ['1'])).toBe('equipped');
  });

  it('a forced state wins (test hook)', () => {
    const r = devRound([]);
    shieldFlags.pawn = 'world';
    try {
      expect(pawnShieldStateAt(r, 0, 1, ['x'])).toBe('world');
    } finally {
      shieldFlags.pawn = undefined;
    }
    expect(pawnShieldStateAt(r, 0, 1, ['x'])).toBe('equipped');
  });

  it('spans: consecutive samples of one state', () => {
    const s = pawnShieldSpans((t) => (t < 2 ? 'equipped' : t < 3 ? 'secondary' : 'world'), 0, 4, 0.5);
    expect(s.equipped).toEqual([[0, 2]]);
    expect(s.secondary).toEqual([[2, 3]]);
    expect(s.world).toEqual([[3, 4]]);
  });
});
