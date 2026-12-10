import type { PlayerInfo, TeamIndex } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { buildRec, fixtureRecords } from '../core/recFixture';
import { headerFromKV } from '../core/summary';
import { hasStartingScores, idByProfileOf, legacyBodyRound, mergeBodyPlayers } from './bodyPlayers';
import { parseRound } from './index';

const player = (
  index: number,
  playerId: string,
  profileId: string,
  teamIndex: TeamIndex,
  op?: string,
): PlayerInfo => ({
  index,
  playerId,
  profileId,
  name: `P${playerId}`,
  teamIndex,
  alliance: 0,
  operator: op ? { key: op } : {},
  isRecordingPlayer: false,
});

/** The Y9S3 shape: the header lists one team without profile ids; the body has everyone, the other team
 * with one placeholder id. */
const PLACEHOLDER = '999';
const header = [player(0, '11', '', 1), player(1, '12', '', 1), player(2, '13', '', 1)];
const body = [
  player(0, '11', 'a', 1, 'doc'),
  player(1, '12', 'b', 1, 'jager'),
  player(2, PLACEHOLDER, 'c', 0, 'ash'),
  player(3, PLACEHOLDER, 'd', 0, 'thermite'),
  player(4, PLACEHOLDER, 'e', 1, 'vigil'), // a header player whose body record lost its id
];
const tree = new Map([
  ['a', '11'],
  ['b', '12'],
  ['c', '21'],
  ['d', '22'],
  ['e', '13'],
]);

describe('mergeBodyPlayers', () => {
  it('keeps the header players, fills their profile and operator, and adds the others with tree ids', () => {
    const { players, added } = mergeBodyPlayers(header, body, { idByProfile: tree, recordingPlayerId: '22' });
    expect(added).toBe(2);
    expect(players.map((p) => [p.index, p.playerId, p.profileId, p.teamIndex, p.operator.key])).toEqual([
      [0, '11', 'a', 1, 'doc'],
      [1, '12', 'b', 1, 'jager'],
      [2, '13', 'e', 1, 'vigil'],
      [3, '21', 'c', 0, 'ash'],
      [4, '22', 'd', 0, 'thermite'],
    ]);
    expect(players.map((p) => p.isRecordingPlayer)).toEqual([false, false, false, false, true]);
    // the inputs are not changed
    expect(header[2].profileId).toBe('');
  });

  it('a header operator wins over the body one; profile ids match case-insensitively', () => {
    const h = [player(0, '11', '', 1, 'smoke')];
    const b = [player(0, PLACEHOLDER, 'AbC', 1, 'mute')];
    const { players, added } = mergeBodyPlayers(h, b, { idByProfile: new Map([['abc', '11']]) });
    expect(added).toBe(0);
    expect(players[0]).toMatchObject({ playerId: '11', profileId: 'AbC', operator: { key: 'smoke' } });
  });

  it('without tree ids: a unique body id is used, a shared one is not; no id and no profile is skipped', () => {
    const b = [
      player(0, '31', 'x', 0),
      player(1, PLACEHOLDER, 'y', 0),
      player(2, PLACEHOLDER, 'z', 0),
      player(3, '0', '', 0),
    ];
    const { players, added } = mergeBodyPlayers([], b);
    expect(added).toBe(3);
    expect(players.map((p) => [p.playerId, p.profileId])).toEqual([
      ['31', 'x'],
      ['0', 'y'],
      ['0', 'z'],
    ]);
  });

  it('a body profile the tree does not know stays without an id (no pairing with an unused tree id)', () => {
    const { players } = mergeBodyPlayers(header, body.slice(0, 4), {
      idByProfile: new Map([
        ['a', '11'],
        ['b', '12'],
        ['q', '77'],
      ]),
    });
    expect(players.map((p) => p.playerId)).toEqual(['11', '12', '13', '0', '0']);
  });

  it('a header player whose body record has neither its id nor a known profile is not listed twice', () => {
    const noE = new Map([...tree].filter(([k]) => k !== 'e'));
    const { players, added } = mergeBodyPlayers(header, body, { idByProfile: noE });
    expect(added).toBe(2);
    expect(players.map((p) => [p.playerId, p.profileId, p.operator.key])).toEqual([
      ['11', 'a', 'doc'],
      ['12', 'b', 'jager'],
      ['13', 'e', 'vigil'],
      ['21', 'c', 'ash'],
      ['22', 'd', 'thermite'],
    ]);
    // two loose players on a team with one unmatched header player: no guess, both added without an id
    const two = [...body, player(5, PLACEHOLDER, 'f', 1)];
    const r = mergeBodyPlayers(header, two, { idByProfile: noE });
    expect(r.players.map((p) => p.playerId)).toEqual(['11', '12', '13', '21', '22', '0', '0']);
  });
});

describe('body player helpers', () => {
  it('idByProfileOf maps lower-case profile ids to the entity player ids', () => {
    const facts = {
      playerId: new Map([
        ['e1', '11'],
        ['e2', '0'],
        ['e3', '13'],
      ]),
      profileId: new Map([
        ['e1', 'ABC'],
        ['e2', 'def'],
      ]),
    };
    expect([...idByProfileOf(facts)]).toEqual([['abc', '11']]);
  });

  it('hasStartingScores reads the KV header', () => {
    expect(hasStartingScores(headerFromKV([['teamscore0', '1']]).header)).toBe(false);
    expect(hasStartingScores(headerFromKV([['startingteamscore0', '1']]).header)).toBe(true);
  });

  it('legacyBodyRound reports a file the legacy reader cannot open', () => {
    const r = legacyBodyRound(new Uint8Array([1, 2, 3, 4]));
    expect(r.round).toBeUndefined();
    expect(r.error).toMatch(/not a \.rec replay/);
  });
});

describe('parseRound on a Y9S3 file', () => {
  it('decodes with the Y9S3 profile, runs the legacy reader for the body players and keeps the header ones', async () => {
    const r = await parseRound(
      buildRec({ version: 'Y9S3', code: 8605680, records: fixtureRecords(10) }).bytes,
    );
    expect(r.diagnostics).toMatchObject({ profile: 'Y9S3', format: 'full' });
    expect(r.diagnostics.formatReason).toBeUndefined();
    for (const [k, d] of Object.entries(r.diagnostics.decoders)) expect(d.ok, k).toBe(true);
    // the synthetic body has no player records: the header players stay, nothing is added
    expect(r.players).toHaveLength(2);
    expect(r.diagnostics.warnings.filter((w) => w.startsWith('players:'))).toEqual([]);
  });
});
