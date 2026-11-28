/**
 * Unit 39: melee swings (timeline, rig, viewmodel, drive) and the victim flinch — all pure functions of
 * (t − event.t), so seeking anywhere inside a swing lands on the same pose.
 */
import { createMockRound, type GameEvent, mockBones, type RoundData, type Vec3 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { attackerDirection, drivePlayer, newDriveState, weaponIndex } from './drive';
import { deltaApply, vdist } from './math3';
import { isMockRound, MOCK_MELEE_T, mockMeleeEvents } from './mockMelee';
import { defaultRigInput, type RigInput, type RigPose, solveRig, solveViewmodel, staticInput } from './rig';
import { B, resolveSkeleton } from './skeleton';
import {
  buildTimeline,
  FLINCH_TIME,
  flinchAt,
  MELEE_IMPACT,
  MELEE_LEAD,
  MELEE_TIME,
  meleeAt,
  meleeSwing,
} from './timeline';

const sk = resolveSkeleton(mockBones(), 1.728);
const input = (patch: Partial<RigInput> = {}): RigInput => ({ ...defaultRigInput(), ...patch });
const pivot = (pose: RigPose, bone: keyof typeof B): Vec3 =>
  deltaApply(pose.deltas[B[bone]], sk.canon[B[bone]]);

function roundWith(events: GameEvent[]): RoundData {
  const base = createMockRound(1);
  return { ...base, events, tracks: base.tracks.map((t) => ({ ...t, ik: undefined })) };
}

describe('melee timeline', () => {
  it('indexes swings per attacker and hits per victim (misses and self-hits do not flinch)', () => {
    const tl = buildTimeline(
      roundWith([
        { kind: 'melee', t: 12, player: 3, victim: 7, hit: true },
        { kind: 'melee', t: 10, player: 3, hit: false },
        { kind: 'melee', t: 14, player: 4, victim: 8, hit: false },
        { kind: 'melee', t: 15, player: 5, victim: 5 },
        { kind: 'melee', t: 16, player: 99 },
      ]),
    );
    expect([...tl.players[3].melees]).toEqual([10, 12]);
    expect(tl.players[7].meleeHits).toEqual([{ t: 12, from: 3 }]);
    expect(tl.players[8].meleeHits).toEqual([]);
    expect(tl.players[5].meleeHits).toEqual([]);
  });

  it('swing progress starts MELEE_LEAD before the impact and lasts MELEE_TIME', () => {
    const m = Float64Array.of(10, 20);
    expect(meleeAt(m, 10 - MELEE_LEAD - 0.01)).toBe(-1);
    expect(meleeAt(m, 10 - MELEE_LEAD)).toBeCloseTo(0);
    expect(meleeAt(m, 10)).toBeCloseTo(MELEE_IMPACT);
    expect(meleeAt(m, 10 - MELEE_LEAD + MELEE_TIME)).toBeCloseTo(1);
    expect(meleeAt(m, 10 - MELEE_LEAD + MELEE_TIME + 0.01)).toBe(-1);
    expect(meleeAt(m, 20)).toBeCloseTo(MELEE_IMPACT);
    expect(meleeAt(new Float64Array(0), 5)).toBe(-1);
  });

  it('winds up before the impact, strikes fully at it and recovers by the end', () => {
    expect(meleeSwing(-1)).toEqual({ windup: 0, strike: 0 });
    const early = meleeSwing(MELEE_IMPACT * 0.5);
    expect(early.windup).toBeGreaterThan(0.8);
    const impact = meleeSwing(MELEE_IMPACT);
    expect(impact.strike).toBeCloseTo(1);
    expect(impact.windup).toBe(0);
    expect(meleeSwing(1).strike).toBeCloseTo(0);
    // continuous: no jumps over the swing
    let prev = meleeSwing(0);
    for (let u = 0.01; u <= 1; u += 0.01) {
      const c = meleeSwing(u);
      expect(Math.abs(c.strike - prev.strike)).toBeLessThan(0.15);
      expect(Math.abs(c.windup - prev.windup)).toBeLessThan(0.15);
      prev = c;
    }
  });

  it('flinch peaks right after the hit and is gone after FLINCH_TIME', () => {
    const hits = [{ t: 5, from: 1 }];
    expect(flinchAt(hits, 4.99)).toBeNull();
    expect(flinchAt(hits, 5)?.amount).toBe(0);
    expect(flinchAt(hits, 5.06)?.amount).toBeCloseTo(1, 2);
    expect(flinchAt(hits, 5 + FLINCH_TIME - 0.01)?.amount ?? 0).toBeLessThan(0.05);
    expect(flinchAt(hits, 5 + FLINCH_TIME + 0.01)).toBeNull();
  });
});

describe('melee on the rig', () => {
  it('third person: the weapon thrusts forward and across the body at the impact', () => {
    const rest = solveRig(sk, input());
    const hit = solveRig(sk, input({ weapon: { ...defaultRigInput().weapon, melee: MELEE_IMPACT } }));
    const wind = solveRig(sk, input({ weapon: { ...defaultRigInput().weapon, melee: MELEE_IMPACT * 0.55 } }));
    if (!rest.weapon || !hit.weapon || !wind.weapon) throw new Error('weapon');
    expect(hit.weapon.p[1] - rest.weapon.p[1]).toBeGreaterThan(0.08); // forward
    expect(hit.weapon.p[0]).toBeLessThan(rest.weapon.p[0] - 0.05); // across to the left
    expect(wind.weapon.p[1]).toBeLessThan(rest.weapon.p[1]); // drawn back first
    // the hands stay on the weapon
    expect(vdist(pivot(hit, 'RightHand'), hit.weapon.p)).toBeLessThan(0.15);
    // the upper body twists into the strike (left = +yaw), the head keeps facing the view
    const sh = (p: RigPose) => pivot(p, 'RightArm')[1] - pivot(p, 'LeftArm')[1];
    expect(sh(hit)).toBeGreaterThan(sh(rest) + 0.03);
  });

  it('first person: the viewmodel weapon thrusts out and cants, then returns', () => {
    const w = { ...defaultRigInput().weapon, ads: 0 };
    const motion = { bobX: 0, bobZ: 0, swayYaw: 0, swayPitch: 0, roll: 0 };
    const rest = solveViewmodel(sk, w, motion);
    const hit = solveViewmodel(sk, { ...w, melee: MELEE_IMPACT }, motion);
    const done = solveViewmodel(sk, { ...w, melee: 1 }, motion);
    if (!rest.weapon || !hit.weapon || !done.weapon) throw new Error('weapon');
    // the weapon goes out across to the left and rolls onto its side; ADS is dropped for the swing
    expect(hit.weapon.p[0]).toBeLessThan(rest.weapon.p[0] - 0.05);
    expect(Math.abs(hit.weapon.q[1])).toBeGreaterThan(0.2);
    expect(vdist(done.weapon.p, rest.weapon.p)).toBeLessThan(1e-3);
    const aimed = solveViewmodel(sk, { ...w, ads: 1, melee: MELEE_IMPACT }, motion);
    expect(vdist(aimed.weapon?.p ?? [0, 0, 0], hit.weapon.p)).toBeLessThan(1e-3);
  });

  it('is a pure function of swing progress (same input → same pose)', () => {
    const a = solveRig(sk, input({ weapon: { ...defaultRigInput().weapon, melee: 0.4 } }));
    const b = solveRig(sk, input({ weapon: { ...defaultRigInput().weapon, melee: 0.4 } }));
    expect(a).toEqual(b);
    expect(staticInput(input({ weapon: { ...defaultRigInput().weapon, melee: 0.4 } })).weapon.melee).toBe(-1);
  });

  it('flinch: the head snaps away from an attacker in front, sideways from one on the right', () => {
    const rest = solveRig(sk, input());
    const front = solveRig(sk, input({ flinch: { amount: 1, dir: 0 } }));
    const right = solveRig(sk, input({ flinch: { amount: 1, dir: Math.PI / 2 } }));
    expect(front.headTop[1]).toBeLessThan(rest.headTop[1] - 0.03);
    expect(right.headTop[0]).toBeLessThan(rest.headTop[0] - 0.02);
    // feet stay planted
    expect(pivot(front, 'LeftFoot')[2]).toBeCloseTo(sk.canon[B.LeftFoot][2], 2);
  });
});

describe('melee drive + mock events', () => {
  it('drives the attacker swing and the victim flinch from the round events', () => {
    const base = createMockRound(1);
    const t = 75;
    const round: RoundData = {
      ...base,
      events: [...base.events, { kind: 'melee', t, player: 0, victim: 6, hit: true }],
    };
    const tl = buildTimeline(round);
    const snapAt = (i: number) => ({
      ...base.players[i],
      index: i,
      alive: true,
      present: true,
      dbno: false,
      pos: [0, 0, 0] as Vec3,
      bodyQ: [0, 0, 0, 1] as [number, number, number, number],
      viewQ: [0, 0, 0, 1] as [number, number, number, number],
      zoom: 1,
      speed: 0,
    });
    const o = { dt: 0, snap: true, weapons: weaponIndex(round) };
    const atk = drivePlayer(round, tl, snapAt(0) as never, t, newDriveState(), o);
    expect(atk.input.weapon.melee).toBeCloseTo(MELEE_IMPACT);
    const vic = drivePlayer(round, tl, snapAt(6) as never, t + 0.06, newDriveState(), o);
    expect(vic.input.flinch?.amount).toBeGreaterThan(0.9);
    const dir = attackerDirection(round, 0, 6, t, 0);
    expect(vic.input.flinch?.dir).toBeCloseTo(dir);
    const later = drivePlayer(round, tl, snapAt(6) as never, t + 1, newDriveState(), o);
    expect(later.input.flinch).toBeNull();
  });

  it('mock melee events exist only for mock rounds, aimed at the nearest living opponent', () => {
    const round = createMockRound(1);
    expect(isMockRound(round)).toBe(true);
    const ev = mockMeleeEvents(round);
    expect(ev[0]).toMatchObject({ kind: 'melee', t: MOCK_MELEE_T, player: 0, hit: true });
    expect(round.players[ev[0].victim ?? 0].teamIndex).not.toBe(round.players[0].teamIndex);
    expect(mockMeleeEvents({ ...round, file: 'C:/x/R01.rec' })).toEqual([]);
  });
});
