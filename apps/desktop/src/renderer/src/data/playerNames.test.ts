import { createMockLibrary, createMockMatchDetail, createMockRound } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { getSceneAt } from '../features/playback/scene';
import { playerSlots } from '../features/playback/slots';
import { buildMarkers } from '../features/player/markers';
import {
  applyPlayerNames,
  playerLabels,
  setPlayerNamesHidden,
  teamPlayerLabel,
  trackPlayerNames,
  useNamesState,
} from './playerNames';

describe('player name labels', () => {
  it('numbers each team in header order (the follow-key order)', () => {
    expect(teamPlayerLabel(0, 0)).toBe('Blue 1');
    expect(teamPlayerLabel(1, 4)).toBe('Orange 5');
    expect(playerLabels([{ teamIndex: 1 }, { teamIndex: 0 }, { teamIndex: 1 }, { teamIndex: 0 }])).toEqual([
      'Orange 1',
      'Blue 1',
      'Orange 2',
      'Blue 2',
    ]);
    const round = createMockRound(3);
    const labels = playerLabels(round.players);
    // key 1 → "Blue 1" … key 6 → "Orange 1"
    expect(playerSlots(round).map((i) => labels[i])).toEqual([
      ...[1, 2, 3, 4, 5].map((n) => `Blue ${n}`),
      ...[1, 2, 3, 4, 5].map((n) => `Orange ${n}`),
    ]);
  });
});

describe('applyPlayerNames: round', () => {
  it('replaces every player name and the team names, and restores them', () => {
    const round = createMockRound(1);
    round.header.teamNames = ['Some Team', 'Other Team'];
    const real = round.players.map((p) => p.name);
    applyPlayerNames(round, true);
    expect(round.players.map((p) => p.name)).toEqual(playerLabels(round.players));
    expect(round.header.teamNames).toEqual(['', '']);
    // views read names through the snapshot and the timeline markers
    const snap = getSceneAt(round, round.duration / 2);
    expect(snap.players.map((p) => p.name)).toEqual(playerLabels(round.players));
    const tips = JSON.stringify(buildMarkers(round));
    for (const n of real) expect(tips).not.toContain(n);
    // idempotent
    applyPlayerNames(round, true);
    expect(round.players[0].name).toMatch(/^(Blue|Orange) \d$/);
    applyPlayerNames(round, false);
    expect(round.players.map((p) => p.name)).toEqual(real);
    expect(round.header.teamNames).toEqual(['Some Team', 'Other Team']);
    expect(JSON.stringify(buildMarkers(round))).toContain(real[0]);
  });
});

describe('applyPlayerNames: match', () => {
  it('leaves no real name anywhere in a match detail (roster, recording player, stats)', () => {
    const lib = createMockLibrary();
    const m = createMockMatchDetail(lib[0].matchId);
    if (!m) throw new Error('mock match missing');
    const real = new Set([
      ...m.players.map((p) => p.name),
      ...(m.stats?.players.map((p) => p.name) ?? []),
      ...(m.recordingPlayer ? [m.recordingPlayer.name] : []),
    ]);
    expect(real.size).toBeGreaterThan(0);
    applyPlayerNames(m, true);
    const json = JSON.stringify(m);
    for (const n of real) expect(json).not.toContain(`"${n}"`);
    // the same player gets the same label in the roster and in the stats
    const byProfile = new Map(m.players.map((p) => [p.profileId, p.name]));
    for (const s of m.stats?.players ?? []) {
      const roster = byProfile.get(s.profileId);
      if (roster) expect(s.name).toBe(roster);
    }
    const rec = m.players.find((p) => p.playerId === m.recordingPlayer?.playerId);
    if (rec) expect(m.recordingPlayer?.name).toBe(rec.name);
    applyPlayerNames(m, false);
    expect(m.players.every((p) => real.has(p.name))).toBe(true);
    if (m.recordingPlayer) expect(real.has(m.recordingPlayer.name)).toBe(true);
  });
});

describe('live setting', () => {
  it('relabels tracked data on toggle and bumps the version', () => {
    const round = trackPlayerNames(createMockRound(2));
    const real = round.players.map((p) => p.name);
    const v0 = useNamesState.getState().version;
    setPlayerNamesHidden(true);
    expect(useNamesState.getState().version).toBe(v0 + 1);
    expect(round.players.map((p) => p.name)).toEqual(playerLabels(round.players));
    // data loaded while hidden comes in hidden
    const late = trackPlayerNames(createMockRound(5));
    expect(late.players[0].name).toBe(playerLabels(late.players)[0]);
    setPlayerNamesHidden(true);
    expect(useNamesState.getState().version).toBe(v0 + 1);
    setPlayerNamesHidden(false);
    expect(round.players.map((p) => p.name)).toEqual(real);
    expect(late.players[0].name).not.toMatch(/^(Blue|Orange) \d$/);
  });
});
