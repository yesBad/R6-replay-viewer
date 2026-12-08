import type { GameEvent, KillEvent, PlayerInfo, RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { UnsupportedReplayError } from '../core/version';
import { openLegacyContainer, parsePrefix } from './container';
import { CODES, legacyEraOf } from './eras';
import {
  ATK,
  Bytes,
  buildV7,
  buildV8,
  clockRecord,
  concat,
  DEF,
  defuserRecord,
  type FxEntry,
  type FxHeader,
  feedRow,
  feedRowY8,
  OPS,
  playerRecord,
  streamFrames,
  y8Round,
  zstdStore,
} from './fixtures';
import { isLegacyFormat, parseLegacyRound, readLegacyHeader } from './index';
import { dissectWinner } from './round';
import { LegacyScanner } from './scan';
import { decompressFrameRun, scanFrames } from './zstdFrames';

const kills = (r: RoundData) => r.events.filter((e): e is KillEvent => e.kind === 'kill');
const roundEnd = (r: RoundData) =>
  r.events.find((e) => e.kind === 'roundEnd') as Extract<GameEvent, { kind: 'roundEnd' }>;
const nameOf = (r: RoundData, i?: number) => (i === undefined ? undefined : r.players[i]?.name);
const feed = (r: RoundData) =>
  kills(r).map((k) => `${nameOf(r, k.killer) ?? '-'}>${nameOf(r, k.victim)}${k.headshot ? ' hs' : ''}`);

describe('era classification', () => {
  it('claims Y7S1 … Y11S2 and nothing else', () => {
    expect(legacyEraOf({ version: 'Y8S1', code: CODES.Y8S1 })).toMatchObject({
      legacy: true,
      era: 'Y8S1-Y8S3',
      verified: 'golden',
    });
    expect(legacyEraOf({ version: 'Y9S2', code: CODES.Y9S2 })).toMatchObject({
      legacy: true,
      era: 'Y9S1U3-Y9S2',
    });
    expect(legacyEraOf({ version: 'Y7S1', code: CODES.Y7S1 })).toMatchObject({
      legacy: true,
      era: 'Y7S1-Y7S3',
      verified: 'layout',
    });
    expect(legacyEraOf({ version: 'Y11S2', code: CODES.Y11S2_1 })).toMatchObject({
      legacy: true,
      era: 'Y11S2',
    });
    expect(isLegacyFormat({ version: 'Y11S3', code: 10_200_000, containerVersion: 8 })).toBe(false);
    expect(isLegacyFormat({ version: 'Y11S4', code: 10_050_079 })).toBe(false);
    expect(isLegacyFormat({ version: 'Y6S1', code: 6_000_000 })).toBe(false);
    expect(legacyEraOf({ version: 'Y6S4' }).reason).toMatch(/older than Y7S1/);
  });

  it('falls back to the build code and the container version when the season does not parse', () => {
    expect(isLegacyFormat({ version: '', code: CODES.Y10S1 })).toBe(true);
    expect(isLegacyFormat({ version: 'x', code: 10_050_079 })).toBe(false);
    expect(isLegacyFormat({ version: 'x', code: 9_950_000, containerVersion: 7 })).toBe(true);
    expect(isLegacyFormat({ version: 'x', code: 5_000_000 })).toBe(false);
    expect(isLegacyFormat({ version: 'x' })).toBe(false);
  });

  it('uses the season code when the header has none', () => {
    expect(legacyEraOf({ version: 'Y9S3' })).toMatchObject({ legacy: true, era: 'Y9S3', code: CODES.Y9S3 });
    // r6-dissect's Y7S1 layout switch is `code <= Y7S2`: Y7S3 must land above it
    expect(legacyEraOf({ version: 'Y7S3' }).code).toBeGreaterThan(CODES.Y7S2);
  });

  it('does not take an unknown container version (0) for an old container', () => {
    expect(isLegacyFormat({ version: 'x', code: 10_030_685, containerVersion: 0 })).toBe(false);
  });
});

describe('zstd frame run', () => {
  const data = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) & 0xff);

  it('decompresses consecutive frames and recognises the frame size table', () => {
    const run = decompressFrameRun(streamFrames(data, 16_384, true));
    expect(run.frames).toBe(5);
    expect(run.seekTable).toBe(true);
    expect(run.stoppedAt).toBeUndefined();
    expect(run.data).toEqual(data);
  });

  it('keeps the frames before a cut', () => {
    const file = streamFrames(data, 16_384, false);
    const run = decompressFrameRun(file.subarray(0, 40_000));
    expect(run.frames).toBe(2);
    expect(run.data).toEqual(data.subarray(0, 32_768));
    expect(run.stoppedAt?.reason).toBe('frame cut short');
  });

  it('scans frames after a header (r6-dissect readChunkedData)', () => {
    const z = zstdStore(Uint8Array.of(1, 2, 3));
    const s = scanFrames(concat(Uint8Array.of(9, 9, 9), z, Uint8Array.of(0), z), 0);
    expect(s.frames).toBe(2);
    expect(Array.from(s.data)).toEqual([1, 2, 3, 1, 2, 3]);
  });
});

