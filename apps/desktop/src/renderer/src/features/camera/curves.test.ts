import { quatFromYawPitch, yawPitchFromQuat } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  buildEaseKeys,
  catmullRomCentripetal,
  evalEaseKeys,
  type HoldRule,
  holdFactor,
  nominalTick,
  sampleQuatHold,
  sampleScalarHold,
  sampleVec3Smooth,
} from './curves';

const RULE: HoldRule = { holdGap: 0.25, tick: 0.035, cutDist: 3 };

describe('Catmull-Rom (centripetal)', () => {
  it('interpolates its control points and stays on a straight line', () => {
    const p0: [number, number, number] = [0, 0, 0];
    const p1: [number, number, number] = [1, 0, 0];
    const p2: [number, number, number] = [2, 0, 0];
    const p3: [number, number, number] = [3, 0, 0];
    expect(catmullRomCentripetal(p0, p1, p2, p3, 0)).toEqual([1, 0, 0]);
    const end = catmullRomCentripetal(p0, p1, p2, p3, 1);
    expect(end[0]).toBeCloseTo(2, 9);
    const mid = catmullRomCentripetal(p0, p1, p2, p3, 0.5);
    expect(mid[0]).toBeCloseTo(1.5, 9);
    expect(mid[1]).toBeCloseTo(0, 9);
  });

  it('rounds a sharp corner with bounded overshoot and no loop', () => {
    // L-shaped path: +X then +Y, 10 cm spacing
    const times = Float32Array.from([0, 0.035, 0.07, 0.105]);
    const pos = Float32Array.from([0, 0, 0, 0.1, 0, 0, 0.1, 0.1, 0, 0.1, 0.2, 0]);
    let prevY = -1;
    for (let t = 0.0351; t <= 0.0699; t += 0.002) {
      const p = sampleVec3Smooth(times, pos, t, RULE) ?? [0, 0, 0];
      expect(p[0]).toBeLessThan(0.1 + 0.01); // < 10 % of the segment
      expect(p[1]).toBeGreaterThan(prevY); // monotone along the second leg: no loop
      prevY = p[1];
    }
  });
});

describe('hold rule', () => {
  it('holds across a long gap and moves during the last tick', () => {
    const times = Float32Array.from([0, 2, 2.035]);
    const pos = Float32Array.from([0, 0, 0, 1, 0, 0, 1.1, 0, 0]);
    expect(sampleVec3Smooth(times, pos, 1, RULE)?.[0]).toBe(0);
    expect(sampleVec3Smooth(times, pos, 1.96, RULE)?.[0]).toBe(0);
    expect(sampleVec3Smooth(times, pos, 2 - 0.0175, RULE)?.[0]).toBeCloseTo(0.5, 3);
    expect(sampleVec3Smooth(times, pos, 2, RULE)?.[0]).toBeCloseTo(1, 6);
    expect(holdFactor(0.1, 0, 0.2, RULE)).toBeCloseTo(0.5, 9);
    expect(sampleScalarHold(times, Float32Array.from([1, 0.5, 0.5]), 1, RULE)).toBe(1);
  });

  it('cuts teleports instead of sliding through walls', () => {
    const times = Float32Array.from([0, 0.035]);
    const pos = Float32Array.from([0, 0, 0, 10, 0, 0]);
    expect(sampleVec3Smooth(times, pos, 0.03, RULE)?.[0]).toBe(0);
    expect(sampleVec3Smooth(times, pos, 0.036, RULE)?.[0]).toBe(10);
  });

  it('slerps rotations, holding still gaps (a flick stays a flick)', () => {
    const a = quatFromYawPitch(0);
    const b = quatFromYawPitch(Math.PI / 2);
    const times = Float32Array.from([0, 0.035, 1.5]);
    const q = Float32Array.from([...a, ...a, ...b]);
    expect(yawPitchFromQuat(sampleQuatHold(times, q, 1.0, RULE) ?? a).yaw).toBeCloseTo(0, 6);
    const near = yawPitchFromQuat(sampleQuatHold(times, q, 1.5 - 0.0175, RULE) ?? a).yaw;
    expect(near).toBeCloseTo(Math.PI / 4, 3);
    // short gaps interpolate normally
    const t2 = Float32Array.from([0, 0.1]);
    const q2 = Float32Array.from([...a, ...b]);
    expect(yawPitchFromQuat(sampleQuatHold(t2, q2, 0.05, RULE) ?? a).yaw).toBeCloseTo(Math.PI / 4, 3);
  });

  it('estimates the nominal tick', () => {
    const t = Float32Array.from({ length: 50 }, (_, i) => i / 28.6);
    expect(nominalTick(t)).toBeCloseTo(1 / 28.6, 4);
    expect(nominalTick(Float32Array.from([0]))).toBeCloseTo(1 / 28.6, 4);
  });
});

describe('eased keys', () => {
  it('eases to each target and chains rapid changes without popping', () => {
    const k = buildEaseKeys(1.62, [
      { t: 10, target: 1.12, dur: 0.25 },
      { t: 10.1, target: 1.62, dur: 0.25 },
    ]);
    expect(evalEaseKeys(k, 9)).toBeCloseTo(1.62, 6);
    const at = evalEaseKeys(k, 10.1);
    expect(at).toBeLessThan(1.62);
    expect(at).toBeGreaterThan(1.12);
    // continuous at the second key
    expect(Math.abs(evalEaseKeys(k, 10.1 - 1e-4) - at)).toBeLessThan(1e-3);
    expect(evalEaseKeys(k, 11)).toBeCloseTo(1.62, 6);
  });
});
