import { createMockRound, type GameEvent, type RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  buildTimeline,
  DEFAULT_SHOT_INTERVAL,
  dbnoSince,
  FLASH_TIME,
  flashAt,
  heldEntityAt,
  kick,
  lastShot,
  recoilAt,
  reloadAt,
  reloadDip,
  reviveSince,
  switchLower,
} from './timeline';

function roundWith(events: GameEvent[], patch?: (r: RoundData) => void): RoundData {
  const base = createMockRound(1);
  const r: RoundData = { ...base, events, tracks: base.tracks.map((t) => ({ ...t, ik: undefined })) };
  patch?.(r);
  return r;
}

describe('round timeline', () => {
  it('expands multi-round shots backwards from t (unit 02: t = last round)', () => {
    const r = roundWith([
      { kind: 'shot', t: 10, player: 0, count: 3, interval: 0.1 } as GameEvent,
      { kind: 'shot', t: 5, player: 0, count: 2 },
      { kind: 'shot', t: 7, player: 1, count: 1 },
      { kind: 'shot', t: 8, count: 1 }, // no player → ignored
      { kind: 'shot', t: 9, player: 99, count: 1 }, // out of range → ignored
    ]);
    const tl = buildTimeline(r);
    const s0 = Array.from(tl.players[0].shots);
    expect(s0).toHaveLength(5);
    expect(s0[0]).toBeCloseTo(5 - DEFAULT_SHOT_INTERVAL, 9);
    expect(s0[1]).toBe(5);
    expect(s0[2]).toBeCloseTo(9.8, 9);
    expect(s0[3]).toBeCloseTo(9.9, 9);
    expect(s0[4]).toBe(10);
    expect(Array.from(tl.players[1].shots)).toEqual([7]);
    expect(tl.players.slice(2).every((p) => p.shots.length === 0)).toBe(true);
  });

  it('builds reload spans from start/t/end, with fallbacks for t-only reloads', () => {
    const r = roundWith([
      { kind: 'reload', t: 20, player: 2, start: 18.5, end: 20.6 } as GameEvent,
      { kind: 'reload', t: 30, player: 2 },
    ]);
    const spans = buildTimeline(r).players[2].reloads;
    expect(spans[0]).toMatchObject({ start: 18.5, t: 20, end: 20.6 });
    expect(spans[1].start).toBeCloseTo(28.4, 9);
    expect(spans[1].end).toBeCloseTo(30.45, 9);
    expect(reloadAt(spans, 18)).toBeNull();
    expect(reloadAt(spans, 18.5)?.u).toBe(0);
    expect(reloadAt(spans, 20.6)?.u).toBe(1);
    expect(reloadAt(spans, 19.55)?.u).toBeCloseTo(0.5, 6);
    expect(reloadAt(spans, 25)).toBeNull();
    expect(reloadAt(spans, 29)?.span.t).toBe(30);
    // the dip is down mid-reload and up at both ends
    expect(reloadDip(0)).toBe(0);
    expect(reloadDip(0.5)).toBe(1);
    expect(reloadDip(1)).toBe(0);
  });

  it('unit 54: keeps the tactical flag and indexes hand throws (switch to a gadget at the spawn)', () => {
    const weapon = createMockRound(1).weapons[0].entityId;
    const r = roundWith([
      { kind: 'reload', t: 20, player: 2, tactical: true } as GameEvent,
      { kind: 'reload', t: 30, player: 2, tactical: false } as GameEvent,
      { kind: 'reload', t: 40, player: 2 },
      // hand throws: the replay switches to the gadget at the release (here 0.04 s before, 0.03 s after)
      { kind: 'weaponSwitch', t: 11.96, player: 1, to: 'gadget-1' },
      { kind: 'gadget', t: 12, action: 'throw', player: 1 },
      { kind: 'gadget', t: 80, action: 'throw', player: 1 },
      { kind: 'weaponSwitch', t: 80.03, player: 1, to: 'gadget-1' },
      // a launcher round (no switch), a switch to a weapon, a switch too early: not throws
      { kind: 'gadget', t: 50, action: 'throw', player: 1 },
      { kind: 'weaponSwitch', t: 59.98, player: 1, to: weapon },
      { kind: 'gadget', t: 60, action: 'throw', player: 1 },
      { kind: 'weaponSwitch', t: 69.5, player: 1, to: 'gadget-1' },
      { kind: 'gadget', t: 70, action: 'throw', player: 1 },
      { kind: 'gadget', t: 13, action: 'deploy', player: 1 },
      { kind: 'gadget', t: 14, action: 'throw' },
    ]);
    const tl = buildTimeline(r);
    expect(tl.players[2].reloads.map((s) => s.tactical)).toEqual([true, false, undefined]);
    expect(Array.from(tl.players[1].throws)).toEqual([12, 80]);
    expect(tl.players[0].throws.length).toBe(0);
  });

  it('indexes the killing blow per victim (first kill wins) and DBNO/revive windows', () => {
    const r = roundWith([
      { kind: 'kill', t: 50, killer: 1, victim: 6, headshot: true, teamkill: false },
      { kind: 'kill', t: 52, killer: 2, victim: 6, headshot: false, teamkill: false },
      { kind: 'dbno', t: 40, victim: 3 },
      { kind: 'revive', t: 45, player: 3 },
      { kind: 'dbno', t: 60, victim: 3 },
    ]);
    const tl = buildTimeline(r);
    expect(tl.deathBy.get(6)?.killer).toBe(1);
    expect(tl.kills.map((k) => k.t)).toEqual([50, 52]);
    const p3 = tl.players[3];
    expect(dbnoSince(p3, 39)).toBeUndefined();
    expect(dbnoSince(p3, 42)).toBeCloseTo(2, 9);
    expect(dbnoSince(p3, 50)).toBeUndefined();
    expect(reviveSince(p3, 50)).toBeCloseTo(5, 9);
    expect(dbnoSince(p3, 61)).toBeCloseTo(1, 9);
  });

  it('held weapon = latest weaponSwitch.to, else the IK held-right track', () => {
    const r = roundWith(
      [
        { kind: 'weaponSwitch', t: 10, player: 0, to: 'A' },
        { kind: 'weaponSwitch', t: 20, player: 0, from: 'A', to: 'B' },
      ],
      (rr) => {
        rr.tracks[1] = {
          ...rr.tracks[1],
          ik: {
            t: new Float32Array(0),
            lFoot: new Float32Array(0),
            rFoot: new Float32Array(0),
            held: [
              { t: 5, right: 'X' },
              { t: 8, left: 'L' },
              { t: 12, right: 'Y' },
            ],
          } as unknown as RoundData['tracks'][number]['ik'],
        };
      },
    );
    const tl = buildTimeline(r);
    expect(heldEntityAt(r, tl, 0, 5)).toBeUndefined();
    expect(heldEntityAt(r, tl, 0, 15)).toBe('A');
    expect(heldEntityAt(r, tl, 0, 20)).toBe('B');
    expect(heldEntityAt(r, tl, 1, 4)).toBeUndefined();
    expect(heldEntityAt(r, tl, 1, 9)).toBe('X');
    expect(heldEntityAt(r, tl, 1, 13)).toBe('Y');
    expect(heldEntityAt(r, tl, 2, 13)).toBeUndefined();
  });
});

