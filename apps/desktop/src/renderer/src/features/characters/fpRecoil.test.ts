/**
 * Unit 126: the first-person kick (envelope, soft cap, class tuning), the clip path's fire cross-fade, and
 * the procedural viewmodel's aimed hold (sight on the view axis through sustained fire, bob and sway cut).
 */
import { mockBones, type Quat } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  ADS_MOTION_KEEP,
  adsMotionScale,
  FIRE_XFADE,
  type FireLayer,
  fireLayers,
  fpKickAt,
  KICK_CAP,
  KICK_TUNING,
  kickClassOf,
  kickEnvelope,
  shotEnvelope,
  softCap,
} from './fpRecoil';
import { qrot } from './math3';
import { solveViewmodel, type ViewmodelMotion, type WeaponState } from './rig';
import { resolveSkeleton } from './skeleton';
import { recoilAt } from './timeline';

const sk = resolveSkeleton(mockBones(), 1.728);
const still: ViewmodelMotion = { bobX: 0, bobZ: 0, swayYaw: 0, swayPitch: 0, roll: 0 };
const deg = (r: number) => (r * 180) / Math.PI;
/** Barrel (+Y) direction of a weapon orientation: pitch and yaw from the view axis (deg). */
const aimOf = (q: Quat) => {
  const f = qrot(q, [0, 1, 0]);
  return { pitch: deg(Math.atan2(f[2], Math.hypot(f[0], f[1]))), yaw: deg(Math.atan2(f[0], f[1])) };
};
/** A 22-round burst at 0.073 s (Chalet R04's 1x ADS burst rate) from t = 1. */
const burst = Float64Array.from({ length: 22 }, (_, i) => 1 + i * 0.073);
const rifle = (ads: number, recoil = 0): WeaponState => ({
  kind: 'rifle',
  ads,
  recoil,
  reload: -1,
  lower: 0,
});

describe('kick envelope', () => {
  it('one shot: 0 at the shot, 1 at the rise time, recovered within a few rise times', () => {
    expect(shotEnvelope(0, 0.05)).toBe(0);
    expect(shotEnvelope(-0.01, 0.05)).toBe(0);
    expect(shotEnvelope(0.05, 0.05)).toBeCloseTo(1, 9);
    expect(shotEnvelope(0.025, 0.05)).toBeLessThan(1);
    expect(shotEnvelope(0.3, 0.05)).toBeLessThan(0.05);
    expect(shotEnvelope(0.5, 0.05)).toBe(0);
  });

  it('soft cap: identity to 1, then below the cap and increasing', () => {
    expect(softCap(0.4)).toBe(0.4);
    expect(softCap(1)).toBe(1);
    expect(softCap(1.2)).toBeGreaterThan(1.1);
    expect(softCap(5)).toBeLessThan(KICK_CAP);
    expect(softCap(5)).toBeGreaterThan(softCap(2));
  });

  it('a burst stays within KICK_CAP of one shot and recovers between shots', () => {
    const one = Float64Array.of(1);
    expect(kickEnvelope(one, 1.035, 0.035)).toBeCloseTo(1, 9);
    let hi = 0;
    let lo = 9;
    for (let t = 1.5; t < 2.5; t += 1 / 240) {
      const e = kickEnvelope(burst, t, 0.035);
      hi = Math.max(hi, e);
      lo = Math.min(lo, e);
    }
    expect(hi).toBeLessThanOrEqual(KICK_CAP);
    expect(hi).toBeGreaterThan(1);
    // each shot still reads as a kick: the envelope dips between rounds
    expect(hi - lo).toBeGreaterThan(0.2);
    // unit 26's envelope (tanh of the sum) never recovers in the burst: 0.41–0.81, i.e. 2.8–5.6° of pitch
    let oldLo = 9;
    let oldHi = 0;
    for (let t = 1.3; t < 2.5; t += 1 / 240) {
      oldLo = Math.min(oldLo, recoilAt(burst, t));
      oldHi = Math.max(oldHi, recoilAt(burst, t));
    }
    expect(oldLo).toBeGreaterThan(0.35);
    expect(oldHi).toBeGreaterThan(0.75);
    // gone shortly after the last round
    expect(kickEnvelope(burst, 1 + 21 * 0.073 + 0.35, 0.035)).toBe(0);
  });
});

