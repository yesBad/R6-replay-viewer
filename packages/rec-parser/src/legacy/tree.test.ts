/**
 * Unit 142: property-tree records before Y11S3 (tree.ts), the outcome and scoreboard built from them
 * (outcome.ts), the Y9S3 defuser carrier (scan.ts) and the match score chain (core/summary.ts). Synthetic
 * bytes only; the real Y9S3 checks are in legacy.real.test.ts.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GameEvent, RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { chainScores, type RoundHeaderSummary } from '../core/summary';
import { CODES } from './eras';
import {
  ATK,
  Bytes,
  buildV8,
  concat,
  DEF,
  defuserRecordY9S3,
  playerRecordY9S3,
  scoreRecord,
  TREE_HASH,
  treeLink,
  treeProps,
  Y9S3_ENT,
  y9s3Round,
} from './fixtures';
import { parseLegacyRound } from './index';
import { chainStartingScores, constrainWinner, scoreWinner, treeScoreboard, treeTeamScores } from './outcome';
import { previousRoundScores } from './previous';
import { LegacyScanner, type LPlayer } from './scan';
import { entityHex, ownerOf, playerRecordRefs, readTree } from './tree';

const hex8 = (n: number) => entityHex(new Bytes().u64(n).bytes(), 0);
const indexOf = (b: Uint8Array, pat: number[], from = 0) => {
  for (let i = from; i + pat.length <= b.length; i++) if (pat.every((x, k) => b[i + k] === x)) return i;
  return -1;
};
const le = (x: number) => [x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, x >>> 24];

describe('tree: owners, links and player records', () => {
  it('finds the entity of a property directly after 0x23 and along a 0x22 / 0x26 chain', () => {
    const b = concat(
      new Uint8Array([1, 2, 3]),
      treeProps(
        0xf0040201,
        [
          [TREE_HASH.kills, 3],
          [TREE_HASH.deaths, 1],
          [TREE_HASH.score, 250],
        ],
        true,
      ),
    );
    expect(ownerOf(b, indexOf(b, le(TREE_HASH.kills)))).toBe(hex8(0xf0040201));
    expect(ownerOf(b, indexOf(b, le(TREE_HASH.deaths)))).toBe(hex8(0xf0040201));
    expect(ownerOf(b, indexOf(b, le(TREE_HASH.score)))).toBe(hex8(0xf0040201));
    // a 0x22 property whose 9th byte back happens to be 0x23 (inside the previous hash) keeps its chain owner
    const stray = treeProps(0xf0040202, [
      [0x00002300, 7],
      [TREE_HASH.kills, 5],
    ]);
    const k = indexOf(stray, le(TREE_HASH.kills));
    expect(stray[k - 9]).toBe(0x23);
    expect(ownerOf(stray, k)).toBe(hex8(0xf0040202));
    // a property with no 0x23 chain before it has no owner
    const lone = new Bytes().zeros(20).u8(0x22).u32(TREE_HASH.kills).u8(4).u32(1).bytes();
    expect(ownerOf(lone, 21)).toBeUndefined();
  });

  it('reads counters per entity and the stats / defuser links', () => {
    const b = concat(
      treeLink(0xf0040101, TREE_HASH.statsLink, 0xf0040201),
      treeLink(0xf0040101, TREE_HASH.defuserLink, 0), // empty link: skipped
      treeProps(0xf0040201, [
        [TREE_HASH.kills, 0],
        [TREE_HASH.assists, 2],
      ]),
      treeProps(0xf0040201, [[TREE_HASH.kills, 1]]),
      treeLink(0xf0040101, TREE_HASH.defuserLink, 0xf0040300),
    );
    const t = readTree(b);
    expect(t.statsLinks).toEqual([{ parent: hex8(0xf0040101), child: hex8(0xf0040201), at: 0 }]);
    expect(t.defuserLinks.map((l) => l.child)).toEqual([hex8(0xf0040300)]);
    const c = t.counters.get(hex8(0xf0040201));
    expect(c?.kills.map((x) => x.v)).toEqual([0, 1]);
    expect(c?.assists.map((x) => x.v)).toEqual([2]);
  });

  it('reads the player and team entity before a player record', () => {
    const rec = playerRecordY9S3(ATK[0], 0xf0040100, 0xf0040010);
    const nameAt = indexOf(rec, [0x22, 0x07, 0x94, 0x9b, 0xdc]);
    expect(playerRecordRefs(rec, nameAt)).toEqual({ entity: hex8(0xf0040100), teamEntity: hex8(0xf0040010) });
    expect(playerRecordRefs(rec.subarray(nameAt), 0)).toEqual({});
  });
});

const lp = (i: number, team: 0 | 1, over: Partial<LPlayer> = {}): LPlayer => ({
  id: String(i),
  profileId: '',
  username: `P${i}`,
  teamIndex: team,
  op: '0',
  alliance: 0,
  fromHeader: false,
  entity: hex8(0xf0040100 + i),
  teamEntity: hex8(0xf0040010 + team),
  ...over,
});

describe('outcome: winner and scoreboard', () => {
  it('scoreWinner needs exactly one point for exactly one team', () => {
    expect(scoreWinner([1, 1], [2, 1])).toBe(0);
    expect(scoreWinner([1, 1], [1, 2])).toBe(1);
    expect(scoreWinner([1, 1], [1, 1])).toBeUndefined();
    expect(scoreWinner([0, 0], [1, 1])).toBeUndefined();
    expect(scoreWinner([0, 0], [2, 0])).toBeUndefined();
  });

  it('constrainWinner overrides a winner that has no point yet', () => {
    expect(constrainWinner(0, [0, 1], 0)).toEqual({ winner: 1, changed: true });
    expect(constrainWinner(1, [0, 1], 0)).toEqual({ winner: 1, changed: false });
    expect(constrainWinner(undefined, [0, 2], 1)).toEqual({ winner: 1, changed: true });
    // both teams have points: the score alone does not decide
    expect(constrainWinner(0, [1, 2], 2)).toEqual({ winner: 0, changed: false });
    // a round number that does not add up (draws, overtime numbering) leaves the winner alone
    expect(constrainWinner(0, [0, 1], 3)).toEqual({ winner: 0, changed: false });
  });

  it('chains starting scores across a match and stops where the chain breaks', () => {
    expect(
      chainStartingScores([
        { roundNumber: 0, finalScores: [0, 1] },
        { roundNumber: 1, finalScores: [1, 1] },
        { roundNumber: 2, finalScores: [1, 2] },
        { roundNumber: 4, finalScores: [2, 3] }, // round 3 missing
        { roundNumber: 5, finalScores: [2, 3] }, // no point scored
      ]),
    ).toEqual([[0, 0], [0, 1], [1, 1], undefined, undefined]);
    // an unreadable round 0 (identity header: 0-0) does not start round 1 from 0-0
    expect(
      chainStartingScores([
        { roundNumber: 0, finalScores: [0, 0] },
        { roundNumber: 1, finalScores: [1, 1] },
      ]),
    ).toEqual([undefined, undefined]);
  });

  it('team scores come from the team entities the player records reference', () => {
    const players = [lp(0, 0), lp(1, 0), lp(5, 1)];
    const b = concat(
      treeProps(0xf0040010, [[TREE_HASH.score, 1]]),
      treeProps(0xf0040011, [[TREE_HASH.score, 2]]),
      treeProps(0xf0040010, [[TREE_HASH.score, 2]]),
    );
    expect(treeTeamScores(players, readTree(b))).toEqual({ start: [1, 2], end: [2, 2] });
    // one team without a team entity score: undecided
    expect(treeTeamScores(players, readTree(treeProps(0xf0040010, [[TREE_HASH.score, 1]])))).toBeUndefined();
  });

  it('builds the scoreboard from linked stats entities; a newer entity (reconnect) wins', () => {
    const players = [lp(0, 0), lp(1, 0), lp(2, 1, { entity: undefined })];
    const b = concat(
      treeLink(0xf0040100, TREE_HASH.statsLink, 0xf0040200),
      treeProps(0xf0040200, [
        [TREE_HASH.kills, 2],
        [TREE_HASH.deaths, 1],
        [TREE_HASH.assists, 1],
        [TREE_HASH.score, 300],
      ]),
      treeLink(0xf0040101, TREE_HASH.statsLink, 0xf0040201),
      treeProps(0xf0040201, [[TREE_HASH.kills, 1]]),
      // player 1 reconnects: a new stats entity, updated later
      treeLink(0xf0040101, TREE_HASH.statsLink, 0xf0040211),
      treeProps(0xf0040211, [
        [TREE_HASH.kills, 4],
        [TREE_HASH.deaths, 3],
      ]),
      // a stats entity of a player with no known entity is not placed
      treeLink(0xf0040102, TREE_HASH.statsLink, 0xf0040202),
      treeProps(0xf0040202, [[TREE_HASH.kills, 9]]),
    );
    expect(treeScoreboard(players, readTree(b))).toEqual([
      { playerIndex: 0, score: 300, kills: 2, assists: 1, deaths: 1 },
      { playerIndex: 1, score: 0, kills: 4, assists: 0, deaths: 3 },
    ]);
  });
});

describe('Y9S3 round from the property tree', () => {
  const { header, entries } = y9s3Round();
  let round: RoundData;
  const get = async () => {
    round ??= await parseLegacyRound(buildV8(header, new Uint8Array(8), entries, 1000));
    return round;
  };
  const roundEnd = (r: RoundData) =>
    r.events.find((e) => e.kind === 'roundEnd') as Extract<GameEvent, { kind: 'roundEnd' }>;

  it('takes the winner and starting scores from the team score in the body', async () => {
    const r = await get();
    expect(r.header.startingScores).toEqual([1, 1]);
    expect(roundEnd(r)).toMatchObject({ winnerTeam: 0, reason: 'elimination', t: 92 });
    expect(r.diagnostics.decoders.matchEvents.note).toMatch(/winner from the team score in the body/);
    expect(r.diagnostics.warnings.some((w) => /startingteamscore/.test(w))).toBe(false);
    expect(r.diagnostics.warnings.some((w) => /checked on real replays/.test(w))).toBe(true);
  });

  it('names the planter from the defuser entity and ignores the empty round-start timer', async () => {
    const r = await get();
    const plants = r.events.filter((e) => e.kind === 'plant');
    // header players (the defenders) come first, then the body records
    expect(plants.map((e) => [e.phase, e.t, r.players[e.player ?? -1]?.name])).toEqual([
      ['start', 82, 'Atk2'],
      ['complete', 89, 'Atk2'],
    ]);
    expect(r.phases.plantAt).toBeCloseTo(89);
  });

  it('fills the scoreboard (match totals with deaths) for every player', async () => {
    const r = await get();
    expect(r.scoreboard).toHaveLength(10);
    const row = (name: string) => r.scoreboard?.find((x) => r.players[x.playerIndex].name === name);
    expect(row('Atk1')).toMatchObject({ score: 700, kills: 7, assists: 0, deaths: 0 });
    expect(row('Def1')).toMatchObject({ kills: 0, deaths: 2 });
    expect(r.diagnostics.decoders.matchEvents.note).toMatch(/scoreboard from the stats entities/);
  });

  it('fills players the stats entities miss from r6-dissect offsets', async () => {
    // Def5 (body player 9) loses its stats link; an offset scoreboard record still names it
    const noLink = entries.filter(
      (e) => indexOf(e.data, [0x1b, ...le(Y9S3_ENT.player(9)), 0, 0, 0, 0, ...le(TREE_HASH.statsLink)]) < 0,
    );
    noLink.push({ tick: 950, data: scoreRecord('kills', 1, DEF[4].dissectId) });
    const r = await parseLegacyRound(buildV8(header, new Uint8Array(8), noLink, 1000));
    expect(r.scoreboard).toHaveLength(10);
    const def5 = r.scoreboard?.find((x) => r.players[x.playerIndex].name === 'Def5');
    expect(def5).toEqual({ playerIndex: def5?.playerIndex, score: 0, kills: 1, assists: 0 });
    expect(r.diagnostics.decoders.matchEvents.note).toMatch(/stats entities and r6-dissect offsets/);
  });

  it('falls back to the previous round score, then to the events checked against the header', async () => {
    // no team entities in the body: the previous round's score decides
    const teamRecord = (t: number) => [0x23, ...le(Y9S3_ENT.team(t))];
    const stripped = entries.filter(
      (e) => indexOf(e.data, teamRecord(0)) < 0 && indexOf(e.data, teamRecord(1)) < 0,
    );
    const prev = await parseLegacyRound(buildV8(header, new Uint8Array(8), stripped, 1000), {
      previousScores: [1, 1],
    });
    expect(prev.header.startingScores).toEqual([1, 1]);
    expect(prev.diagnostics.decoders.matchEvents.note).toMatch(/previous round's score/);
    // nothing but events: r6-dissect's roundEnd, which here is right (attackers planted)
    const ev = await parseLegacyRound(buildV8(header, new Uint8Array(8), stripped, 1000));
    expect(roundEnd(ev).winnerTeam).toBe(0);
    expect(ev.diagnostics.warnings.some((w) => /no team score in the body/.test(w))).toBe(true);
    // a first round the events give to the team that has no point: the header score wins
    const first = { ...header, teamscore: [0, 1] as [number, number], roundnumber: 0 };
    const fr = await parseLegacyRound(buildV8(first, new Uint8Array(8), stripped, 1000));
    expect(roundEnd(fr).winnerTeam).toBe(1);
    expect(fr.diagnostics.warnings.some((w) => /only team with a point after round 1/.test(w))).toBe(true);
  });

  it('a body team score that disagrees with the header is not used', async () => {
    const bad = { ...header, teamscore: [3, 1] as [number, number] };
    const r = await parseLegacyRound(buildV8(bad, new Uint8Array(8), entries, 1000));
    expect(r.diagnostics.warnings.some((w) => /does not fit the header score 3-1/.test(w))).toBe(true);
  });

  it('the scanner reads the carrier through the defuser link only from Y9S3', () => {
    const body = concat(
      playerRecordY9S3(ATK[1], Y9S3_ENT.player(1), Y9S3_ENT.team(0)),
      playerRecordY9S3(DEF[0], Y9S3_ENT.player(5), Y9S3_ENT.team(1)),
      treeLink(Y9S3_ENT.player(1), TREE_HASH.defuserLink, Y9S3_ENT.defuser),
      defuserRecordY9S3(Y9S3_ENT.defuser, '7.00'),
      defuserRecordY9S3(Y9S3_ENT.defuser, '0.00'),
      new Uint8Array(64),
    );
    const run = (code: number) =>
      new LegacyScanner(body, { code, recordingProfileId: '', players: [] })
        .run()
        .updates.filter((u) => u.type.startsWith('plant'))
        .map((u) => `${u.type}:${u.username}`);
    expect(run(CODES.Y9S3)).toEqual(['plantStart:Atk2', 'plantComplete:Atk2']);
    // before Y9S3 the carrier id slot is authoritative (here junk): no start, a complete without a player
    expect(run(CODES.Y9S2)).toEqual(['plantComplete:undefined']);
  });
});

describe('summary: score chain of a match', () => {
  const summary = (roundNumber: number, finalScores: [number, number], start?: [number, number]) =>
    ({
      header: {
        roundNumber,
        finalScores,
        startingScores: start ?? [0, 0],
        raw: start
          ? [
              ['startingteamscore0', String(start[0])],
              ['startingteamscore1', String(start[1])],
            ]
          : [],
      },
      summary: { winnerTeam: undefined },
    }) as unknown as RoundHeaderSummary;

  it('sets starting scores and winners of rounds without startingteamscore', () => {
    const rounds = [summary(0, [0, 1]), summary(1, [1, 1]), summary(2, [1, 2]), summary(3, [2, 2])];
    chainScores(rounds);
    expect(rounds.map((r) => r.summary.winnerTeam)).toEqual([1, 0, 1, 0]);
    expect(rounds[3].header.startingScores).toEqual([1, 2]);
  });

  it('leaves rounds with header starting scores and broken chains alone', () => {
    const rounds = [summary(0, [0, 1], [0, 0]), summary(2, [1, 2])];
    rounds[0].summary.winnerTeam = 1;
    chainScores(rounds);
    expect(rounds.map((r) => r.summary.winnerTeam)).toEqual([1, undefined]);
    expect(rounds[1].header.startingScores).toEqual([0, 0]);
  });
});

describe('previousRoundScores', () => {
  const kv = (round: number, scores: [number, number], start = false): [string, string][] => [
    ['version', 'Y9S3'],
    ['code', String(CODES.Y9S3)],
    ['roundnumber', String(round)],
    ...(start ? ([['startingteamscore0', '0']] as [string, string][]) : []),
    ['teamscore0', String(scores[0])],
    ['teamscore1', String(scores[1])],
  ];
  const write = (dir: string, name: string, round: number, scores: [number, number]) => {
    const { header } = y9s3Round();
    fs.writeFileSync(
      path.join(dir, name),
      buildV8({ ...header, roundnumber: round, teamscore: scores }, new Uint8Array(8), [], 10),
    );
  };

  it('reads the previous file of the match folder, round 0 starts 0-0', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-142-'));
    try {
      write(dir, 'Match-x-R01.rec', 0, [0, 1]);
      write(dir, 'Match-x-R02.rec', 1, [1, 1]);
      write(dir, 'Match-x-R04.rec', 3, [2, 2]);
      expect(await previousRoundScores(path.join(dir, 'Match-x-R01.rec'), kv(0, [0, 1]))).toEqual([0, 0]);
      expect(await previousRoundScores(path.join(dir, 'Match-x-R02.rec'), kv(1, [1, 1]))).toEqual([0, 1]);
      // R03 is missing: R02 is not the round before R04
      expect(await previousRoundScores(path.join(dir, 'Match-x-R04.rec'), kv(3, [2, 2]))).toBeUndefined();
      // headers with starting scores do not need it
      expect(
        await previousRoundScores(path.join(dir, 'Match-x-R02.rec'), kv(1, [1, 1], true)),
      ).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
