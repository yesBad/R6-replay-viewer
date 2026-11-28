/**
 * Unit 49: locomotion clip measurement (planted-foot slide → speed / direction, left-foot lead phase,
 * ground) on a synthetic two-foot rig, and the clip table.
 */
import { crc32 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { AnimClip, ClipTrack } from './clip';
import { LOCO_TABLE, measureLocoClip, wrapDeg } from './locomotion';
import type { PoseRig } from './sheet';

const rig: PoseRig = {
  hash: ['Hips', 'LeftFoot', 'RightFoot'].map((n) => crc32(n) >>> 0),
  name: ['Hips', 'LeftFoot', 'RightFoot'],
  parent: [-1, 0, 0],
  t: [
    [0, 0, 0.9],
    [-0.1, 0, -0.8],
    [0.1, 0, -0.8],
  ],
  q: [
    [0, 0, 0, 1],
    [0, 0, 0, 1],
    [0, 0, 0, 1],
  ],
};

/**
 * One foot's cycle (1 s): planted half sliding from +stride/2 to −stride/2 along `axis` (x or y), then a
 * lifted swing back. `shift` starts the right foot half a cycle later.
 */
function footTrack(name: string, x: number, axis: 0 | 1, sign: number, shift: boolean): ClipTrack {
  const keys: [number, number, number][] = [
    [0, 0.3, -0.8],
    [60, -0.3, -0.8],
    [66, -0.25, -0.7],
    [114, 0.25, -0.7],
    [120, 0.3, -0.8],
  ];
  const at = (tick: number): [number, number] => {
    for (let i = 0; i + 1 < keys.length; i++) {
      const [a, ya, za] = keys[i];
      const [b, yb, zb] = keys[i + 1];
      if (tick >= a && tick <= b) {
        const u = (tick - a) / (b - a);
        return [ya + (yb - ya) * u, za + (zb - za) * u];
      }
    }
    return [keys[0][1], keys[0][2]];
  };
  const ticks: number[] = [];
  const values: number[] = [];
  for (let k = 0; k <= 120; k += 2) {
    const [s, z] = at(shift ? (k + 60) % 120 : k);
    const v = [x, 0, z];
    v[axis] = axis === 0 ? x + sign * s : sign * s;
    ticks.push(k);
    values.push(...v);
  }
  return {
    bone: crc32(name) >>> 0,
    code: 4,
    kind: 'pos',
    ticks: Uint16Array.from(ticks),
    values: Float64Array.from(values),
    stored: ticks.length,
  };
}

function walk(axis: 0 | 1, sign: number): AnimClip {
  return {
    duration: 1,
    hash: 0,
    rate: 1,
    setMode: 0,
    setWords: 0,
    trackHash: 0,
    layout: { trackList: 0, listEnd: 0, blocks: 0, sets: 0 },
    tracks: [footTrack('LeftFoot', -0.1, axis, sign, false), footTrack('RightFoot', 0.1, axis, sign, true)],
  };
}

describe('locomotion clip measurement', () => {
  it('speed and direction from the planted foot slide (in-place cycle), lead phase, ground', () => {
    const m = measureLocoClip(rig, walk(1, 1));
    // the planted foot slides back 0.6 m in 0.5 s → travel forward at 1.2 m/s
    expect(Math.abs(m.speed - 1.2)).toBeLessThan(0.1);
    expect(Math.abs(m.dir)).toBeLessThan(3);
    // the left foot leads furthest at the start of its stance
    expect(Math.min(m.lead, 1 - m.lead)).toBeLessThan(0.03);
    expect(m.ground).toBeCloseTo(0.1, 2);
    expect(m.hips).toBeCloseTo(0.9, 3);
  });

  it('a planted foot sliding toward −X travels right (+90°); the lead follows the travel direction', () => {
    expect(measureLocoClip(rig, walk(0, 1)).dir).toBeCloseTo(90, 0);
    const back = measureLocoClip(rig, walk(1, -1));
    expect(Math.abs(back.dir)).toBeGreaterThan(177);
    // backpedalling, the left foot is furthest back (leading the travel) at the start of its stance
    expect(Math.min(back.lead, 1 - back.lead)).toBeLessThan(0.03);
  });

  it('wraps degrees into (−180, 180]', () => {
    expect(wrapDeg(190)).toBe(-170);
    expect(wrapDeg(-180)).toBe(180);
    expect(wrapDeg(540)).toBe(180);
    expect(wrapDeg(-45)).toBe(-45);
  });

  it('table: an idle per set, unique clips, cycles with plausible speeds', () => {
    const uids = new Set(LOCO_TABLE.map((e) => e.uid));
    expect(uids.size).toBe(LOCO_TABLE.length);
    for (const set of ['stand', 'crouch', 'prone'] as const)
      expect(LOCO_TABLE.filter((e) => e.set === set && e.gait === 'idle')).toHaveLength(1);
    for (const e of LOCO_TABLE) {
      if (e.gait === 'idle') expect(e.speed).toBe(0);
      else expect(e.speed).toBeGreaterThan(0.3);
      expect(wrapDeg(e.dir)).toBe(e.dir);
    }
  });
});
