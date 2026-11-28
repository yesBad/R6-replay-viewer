import { createMockRound, type RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { formatClock } from '../../ui';
import { getSceneAt } from '../playback/scene';
import {
  casterCardsModel,
  clockModel,
  crosshairModel,
  DEFUSER_SECONDS,
  defuserRemaining,
  fpvModel,
  healthOf,
  KILLFEED_TTL,
  killFeedModel,
  topBarModel,
} from './model';
import { deepEqual } from './useStable';

const round = createMockRound(1);
const at = (t: number, r: RoundData = round) => getSceneAt(r, t);

describe('clock', () => {
  it('counts the prep and action phases', () => {
    const prep = clockModel(round, at(30));
    expect(prep.mode).toBe('prep');
    expect(formatClock(prep.seconds)).toBe('0:15');
    const action = clockModel(round, at(50));
    expect(action.mode).toBe('action');
    expect(formatClock(action.seconds)).toBe('2:55');
  });

  it('shows planting, then the defuser countdown after the plant', () => {
    expect(clockModel(round, at(152)).mode).toBe('planting');
    const c = clockModel(round, at(158));
    expect(c.mode).toBe('defuser');
    expect(c.seconds).toBeCloseTo(44, 3);
    expect(c.label).toMatch(/defuser planted/i);
    expect(clockModel(round, at(200)).mode).toBe('defusing');
    expect(clockModel(round, at(200)).urgent).toBe(true);
  });

  it('settles on "defuser disabled" after the defuse', () => {
    const c = clockModel(round, at(202.5));
    expect(c.mode).toBe('defused');
    expect(c.urgent).toBe(false);
  });

  it('falls back to 45 s from plant completion without a clock track', () => {
    const noClock: RoundData = { ...round, clock: undefined };
    expect(defuserRemaining(noClock, 160)).toBeCloseTo(DEFUSER_SECONDS - 3);
    expect(defuserRemaining(noClock, 100)).toBeUndefined();
    const c = clockModel(noClock, at(170, noClock));
    expect(c.mode).toBe('defuser');
    expect(c.seconds).toBeCloseTo(32);
    // action clock from phases when no clock track: 180 s from action start
    expect(clockModel(noClock, at(60, noClock)).seconds).toBeCloseTo(165);
  });
});

describe('kill feed', () => {
  it('shows the headshot kill at 70 and not before', () => {
    expect(killFeedModel(round, 69.9, 0)).toHaveLength(0);
    const rows = killFeedModel(round, 72, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      headshot: true,
      teamkill: false,
      weapon: 'MPX',
      mine: false,
      opacity: 1,
    });
    expect(rows[0].killer?.index).toBe(5);
    expect(rows[0].killer?.team).toBe(1);
    expect(rows[0].victim.index).toBe(1);
  });

  it('fades rows out and drops them after the TTL', () => {
    const fading = killFeedModel(round, 70 + KILLFEED_TTL - 0.5, 0);
    expect(fading[0].opacity).toBeGreaterThan(0);
    expect(fading[0].opacity).toBeLessThan(1);
    expect(killFeedModel(round, 70 + KILLFEED_TTL + 0.01, 0)).toHaveLength(0);
  });

  it('flags team kills and rows involving the followed player', () => {
    const tk = killFeedModel(round, 111, 0).find((k) => k.victim.index === 9);
    expect(tk?.teamkill).toBe(true);
    expect(killFeedModel(round, 83, 0)[0].mine).toBe(true);
  });
});

describe('top bar', () => {
  it('splits teams, marks sides and life states', () => {
    const m = topBarModel(round, at(96), 0);
    expect(m.teams[0].map((s) => s.index)).toEqual([0, 1, 2, 3, 4]);
    expect(m.teams[1].map((s) => s.index)).toEqual([5, 6, 7, 8, 9]);
    expect(m.sides).toEqual(['attack', 'defense']);
    expect(m.teams[0][1].state).toBe('dead');
    expect(m.teams[0][2].state).toBe('dbno');
    expect(m.teams[0][0].followed).toBe(true);
    expect(m.round).toBe('Round 5');
    expect(m.winner).toBeUndefined();
  });

  it('before/after the kill at 70', () => {
    expect(topBarModel(round, at(69), 0).teams[0][1].state).toBe('alive');
    expect(topBarModel(round, at(71), 0).teams[0][1].state).toBe('dead');
  });

  it('announces the winner after the round end', () => {
    const m = topBarModel(round, at(204), 0);
    expect(m.winner).toEqual({ team: 1, name: 'Team B', reason: 'Defuser disabled' });
  });
});

