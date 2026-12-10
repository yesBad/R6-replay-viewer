/**
 * Unit 127: the rope state read from the body quaternion (weight, Aussie share, root yaw, stand-in and eye
 * offsets), the rappel clip selection by velocity and the hanging pose rotated from the pawn frame into the
 * root frame.
 */
import {
  ANIM_CLIP_MAGIC,
  type AnimLibrary,
  mockBones,
  type PlayerTrack,
  type Quat,
  quatFromYawPitch,
  quatRotate,
  type RappelSpan,
  type Vec3,
  yawPitchFromQuat,
} from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { AnimLibraryStore } from './anim';
import { deltaApply, deltaIdentity, qmul, qrot, qx, qz } from './math3';
import { AIM_MAX, aimOnRope, PAWN_BONE, pawnTurn, rappelClipTime, rappelPose, rappelRoles } from './rappel';
import {
  aussieShare,
  bodyYawOf,
  hookAt,
  rappelAt,
  rappelEye,
  rappelFlags,
  resetRappelFlags,
  ropeVelocity,
  standInOffset,
  tiltWeight,
  UPRIGHT_HIPS,
  uprightYaw,
} from './rappelState';
import { B, resolveSkeleton } from './skeleton';

/** Seated on a wall the player faces at `yaw`: pawn +Y up, +Z out of the wall. */
const seated = (yaw: number): Quat => qmul(qz(yaw), qx(Math.PI / 2));
/** Aussie: pawn +Y down, +Z out of the wall (the player faced away from the wall at `yaw` before going over). */
const aussie = (yaw: number): Quat => qmul(qz(yaw), qx(-Math.PI / 2));

const span = (o: Partial<RappelSpan> = {}): RappelSpan => ({
  start: 10,
  end: 20,
  stances: [{ t: 10, stance: 'seated' }],
  normal: [0, -1, 0],
  ...o,
});

function track(
  q: Quat,
  spans: RappelSpan[] | undefined,
  pos: (t: number) => Vec3 = () => [1, 2, 3],
): PlayerTrack {
  const ts = [0, 5, 10, 15, 20, 25];
  return {
    playerIndex: 0,
    t: Float32Array.from(ts),
    pos: Float32Array.from(ts.flatMap(pos)),
    bodyT: Float32Array.from([0]),
    bodyQ: Float32Array.from(q),
    presence: [],
    rappel: spans,
  };
}

afterEach(() => resetRappelFlags());

