/**
 * Unit 64: the 3P aim layer: the weapon on the sweep's socket at the view pitch, the left lean as the
 * mirrored right lean, the theater ADS offset on the socket with the hands following, the carry fade and
 * the seek-exact lean.
 */
import {
  ANIM_CLIP_MAGIC,
  type AnimClipData,
  type AnimMirrorTable,
  crc32,
  decodeAnimClip,
  mockBones,
  type Quat,
  type RoundData,
} from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { clipSkeleton, TP_SOCKET_BONE } from './anim';
import type { FpClip } from './fpanim';
import { qmul, qrot, vdist } from './math3';
import { defaultRigInput, type RigPose, solveRig } from './rig';
import { B, resolveSkeleton } from './skeleton';
import {
  barrelPitch,
  leanAt,
  mirrorPairs,
  mirrorSample,
  type Sample,
  type TpAimInput,
  tpAimLayer,
} from './tpAim';

interface T {
  bone: number;
  kind: 0 | 1 | 2;
  ticks: number[];
  values: number[][];
}

function pack(duration: number, tracks: T[]): Uint8Array {
  const parts: number[] = [];
  const u8 = (v: number) => parts.push(v & 0xff);
  const u16 = (v: number) => {
    u8(v);
    u8(v >> 8);
  };
  const u32 = (v: number) => {
    const d = new DataView(new ArrayBuffer(4));
    d.setUint32(0, v >>> 0, true);
    for (let i = 0; i < 4; i++) u8(d.getUint8(i));
  };
  const f32 = (v: number) => {
    const d = new DataView(new ArrayBuffer(4));
    d.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) u8(d.getUint8(i));
  };
  u32(ANIM_CLIP_MAGIC);
  f32(duration);
  u16(tracks.length);
  u16(120);
  for (const t of tracks) {
    u32(t.bone);
    u8(t.kind);
    u8(0);
    u16(t.ticks.length);
    for (const k of t.ticks) u16(k);
    while (parts.length % 4) u8(0);
    for (const v of t.values) for (const x of v) f32(x);
  }
  return Uint8Array.from(parts);
}

const clipOf = (duration: number, tracks: T[]): AnimClipData =>
  decodeAnimClip(pack(duration, tracks)) as AnimClipData;
const fc = (data: AnimClipData, name: string): FpClip => ({
  info: {
    uid: '1',
    name,
    duration: data.duration,
    offset: 0,
    length: 0,
    tracks: data.tracks.length,
    phases: [],
  },
  data,
});

const sk = resolveSkeleton(mockBones(), 1.728);
const cs = clipSkeleton(sk);
if (!cs) throw new Error('clip skeleton');
const i2 = cs.canonBone[B.Spine2];
const spine2: Quat = [cs.bindQ[4 * i2], cs.bindQ[4 * i2 + 1], cs.bindQ[4 * i2 + 2], cs.bindQ[4 * i2 + 3]];
const conj = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
const qx = (a: number): Quat => [Math.sin(a / 2), 0, 0, Math.cos(a / 2)];
const qy = (a: number): Quat => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
const qz = (a: number): Quat => [0, 0, Math.sin(a / 2), Math.cos(a / 2)];
const rad = (d: number) => (d * Math.PI) / 180;
const ticks = Array.from({ length: 81 }, (_, k) => k);

/**
 * A pitch sweep like the game's: the socket's barrel pitched 2.25° × (tick − 40) in the model frame (its
 * local = Spine2 bind⁻¹ · pitch), `side` m right of Spine2, the right forearm bent.
 */
function sweep(side = 0.2, elbow = 0.4): AnimClipData {
  return clipOf(0.667, [
    { bone: crc32('RightForeArm') >>> 0, kind: 0, ticks: [0], values: [qy(elbow)] },
    {
      bone: TP_SOCKET_BONE,
      kind: 0,
      ticks,
      values: ticks.map((k) => qmul(conj(spine2), qx(rad(2.25 * (k - 40))))),
    },
    { bone: TP_SOCKET_BONE, kind: 1, ticks: [0], values: [qrot(conj(spine2), [side, 0.3, 0.1])] },
  ]);
}

