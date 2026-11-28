import { mockBones, mulberry32, type Vec3 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { deltaApply, vdist } from './math3';
import {
  DEFAULT_SIGHT_HEIGHT,
  defaultRigInput,
  type RigInput,
  type RigPose,
  solveRig,
  solveViewmodel,
  staticInput,
} from './rig';
import { B, CANON, resolveSkeleton } from './skeleton';

const sk = resolveSkeleton(mockBones(), 1.728);
const pivot = (pose: RigPose, bone: keyof typeof B): Vec3 =>
  deltaApply(pose.deltas[B[bone]], sk.canon[B[bone]]);
const input = (patch: Partial<RigInput> = {}): RigInput => ({ ...defaultRigInput(), ...patch });

describe('procedural rig', () => {
  it('stands with feet on the ground and the head at body height', () => {
    const p = solveRig(sk, input());
    expect(pivot(p, 'LeftFoot')[2]).toBeCloseTo(sk.canon[B.LeftFoot][2], 2);
    expect(pivot(p, 'RightFoot')[2]).toBeCloseTo(sk.canon[B.RightFoot][2], 2);
    expect(pivot(p, 'Hips')[2]).toBeLessThan(sk.canon[B.Hips][2]);
    expect(p.headTop[2]).toBeGreaterThan(1.7);
    expect(p.headTop[2]).toBeLessThan(1.85);
    expect(p.eye[2]).toBeGreaterThan(1.6);
  });

  it('crouch lowers the eye by roughly the calibrated 1.64 → 1.23 m', () => {
    const stand = solveRig(sk, input());
    const crouch = solveRig(sk, input({ crouch: 1 }));
    const drop = stand.eye[2] - crouch.eye[2];
    expect(drop).toBeGreaterThan(0.3);
    expect(drop).toBeLessThan(0.6);
    // feet stay planted, knees bend forward
    expect(pivot(crouch, 'LeftFoot')[2]).toBeCloseTo(sk.canon[B.LeftFoot][2], 2);
    expect(pivot(crouch, 'LeftLeg')[1]).toBeGreaterThan(pivot(crouch, 'LeftUpLeg')[1]);
  });

  it('places the feet on the replay IK targets (body frame)', () => {
    const l: Vec3 = [-0.14, 0.22, 0.2];
    const r: Vec3 = [0.12, -0.3, 0.11];
    const p = solveRig(sk, input({ feet: { l, r }, speed: 3 }));
    expect(vdist(pivot(p, 'LeftFoot'), l)).toBeLessThan(1e-3);
    expect(vdist(pivot(p, 'RightFoot'), r)).toBeLessThan(1e-3);
  });

  it('ignores implausible IK targets and falls back to the gait', () => {
    const p = solveRig(sk, input({ feet: { l: [0, 5, 0], r: [Number.NaN, 0, 0] } }));
    expect(pivot(p, 'LeftFoot')[2]).toBeCloseTo(sk.canon[B.LeftFoot][2], 2);
  });

  it('gait swings the feet in opposition along the move direction', () => {
    const p = solveRig(sk, input({ speed: 3, moveDir: [0, 1], gait: Math.PI / 2 }));
    const lf = pivot(p, 'LeftFoot');
    const rf = pivot(p, 'RightFoot');
    expect(lf[1] - rf[1]).toBeGreaterThan(0.3);
  });

  it('holds the weapon in both hands, ADS raises it, pitch tilts it', () => {
    const hip = solveRig(sk, input());
    const ads = solveRig(sk, input({ weapon: { ...defaultRigInput().weapon, ads: 1 } }));
    const up = solveRig(sk, input({ aimPitch: 0.6 }));
    if (!hip.weapon || !ads.weapon || !up.weapon) throw new Error('weapon expected');
    expect(vdist(pivot(hip, 'RightHand'), hip.weapon.p)).toBeLessThan(0.12);
    expect(vdist(pivot(hip, 'LeftHand'), hip.weapon.p)).toBeLessThan(0.35);
    expect(ads.weapon.p[2]).toBeGreaterThan(hip.weapon.p[2] + 0.08);
    // barrel (+Y of the weapon) points up when pitched
    const q = up.weapon.q;
    const fz = 2 * (q[1] * q[2] + q[3] * q[0]);
    expect(fz).toBeGreaterThan(0.4);
  });

  it('lean tilts the head toward the lean side', () => {
    const right = solveRig(sk, input({ lean: 1 }));
    const left = solveRig(sk, input({ lean: -1 }));
    expect(right.headTop[0]).toBeGreaterThan(0.1);
    expect(left.headTop[0]).toBeLessThan(-0.1);
  });

  it('prone lies the body along the facing, head up front', () => {
    const p = solveRig(sk, input({ crouch: 1, prone: 1 }));
    expect(p.eye[2]).toBeLessThan(0.7);
    expect(p.headTop[1]).toBeGreaterThan(pivot(p, 'Hips')[1] + 0.4);
    expect(pivot(p, 'LeftFoot')[1]).toBeLessThan(pivot(p, 'Hips')[1] - 0.5);
  });

  it('DBNO crawls without a weapon', () => {
    const p = solveRig(sk, input({ dbno: 1 }));
    expect(p.weapon).toBeNull();
    expect(p.eye[2]).toBeLessThan(0.9);
  });

  it('death falls away from the killer and ends on the floor', () => {
    const t0 = solveRig(sk, input({ deadFor: 0 }));
    const back = solveRig(sk, input({ deadFor: 3, fallDir: 0 }));
    const fwd = solveRig(sk, input({ deadFor: 3, fallDir: Math.PI }));
    expect(t0.headTop[2]).toBeGreaterThan(1.6);
    expect(back.headTop[1]).toBeLessThan(-1.2);
    expect(fwd.headTop[1]).toBeGreaterThan(1.2);
    for (const bone of CANON) expect(pivot(back, bone)[2]).toBeLessThan(0.55);
    // dropped weapon rests on the floor
    expect(back.weapon?.p[2]).toBeCloseTo(0.035, 3);
    // the fall is progressive
    const mid = solveRig(sk, input({ deadFor: 0.45 }));
    expect(mid.headTop[2]).toBeLessThan(t0.headTop[2]);
    expect(mid.headTop[2]).toBeGreaterThan(back.headTop[2]);
  });

  it('sideways death keeps every limb on the floor (no arm left pointing at the sky)', () => {
    for (const fallDir of [Math.PI / 2, -Math.PI / 2, 0.8, -2.4]) {
      const pose = solveRig(sk, input({ deadFor: 3, fallDir }));
      for (const bone of CANON) {
        const d = pose.deltas[B[bone]];
        // bone end points (child pivots) and the hands stay low
        expect(deltaApply(d, sk.canon[B[bone]])[2]).toBeLessThan(0.55);
      }
      // each hand rests no higher than its own shoulder (the upper arm lies along the flank)
      for (const side of ['Left', 'Right'] as const) {
        const hand = deltaApply(pose.deltas[B[`${side}Hand`]], sk.canon[B[`${side}Hand`]]);
        const shoulder = deltaApply(pose.deltas[B[`${side}Arm`]], sk.canon[B[`${side}Arm`]]);
        expect(hand[2]).toBeLessThan(shoulder[2] + 0.12);
      }
    }
  });

  it('static (T1) input removes motion but keeps the stance', () => {
    const st = staticInput(
      input({ aimPitch: 0.8, speed: 4, crouch: 1, weapon: { ...defaultRigInput().weapon, ads: 1 } }),
    );
    expect(st.aimPitch).toBe(0);
    expect(st.speed).toBe(0);
    expect(st.crouch).toBe(1);
    expect(st.weapon.ads).toBe(0);
  });

  it('produces finite deltas for arbitrary inputs', () => {
    const rnd = mulberry32(7);
    for (let i = 0; i < 300; i++) {
      const p = solveRig(
        sk,
        input({
          crouch: rnd(),
          prone: rnd() < 0.3 ? rnd() : 0,
          dbno: rnd() < 0.2 ? rnd() : 0,
          deadFor: rnd() < 0.2 ? rnd() * 4 : undefined,
          fallDir: (rnd() - 0.5) * 7,
          aimYaw: (rnd() - 0.5) * 4,
          aimPitch: (rnd() - 0.5) * 4,
          lean: rnd() * 2 - 1,
          speed: rnd() * 7,
          moveDir: [Math.cos(i), Math.sin(i)],
          gait: rnd() * 20,
          weapon: {
            kind: (['rifle', 'pistol', 'none'] as const)[i % 3],
            ads: rnd(),
            recoil: rnd(),
            reload: rnd() < 0.5 ? rnd() : -1,
            lower: rnd(),
          },
        }),
      );
      for (const d of p.deltas) {
        expect(d.q.every(Number.isFinite)).toBe(true);
        expect(d.p.every(Number.isFinite)).toBe(true);
      }
    }
  });
});

describe('viewmodel', () => {
  const motion = { bobX: 0, bobZ: 0, swayYaw: 0, swayPitch: 0, roll: 0 };
  it('puts the weapon in front of the eye with both hands on it', () => {
    const p = solveViewmodel(sk, { kind: 'rifle', ads: 0, recoil: 0, reload: -1, lower: 0 }, motion);
    if (!p.weapon) throw new Error('weapon expected');
    expect(p.weapon.p[1]).toBeGreaterThan(0.15);
    expect(p.weapon.p[0]).toBeGreaterThan(0.05);
    expect(p.weapon.p[2]).toBeLessThan(-0.08);
    expect(vdist(pivot(p, 'RightHand'), p.weapon.p)).toBeLessThan(0.12);
    expect(vdist(pivot(p, 'LeftHand'), p.weapon.p)).toBeLessThan(0.35);
  });

  it('ADS centres the sight on the view axis; recoil kicks back and up', () => {
    const ads = solveViewmodel(sk, { kind: 'rifle', ads: 1, recoil: 0, reload: -1, lower: 0 }, motion);
    const kick = solveViewmodel(sk, { kind: 'rifle', ads: 1, recoil: 1, reload: -1, lower: 0 }, motion);
    if (!ads.weapon || !kick.weapon) throw new Error('weapon expected');
    expect(Math.abs(ads.weapon.p[0])).toBeLessThan(0.02);
    expect(ads.weapon.p[2]).toBeCloseTo(-DEFAULT_SIGHT_HEIGHT, 2);
    expect(kick.weapon.p[1]).toBeLessThan(ads.weapon.p[1]);
  });

  it('reload dips the weapon', () => {
    const idle = solveViewmodel(sk, { kind: 'rifle', ads: 0, recoil: 0, reload: -1, lower: 0 }, motion);
    const rl = solveViewmodel(sk, { kind: 'rifle', ads: 0, recoil: 0, reload: 0.5, lower: 0 }, motion);
    if (!idle.weapon || !rl.weapon) throw new Error('weapon expected');
    expect(rl.weapon.p[2]).toBeLessThan(idle.weapon.p[2] - 0.05);
  });
});