describe('rope state from the body frame', () => {
  it('reads the root yaw as the twist about Z, the same as the forward yaw upright', () => {
    for (const a of [-2.5, -0.4, 0, 1.2, 3]) {
      expect(uprightYaw(quatFromYawPitch(a))).toBeCloseTo(yawPitchFromQuat(quatFromYawPitch(a)).yaw, 6);
      expect(uprightYaw(seated(a))).toBeCloseTo(a, 6);
      expect(uprightYaw(aussie(a))).toBeCloseTo(a, 6);
      // the negated quaternion is the same rotation
      const s = seated(a);
      expect(uprightYaw([-s[0], -s[1], -s[2], -s[3]])).toBeCloseTo(a, 6);
    }
  });

  it('keeps the forward yaw with the switch off, and for an upright body', () => {
    const q = seated(0.8);
    expect(bodyYawOf(q)).toBeCloseTo(0.8, 6);
    rappelFlags.on = false;
    expect(bodyYawOf(q)).toBe(yawPitchFromQuat(q).yaw);
    rappelFlags.on = true;
    const up = quatFromYawPitch(-1.1);
    expect(bodyYawOf(up)).toBe(yawPitchFromQuat(up).yaw);
  });

  it('weighs the tilt (0 upright, 1 hanging) and the stance (0 seated, 1 Aussie)', () => {
    expect(tiltWeight(quatFromYawPitch(1))).toBe(0);
    expect(tiltWeight(seated(1))).toBe(1);
    expect(tiltWeight(qmul(qz(1), qx(0.6)))).toBeGreaterThan(0);
    expect(tiltWeight(qmul(qz(1), qx(0.6)))).toBeLessThan(1);
    expect(aussieShare(seated(0.3))).toBe(0);
    expect(aussieShare(aussie(0.3))).toBe(1);
    // halfway through a stance change (forward along the wall)
    expect(aussieShare(qmul(seated(0), qz(Math.PI / 2)))).toBeCloseTo(0.5, 6);
  });

  it('is on the rope only near a decoded span, with the body tilted and the switch on', () => {
    const q = seated(0);
    expect(rappelAt(track(q, [span()]), 12)?.w).toBe(1);
    expect(rappelAt(track(q, [span()]), 12, q)?.yaw).toBeCloseTo(0, 6);
    expect(rappelAt(track(q, [span()]), 25)).toBeNull();
    expect(rappelAt(track(q, undefined), 12)).toBeNull();
    expect(rappelAt(track(quatFromYawPitch(0), [span()]), 12)).toBeNull();
    rappelFlags.on = false;
    expect(rappelAt(track(q, [span()]), 12)).toBeNull();
  });

  it('hangs a stand-in by its Hips out of the wall, and the eye with the body', () => {
    const r = rappelAt(track(seated(0), [span()]), 12);
    expect(r).not.toBeNull();
    if (!r) return;
    // facing +Y (the wall); out of the wall is −Y; the Hips 0.51 m below the rope's root
    const o = standInOffset(r);
    expect(o[1]).toBeCloseTo(-0.85, 6);
    expect(o[2]).toBeCloseTo(-0.51 - UPRIGHT_HIPS, 6);
    const feet: Vec3 = [0, 0, 0];
    const eye: Vec3 = [0, 0, 1.64];
    rappelEye(r, feet, eye);
    expect(eye[1]).toBeLessThan(-0.8); // out of the wall, not in it
    expect(eye[2]).toBeGreaterThan(0);
    expect(eye[2]).toBeLessThan(0.3);
  });

  it('samples the hook and the velocity along the rope', () => {
    const s = span({
      hook: { entityId: '1', t: Float32Array.from([10, 12]), pos: Float32Array.from([0, 0, 9, 1, 0, 9]) },
    });
    expect(hookAt(s, 11)?.[0]).toBeCloseTo(0.5, 6);
    expect(hookAt(span(), 11)).toBeNull();
    const tr = track(seated(0), [s], (t) => [0, 0, 0.5 * t]);
    expect(ropeVelocity(tr, 12)[2]).toBeCloseTo(0.5, 5);
  });
});

describe('rappel clip selection', () => {
  const sum = (r: [string, number][]) => r.reduce((a, [, w]) => a + w, 0);
  const of = (r: [string, number][]) => Object.fromEntries(r.map(([k, w]) => [k, Math.round(w * 100) / 100]));

  it('plays the base pose at rest and the cycles by speed and direction', () => {
    expect(rappelRoles(0, 0)).toEqual([['idle', 1]]);
    expect(of(rappelRoles(2.7, 0))).toEqual({ upFast: 1 });
    expect(of(rappelRoles(1, 0))).toEqual({ upSlow: 1 });
    expect(of(rappelRoles(-2.7, 0))).toEqual({ downFast: 1 });
    expect(of(rappelRoles(-7, 0))).toEqual({ fastDescent: 1 });
    expect(of(rappelRoles(0, 2))).toEqual({ right: 1 });
    expect(of(rappelRoles(0, -2))).toEqual({ left: 1 });
    for (const [u, s] of [
      [0.3, 0],
      [1.7, 0.4],
      [-4, 1],
      [0.1, -0.2],
    ])
      expect(sum(rappelRoles(u, s))).toBeCloseTo(1, 9);
  });

  it('times the cycles by the distance along the wall (seek-exact), the base pose by replay time', () => {
    // up cycle: one loop per 2.7 m × 1 s at ratio 1
    expect(rappelClipTime('upFast', 1, { up: 1.35, side: 0 }, 1, 99)).toBeCloseTo(0.5, 6);
    expect(rappelClipTime('upFast', 1, { up: 1.35 + 2.7, side: 0 }, 1, 3)).toBeCloseTo(0.5, 6);
    // down plays forward as the height drops
    expect(rappelClipTime('downFast', 1, { up: -0.675, side: 0 }, 1, 0)).toBeCloseTo(0.25, 6);
    expect(rappelClipTime('idle', 2, { up: 5, side: 5 }, 1, 7.5)).toBeCloseTo(1.5, 6);
  });
});

