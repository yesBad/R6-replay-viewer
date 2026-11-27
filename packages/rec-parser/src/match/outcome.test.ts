import { createMockRound, type RoundHeader } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { decidedWinner, matchOutcome, roundWinner } from './outcome';

function h(start: [number, number], end: [number, number], matchResult?: number): RoundHeader {
  return {
    ...createMockRound(1).header,
    roundsPerMatch: 6,
    roundsPerMatchOvertime: 3,
    startingScores: start,
    finalScores: end,
    matchResult,
  };
}

describe('roundWinner', () => {
  it('uses the score delta', () => {
    expect(roundWinner(h([0, 0], [1, 0]))).toBe(0);
    expect(roundWinner(h([3, 3], [3, 4]))).toBe(1);
    expect(roundWinner(h([0, 0], [0, 0]))).toBeUndefined();
  });
});

describe('decidedWinner (6 rounds + 3 overtime)', () => {
  it.each([
    [[4, 2], 0],
    [[0, 4], 1],
    [[3, 1], undefined],
    [[4, 3], undefined], // 3-3 → overtime, first to 5
    [[5, 3], 0],
    [[4, 5], 1],
    [[4, 4], undefined],
  ] as [[number, number], 0 | 1 | undefined][])('%j → %s', (score, want) => {
    expect(decidedWinner(score, 6, 3)).toBe(want);
  });
});

describe('matchOutcome', () => {
  it('matchresult 2 = recording player won, 1 = lost', () => {
    expect(matchOutcome([h([0, 0], [1, 0]), h([3, 2], [4, 2], 2)], 0)).toEqual({
      finalScore: [4, 2],
      winnerTeam: 0,
      result: 'win',
      matchResultCode: 2,
      complete: true,
      abandoned: false,
    });
    expect(matchOutcome([h([4, 3], [5, 3], 1)], 1)).toMatchObject({
      winnerTeam: 0,
      result: 'loss',
      complete: true,
    });
  });
  it('matchresult 7 = abandoned (no winner, not a draw)', () => {
    const o = matchOutcome([h([0, 0], [0, 0], 7)], 1);
    expect(o.winnerTeam).toBeUndefined();
    expect(o).toMatchObject({ result: 'unknown', abandoned: true, complete: true, matchResultCode: 7 });
  });
  it('final round file missing: decided only when the target is reached', () => {
    expect(matchOutcome([h([3, 4], [4, 4])], 0)).toMatchObject({
      winnerTeam: undefined,
      result: 'unknown',
      complete: false,
    });
    expect(matchOutcome([h([3, 1], [4, 1])], 1)).toMatchObject({
      winnerTeam: 0,
      result: 'loss',
      complete: false,
    });
    expect(matchOutcome([], 0)).toMatchObject({ result: 'unknown', complete: false });
  });
});