describe('shot envelopes', () => {
  const shots = Float64Array.from([1, 1.08, 1.16, 5]);

  it('finds the last shot at or before t', () => {
    expect(lastShot(shots, 0.5)).toBeNull();
    expect(lastShot(shots, 1.1)).toMatchObject({ t: 1.08, index: 1 });
    expect(lastShot(shots, 1.1)?.age).toBeCloseTo(0.02, 9);
  });

  it('muzzle flash is full at the shot and gone after FLASH_TIME', () => {
    expect(flashAt(shots, 5)?.intensity).toBe(1);
    expect(flashAt(shots, 5 + FLASH_TIME / 2)?.intensity).toBeCloseTo(0.5, 9);
    expect(flashAt(shots, 5 + FLASH_TIME + 0.001)).toBeNull();
    expect(flashAt(shots, 4)).toBeNull();
  });

  it('recoil kicks after a shot, stacks over a burst, saturates and decays', () => {
    expect(kick(-0.01)).toBe(0);
    expect(kick(0.025)).toBeCloseTo(1, 9);
    expect(kick(0.4)).toBe(0);
    const single = recoilAt(Float64Array.from([5]), 5.025);
    const burst = recoilAt(shots, 1.185);
    expect(single).toBeGreaterThan(0.5);
    expect(burst).toBeGreaterThan(single);
    expect(burst).toBeLessThan(1);
    expect(recoilAt(shots, 4)).toBe(0);
  });

  it('weapon switches lower the weapon around the switch time only', () => {
    const sw = [{ t: 10 }];
    expect(switchLower(sw, 9)).toBe(0);
    expect(switchLower(sw, 10)).toBe(1);
    expect(switchLower(sw, 10.2)).toBeGreaterThan(0);
    expect(switchLower(sw, 10.5)).toBe(0);
  });
});
