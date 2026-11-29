/**
 * Unit 68: holster / draw phases on the replay's weapon switches (seek-exact functions of t).
 */
import type { RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { smoothstep } from './math3';
import { buildTimeline } from './timeline';
import {
  DRAW_FADE,
  HOLSTER_SPAN,
  HOLSTER_SPAN_MAX,
  holsterStart,
  holsters,
  SWITCH_BLEND,
  type SwitchKey,
  switchPhaseAt,
  tpWeaponFlags,
  tpWeaponsHook,
} from './tpSwitch';

const sw: SwitchKey[] = [
  { t: 0, to: 'a', slot: 2, initial: true },
  { t: 10, to: 'b', slot: 3, fromSlot: 2 },
  { t: 20, to: 'a', slot: 2, fromSlot: 3, holsterAt: 19.5 },
  { t: 30, to: 'g', slot: 4, fromSlot: 2 },
  { t: 35, to: 'a', slot: 2, fromSlot: 4 },
];
const DUR = 0.833;
const dur = () => DUR;

describe('switch phases', () => {
  it('holsters weapon → weapon switches only', () => {
    expect(sw.map(holsters)).toEqual([false, true, true, false, false]);
    expect(holsterStart(sw[1])).toBeCloseTo(10 - HOLSTER_SPAN[3], 9);
    expect(holsterStart(sw[2])).toBe(19.5);
    // an empty-hand span longer than a holster (reinforcing, a drone in between) falls back to the median
    expect(
      holsterStart({ t: 30, to: 'a', slot: 2, fromSlot: 3, holsterAt: 30 - HOLSTER_SPAN_MAX - 0.01 }),
    ).toBeCloseTo(30 - HOLSTER_SPAN[2], 9);
    expect(
      holsterStart({ t: 30, to: 'a', slot: 2, fromSlot: 3, holsterAt: 30 - HOLSTER_SPAN_MAX + 0.01 }),
    ).toBeCloseTo(30 - HOLSTER_SPAN_MAX + 0.01, 9);
    expect(HOLSTER_SPAN).toEqual({ 2: 1.024, 3: 0.706 });
  });

  it('holster over the empty span, stretched; blended in over the machine transition', () => {
    const start = 10 - 0.706;
    expect(switchPhaseAt(sw, start - 0.01, dur)).toBeNull();
    const a = switchPhaseAt(sw, start + 0.05, dur);
    expect(a?.at).toBe(10);
    expect(a?.layers).toHaveLength(1);
    expect(a?.layers[0].role).toBe('holster');
    expect(a?.layers[0].slot).toBe(2);
    expect(a?.layers[0].u).toBeCloseTo(0.05 / 0.706, 9);
    expect(a?.layers[0].w).toBeCloseTo(smoothstep(0, SWITCH_BLEND, 0.05), 9);
    const b = switchPhaseAt(sw, 9.9, dur);
    expect(b?.layers[0].u).toBeCloseTo((9.9 - start) / 0.706, 9);
    expect(b?.layers[0].w).toBe(1);
  });

  it('draw from the switch: the holster end crossfades in 0.1 s, the end fades', () => {
    const c = switchPhaseAt(sw, 10.05, dur);
    expect(c?.layers.map((l) => [l.role, l.slot])).toEqual([
      ['holster', 2],
      ['draw', 3],
    ]);
    expect(c?.layers[0].u).toBe(1);
    expect(c?.layers[1].w).toBeCloseTo(0.5, 9);
    const d = switchPhaseAt(sw, 10.4, dur);
    expect(d?.layers).toEqual([{ role: 'draw', slot: 3, u: expect.closeTo(0.4, 9), w: 1 }]);
    const e = switchPhaseAt(sw, 10 + DUR - DRAW_FADE / 2, dur);
    expect(e?.layers[0].w).toBeCloseTo(0.5, 6);
    expect(switchPhaseAt(sw, 10 + DUR + 0.01, dur)).toBeNull();
  });

  it('the parser holster start wins; a gadget → weapon switch draws without a holster', () => {
    expect(switchPhaseAt(sw, 19.45, dur)).toBeNull();
    expect(switchPhaseAt(sw, 19.75, dur)?.layers[0].u).toBeCloseTo(0.5, 9);
    // weapon → gadget: none before it, none after (the item layer takes over)
    expect(switchPhaseAt(sw, 29.9, dur)).toBeNull();
    expect(switchPhaseAt(sw, 30.2, dur)).toBeNull();
    const g = switchPhaseAt(sw, 35.05, dur);
    expect(g?.layers).toEqual([{ role: 'draw', slot: 2, u: expect.closeTo(0.05, 9), w: 1 }]);
    // the round's first item: no draw
    expect(switchPhaseAt(sw, 0.2, dur)).toBeNull();
    // no draw clip: none
    expect(switchPhaseAt(sw, 10.4, () => undefined)).toBeNull();
  });

  it('a shot after the switch ends the draw (the gun is up)', () => {
    const shots = Float64Array.from([3, 10.3]);
    expect(switchPhaseAt(sw, 10.29, dur, shots)?.layers[0].w).toBe(1);
    expect(switchPhaseAt(sw, 10.35, dur, shots)?.layers[0].w).toBeCloseTo(0.5, 6);
    expect(switchPhaseAt(sw, 10.41, dur, shots)).toBeNull();
  });

  it('is a function of t alone (any query order)', () => {
    const ts = [10.3, 9.5, 20.1, 10.05, 35.4, 9.5, 10.3];
    const a = ts.map((t) => JSON.stringify(switchPhaseAt(sw, t, dur)));
    const b = [...ts].reverse().map((t) => JSON.stringify(switchPhaseAt(sw, t, dur)));
    expect(a).toEqual(b.reverse());
  });

  it('the flags hook sets booleans only', () => {
    expect(tpWeaponsHook({ switch: false }).switch).toBe(false);
    expect(tpWeaponsHook({ switch: 'x' as unknown as boolean }).switch).toBe(false);
    expect(tpWeaponsHook({ switch: true })).toEqual({
      switch: true,
      mirrorDamp: true,
      shield: true,
      reloadMirror: true,
    });
    expect(tpWeaponFlags.switch).toBe(true);
  });
});

describe('timeline switches', () => {
  it('keep the parser slot fields and a holster start when given', () => {
    const round = {
      players: [{}, {}],
      events: [
        { kind: 'weaponSwitch', t: 0, player: 0, to: 'a', slot: 2, initial: true },
        { kind: 'weaponSwitch', t: 5, player: 0, to: 'b', from: 'a', slot: 3, fromSlot: 2, holsterAt: 4.3 },
        { kind: 'weaponSwitch', t: 6, player: 1, to: 'c' },
      ],
      weapons: [],
      tracks: [],
    } as unknown as RoundData;
    const tl = buildTimeline(round);
    expect(tl.players[0].switches).toEqual([
      { t: 0, to: 'a', slot: 2, initial: true },
      { t: 5, to: 'b', slot: 3, fromSlot: 2, holsterAt: 4.3 },
    ]);
    expect(tl.players[1].switches).toEqual([{ t: 6, to: 'c' }]);
  });
});