describe('kick by class and ADS', () => {
  it('maps catalogue classes, then the slot', () => {
    expect(kickClassOf({ name: 'MP7' }, 'rifle')).toBe('smg');
    expect(kickClassOf({ name: 'SMG-11' }, 'pistol')).toBe('smg');
    expect(kickClassOf({ name: 'M249' }, 'rifle')).toBe('lmg');
    expect(kickClassOf({ name: 'SR-25' }, 'rifle')).toBe('marksman');
    expect(kickClassOf({ name: 'M590A1' }, 'rifle')).toBe('shotgun');
    expect(kickClassOf({ name: 'LFP586' }, 'pistol')).toBe('pistol');
    expect(kickClassOf({ name: 'R4-C' }, 'rifle')).toBe('rifle');
    expect(kickClassOf({ slot: 3 }, 'pistol')).toBe('pistol');
    expect(kickClassOf(undefined, 'rifle')).toBe('rifle');
  });

  it('no shots: no kick; aimed: far smaller pitch than at the hip, back push kept', () => {
    expect(fpKickAt(undefined, 1, 0, 'rifle')).toEqual({ pitch: 0, back: 0, drop: 0, roll: 0 });
    const hip = fpKickAt(Float64Array.of(1), 1 + KICK_TUNING.rifle.hip.rise, 0, 'rifle');
    expect(hip.pitch).toBeCloseTo(KICK_TUNING.rifle.hip.pitch, 9);
    expect(hip.back).toBeCloseTo(KICK_TUNING.rifle.hip.back, 9);
    const ads = fpKickAt(Float64Array.of(1), 1 + KICK_TUNING.rifle.ads.rise, 1, 'rifle');
    expect(ads.pitch).toBeCloseTo(KICK_TUNING.rifle.ads.pitch, 9);
    expect(deg(ads.pitch)).toBeLessThan(0.5);
    expect(ads.back).toBeGreaterThan(0.01);
    // every class kicks harder at the hip than aimed, and aimed stays under half a degree of pitch
    for (const T of Object.values(KICK_TUNING)) {
      expect(T.ads.pitch).toBeLessThan(T.hip.pitch / 4);
      expect(deg(T.ads.pitch * KICK_CAP)).toBeLessThan(0.65);
      expect(T.ads.rise).toBeLessThanOrEqual(T.hip.rise);
    }
    expect(KICK_TUNING.shotgun.hip.pitch).toBeGreaterThan(KICK_TUNING.rifle.hip.pitch);
    expect(KICK_TUNING.smg.hip.pitch).toBeLessThan(KICK_TUNING.rifle.hip.pitch);
  });

  it('ADS motion scale: all at the hip, ADS_MOTION_KEEP aimed', () => {
    expect(adsMotionScale(0)).toBe(1);
    expect(adsMotionScale(1)).toBeCloseTo(ADS_MOTION_KEEP, 9);
    expect(adsMotionScale(0.5)).toBeCloseTo((1 + ADS_MOTION_KEEP) / 2, 9);
  });
});