describe('caster cards', () => {
  it('counts kills so far and shows objective / device state', () => {
    const planting = casterCardsModel(round, at(152), 0);
    expect(planting[3].objective).toBe('planting');
    const defusing = casterCardsModel(round, at(200), 7);
    expect(defusing[7].objective).toBe('defusing');
    expect(defusing[7].followed).toBe(true);
    expect(defusing[0].kills).toBe(2);
    expect(defusing[8].kills).toBe(0); // the 110 s kill is a team kill
    expect(casterCardsModel(round, at(20), 0)[0].viewing).toBe('drone');
  });
});

describe('first-person HUD', () => {
  it('reports weapon, ammo and indicators', () => {
    const m = fpvModel(round, at(50), 0);
    expect(m?.weapon).toMatchObject({ name: '556XI', magazine: 30, reserve: 150, low: false });
    expect(m?.stance).toBe(0);
    expect(fpvModel(round, at(122), 0)?.lean).toBe(1);
    expect(fpvModel(round, at(81.5), 0)?.ads).toBe(true);
    expect(fpvModel(round, at(88), 9)?.stance).toBe(2);
    expect(fpvModel(round, at(20), 0)?.viewing).toBe('drone');
  });

  it('handles DBNO and elimination', () => {
    const down = fpvModel(round, at(96), 2);
    expect(down?.state).toBe('dbno');
    expect(down?.hpText).toBe('10');
    const dead = fpvModel(round, at(72), 1);
    expect(dead?.state).toBe('dead');
    expect(dead?.killedBy).toEqual({ name: 'MockFoxtrot', team: 1, headshot: true });
  });

  it('normalises raw and missing health', () => {
    expect(healthOf({ alive: true, dbno: false, hp: 0.7 })).toEqual({ frac: 0.7, text: '70' });
    expect(healthOf({ alive: true, dbno: false, hp: 120 })).toEqual({ frac: 1, text: '120' });
    expect(healthOf({ alive: true, dbno: false, hp: undefined }).text).toBe('—');
    expect(healthOf({ alive: false, dbno: false, hp: 1 })).toEqual({ frac: 0, text: '0' });
  });

  it('crosshair follows mode, life and device viewing', () => {
    expect(crosshairModel(at(50), 0, 'fpv').visible).toBe(true);
    expect(crosshairModel(at(50), 0, 'fpv').gap).toBeGreaterThan(4); // moving
    expect(crosshairModel(at(50), 0, 'overhead').visible).toBe(false);
    expect(crosshairModel(at(20), 0, 'fpv').visible).toBe(false); // viewing a drone
    expect(crosshairModel(at(72), 1, 'fpv').visible).toBe(false); // dead
    // aiming down sights: first person looks through the weapon sight (no HUD crosshair), third person a dot
    expect(crosshairModel(at(81.5), 0, 'fpv').visible).toBe(false);
    expect(crosshairModel(at(81.5), 0, 'fpv').ads).toBe(false);
    expect(crosshairModel(at(81.5), 0, 'follow3p').ads).toBe(true);
  });
});

describe('model stability', () => {
  it('rebuilt models are deep-equal between ticks when nothing visible changed', () => {
    expect(deepEqual(topBarModel(round, at(100.31), 0), topBarModel(round, at(100.42), 0))).toBe(true);
    expect(deepEqual(topBarModel(round, at(100.2), 0), topBarModel(round, at(101.2), 0))).toBe(false);
    expect(deepEqual(killFeedModel(round, 71.1, 0), killFeedModel(round, 71.2, 0))).toBe(true);
  });
});
