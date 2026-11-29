import { describe, expect, it } from 'vitest';
import type { FxSubFile } from './effect';
import { CURVE_CLASSES, KIND_EFFECT_SET } from './effectSet';
import { effectSetPayload, FixtureBytes, recordSource } from './fixture';
import {
  DETONATION_FIELDS,
  KIND_DETONATION,
  KIND_STATUS_EFFECT,
  readScreenEffect,
  readSetCurves,
  statusFadeTime,
} from './screen';

const DET = 0xd6_0000_0001n;
const STATUS = 0x9a_0000_0001n;
const SET = 0x59_0000_0001n;
const EMPTY_SET = 0x59_0000_0002n;

/** A status effect: a ref to `set`, then the `<Name>FadeByTimeStrengthModifier` block with `fade` (s). */
function statusPayload(set: bigint, fade?: number): Uint8Array {
  const w = new FixtureBytes().u32(KIND_STATUS_EFFECT).zeros(4).u64(set).zeros(4);
  if (fade === undefined) return w.zeros(16).done();
  for (const ch of 'StunFadeByTimeStrengthModifier') w.u8(ch.charCodeAt(0));
  // u64 of the block, u32 tag, 9 B, f32 value (13 B after the tag)
  return w.zeros(8).u32(0x808f658b).zeros(9).f32(fade).zeros(8).done();
}

function detonationPayload(inner: number, outer: number, status: bigint): Uint8Array {
  const w = new FixtureBytes().u32(KIND_DETONATION).pad(DETONATION_FIELDS.inner).f32(inner);
  return w.pad(DETONATION_FIELDS.outer).f32(outer).zeros(6).u64(status).zeros(4).done();
}

const SCREEN_CURVES = [
  { cls: CURVE_CLASSES.shaped, ticks: [0, 30, 120], values: [0, 1, 0.5] },
  { cls: CURVE_CLASSES.shaped, ticks: [0, 72, 336], values: [1, 1, 0] },
];

const records = (fade?: number) =>
  new Map<bigint, FxSubFile>([
    [DET, { kind: KIND_DETONATION, payload: detonationPayload(3, 15, STATUS) }],
    [STATUS, { kind: KIND_STATUS_EFFECT, payload: statusPayload(SET, fade) }],
    [SET, { kind: KIND_EFFECT_SET, payload: effectSetPayload({ curves: SCREEN_CURVES }) }],
    [EMPTY_SET, { kind: KIND_EFFECT_SET, payload: effectSetPayload({}) }],
  ]);

describe('screen effects (unit 59)', () => {
  it('reads the fade-by-time value after its tag', () => {
    expect(statusFadeTime(statusPayload(SET, 2.8))).toBeCloseTo(2.8, 4);
    expect(statusFadeTime(statusPayload(SET))).toBeUndefined();
    expect(statusFadeTime(statusPayload(SET, 400))).toBeUndefined(); // not a fade time
  });

  it('follows detonation → status effect → screen set and picks the 1 → 0 white-out curve', () => {
    const sc = readScreenEffect(recordSource(records(2.8)), 'stun', DET);
    expect(sc).toMatchObject({
      role: 'stun',
      detonation: DET.toString(),
      status: STATUS.toString(),
      set: SET.toString(),
      inner: 3,
      outer: 15,
      fadeTime: 2.8,
      curve: { t: [0, 0.6, 2.8], v: [1, 1, 0] },
    });
    expect(sc?.curves).toHaveLength(2);
    expect(sc?.curves[0].cls).toBe('b99ea01c');
  });

  it('keeps the effect without a fade block; undefined when a link or the radii are missing', () => {
    const src = recordSource(records());
    expect(readScreenEffect(src, 'stun', DET)?.fadeTime).toBeUndefined();
    expect(readScreenEffect(src, 'stun', STATUS)).toBeUndefined(); // not a detonation
    const bad = new Map(records(2.8));
    bad.set(DET, { kind: KIND_DETONATION, payload: detonationPayload(15, 3, STATUS) });
    expect(readScreenEffect(recordSource(bad), 'stun', DET)).toBeUndefined();
    const noStatus = new Map(records(2.8));
    noStatus.delete(STATUS);
    expect(readScreenEffect(recordSource(noStatus), 'stun', DET)).toBeUndefined();
  });

  it('lists the keyed curves of a set', () => {
    const src = recordSource(records());
    expect(readSetCurves(src, 'smoke', SET)).toEqual({
      role: 'smoke',
      set: SET.toString(),
      curves: [
        { cls: 'b99ea01c', t: [0, 0.25, 1], v: [0, 1, 0.5] },
        { cls: 'b99ea01c', t: [0, 0.6, 2.8], v: [1, 1, 0] },
      ],
    });
    expect(readSetCurves(src, 'smoke', EMPTY_SET)).toBeUndefined();
    expect(readSetCurves(src, 'smoke', DET)).toBeUndefined();
  });
});