// ── the hanging pose on a mock skeleton ──

const sk = resolveSkeleton(mockBones(), 1.728);

function bindLocal(i: number): Quat {
  const b = sk.bones[i];
  const pq = b.parent >= 0 ? sk.bones[b.parent].bindQ : ([0, 0, 0, 1] as Quat);
  return qmul([-pq[0], -pq[1], -pq[2], pq[3]], b.bindQ);
}

/** A packed clip holding the bind pose (the contract layout), optionally turning the pawn bone. */
function bindClip(duration: number, pawn?: Quat, bend?: Quat): Uint8Array {
  const parts: number[] = [];
  const dv = new DataView(new ArrayBuffer(4));
  const u8 = (v: number) => parts.push(v & 0xff);
  const u16 = (v: number) => {
    u8(v);
    u8(v >> 8);
  };
  const u32 = (v: number) => {
    dv.setUint32(0, v >>> 0, true);
    for (let i = 0; i < 4; i++) u8(dv.getUint8(i));
  };
  const f32 = (v: number) => {
    dv.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) u8(dv.getUint8(i));
  };
  u32(ANIM_CLIP_MAGIC);
  f32(duration);
  u16(sk.bones.length + (pawn ? 1 : 0));
  u16(120);
  const track = (bone: number, q: Readonly<Quat>) => {
    u32(bone >>> 0);
    u8(0);
    u8(0);
    u16(1);
    u16(0);
    while (parts.length % 4) u8(0);
    for (const x of q) f32(x);
  };
  for (const [i, b] of sk.bones.entries())
    track(b.hash, bend && b.name === 'LeftUpLeg' ? qmul(bindLocal(i), bend) : bindLocal(i));
  if (pawn) track(PAWN_BONE, pawn);
  return Uint8Array.from(parts);
}

function store(withRappel: boolean, pawn?: Quat, bend?: Quat): AnimLibraryStore {
  const c = bindClip(1, pawn, bend);
  const lib: AnimLibrary = {
    format: 'r6-anims',
    version: 5,
    builtAt: '',
    bin: 'clips.bin',
    clips: [
      {
        uid: '1',
        name: 'c',
        duration: 1,
        offset: 0,
        length: c.length,
        tracks: sk.bones.length + (pawn ? 1 : 0),
        phases: [0],
      },
    ],
    melee: [],
    locomotion: [{ set: 'stand', gait: 'idle', dir: 0, speed: 0, lead: 0, lift: 0, clip: 0 }],
    reference: { hips: sk.canon[B.Hips][2] },
  };
  if (withRappel) lib.rappel = { seated: { idle: 0, upFast: 0 }, aussie: { idle: 0 } };
  return AnimLibraryStore.from(lib, c);
}

