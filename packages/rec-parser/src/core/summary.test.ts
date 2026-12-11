import { describe, expect, it } from 'vitest';
import { formatSupport } from './formatSupport';
import { chainStartingScores, headerFromKV, summarizeParsed } from './summary';

/** A round summary from KV pairs (only the score keys matter here). */
function round(kv: [string, string][], i: number) {
  const parsed = headerFromKV([['version', 'Y9S3'], ['roundnumber', String(i)], ...kv]);
  return summarizeParsed(parsed, `R0${i + 1}.rec`, 0, i, formatSupport({ version: 'Y9S3' }));
}

describe('chainStartingScores (unit 144)', () => {
  it('chains the starting score from the previous round when the header has no startingteamscore keys', () => {
    // Y9S3: 0-1, 0-2, 1-2, 2-2, 2-3 (team 1, 1, 0, 0, 1)
    const finals: [number, number][] = [
      [0, 1],
      [0, 2],
      [1, 2],
      [2, 2],
      [2, 3],
    ];
    const rounds = finals.map(([a, b], i) =>
      round(
        [
          ['teamscore0', String(a)],
          ['teamscore1', String(b)],
        ],
        i,
      ),
    );
    // without chaining, every round reads as starting 0-0
    expect(rounds.map((r) => r.summary.winnerTeam)).toEqual([1, 1, 1, undefined, 1]);
    chainStartingScores(rounds);
    expect(rounds.map((r) => r.summary.winnerTeam)).toEqual([1, 1, 0, 0, 1]);
    expect(rounds[3].header.startingScores).toEqual([1, 2]);
  });

  it('keeps rounds whose header has starting scores, and identity-only headers', () => {
    const a = round(
      [
        ['startingteamscore0', '0'],
        ['startingteamscore1', '0'],
        ['teamscore0', '1'],
        ['teamscore1', '0'],
      ],
      0,
    );
    const b = round(
      [
        ['startingteamscore0', '3'],
        ['startingteamscore1', '3'],
        ['teamscore0', '3'],
        ['teamscore1', '4'],
      ],
      1,
    );
    const c = round([], 2);
    chainStartingScores([a, b, c]);
    expect(b.header.startingScores).toEqual([3, 3]);
    expect(b.summary.winnerTeam).toBe(1);
    expect(c.header.startingScores).toEqual([0, 0]);
    expect(c.summary.winnerTeam).toBeUndefined();
  });

  it('leaves the winner unknown when the round before is missing, and keeps legacy-reader starts', () => {
    const score = (a: number, b: number): [string, string][] => [
      ['teamscore0', String(a)],
      ['teamscore1', String(b)],
    ];
    const r1 = round(score(0, 1), 0);
    const r2 = round(score(0, 2), 1);
    const r4 = round(score(2, 2), 3); // R03 lost: two rounds since R02
    const r5 = round(score(2, 3), 4);
    // a start the legacy reader derived from the round's events
    r5.header.startingScores = [2, 2];
    chainStartingScores([r1, r2, undefined, r4, r5]);
    expect(r2.summary.winnerTeam).toBe(1);
    expect(r4.header.startingScores).toEqual([0, 0]);
    expect(r4.summary.winnerTeam).toBeUndefined();
    expect(r5.header.startingScores).toEqual([2, 2]);
    expect(r5.summary.winnerTeam).toBe(1);
  });
});