describe('container v7 (Y8S1–Y8S3, whole-file zstd)', () => {
  const { header, entries } = y8Round();
  const file = buildV7(header, new Uint8Array(32), entries, 1000);
  let round: RoundData;

  it('reads the header without decompressing the body', () => {
    const h = readLegacyHeader(file);
    expect(h).toMatchObject({ form: 'stream', containerVersion: 7, version: 'Y8S2', code: CODES.Y8S2 });
    expect(h.era).toMatchObject({ legacy: true, era: 'Y8S1-Y8S3' });
    expect(isLegacyFormat(h)).toBe(true);
  });

  it('opens the stream tables', () => {
    const c = openLegacyContainer(file);
    expect(c.form).toBe('stream');
    expect(c.entries.size).toBe(entries.length);
    expect(c.frameTimes?.at(600)).toBeCloseTo(60);
    expect(c.truncated).toBeUndefined();
  });

  it('parses players from the body records', async () => {
    round = await parseLegacyRound(file, { file: 'y8.rec', matchId: 'm1', roundIndex: 0 });
    expect(round.players.map((p) => `${p.name}:${p.teamIndex}:${p.operator.key}`)).toEqual([
      'Def1:1:mute',
      'Def2:1:smoke',
      'Def3:1:bandit',
      'Def4:1:castle',
      'Def5:1:jager',
      'Atk1:0:ash',
      'Atk2:0:thermite',
      'Atk3:0:sledge',
      'Atk4:0:thatcher',
      'Atk5:0:ace',
    ]);
    expect(round.players[0]).toMatchObject({
      playerId: DEF[0].id,
      profileId: 'profile-6',
      isRecordingPlayer: true,
    });
    expect(round.attackerTeam).toBe(0);
    expect(round.site).toBe('2F Master, Kids Bedroom');
  });

  it('reads the kill feed with headshots and frame-table times', () => {
    expect(feed(round)).toEqual([
      'Atk1>Def1 hs',
      'Atk2>Def2',
      'Def3>Atk3 hs',
      'Atk1>Def3',
      'Atk4>Def4',
      'Atk1>Def5',
    ]);
    expect(kills(round).map((k) => k.t)).toEqual([60, 65, 70, 75, 80, 85]);
    expect(round.events.some((e) => e.kind === 'message' && e.text.includes('objective'))).toBe(true);
  });

  it('reads the plant (one start per attempt) and the operator swap', () => {
    const plants = round.events.filter((e) => e.kind === 'plant');
    expect(plants.map((e) => [e.phase, e.t, nameOf(round, e.player)])).toEqual([
      ['start', 82, 'Atk2'],
      ['complete', 89, 'Atk2'],
    ]);
    expect(plants[0]).toMatchObject({ site: '2F Master, Kids Bedroom' });
    const swap = round.events.find((e) => e.kind === 'operatorSwap');
    expect(swap).toMatchObject({ t: 4, player: 9, from: { key: 'twitch' }, to: { key: 'ace' } });
  });

  it('decides the winner without starting scores and fills the clock and phases', () => {
    expect(roundEnd(round).winnerTeam).toBe(0);
    expect(round.header.startingScores).toEqual([0, 0]);
    expect(round.phases.prepStart).toBeCloseTo(2);
    expect(round.phases.actionStart).toBeCloseTo(46);
    expect(round.phases.plantAt).toBeCloseTo(89);
    expect(round.clock?.remaining[0]).toBe(45);
    expect(round.scoreboard).toEqual([{ playerIndex: 5, score: 450, kills: 3, assists: 0 }]);
  });

  it('reports what was not decoded', () => {
    expect(round.tracks.every((t) => t.pos.length === 0 && t.t.length === 0)).toBe(true);
    expect(round.weapons).toEqual([]);
    expect(round.diagnostics.decoders.container).toMatchObject({ ok: true });
    expect(round.diagnostics.decoders.container.note).toMatch(/single-stream v7/);
    expect(round.diagnostics.decoders.pawns.note).toMatch(/not decoded/);
    expect(round.diagnostics.warnings.some((w) => /tracks.*not decoded/.test(w))).toBe(true);
    expect(round.diagnostics.warnings.some((w) => /startingteamscore/.test(w))).toBe(true);
  });

  it('keeps what decoded from a cut file', async () => {
    const small = buildV7(header, new Uint8Array(32), entries, 1000, { frameSize: 1024, seekTable: false });
    // the tail of the last frame (the channel block) is missing; the player records are early in it
    const cut = small.subarray(0, small.length - 1500);
    const r = await parseLegacyRound(cut);
    expect(r.diagnostics.decoders.container.ok).toBe(false);
    expect(r.diagnostics.decoders.container.note).toMatch(/stopped at byte/);
    expect(r.players.length).toBe(10);
  });
});