/** The theater ADS offset: the socket moves (+20, −44, −1) mm in the Spine2 frame over 40 ticks. */
const adsOffset = clipOf(0.333, [
  { bone: TP_SOCKET_BONE, kind: 0, ticks: [0], values: [[0, 0, 0, 1]] },
  {
    bone: TP_SOCKET_BONE,
    kind: 1,
    ticks: [0, 40],
    values: [
      [0.37, 0.37, 0.07],
      [0.39, 0.326, 0.069],
    ],
  },
]);

const clips = {
  ready: fc(sweep(0.05), 'ready'),
  leanRight: fc(sweep(0.23, 0.6), 'leanRight'),
  adsOffset: fc(adsOffset, 'ads'),
};
const table: AnimMirrorTable = {
  skeleton: '1',
  pairs: [
    [crc32('LeftHand') >>> 0, crc32('RightHand') >>> 0, 4],
    [crc32('LeftForeArm') >>> 0, crc32('RightForeArm') >>> 0, 4],
    [crc32('LeftArm') >>> 0, crc32('RightArm') >>> 0, 4],
    [crc32('Spine2') >>> 0, crc32('Spine2') >>> 0, 4],
  ],
};
const base: RigPose = { ...solveRig(sk, defaultRigInput()), weapon: { q: [0, 0, 0, 1], p: [0.1, 0.2, 1] } };
const input = (o: Partial<TpAimInput> = {}): TpAimInput => ({
  pitch: 0,
  aimYaw: 0,
  lean: 0,
  prone: 0,
  ads: 0,
  aim: 1,
  ...o,
});

describe('tpAimLayer', () => {
  it('holds the weapon on the sweep socket at the view pitch (2.25°/tick)', () => {
    for (const deg of [-60, -30, -7.5, 0, 12, 45, 70]) {
      const r = tpAimLayer(sk, base, clips, table, input({ pitch: rad(deg) }));
      if (!r?.pose.weapon) throw new Error('weapon');
      expect(barrelPitch(r.pose.weapon.q)).toBeCloseTo(deg, 3);
    }
  });

  it('turns with the aim yaw; legs stay on the locomotion pose', () => {
    const a = tpAimLayer(sk, base, clips, table, input());
    const b = tpAimLayer(sk, base, clips, table, input({ aimYaw: 0.5 }));
    if (!a?.pose.weapon || !b?.pose.weapon) throw new Error('weapon');
    const s = base.deltas[B.Spine].p;
    const ang = (p: readonly number[]) => Math.atan2(p[1] - s[1], p[0] - s[0]);
    expect(ang(b.pose.weapon.p) - ang(a.pose.weapon.p)).toBeCloseTo(0.5, 6);
    for (const c of [B.Hips, B.LeftUpLeg, B.LeftFoot, B.RightFoot])
      expect(a.pose.deltas[c]).toEqual(base.deltas[c]);
  });

  it('leans right with the lean sweep and left with its mirror', () => {
    const r = tpAimLayer(sk, base, clips, table, input({ lean: 1 }));
    const l = tpAimLayer(sk, base, clips, table, input({ lean: -1 }));
    if (!r?.pose.weapon || !l?.pose.weapon) throw new Error('weapon');
    expect(r.mirrored).toBe(0);
    expect(l.mirrored).toBe(1);
    const s = base.deltas[B.Spine].p;
    const wr = r.pose.weapon.p;
    const wl = l.pose.weapon.p;
    // right lean: the gun on the right of the spine; left: reflected across the spine's sagittal plane
    expect(wr[0] - s[0]).toBeGreaterThan(0.1);
    expect(wl[0] - s[0]).toBeCloseTo(-(wr[0] - s[0]), 6);
    expect(wl[1]).toBeCloseTo(wr[1], 6);
    expect(wl[2]).toBeCloseTo(wr[2], 6);
    // the barrel keeps its pitch through the mirror
    expect(barrelPitch(l.pose.weapon.q)).toBeCloseTo(barrelPitch(r.pose.weapon.q), 6);
    // the right forearm's bend moves to the left forearm
    const fr = r.pose.deltas[B.RightForeArm].q;
    const fl = l.pose.deltas[B.LeftForeArm].q;
    expect([fl[0], fl[1], fl[2], fl[3]]).toEqual(
      [fr[0], -fr[1], -fr[2], fr[3]].map((x) => expect.closeTo(x, 6)),
    );
  });

  it('ADS moves the socket by the theater offset (Spine2 frame) and the hands follow', () => {
    const hip = tpAimLayer(sk, base, clips, table, input());
    const ads = tpAimLayer(sk, base, clips, table, input({ ads: 1 }));
    if (!hip?.pose.weapon || !ads?.pose.weapon) throw new Error('weapon');
    const want = qrot(spine2, [0.02, -0.044, -0.001]);
    const got = [0, 1, 2].map((k) => (ads.pose.weapon?.p[k] ?? 0) - (hip.pose.weapon?.p[k] ?? 0));
    for (let k = 0; k < 3; k++) expect(got[k]).toBeCloseTo(want[k], 4); // f32 keys
    expect(ads.adsShift).toBeCloseTo(Math.hypot(0.02, 0.044, 0.001), 4);
    const hand = (p: RigPose) => p.deltas[B.RightHand].p;
    const moved = [0, 1, 2].map((k) => hand(ads.pose)[k] - hand(hip.pose)[k]);
    expect(vdist(moved as [number, number, number], want)).toBeLessThan(2e-3);
  });

  it('fades to the locomotion carry (sprint, lowered)', () => {
    const r = tpAimLayer(sk, base, clips, table, input({ aim: 0, pitch: 0.4 }));
    if (!r) throw new Error('layer');
    expect(r.pose.weapon).toEqual(base.weapon);
    for (const c of [B.Spine2, B.Head, B.RightHand]) expect(r.pose.deltas[c]).toEqual(base.deltas[c]);
  });

  it('null without a master sweep', () => {
    expect(tpAimLayer(sk, base, {}, table, input())).toBeNull();
  });
});

