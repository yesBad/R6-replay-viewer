import { createMockRound, type GameEvent, type RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { getSceneAt } from '../playback/scene';
import { drivePlayer, newDriveState, weaponIndex } from './drive';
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
