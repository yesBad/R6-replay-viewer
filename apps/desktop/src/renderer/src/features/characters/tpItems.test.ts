/**
 * Unit 61: third-person held items — the aim sweep mapping, the seek-exact clip plan (equip, throw,
 * deploy, drone phone, crouch, prone) and the layer (upper body re-rooted at the posed spine, the item on
 * the clip's 3P socket b_02325860 = Spine2 · socket local, turned by the aim yaw).
 */
import { ANIM_CLIP_MAGIC, type AnimClipData, crc32, decodeAnimClip, mockBones, type Quat } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { clipCanonDeltas, clipSkeleton, sampleClipWorld } from './anim';
import type { FpClip } from './fpanim';
import { THROW_LEAD } from './fpanim';
import type { HeldItemState } from './fpItems';
import { qrot, vdist } from './math3';
import { defaultRigInput, solveRig } from './rig';
import { B, resolveSkeleton } from './skeleton';
import {
  HAND_GAP_MAX,
  SWEEP_DEG_PER_TICK,
  sweepTime,
  TP_SOCKET,
  type TpItemClips,
  tpItemLayer,
  tpItemPlan,
} from './tpItems';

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
const qy = (a: number): Quat => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];

/** A held-gadget clip: the socket 0.3 m in front of Spine2, right elbow bent so the hand moves. */
function itemClip(duration = 0.667, socket: [number, number, number] = [0.05, 0.3, 0.1]): AnimClipData {
  return clipOf(duration, [
    { bone: crc32('RightForeArm') >>> 0, kind: 0, ticks: [0], values: [qy(0.4)] },
    { bone: TP_SOCKET, kind: 0, ticks: [0], values: [[0, 0, 0, 1]] },
    { bone: TP_SOCKET, kind: 1, ticks: [0], values: [socket] },
  ]);
}

const slot = (o: Partial<HeldItemState>): HeldItemState => ({ kind: 'slot', ids: ['9'], model: true, ...o });

describe('aim sweep mapping', () => {
  it('2.25° per tick about tick 40; frame 0 (reference pose) never sampled', () => {
    expect(SWEEP_DEG_PER_TICK).toBe(2.25);
    expect(sweepTime(0, 0.667) * 120).toBeCloseTo(40, 9);
    expect(sweepTime((45 * Math.PI) / 180, 0.667) * 120).toBeCloseTo(60, 9);
    expect(sweepTime((-45 * Math.PI) / 180, 0.667) * 120).toBeCloseTo(20, 9);
    expect(sweepTime(-Math.PI / 2, 0.667) * 120).toBeCloseTo(1, 9);
    expect(sweepTime(Math.PI / 2, 0.667) * 120).toBeCloseTo(80, 9);
  });
});

describe('tpItemPlan', () => {
  const aim = fc(itemClip(), 'aim');
  const aimCrouch = fc(itemClip(), 'aimCrouch');
  const equip = fc(itemClip(0.8), 'equip');
  const thr = fc(itemClip(0.5), 'throw');
  const deploy = fc(itemClip(1.3), 'deploy');
  const clips: TpItemClips = { aim, aimCrouch, equip, throw: thr, deploy };
  const inp = { ...defaultRigInput(), aimPitch: 0.3 };

  it('holds the aim sweep at the view pitch, crouch blended', () => {
    const p = tpItemPlan(slot({ since: 5 }), clips, inp, 10);
    expect(p?.plays.map((x) => x.role)).toEqual(['aim']);
    expect(p?.plays[0].t).toBeCloseTo(sweepTime(0.3, aim.data.duration), 9);
    const c = tpItemPlan(slot({ since: 5 }), clips, { ...inp, crouch: 0.4 }, 10);
    expect(c?.plays.map((x) => [x.role, x.w])).toEqual([
      ['aim', 1],
      ['aimCrouch', 0.4],
    ]);
  });

  it('equip from the switch, throw release THROW_LEAD into its clip, deploy ending at the event', () => {
    const e = tpItemPlan(slot({ since: 0.3 }), clips, inp, 10);
    expect(e?.plays.find((x) => x.role === 'equip')).toMatchObject({ t: 0.3, w: 1 });
    const th = tpItemPlan(slot({ since: 2, throwFor: 0 }), clips, inp, 10);
    expect(th?.plays.find((x) => x.role === 'throw')?.t).toBeCloseTo(THROW_LEAD, 9);
    const d = tpItemPlan(slot({ since: 2, deployFor: -0.4 }), clips, inp, 10);
    expect(d?.plays.find((x) => x.role === 'deploy')?.t).toBeCloseTo(1.3 - 0.4, 5);
    // after the clips: the hold only
    expect(tpItemPlan(slot({ since: 2, throwFor: 1 }), clips, inp, 10)?.plays.map((x) => x.role)).toEqual([
      'aim',
    ]);
  });

  it('is a function of replay time and events only (seek-exact)', () => {
    const s = slot({ since: 0.5, deployFor: -0.8 });
    expect(tpItemPlan(s, clips, inp, 3)).toEqual(tpItemPlan(s, clips, inp, 3));
  });

  it('prone: nothing without a prone clip; the drone phone loops its 3P use clip on replay time', () => {
    expect(tpItemPlan(slot({ since: 2 }), clips, { ...inp, prone: 1 }, 10)).toBeNull();
    const hold = fc(itemClip(8.6), 'hold');
    const p = tpItemPlan({ kind: 'phone', model: true, unequipFor: -3 }, { hold }, inp, 20);
    expect(p?.plays[0]).toMatchObject({ role: 'hold' });
    expect(p?.plays[0].t).toBeCloseTo(20 - 2 * 8.6, 4);
    expect(p?.fade).toBe(1);
    // fading out before the switch away
    expect(
      tpItemPlan({ kind: 'phone', model: true, unequipFor: -0.1 }, { hold }, inp, 20)?.fade,
    ).toBeLessThan(1);
    expect(tpItemPlan({ kind: 'drone', model: true, throwFor: 0 }, clips, inp, 1)).toBeNull();
  });
});