describe('rappelPose', () => {
  it('turns the clip pose from the pawn frame into the root frame', () => {
    const r = rappelAt(track(seated(0.7), [span()]), 12);
    expect(r).not.toBeNull();
    if (!r) return;
    const pose = rappelPose(sk, store(true), { r, pos: [0, 0, 0], vel: [0, 0, 0], time: 0, weapon: false });
    expect(pose).not.toBeNull();
    if (!pose) return;
    // the clip's +Z (here: the standing bind pose's up) points out of the wall: −Y in the root frame
    const head = pose.headTop;
    const bindTop = sk.canon[B.HeadTop_End];
    const expected = quatRotate(qx(Math.PI / 2), bindTop);
    expect(head[0]).toBeCloseTo(expected[0], 3);
    expect(head[1]).toBeCloseTo(expected[1], 3);
    expect(head[2]).toBeCloseTo(expected[2], 3);
    expect(head[1]).toBeLessThan(-1.2);
    expect(pose.weapon).toBeNull();
  });

  it('applies the pawn bone the clips turn (the skinned skeleton starts at the Hips)', () => {
    expect(sk.byHash.has(PAWN_BONE)).toBe(false);
    const r = rappelAt(track(seated(0.7), [span()]), 12);
    if (!r) throw new Error('no rope');
    // the clip lays the body along the pawn's +Y (pawn bone -90 deg about +X): on the wall it stands upright
    const pose = rappelPose(sk, store(true, qx(-Math.PI / 2)), {
      r,
      pos: [0, 0, 0],
      vel: [0, 0, 0],
      time: 0,
      weapon: false,
    });
    if (!pose) throw new Error('no pose');
    const top = sk.canon[B.HeadTop_End];
    for (let k = 0; k < 3; k++) expect(pose.headTop[k]).toBeCloseTo(top[k], 3);
  });

  it('blends the pawn bone over the samples', () => {
    const data = (q?: Quat) => {
      const c = store(true, q).clip(0);
      if (!c) throw new Error('no clip');
      return c;
    };
    const q = pawnTurn([
      { data: data(qx(-1)), t: 0, w: 0.5, lift: 0 },
      { data: data(qx(-0.5)), t: 0, w: 0.5, lift: 0 },
    ]);
    const e = qx(-0.75);
    for (let k = 0; k < 4; k++) expect(q[k]).toBeCloseTo(e[k], 3);
    expect(pawnTurn([{ data: data(), t: 0, w: 1, lift: 0 }])).toEqual([0, 0, 0, 1]);
  });

  it('re-attaches canonical bones listed without a parent (Nomad: lower legs and feet)', () => {
    const r = rappelAt(track(seated(0.4), [span()]), 12);
    if (!r) throw new Error('no rope');
    const orphan = new Set(['LeftLeg', 'LeftFoot', 'RightFoot']);
    const sk2 = resolveSkeleton(
      mockBones().map((b) => (orphan.has(b.name ?? '') ? { ...b, parent: -1 } : b)),
      1.728,
    );
    const inp = { r, pos: [0, 0, 0] as Vec3, vel: [0, 0, 0] as Vec3, time: 0, weapon: false };
    const a = rappelPose(sk, store(true, qx(-1.4), qx(0.9)), inp);
    const b = rappelPose(sk2, store(true, qx(-1.4), qx(0.9)), inp);
    if (!a || !b) throw new Error('no pose');
    for (const c of [B.LeftLeg, B.LeftFoot, B.RightFoot, B.RightToeBase]) {
      const pa = deltaApply(a.deltas[c], sk.canon[c]);
      const pb = deltaApply(b.deltas[c], sk2.canon[c]);
      for (let k = 0; k < 3; k++) expect(pb[k]).toBeCloseTo(pa[k], 4);
    }
  });

  it('is null without rappel clips (the caller hangs a stand-in)', () => {
    const r = rappelAt(track(seated(0), [span()]), 12);
    if (!r) throw new Error('no rope');
    expect(
      rappelPose(sk, store(false), { r, pos: [0, 0, 0], vel: [0, 0, 0], time: 0, weapon: true }),
    ).toBeNull();
  });
});

describe('aimOnRope', () => {
  const deltas = () => sk.canon.map((b) => deltaIdentity(b));
  const barrelOf = (w: { q: Quat }) => qrot(w.q, [0, 1, 0]);

  it('turns the barrel onto the view within reach, through the spine', () => {
    const D = deltas();
    const view = qrot(qz(0.6), [0, 1, 0]);
    const w = aimOnRope(D, { q: [0, 0, 0, 1], p: [0.2, 0.3, 1.3] }, view);
    const b = barrelOf(w);
    for (let k = 0; k < 3; k++) expect(b[k]).toBeCloseTo(view[k], 6);
    // the legs stay, the head turns with the chest
    expect(D[B.LeftFoot].q).toEqual([0, 0, 0, 1]);
    expect(D[B.Head].q[2]).toBeCloseTo(Math.sin(0.3), 6);
  });

  it('stops at AIM_MAX', () => {
    const w = aimOnRope(deltas(), { q: [0, 0, 0, 1], p: [0, 0.3, 1.3] }, [0, -1, 0.001]);
    const b = barrelOf(w);
    expect(Math.acos(Math.max(-1, Math.min(1, b[1])))).toBeCloseTo(AIM_MAX, 5);
  });
});