describe('procedural viewmodel (unit 126)', () => {
  const kickAt = (t: number, ads: number) => fpKickAt(burst, t, ads, 'rifle');

  it('aimed, sustained fire keeps the sight on the view axis (unit 26: up to 5.6° off)', () => {
    let maxNew = 0;
    let maxOld = 0;
    let maxBack = 0;
    const rest = solveViewmodel(sk, rifle(1), still, undefined, kickAt(0, 1)).weapon!;
    for (let t = 1; t < 2.8; t += 1 / 60) {
      const p = solveViewmodel(sk, rifle(1, recoilAt(burst, t)), still, undefined, kickAt(t, 1)).weapon!;
      const a = aimOf(p.q);
      maxNew = Math.max(maxNew, Math.abs(a.pitch), Math.abs(a.yaw));
      maxBack = Math.max(maxBack, rest.p[1] - p.p[1]);
      const old = solveViewmodel(sk, rifle(1, recoilAt(burst, t)), still).weapon!;
      maxOld = Math.max(maxOld, Math.abs(aimOf(old.q).pitch));
    }
    expect(maxNew).toBeLessThan(0.25);
    expect(maxOld).toBeGreaterThan(4.5);
    // the kick is still there: the weapon comes back toward the eye
    expect(maxBack).toBeGreaterThan(0.01);
    expect(maxBack).toBeLessThan(0.03);
  });

  it('at the hip a modest kick: a few degrees, back within a frame-rate recovery', () => {
    const peak = aimOf(
      solveViewmodel(
        sk,
        rifle(0),
        still,
        undefined,
        fpKickAt(Float64Array.of(1), 1 + KICK_TUNING.rifle.hip.rise, 0, 'rifle'),
      ).weapon!.q,
    );
    const rest = aimOf(
      solveViewmodel(sk, rifle(0), still, undefined, fpKickAt(undefined, 0, 0, 'rifle')).weapon!.q,
    );
    const kick = peak.pitch - rest.pitch;
    expect(kick).toBeGreaterThan(1.5);
    expect(kick).toBeLessThan(3.5);
    const after = aimOf(
      solveViewmodel(sk, rifle(0), still, undefined, fpKickAt(Float64Array.of(1), 1.45, 0, 'rifle')).weapon!
        .q,
    );
    expect(Math.abs(after.pitch - rest.pitch)).toBeLessThan(0.01);
  });

  it('aimed, bob, sway and lean cant are almost gone (unit 26 kept the sway and cant whole)', () => {
    const moving: ViewmodelMotion = { bobX: 0.011, bobZ: -0.008, swayYaw: 0.05, swayPitch: -0.04, roll: 0.1 };
    const none = fpKickAt(undefined, 0, 1, 'rifle');
    const base = solveViewmodel(sk, rifle(1), still, undefined, none).weapon!;
    const now = solveViewmodel(sk, rifle(1), moving, undefined, none).weapon!;
    const old = solveViewmodel(sk, rifle(1), moving).weapon!;
    const off = (q: Quat) => Math.hypot(aimOf(q).pitch, aimOf(q).yaw);
    expect(off(now.q)).toBeLessThan(0.2);
    expect(off(old.q)).toBeGreaterThan(2.5);
    expect(Math.hypot(now.p[0] - base.p[0], now.p[2] - base.p[2])).toBeLessThan(0.002);
    // at the hip the motion is unit 26's
    const hipNew = solveViewmodel(sk, rifle(0), moving, undefined, none).weapon!;
    const hipOld = solveViewmodel(sk, rifle(0), moving).weapon!;
    for (let i = 0; i < 3; i++) expect(hipNew.p[i]).toBeCloseTo(hipOld.p[i], 9);
  });
});

describe('clip fire layers (unit 126)', () => {
  const out: FireLayer[] = [];
  const sum = (n: number) => out.slice(0, n).reduce((s, l) => s + l.w, 0);

  it('a lone shot plays its clip at full weight from the first frame', () => {
    const n = fireLayers(Float64Array.of(1), 1.02, 1, FIRE_XFADE, out);
    expect(n).toBe(1);
    expect(out[0]).toEqual({ u: expect.closeTo(0.02, 9), w: 1 });
    expect(fireLayers(Float64Array.of(1), 2.5, 1, FIRE_XFADE, out)).toBe(0);
    expect(fireLayers(Float64Array.of(1), 0.5, 1, FIRE_XFADE, out)).toBe(0);
  });

  it('a new shot cross-fades in from the clip before it; weights sum to 1', () => {
    const shots = Float64Array.of(1, 1.073);
    let n = fireLayers(shots, 1.073, 1, FIRE_XFADE, out);
    expect(n).toBe(2);
    expect(out[0].w).toBe(0);
    expect(out[1]).toEqual({ u: expect.closeTo(0.073, 9), w: 1 });
    n = fireLayers(shots, 1.073 + FIRE_XFADE / 2, 1, FIRE_XFADE, out);
    expect(out[0].w).toBeCloseTo(0.5, 9);
    expect(sum(n)).toBeCloseTo(1, 9);
    n = fireLayers(shots, 1.073 + FIRE_XFADE, 1, FIRE_XFADE, out);
    expect(out[0].w).toBe(1);
    expect(sum(n)).toBeCloseTo(1, 9);
    for (let t = 1; t < 3; t += 0.01) {
      const k = fireLayers(burst, t, 1, FIRE_XFADE, out);
      if (k) expect(sum(k)).toBeCloseTo(1, 9);
      expect(k).toBeLessThanOrEqual(4);
    }
  });
});
