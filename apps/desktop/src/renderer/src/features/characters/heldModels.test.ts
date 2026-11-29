/**
 * Unit 71: held models — the knife on the left hand's item bone b_D5ADDA99 (3P: LeftHand of the melee
 * clip × the clip's key, carried by the layered hand; FP: the bone of the FP pose while the melee clip is
 * on) and the drawn size of a holder source (the Trax measure).
 */
import { ANIM_CLIP_MAGIC, type AnimClipData, crc32, decodeAnimClip, mockBones, type Quat } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { clipSkeleton, type MeleeClip, meleeLayer, qmulInto, qrotInto, sampleClipWorld } from './anim';
import type { LoadedWeapon } from './assets';
import type { FpPose, FpRig } from './fpanim';
import { drawnSize } from './fpItems';
import { KNIFE_BONE, knifeFrame3p, knifeFrameFp } from './heldModels';
import { defaultRigInput, solveRig } from './rig';
import { B, resolveSkeleton } from './skeleton';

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

const sk = resolveSkeleton(mockBones(), 1.728);
const qx = (a: number): Quat => [Math.sin(a / 2), 0, 0, Math.cos(a / 2)];
const qz = (a: number): Quat => [0, 0, Math.sin(a / 2), Math.cos(a / 2)];
// the 3P Knife_Hit key of b_D5ADDA99 (0x75683002), printed to 3 decimals, normalised
const KEY_Q = ((q: Quat): Quat => {
  const n = Math.hypot(...q);
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
})([0.45, 0.484, -0.483, 0.575]);
const KEY_T = [0.072, 0.03, 0.054];

function knifeClip(withKey = true): AnimClipData {
  const tracks: T[] = [
    { bone: crc32('LeftForeArm') >>> 0, kind: 0, ticks: [0, 120], values: [qx(0.3), qx(0.9)] },
    { bone: crc32('LeftHand') >>> 0, kind: 0, ticks: [0], values: [qz(0.4)] },
  ];
  if (withKey)
    tracks.push(
      { bone: KNIFE_BONE, kind: 0, ticks: [0], values: [KEY_Q] },
      { bone: KNIFE_BONE, kind: 1, ticks: [0], values: [KEY_T] },
    );
  return clipOf(1, tracks);
}

const meleeClip = (data: AnimClipData): MeleeClip =>
  ({ index: 0, info: {} as MeleeClip['info'], data, posture: 'stand', impact: 0.233 }) as MeleeClip;

/** Knife in clip space: LeftHand world × the key (as the clip stores it). */
function clipKnife(data: AnimClipData, t: number) {
  const cs = clipSkeleton(sk);
  if (!cs) throw new Error('no clip skeleton');
  const w = sampleClipWorld(cs, data, t);
  const h = cs.canonBone[B.LeftHand];
  const tr = data.tracks.find((x) => x.bone >>> 0 === KNIFE_BONE && x.kind === 'rot');
  const pr = data.tracks.find((x) => x.bone >>> 0 === KNIFE_BONE && x.kind === 'pos');
  const kq = Array.from(tr?.values.slice(0, 4) ?? []);
  const kt = Array.from(pr?.values.slice(0, 3) ?? []);
  const q = new Float64Array(4);
  const p = new Float64Array(3);
  qmulInto(q, 0, w.q, 4 * h, kq, 0);
  qrotInto(p, 0, w.q, 4 * h, kt[0], kt[1], kt[2]);
  return { q: [...q], p: [w.p[3 * h] + p[0], w.p[3 * h + 1] + p[1], w.p[3 * h + 2] + p[2]] };
}

const qAbsDot = (a: readonly number[], b: readonly number[]) =>
  Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);