describe('mirror', () => {
  it('pairs by the table, by name otherwise; mirroring twice is the identity', () => {
    const pair = mirrorPairs(sk, cs, table);
    expect(pair[B.LeftHand]).toBe(B.RightHand);
    expect(pair[B.RightHand]).toBe(B.LeftHand);
    expect(pair[B.Spine2]).toBe(B.Spine2);
    expect(pair[B.LeftUpLeg]).toBe(B.RightUpLeg);
    const s: Sample = {
      C: base.deltas,
      sq: qmul(qz(0.3), qx(0.2)),
      sp: [0.2, 0.3, 1.2],
      socket: true,
    };
    const m = mirrorSample(s, pair);
    // a yaw to the right becomes the same yaw to the left; pitch unchanged
    const f = qrot(m.sq, [0, 1, 0]);
    const g = qrot(s.sq, [0, 1, 0]);
    expect(f[0]).toBeCloseTo(-g[0], 9);
    expect(f[1]).toBeCloseTo(g[1], 9);
    expect(f[2]).toBeCloseTo(g[2], 9);
    expect(m.sp).toEqual([-0.2, 0.3, 1.2]);
    const back = mirrorSample(m, pair);
    for (let c = 0; c < s.C.length; c++) {
      for (let k = 0; k < 4; k++) expect(back.C[c].q[k]).toBeCloseTo(s.C[c].q[k], 12);
      for (let k = 0; k < 3; k++) expect(back.C[c].p[k]).toBeCloseTo(s.C[c].p[k], 12);
    }
  });
});

describe('leanAt', () => {
  const round = {
    tracks: [{ view: { t: Float64Array.from([0, 1, 2, 3]), lean: Uint8Array.from([0, 2, 2, 0]) } }],
  } as unknown as RoundData;

  it('eases with the camera lean keys and is seek-exact', () => {
    const late = leanAt(round, 0, 2);
    expect(leanAt(round, 0, 0.5)).toBe(0);
    expect(leanAt(round, 0, 1.09)).toBeCloseTo(0.5, 6);
    expect(late).toBe(1);
    expect(leanAt(round, 0, 3.5)).toBe(0);
    expect(leanAt(round, 0, 2)).toBe(late);
    expect(leanAt(round, 1, 2)).toBe(0);
  });
});
