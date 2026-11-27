import { createMockRound } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { getSceneAt } from './scene';
import { playback, playbackClock, SPEEDS, usePlayback } from './store';

describe('getSceneAt (mock round)', () => {
  const round = createMockRound(1);

  it('returns all players with finite positions', () => {
    const s = getSceneAt(round, 60);
    expect(s.players).toHaveLength(10);
    for (const p of s.players) for (const v of p.pos) expect(Number.isFinite(v)).toBe(true);
  });

  it('applies kills and the kill feed window', () => {
    expect(getSceneAt(round, 69).players[1].alive).toBe(true);
    const s = getSceneAt(round, 71);
    expect(s.players[1].alive).toBe(false);
    expect(s.recentKills.some((k) => k.victim === 1 && k.headshot)).toBe(true);
    expect(getSceneAt(round, 90).recentKills.some((k) => k.victim === 1)).toBe(false);
  });

  it('tracks defuser state and phases', () => {
    expect(getSceneAt(round, 10).phase).toBe('prep');
    expect(getSceneAt(round, 158).defuser.state).toBe('planted');
    expect(getSceneAt(round, 158).phase).toBe('postPlant');
    expect(getSceneAt(round, 205).phase).toBe('end');
  });
});

describe('playback store', () => {
  afterEach(() => playback.load(null));

  it('loads, seeks and clamps', () => {
    const round = createMockRound(2);
    playback.load(round);
    expect(usePlayback.getState().round).toBe(round);
    playback.seek(50);
    expect(playbackClock.getTime()).toBeCloseTo(50);
    playback.seek(1e6);
    expect(playbackClock.getTime()).toBeCloseTo(round.duration);
    playback.seek(-5);
    expect(playbackClock.getTime()).toBe(0);
  });

  it('cycles speeds and notifies seek listeners', async () => {
    playback.load(createMockRound(3));
    const seen: number[] = [];
    const { onSeek } = await import('./store');
    const off = onSeek((t) => seen.push(t));
    playback.seek(12);
    off();
    expect(seen).toEqual([12]);
    const start = usePlayback.getState().speed;
    playback.cycleSpeed();
    expect(usePlayback.getState().speed).toBe(
      SPEEDS[(SPEEDS.indexOf(start as (typeof SPEEDS)[number]) + 1) % SPEEDS.length],
    );
  });

  it('follows the recording player by default and wraps nextPlayer', () => {
    const round = createMockRound(4);
    playback.load(round);
    const rec = round.players.findIndex((p) => p.isRecordingPlayer);
    expect(usePlayback.getState().followed).toBe(Math.max(0, rec));
    playback.follow(9);
    playback.nextPlayer(1);
    expect(usePlayback.getState().followed).toBe(0);
  });
});