describe('container v8 (Y8S4 onwards, chunked)', () => {
  it('parses a Y9S2 round lost on time (fixed kill feed layout)', async () => {
    const header: FxHeader = {
      version: 'Y9S2',
      code: CODES.Y9S2,
      players: [...DEF, ...ATK].map((p, i) => ({
        playerid: p.id,
        profileid: p.profileId,
        playername: p.name,
        team: i < 5 ? 0 : 1,
      })),
      teamscore: [3, 2],
      recordingprofileid: 'profile-1',
    };
    const entries: FxEntry[] = [...DEF, ...ATK].map((p, i) => ({ tick: 2 + i, data: playerRecord(p) }));
    entries.push(
      { tick: 30, data: clockRecord(180) },
      { tick: 500, data: feedRow({ killer: 'Atk1', victim: 'Def1', headshot: true }) },
      { tick: 900, data: feedRow({ killer: 'Def2', victim: 'Atk2', headshot: false }) },
      { tick: 1800, data: clockRecord(0) },
    );
    const file = buildV8(header, new Uint8Array(64), entries, 2000);
    expect(readLegacyHeader(file)).toMatchObject({
      form: 'chunked',
      containerVersion: 8,
      era: { era: 'Y9S1U3-Y9S2' },
    });
    const r = await parseLegacyRound(file);
    expect(r.players.map((p) => `${p.name}:${p.teamIndex}:${p.operator.key}`).slice(0, 6)).toEqual([
      'Def1:0:mute',
      'Def2:0:smoke',
      'Def3:0:bandit',
      'Def4:0:castle',
      'Def5:0:jager',
      'Atk1:1:ash',
    ]);
    expect(feed(r)).toEqual(['Atk1>Def1 hs', 'Def2>Atk2']);
    expect(kills(r).map((k) => k.t)).toEqual([50, 90]);
    expect(r.attackerTeam).toBe(1);
    // defenders hold out: r6-dissect roundEnd gives the round to the defending team on time
    expect(roundEnd(r).winnerTeam).toBe(0);
    expect(r.header.startingScores).toEqual([2, 2]);
    expect(r.diagnostics.decoders.container.note).toMatch(/chunked v8: 1 static blobs, 1 channels/);
  });

  it('parses Y11S2 kill feed rows (property lists) with an unnamed player', async () => {
    const rolename: Record<string, string> = { ash: 'ASH', mute: 'MUTE', smoke: 'SMOKE', bandit: 'BANDIT' };
    const keys = ['mute', 'smoke', 'bandit', 'mute', 'smoke', 'ash', 'ash', 'ash', 'ash', 'ash'];
    const people = [...DEF, ...ATK];
    const header: FxHeader = {
      version: 'Y11S2',
      code: CODES.Y11S2,
      // the fourth defender's playername is empty in the header, as on some real rounds
      players: people.map((p, i) => ({
        playerid: p.id,
        profileid: p.profileId,
        playername: i === 3 ? '' : p.name,
        team: i < 5 ? 0 : 1,
        rolename: rolename[keys[i]],
      })),
      teamscore: [0, 1],
      startingteamscore: [0, 0],
      recordingprofileid: 'profile-1',
    };
    const entries: FxEntry[] = people.map((p, i) => ({
      tick: 2 + i,
      // the body record of Atk1 still has the operator from before a prep-phase swap; the header wins
      data: playerRecord({ ...p, op: i === 5 ? OPS.thermite : (OPS as Record<string, string>)[keys[i]] }),
    }));
    entries.push(
      { tick: 30, data: clockRecord(180) },
      {
        tick: 400,
        data: feedRow({ row: 1n, killer: 'Atk1', victim: 'Def1', headshot: true, weapon: 0x1234n }, true),
      },
      { tick: 410, data: feedRow({ row: 1n, killer: 'Atk1', victim: 'Def2', headshot: false }, true) }, // row 1 re-sent
      {
        tick: 500,
        data: feedRow(
          { row: 2n, killer: '', victim: 'Atk2', headshot: false, killerTeam: 1, victimTeam: 2 },
          true,
        ),
      },
      {
        tick: 600,
        data: feedRow(
          { row: 3n, killer: '', victim: 'Atk3', headshot: false, killerTeam: 0, victimTeam: 2 },
          true,
        ),
      },
      {
        tick: 700,
        data: feedRow(
          { row: 4n, killer: 'Atk4', victim: '', headshot: false, killerTeam: 2, victimTeam: 1 },
          true,
        ),
      },
    );
    const r = await parseLegacyRound(buildV8(header, new Uint8Array(8), entries, 1000));
    expect(r.players.map((p) => p.name)).toEqual([
      'Def1',
      'Def2',
      'Def3',
      'Def4',
      'Def5',
      'Atk1',
      'Atk2',
      'Atk3',
      'Atk4',
      'Atk5',
    ]);
    expect(r.players[5].operator.key).toBe('ash');
    // the record named the unnamed header player; its feed rows have empty names and a team
    expect(feed(r)).toEqual(['Atk1>Def1 hs', 'Def4>Atk2', '->Atk3', 'Atk4>Def4']);
    expect(kills(r)[0]).toMatchObject({ weaponHash: String(0x1234), teamkill: false });
    expect(kills(r)[2].killer).toBeUndefined();
    expect(roundEnd(r).winnerTeam).toBe(1);
  });
});

