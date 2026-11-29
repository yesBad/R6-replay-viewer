import { createMockRound, type GameEvent, type RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { getSceneAt } from '../playback/scene';
import { adsFromZoom, drivePlayer, newDriveState, weaponIndex } from './drive';
import { solveRig } from './rig';
import { resolveSkeleton } from './skeleton';
import { buildTimeline } from './timeline';

const VICTIM = 2;

function round(extra: GameEvent[]): RoundData {
  const base = createMockRound(1);
  // drop the mock's own events for the victim so only ours decide its state
  const events = base.events.filter((e) => !('victim' in e && e.victim === VICTIM));
  return { ...base, events: [...events, ...extra].sort((a, b) => a.t - b.t) };
}

function drive(r: RoundData, t: number, patch: { alive: boolean; dbno: boolean; deadFor?: number }) {
  const p = { ...getSceneAt(r, t).players[VICTIM], ...patch };
  return drivePlayer(r, buildTimeline(r), p, t, newDriveState(), {
    dt: 0,
    snap: true,
    weapons: weaponIndex(r),
  });
}

describe('drivePlayer', () => {
  const sk = resolveSkeleton();

  it('a player finished off while down stays on the floor (no stand-up before the fall)', () => {
    const r = round([
      { kind: 'dbno', t: 95, victim: VICTIM, by: 0 },
      { kind: 'kill', t: 97, killer: 0, victim: VICTIM, headshot: false, teamkill: false },
    ]);
    const d = drive(r, 97.05, { alive: false, dbno: false, deadFor: 0.05 });
    expect(d.input.dbno).toBe(1);
    expect(solveRig(sk, d.input).headTop[2]).toBeLessThan(0.7);
  });

  it('a player killed on their feet falls from standing', () => {
    const r = round([{ kind: 'kill', t: 97, killer: 0, victim: VICTIM, headshot: false, teamkill: false }]);
    const d = drive(r, 97.05, { alive: false, dbno: false, deadFor: 0.05 });
    expect(d.input.dbno).toBe(0);
    expect(solveRig(sk, d.input).headTop[2]).toBeGreaterThan(1.2);
  });

  it('a revived player who is later killed falls from standing', () => {
    const r = round([
      { kind: 'dbno', t: 80, victim: VICTIM, by: 0 },
      { kind: 'revive', t: 85, player: VICTIM },
      { kind: 'kill', t: 97, killer: 0, victim: VICTIM, headshot: false, teamkill: false },
    ]);
    expect(drive(r, 97.05, { alive: false, dbno: false, deadFor: 0.05 }).input.dbno).toBe(0);
  });
});

describe('unit 56: ADS weight from the replay zoom', () => {
  // Ash leaving a 2.5x ADS (Outback R02 shape): aimed 0.42, back to 0.981 at 47.75 s, hip after
  const times = [46.0, 46.25, 46.5, 46.75, 47.25, 47.5, 47.75, 48.0, 48.5];
  const zoom = [1, 0.98, 0.6, 0.42, 0.42, 0.7, 0.981, 1, 1];

  it('follows the zoom against the aimed zoom of the segment, without lag', () => {
    expect(adsFromZoom(times, zoom, 47.0)).toBeCloseTo(1, 6);
    expect(adsFromZoom(times, zoom, 47.5)).toBeCloseTo(0.3 / 0.58, 6);
    // unit 22's ramp said 0.75 here (three of the last four 50 ms samples below 0.98)
    expect(adsFromZoom(times, zoom, 47.75)).toBeCloseTo(0.019 / 0.58, 6);
    expect(adsFromZoom(times, zoom, 48.0)).toBe(0);
    // entering: the aimed zoom is found ahead of t
    expect(adsFromZoom(times, zoom, 46.5)).toBeCloseTo(0.4 / 0.58, 6);
  });

  it('uses each segment its own aimed zoom (a 1x sight aims at 0.9)', () => {
    const t2 = [...times, 49.0, 49.25, 49.5, 50.0];
    const z2 = [...zoom, 0.95, 0.9, 0.9, 1];
    expect(adsFromZoom(t2, z2, 49.0)).toBeCloseTo(0.5, 6);
    expect(adsFromZoom(t2, z2, 49.4)).toBeCloseTo(1, 6);
    expect(adsFromZoom([0, 1], [1, 1], 0.5)).toBe(0);
  });
});
