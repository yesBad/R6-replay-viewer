import { describe, expect, it } from 'vitest';
import { MOCK_FLOORS } from '../mock/layout';
import { floorForZIn } from './floors';
import { quatForward, quatFromYawPitch, yawPitchFromQuat } from './quat';
import { sampleTrack } from './track';
import { quatWorldToThree, worldToThree } from './worldToThree';

describe('math conventions', () => {
  it('yaw 0 faces +Y, CCW from above', () => {
    const f0 = quatForward(quatFromYawPitch(0));
    expect(f0[1]).toBeCloseTo(1);
    const f90 = quatForward(quatFromYawPitch(Math.PI / 2));
    expect(f90[0]).toBeCloseTo(-1); // +90° CCW → -X
    const q = quatFromYawPitch(0.7, -0.2);
    const yp = yawPitchFromQuat(q);
    expect(yp.yaw).toBeCloseTo(0.7);
    expect(yp.pitch).toBeCloseTo(-0.2);
  });
  it('worldToThree maps Z-up to Y-up', () => {
    expect(worldToThree([1, 2, 3])).toEqual([1, 3, -2]);
    const q = quatWorldToThree([0, 0, 0, 1]);
    expect(q[3]).toBe(1);
  });
  it('sampleTrack interpolates and holds', () => {
    const t = Float32Array.from([0, 1, 2]);
    const v = Float32Array.from([0, 10, 20]);
    const out = [0];
    sampleTrack(t, v, 1, 0.5, out);
    expect(out[0]).toBeCloseTo(5);
    sampleTrack(t, v, 1, 5, out);
    expect(out[0]).toBeCloseTo(20);
  });
  it('floorForZ with hysteresis', () => {
    expect(floorForZIn(MOCK_FLOORS, 0)).toBe('1F');
    expect(floorForZIn(MOCK_FLOORS, 3.4)).toBe('2F');
    expect(floorForZIn(MOCK_FLOORS, 2.4, '1F')).toBe('1F');
    expect(floorForZIn(MOCK_FLOORS, 2.7, '1F')).toBe('2F');
    expect(floorForZIn(MOCK_FLOORS, -40)).toBe('B');
  });
});
