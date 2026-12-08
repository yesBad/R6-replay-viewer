import { computeMatchStats, createMockLibrary, createMockRound } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { ParsedMatch } from '../match';
import { matchOutcome } from '../match/outcome';
import {
  anonymizeMatch,
  anonymizeRound,
  buildMatchReport,
  f32Decimal,
  fmtDuration,
  formatMatchReport,
  table,
  toExportJson,
} from './format';

function mockMatch(): ParsedMatch {
  const summary = createMockLibrary()[0];
  const rounds = summary.rounds.map((r) =>
    createMockRound({ matchId: summary.matchId, roundIndex: r.roundIndex }),
  );
  return {
    summary,
    rounds,
    stats: computeMatchStats(rounds),
    outcome: matchOutcome(
      rounds.map((r) => r.header),
      0,
    ),
    timings: { totalMs: 1234, rounds: rounds.map((r) => ({ file: r.file, ms: 100, cached: false })) },
  };
}

describe('export JSON', () => {
  it('float32 → shortest decimal that round-trips', () => {
    const f = new Float32Array([0.1, 1 / 3, 12.345678, -0.5, 3, 1e-7]);
    for (const x of f) expect(Math.fround(f32Decimal(x))).toBe(x);
    expect(f32Decimal(f[0])).toBe(0.1);
    expect(f32Decimal(3)).toBe(3);
  });
  it('typed arrays become arrays', () => {
    const r = createMockRound(1);
    const j = JSON.parse(toExportJson(r));
    expect(Array.isArray(j.tracks[0].pos)).toBe(true);
    expect(j.tracks[0].pos.length).toBe(r.tracks[0].pos.length);
    expect(j.tracks[0].pos[0]).toBeCloseTo(r.tracks[0].pos[0], 5);
    expect(j.weapons[0].magazine[0]).toBe(30);
    expect(j.events.length).toBe(r.events.length);
  });
});

describe('anonymisation', () => {
  it('replaces player names everywhere', () => {
    const r = anonymizeRound(createMockRound(1));
    expect(r.players.map((p) => p.name)).toEqual([
      'P0',
      'P1',
      'P2',
      'P3',
      'P4',
      'P5',
      'P6',
      'P7',
      'P8',
      'P9',
    ]);
    const m = mockMatch();
    m.rounds[0].events.push({ kind: 'message', t: 50, text: 'MockBravo surrendered to MockJuliet' });
    m.rounds[0].header.raw.push(['playername', 'MockAlpha']);
    // the same player sits at another index in an earlier round: one label for the whole match
    const r1 = m.rounds[1];
    [r1.players[2], r1.players[3]] = [r1.players[3], r1.players[2]];
    r1.players[2].index = 2;
    r1.players[3].index = 3;
    anonymizeMatch(m);
    const text = toExportJson(m);
    expect(text).not.toMatch(/Mock(Alpha|Bravo|Charlie|Delta|Juliet)/);
    expect(m.rounds[0].events.find((e) => e.kind === 'message' && e.t === 50)).toMatchObject({
      text: 'P1 surrendered to P9',
    });
    expect(m.rounds[0].header.raw.find(([k]) => k === 'playername')?.[1]).toBe('P0');
    expect(r1.players[2].name).toBe('P3');
    expect(r1.players[3].name).toBe('P2');
    expect(m.summary.recordingPlayer?.name).toBe('P0');
    expect(m.stats?.players.map((p) => p.name)).toEqual(m.summary.players.map((p) => `P${p.index}`));
  });
});

describe('match report', () => {
  it('builds a readable summary with stats per player', () => {
    const m = anonymizeMatch(mockMatch());
    const rep = buildMatchReport(m);
    expect(rep.rounds).toHaveLength(m.rounds.length);
    expect(rep.rounds[0]).toMatchObject({
      attackerTeam: 0,
      winnerTeam: 1,
      reason: 'defuse',
      kills: 6,
      players: 10,
    });
    expect(rep.players).toHaveLength(10);
    expect(rep.players[0]).toMatchObject({ name: 'P0', kills: 2 * m.rounds.length, index: 0 });
    const text = formatMatchReport(rep);
    expect(text).toContain(m.summary.matchId);
    expect(text).toMatch(/Rnd\s+Atk\s+Win\s+Reason/);
    expect(text).toMatch(/defuse/);
    expect(text).toMatch(/KOST/);
    expect(text).not.toMatch(/MockAlpha/);
    expect(text).toMatch(/Parsed \d+ rounds in 1\.23 s/);
    // a summary without phase-5 fields prints no version line
    expect(text).not.toMatch(/ · format /);
  });
  it('shows the version, profile and format, and truncated rounds (unit 78)', () => {
    const m = anonymizeMatch(mockMatch());
    Object.assign(m, { season: 'Y11S3', code: 10048442, format: 'full', truncatedRounds: [1] });
    for (const r of m.rounds) r.diagnostics.profile = 'Y11S3';
    m.rounds[1].diagnostics.truncated = {
      size: 744376,
      at: 739206,
      section: 'locator table',
      frameData: 'none',
      reason: 'locator table is not finalised',
    };
    const rep = buildMatchReport(m);
    expect(rep).toMatchObject({ season: 'Y11S3', code: 10048442, format: 'full', profile: 'Y11S3' });
    expect(rep.truncatedRounds).toEqual([2]);
    expect(rep.rounds[1].truncated).toMatchObject({ section: 'locator table', frameData: 'none' });
    const text = formatMatchReport(rep);
    expect(text).toMatch(/season Y11S3 · build 10048442 · profile Y11S3 · format full/);
    expect(text).toMatch(/Truncated files: round 2/);
    expect(text).toMatch(/truncated \(locator table; header only\)/);
  });
  it('table + duration helpers', () => {
    expect(
      table(
        ['A', '>B'],
        [
          ['x', 1],
          ['yy', 22],
        ],
      ),
    ).toBe('A    B\n--  --\nx    1\nyy  22');
    expect(fmtDuration(203.7)).toBe('3:24');
    expect(fmtDuration(4000)).toBe('1h06m');
  });
});