describe('knifeFrame3p', () => {
  const base = solveRig(sk, defaultRigInput());
  const data = knifeClip();

  it('is LeftHand × the clip key, re-rooted at the posed spine with the layer (full weight)', () => {
    const play = { clip: meleeClip(data), t: 0.5 };
    const layered = meleeLayer(sk, base, play, 0);
    const k = knifeFrame3p(sk, play, layered);
    expect(k).not.toBeNull();
    const c = clipKnife(data, 0.5);
    const cs = clipSkeleton(sk);
    if (!cs || !k) throw new Error('no knife');
    const sp = cs.canonBone[B.Spine];
    const from = sampleClipWorld(cs, data, 0.5).p.slice(3 * sp, 3 * sp + 3);
    const to = base.deltas[B.Spine].p;
    for (let i = 0; i < 3; i++) expect(k.p[i]).toBeCloseTo(c.p[i] - from[i] + to[i], 5);
    expect(qAbsDot(k.q, c.q)).toBeCloseTo(1, 6);
  });

  it('turns with the aim yaw like the hand', () => {
    const play = { clip: meleeClip(data), t: 0.5 };
    const a = knifeFrame3p(sk, play, meleeLayer(sk, base, play, 0));
    const b = knifeFrame3p(sk, play, meleeLayer(sk, base, play, 0.6));
    if (!a || !b) throw new Error('no knife');
    const to = base.deltas[B.Spine].p;
    const r = new Float64Array(3);
    qrotInto(r, 0, qz(0.6), 0, a.p[0] - to[0], a.p[1] - to[1], a.p[2] - to[2]);
    for (let i = 0; i < 3; i++) expect(b.p[i]).toBeCloseTo(r[i] + to[i], 5);
    const rq = new Float64Array(4);
    qmulInto(rq, 0, qz(0.6), 0, a.q, 0);
    expect(qAbsDot(b.q, [...rq])).toBeCloseTo(1, 6);
  });

  it('follows the blended hand at the clip edges, and is a function of the clip time', () => {
    const play = { clip: meleeClip(data), t: 0.04 };
    const layered = meleeLayer(sk, base, play, 0);
    const k = knifeFrame3p(sk, play, layered);
    expect(k).toEqual(knifeFrame3p(sk, play, meleeLayer(sk, base, play, 0)));
    // rigid on the hand: the knife-to-hand offset is the key's length whatever the blend
    const d = layered.deltas[B.LeftHand];
    if (!k) throw new Error('no knife');
    const len = Math.hypot(k.p[0] - d.p[0], k.p[1] - d.p[1], k.p[2] - d.p[2]);
    expect(len).toBeCloseTo(Math.hypot(KEY_T[0], KEY_T[1], KEY_T[2]), 5);
  });

  it('is null without the knife bone key (nothing invented)', () => {
    const plain = knifeClip(false);
    const play = { clip: meleeClip(plain), t: 0.5 };
    expect(knifeFrame3p(sk, play, meleeLayer(sk, base, play, 0))).toBeNull();
  });
});

describe('knifeFrameFp', () => {
  const rig = { index: new Map([[KNIFE_BONE, 1]]) } as unknown as FpRig;
  const world = {
    q: Float64Array.from([0, 0, 0, 1, 0.1, 0.2, 0.3, 0.927]),
    p: Float64Array.from([0, 0, 0, -0.1, 0.3, -0.2]),
  };
  it('reads the knife bone of the FP pose while the melee clip is on', () => {
    const on = knifeFrameFp(rig, {
      world,
      weapon: { q: [0, 0, 0, 1], p: [0, 0, 0] },
      layers: { melee: 0.4 },
    } as FpPose);
    expect(on?.p).toEqual([-0.1, 0.3, -0.2]);
    expect(on?.q[3]).toBeCloseTo(0.927, 6);
    const off = knifeFrameFp(rig, { world, weapon: { q: [0, 0, 0, 1], p: [0, 0, 0] }, layers: {} } as FpPose);
    expect(off).toBeNull();
  });
});

describe('drawnSize', () => {
  it('measures every part rigid in the model frame (the bind pose as drawn)', () => {
    const g = new THREE.BoxGeometry(0.2, 0.4, 0.6);
    const m = new THREE.Matrix4().makeRotationZ(Math.PI / 2).setPosition(1, 2, 3);
    const w = {
      part: { rigid: [{ geometry: g, material: new THREE.MeshBasicMaterial(), matrix: m }], skinned: [] },
    } as unknown as LoadedWeapon;
    const s = drawnSize(w);
    expect(s.x).toBeCloseTo(0.4, 6);
    expect(s.y).toBeCloseTo(0.2, 6);
    expect(s.z).toBeCloseTo(0.6, 6);
  });
});
