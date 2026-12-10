import type { DeviceTrack, SoundLayer, SoundRtpc } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  deadLayer,
  drivenLayer,
  droneInputs,
  evalCurve,
  hpfHz,
  liveLayers,
  loopRtpcFlagState,
  loopRtpcFlags,
  lpfHz,
  lpfValue,
  setLoopRtpcFlags,
  shapeLayer,
} from './loopRtpc';

/** A drone track sampled at 30 Hz from `pos(t)` over [t0, t1]. */
function track(pos: (t: number) => [number, number, number], t0 = 0, t1 = 10): DeviceTrack {
  const ts: number[] = [];
  const ps: number[] = [];
  for (let t = t0; t <= t1 + 1e-9; t += 1 / 30) {
    ts.push(t);
    ps.push(...pos(t));
  }
  return { entityId: 'd1', kind: 'drone', t: new Float32Array(ts), pos: new Float32Array(ps), spawn: t0 };
}

describe('loopRtpc curves (unit 131)', () => {
  it('evaluates curves linearly, held beyond the ends, or stepped', () => {
    const c: [number, number][] = [
      [10, 0],
      [30, 1],
      [200, 1],
    ];
    expect(evalCurve(c, 0)).toBe(0);
    expect(evalCurve(c, 20)).toBeCloseTo(0.5, 6);
    expect(evalCurve(c, 500)).toBe(1);
    expect(evalCurve(c, 20, true)).toBe(0);
    expect(evalCurve([], 1)).toBe(0);
  });

  it('multiplies volume and blend factors, adds pitch and filters; a parameter without an input sits at 0', () => {
    const curves: SoundRtpc[] = [
      {
        gp: 1,
        input: 'drone.velocity',
        param: 'blend',
        points: [
          [10, 0],
          [30, 1],
        ],
      },
      {
        gp: 1,
        input: 'drone.velocity',
        param: 'volume',
        points: [
          [0, 0],
          [50, 1],
        ],
      },
      {
        gp: 1,
        input: 'drone.velocity',
        param: 'pitch',
        points: [
          [0, -700],
          [50, 139],
        ],
      },
      {
        gp: 2,
        input: 'drone.rpm',
        param: 'lpf',
        points: [
          [0, 38],
          [1, 6],
        ],
      },
      {
        gp: 3,
        param: 'hpf',
        points: [
          [0, 15],
          [1, 0],
        ],
      },
    ];
    const idle = shapeLayer(curves, { 'drone.velocity': 0, 'drone.rpm': 0 });
    expect(idle.gain).toBe(0);
    const cruise = shapeLayer(curves, { 'drone.velocity': 30, 'drone.rpm': 0.5 });
    expect(cruise.gain).toBeCloseTo(0.6, 6);
    expect(cruise.cents).toBeCloseTo(-700 + (839 * 30) / 50, 6);
    expect(cruise.lpf).toBeCloseTo(22, 6);
    expect(cruise.hpf).toBe(15);
  });

  it('finds layers a held parameter mutes (first person, barbed wire) and layers that are driven', () => {
    const firstPerson: SoundRtpc[] = [
      {
        gp: 686111808,
        param: 'volume',
        points: [
          [0, 0],
          [0.4987, 1],
          [1, 1],
        ],
      },
      {
        gp: 1,
        input: 'drone.rpm',
        param: 'volume',
        points: [
          [0, 0],
          [1, 1],
        ],
      },
    ];
    const thirdPerson: SoundRtpc[] = [
      {
        gp: 686111808,
        param: 'volume',
        points: [
          [0, 1],
          [0.509, 0],
        ],
      },
      {
        gp: 1,
        input: 'drone.velocity',
        param: 'volume',
        points: [
          [0, 0],
          [15, 1],
        ],
      },
    ];
    expect(deadLayer(firstPerson)).toBe(true);
    expect(deadLayer(thirdPerson)).toBe(false); // silent when idle, but driven: not dead
    expect(deadLayer(undefined)).toBe(false);
    expect(drivenLayer(thirdPerson)).toBe(true);
    expect(drivenLayer([{ gp: 9, param: 'pitch', points: [[0, 0]] }])).toBe(false);
    // loops drop the dead layers (switch on), one-shots and the switch off keep them all
    const layers: SoundLayer[] = [
      { mediaId: 1, kind: 'vorbis', gainDb: 0, pitchCents: 0, delayMs: 0, loop: true, rtpc: firstPerson },
      { mediaId: 2, kind: 'vorbis', gainDb: 0, pitchCents: 0, delayMs: 0, loop: true, rtpc: thirdPerson },
      { mediaId: 3, kind: 'vorbis', gainDb: 0, pitchCents: 0, delayMs: 0, loop: true },
    ];
    expect(liveLayers(layers, true).map((l) => l.mediaId)).toEqual([2, 3]);
    expect(liveLayers(layers, false)).toBe(layers);
    setLoopRtpcFlags({ soundRtpc: false });
    expect(liveLayers(layers, true)).toBe(layers);
    setLoopRtpcFlags({ reset: true });
  });

  it('maps Wwise filter values to cut-offs and back', () => {
    expect(lpfHz(0)).toBe(20000);
    expect(lpfHz(10)).toBeCloseTo(10000, 6);
    expect(lpfValue(10000)).toBeCloseTo(10, 6);
    expect(lpfValue(undefined)).toBe(0);
    expect(hpfHz(0)).toBe(0);
    expect(hpfHz(10)).toBeCloseTo(40, 6);
  });
});

describe('droneInputs (unit 131)', () => {
  it('reads velocity, RPM and stick from a drone driving at 3 m/s', () => {
    const tr = track((t) => [3 * t, 0, 0]);
    const v = droneInputs(tr, 5);
    expect(v['drone.velocity']).toBeCloseTo(30, 3);
    expect(v['drone.rpm']).toBeCloseTo(0.75, 3);
    expect(v['drone.yaxis']).toBeCloseTo(0.75, 3);
    expect(v['drone.slope']).toBe(0);
  });

  it('is zero when parked, before the track and after it', () => {
    const parked = track(() => [1, 2, 0]);
    expect(droneInputs(parked, 5)['drone.velocity']).toBe(0);
    const tr = track((t) => [3 * t, 0, 0], 2, 6);
    expect(droneInputs(tr, 1)['drone.velocity']).toBe(0);
    expect(droneInputs(tr, 9)['drone.rpm']).toBe(0);
  });

  it('turns a climb into slope and caps a throw at the curve range', () => {
    const climb = track((t) => [2 * t, 0, 2 * t * Math.tan(Math.PI / 12)]);
    expect(droneInputs(climb, 5)['drone.slope']).toBeCloseTo(0.5, 2);
    const thrown = track((t) => [30 * t, 0, 0]);
    const v = droneInputs(thrown, 5);
    expect(v['drone.velocity']).toBe(200);
    expect(v['drone.rpm']).toBe(1);
  });
});

describe('soundRtpc switch', () => {
  it('sets, reports and resets, moving the epoch on every change', () => {
    const e0 = loopRtpcFlags.epoch;
    setLoopRtpcFlags({ soundRtpc: false });
    expect(loopRtpcFlagState()).toEqual({ soundRtpc: false });
    expect(loopRtpcFlags.epoch).toBe(e0 + 1);
    setLoopRtpcFlags({ soundRtpc: false });
    expect(loopRtpcFlags.epoch).toBe(e0 + 1);
    setLoopRtpcFlags({ reset: true });
    expect(loopRtpcFlags.on).toBe(true);
    expect(loopRtpcFlags.epoch).toBe(e0 + 2);
  });
});