describe('tpItemLayer', () => {
  const base = solveRig(sk, defaultRigInput());
  const clip = itemClip();
  const plan = { plays: [{ role: 'aim' as const, data: clip, t: 0.3, w: 1 }], body: false, fade: 1 };

  it('puts the item on Spine2 · socket local, re-rooted at the posed spine; legs untouched', () => {
    const r = tpItemLayer(sk, base, plan, 0);
    if (!r?.socket) throw new Error('socket');
    const cs = clipSkeleton(sk);
    if (!cs) throw new Error('clip skeleton');
    const w = sampleClipWorld(cs, clip, 0.3);
    const C = clipCanonDeltas(sk, cs, w);
    const i = cs.canonBone[B.Spine2];
    const q: Quat = [w.q[4 * i], w.q[4 * i + 1], w.q[4 * i + 2], w.q[4 * i + 3]];
    const off = qrot(q, [0.05, 0.3, 0.1]);
    const clipSocket = [w.p[3 * i] + off[0], w.p[3 * i + 1] + off[1], w.p[3 * i + 2] + off[2]];
    const shift = [0, 1, 2].map((k) => base.deltas[B.Spine].p[k] - C[B.Spine].p[k]);
    const want = [0, 1, 2].map((k) => clipSocket[k] + shift[k]) as [number, number, number];
    expect(vdist(r.socket.p, want)).toBeLessThan(1e-6);
    expect(r.pose.weapon).toEqual(r.socket);
    for (const c of [B.Hips, B.LeftUpLeg, B.LeftFoot, B.RightFoot])
      expect(r.pose.deltas[c]).toEqual(base.deltas[c]);
    expect(r.gap).toBeLessThan(1);
    // one clip: the hold gap is the gap
    expect(r.gap0).toBeCloseTo(r.gap, 9);
    expect(HAND_GAP_MAX).toBeGreaterThan(0);
  });

  it('turns with the aim yaw about the posed spine', () => {
    const a = tpItemLayer(sk, base, plan, 0);
    const b = tpItemLayer(sk, base, plan, 0.5);
    if (!a?.socket || !b?.socket) throw new Error('socket');
    const s = base.deltas[B.Spine].p;
    const ra = Math.hypot(a.socket.p[0] - s[0], a.socket.p[1] - s[1]);
    const rb = Math.hypot(b.socket.p[0] - s[0], b.socket.p[1] - s[1]);
    expect(rb).toBeCloseTo(ra, 6);
    const ang = (p: readonly number[]) => Math.atan2(p[1] - s[1], p[0] - s[0]);
    expect(ang(b.socket.p) - ang(a.socket.p)).toBeCloseTo(0.5, 6);
  });

  it('no clips or zero fade: null', () => {
    expect(tpItemLayer(sk, base, { ...plan, fade: 0 }, 0)).toBeNull();
    expect(tpItemLayer(sk, base, { ...plan, plays: [] }, 0)).toBeNull();
  });
});