describe('older layouts and errors', () => {
  it('reads Y7 player records and clock strings (scanner)', () => {
    const body = concat(
      playerRecord(ATK[0], { y7: true, profile: false }),
      playerRecord(DEF[0], { y7: true, profile: false }),
      clockRecord(165, true),
      feedRowY8({ killer: 'Atk1', victim: 'Def1', headshot: true }),
      new Uint8Array(16),
    );
    const s = new LegacyScanner(body, { code: CODES.Y7S1, recordingProfileId: '', players: [] }).run();
    expect(s.players.map((p) => `${p.username}:${p.op}`)).toEqual([`Atk1:${OPS.ash}`, `Def1:${OPS.mute}`]);
    expect(s.clock.map((c) => c.remaining)).toEqual([165]);
    expect(s.updates.filter((u) => u.type === 'kill')).toMatchObject([
      { username: 'Atk1', target: 'Def1', headshot: true },
    ]);
  });

  it('completes one plant per attempt and ignores a repeated 0.00 packet', () => {
    const body = concat(
      ...[...ATK, ...DEF].map((p) => playerRecord(p)),
      defuserRecord('7.00', ATK[1].dissectId),
      defuserRecord('0.00', ATK[1].dissectId),
      defuserRecord('0.00', ATK[1].dissectId), // repeat: not a defuse
      defuserRecord('5.00', 0xdead), // a defender the records do not name
      defuserRecord('0.00', 0xdead),
      new Uint8Array(16),
    );
    const s = new LegacyScanner(body, { code: CODES.Y8S2, recordingProfileId: 'x', players: [] }).run();
    expect(s.updates.map((u) => `${u.type}:${u.username ?? '-'}`)).toEqual([
      'plantStart:Atk2',
      'plantComplete:Atk2',
      'disableComplete:-', // not credited to the planter
    ]);
  });

  it('gives the round to the defenders on a defuse by an unknown player', () => {
    const players = [0, 0, 1, 1].map((teamIndex, index) => ({ index, teamIndex }) as unknown as PlayerInfo);
    const events: GameEvent[] = [
      { kind: 'plant', t: 50, phase: 'complete', player: 0 },
      { kind: 'defuse', t: 80, phase: 'complete' },
    ];
    expect(dissectWinner(players, events, 0)).toEqual({ winner: 1, reason: 'DisabledDefuser' });
    expect(dissectWinner(players, events.slice(0, 1), 0)).toEqual({ winner: 0, reason: 'DefusedBomb' });
  });

  it('turns a Y11S2 death into a kill when its row is re-sent with the killer', () => {
    const body = concat(
      feedRow({ row: 5n, killer: '', victim: 'Def1', headshot: false, killerTeam: 0 }, true),
      feedRow({ row: 5n, killer: 'Atk1', victim: 'Def1', headshot: true }, true),
      feedRow({ row: 6n, killer: '', victim: 'Def2', headshot: false, killerTeam: 0 }, true),
    );
    const s = new LegacyScanner(body, { code: CODES.Y11S2, recordingProfileId: '', players: [] }).run();
    expect(
      s.updates.map((u) => `${u.type}:${u.username}>${u.target ?? ''}${u.headshot ? ' hs' : ''}`),
    ).toEqual(['kill:Atk1>Def1 hs', 'death:Def2>']);
  });

  it('rejects files that are not replays', async () => {
    await expect(parseLegacyRound(new TextEncoder().encode('I AM INVALID'))).rejects.toThrow(
      UnsupportedReplayError,
    );
    await expect(parseLegacyRound(new TextEncoder().encode('I AM INVALID'))).rejects.toThrow(
      /not a \.rec replay/,
    );
    expect(() => readLegacyHeader(new Uint8Array(4))).toThrow(UnsupportedReplayError);
  });

  it('rejects the current format with the reason', async () => {
    const header: FxHeader = { version: 'Y11S3', code: 10_200_000, players: [], teamscore: [0, 0] };
    const file = buildV8(header, new Uint8Array(8), [], 10);
    expect(readLegacyHeader(file).era.legacy).toBe(false);
    await expect(parseLegacyRound(file)).rejects.toThrow(
      /not an older replay format.*Y11S3 uses the current/,
    );
  });

  it('reads the prefix strictly', () => {
    const b = new Bytes()
      .raw(new TextEncoder().encode('dissect\0'))
      .u32(8)
      .lstr('UNKNOWN')
      .u32(5)
      .u32(1)
      .bytes();
    expect(parsePrefix(b)).toBeUndefined(); // first frame after the last
  });
});
