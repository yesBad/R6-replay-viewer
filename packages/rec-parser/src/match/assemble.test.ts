import {
  createMockRound,
  type GameEvent,
  MOCK_WORLD_ID,
  type PlayerTrack,
  type RoundData,
  type RoundEndEvent,
} from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../contracts';
import type { PacketStream } from '../core/PacketStream';
import { assembleRound, matchIdFromFile } from './assemble';
import { type DecoderResults, type DecoderTable, emptyResults, runDecoders } from './decoders';
import { parseRoundFromStream } from './index';
import { isPlainData, plainify } from './plain';

const MATCH_KINDS = new Set([
  'kill',
  'death',
  'operatorSwap',
  'plant',
  'defuse',
  'detonate',
  'phase',
  'message',
  'roundEnd',
]);
const WEAPON_KINDS = new Set(['shot', 'reload', 'weaponSwitch']);
const DEVICE_KINDS = new Set(['gadget', 'explosion']);

/** Deterministic shuffle (decoders emit in channel order, not time order). */
function shuffled<T>(xs: T[], seed = 7): T[] {
  const a = [...xs];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Split a mock RoundData into what each decoder would return, dropping the joins the assembly must redo:
 * viewing segments only in possession, no weapon owners (IK join), no health player index (pawn id join),
 * loadouts keyed by playerId only.
 */
function decoderOutputs(r: RoundData): DecoderResults {
  const res = emptyResults();
  r.tracks.forEach((tr, i) => {
    res.possession.pawnToPlayer[tr.presence[0].pawnEntityId] = i;
    if (tr.viewing) res.possession.viewing[i] = tr.viewing;
    res.possession.presence[i] = tr.presence;
  });
  res.pawns.tracks = shuffled(r.tracks).map((tr) => {
    const { viewing: _v, ...rest } = tr;
    return { ...rest, presence: [] };
  });
  const ev = shuffled(r.events);
  res.matchEvents = {
    events: ev.filter((e) => MATCH_KINDS.has(e.kind)),
    clock: r.clock,
    phases: { ...r.phases },
    site: r.site,
    attackerTeam: r.attackerTeam,
    scoreboard: r.scoreboard,
  };
  res.weapons = {
    weapons: r.weapons.map(({ ownerPlayerIndex: _o, ...w }) => w),
    events: ev.filter((e) => WEAPON_KINDS.has(e.kind)).map((e) => ({ ...e, player: undefined }) as GameEvent),
  };
  res.devices = { devices: r.devices, events: ev.filter((e) => DEVICE_KINDS.has(e.kind)) };
  res.health = {
    health: r.health.map(({ playerIndex: _p, ...h }) => h),
    events: ev.filter(
      (e) => !MATCH_KINDS.has(e.kind) && !WEAPON_KINDS.has(e.kind) && !DEVICE_KINDS.has(e.kind),
    ),
  };
  res.loadouts = { loadouts: r.loadouts.map(({ playerIndex: _p, ...l }) => l) };
  res.misc = { misc: r.misc };
  return res;
}

const sortKey = (e: GameEvent) => `${e.t.toFixed(4)}|${JSON.stringify(e)}`;
const canonical = (es: GameEvent[]) => es.map(sortKey).sort();

function assembleMock(mutate?: (res: DecoderResults, r: RoundData) => void, base = createMockRound(1)) {
  const res = decoderOutputs(base);
  mutate?.(res, base);
  const round = assembleRound({
    file: base.file,
    header: base.header,
    players: base.players,
    duration: base.duration,
    results: res,
    matchId: base.matchId,
    roundIndex: base.roundIndex,
  });
  return { base, round };
}

describe('assembleRound with the mock round split into decoder outputs', () => {
  const { base, round } = assembleMock();

  it('reproduces the mock round', () => {
    expect(round.schema).toBe(1);
    expect(round.matchId).toBe(base.matchId);
    expect(round.roundIndex).toBe(base.roundIndex);
    expect(round.players).toEqual(base.players);
    expect(round.attackerTeam).toBe(0);
    expect(round.phases).toEqual(base.phases);
    expect(round.mapKey).toBe('mock_house');
    expect(round.site).toBe(base.site);
    expect(round.clock).toEqual(base.clock);
    expect(round.scoreboard).toEqual(base.scoreboard);
    expect(round.devices).toEqual(base.devices);
    expect(round.duration).toBe(base.duration);
  });

  it('sorts events stably by time and keeps every event', () => {
    for (let i = 1; i < round.events.length; i++)
      expect(round.events[i].t).toBeGreaterThanOrEqual(round.events[i - 1].t);
    expect(canonical(round.events)).toEqual(canonical(base.events));
  });

  it('one track per player in index order, possession merged', () => {
    expect(round.tracks.map((t) => t.playerIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (let i = 0; i < 10; i++) {
      const a = round.tracks[i];
      const b = base.tracks[i];
      expect(a.pos).toEqual(b.pos);
      expect(a.view?.q).toEqual(b.view?.q);
      expect(a.ik?.held).toEqual(b.ik?.held);
      expect(a.presence).toEqual(b.presence);
      expect(a.viewing).toEqual(b.viewing);
    }
    // shared columns stay shared (structured clone sends them once)
    expect(round.tracks[0].bodyT).toBe(round.tracks[0].t);
  });

  it('joins weapons (IK hand targets), shots (weapon owner), health (pawn ids) and loadouts (player ids)', () => {
    expect(round.weapons.map((w) => w.ownerPlayerIndex)).toEqual(base.weapons.map((w) => w.ownerPlayerIndex));
    const shots = round.events.filter((e) => e.kind === 'shot');
    expect(shots.length).toBeGreaterThan(30);
    expect(shots.every((e) => e.kind === 'shot' && e.player !== undefined)).toBe(true);
    expect(canonical(shots)).toEqual(canonical(base.events.filter((e) => e.kind === 'shot')));
    expect(round.health.map((h) => h.playerIndex)).toEqual(base.health.map((h) => h.playerIndex));
    expect(round.loadouts.map((l) => l.playerIndex)).toEqual(base.loadouts.map((l) => l.playerIndex));
  });

  it('is plain data and survives structured clone', () => {
    expect(isPlainData(round)).toBe(true);
    const c = structuredClone(round);
    expect(c.tracks[3].pos).toEqual(round.tracks[3].pos);
    expect(c.events.length).toBe(round.events.length);
    expect(round.diagnostics.decoders.assembly?.ok).toBe(true);
  });

  it('keeps the known kills', () => {
    const kills = round.events
      .filter((e) => e.kind === 'kill')
      .map((e) => (e.kind === 'kill' ? [e.t, e.killer, e.victim, e.headshot, e.teamkill] : []));
    expect(kills).toEqual([
      [70, 5, 1, true, false],
      [82, 0, 6, false, false],
      [110, 8, 9, false, true],
      [125, 0, 5, true, false],
      [165, 7, 2, false, false],
      [187, 4, 8, true, false],
    ]);
  });
});

describe('assembleRound sanitising synthetic decoder output', () => {
  const { round } = assembleMock((res) => {
    res.matchEvents.events.push(
      { kind: 'kill', t: 70.3, killer: 5, victim: 1, headshot: true, teamkill: false }, // duplicate feed entry
      { kind: 'kill', t: 90, killer: 42, victim: 3, headshot: false, teamkill: true }, // bad killer → environment
      { kind: 'kill', t: 91, killer: 3, victim: 99, headshot: false, teamkill: false }, // bad victim → dropped
      { kind: 'kill', t: Number.NaN, killer: 1, victim: 4, headshot: false, teamkill: false }, // NaN → dropped
      { kind: 'message', t: 999, text: 'late' }, // clamped to the duration
      { kind: 'message', t: 47, text: 'Attackers have located the bombs' }, // exact duplicate
    );
    res.pawns.tracks.push({
      playerIndex: 77,
      t: new Float32Array(3),
      pos: new Float32Array(9),
      bodyT: new Float32Array(0),
      bodyQ: new Float32Array(0),
      presence: [],
    });
  });
  const ws = round.diagnostics.warnings.join('\n');

  it('drops / repairs bad events and reports it', () => {
    const k3 = round.events.find((e) => e.kind === 'kill' && e.victim === 3);
    expect(k3).toMatchObject({ kind: 'kill', t: 90, teamkill: false });
    expect(k3 && 'killer' in k3).toBe(false);
    expect(round.events.filter((e) => e.kind === 'kill' && e.victim === 1)).toHaveLength(1);
    expect(round.events.some((e) => e.kind === 'kill' && e.victim === 4)).toBe(false);
    expect(round.events.filter((e) => e.kind === 'message' && e.text.startsWith('Attackers'))).toHaveLength(
      1,
    );
    expect(round.events[round.events.length - 1]).toMatchObject({ kind: 'message', t: round.duration });
    expect(ws).toMatch(/duplicate kill/);
    expect(ws).toMatch(/kill with invalid victim/);
    expect(ws).toMatch(/non-finite t/);
    expect(ws).toMatch(/dropped a track with player index 77/);
  });

  it('normalises suicides, recomputes teamkills, truncates inconsistent columns, compacts views', () => {
    const big = new Float32Array(1000).fill(1);
    const { round: r } = assembleMock((res) => {
      res.matchEvents.events = res.matchEvents.events.map((e) =>
        e.kind === 'kill' && e.victim === 9 ? { ...e, killer: 9, teamkill: true } : e,
      );
      const tr = res.pawns.tracks.find((t) => t.playerIndex === 1) as PlayerTrack;
      tr.t = big.subarray(0, 10);
      tr.pos = big.subarray(100, 127); // 9 samples only
      tr.bodyT = tr.t;
      tr.bodyQ = new Float32Array(40);
      delete tr.view;
      delete tr.ik;
      res.misc.misc = [{ kind: 'mark', t: 5, data: new Map([['a', 1]]) as never }];
    });
    const k = r.events.find((e) => e.kind === 'kill' && e.victim === 9);
    expect(k).toMatchObject({ teamkill: false });
    expect(k && 'killer' in k).toBe(false);
    const tr = r.tracks[1];
    expect(tr.t.length).toBe(9);
    expect(tr.pos.length).toBe(27);
    expect(tr.pos.buffer.byteLength).toBe(27 * 4); // compacted out of the 4 KB buffer
    expect(r.misc[0].data).toEqual({ a: 1 });
    expect(isPlainData(r)).toBe(true);
  });

  it('turns −0 into 0 in plain numbers so a cached round equals a fresh parse', () => {
    const typed = new Float32Array([-0, 1]);
    const out = plainify({ n: [-0, 0.5], o: { x: -0 }, typed });
    expect(Object.is(out.n[0], 0)).toBe(true);
    expect(Object.is(out.o.x, 0)).toBe(true);
    expect(out.n[1]).toBe(0.5);
    expect(Object.is(out.typed[0], -0)).toBe(true); // typed arrays are stored binary and keep the sign
    expect(JSON.parse(JSON.stringify(out.o))).toEqual(out.o);
  });

  it('fills empty tracks for players without one', () => {
    const { round: r } = assembleMock((res) => {
      res.pawns.tracks = res.pawns.tracks.filter((t) => t.playerIndex !== 4);
    });
    expect(r.tracks).toHaveLength(10);
    expect(r.tracks[4].playerIndex).toBe(4);
    expect(r.tracks[4].presence).toEqual(base4Presence()); // `end: undefined` is dropped (plain data)
    expect(r.tracks[4].t.length).toBe(0);
  });
});

function base4Presence() {
  return createMockRound(1).tracks[4].presence;
}

describe('inference when decoders are silent', () => {
  /** Mock decoder outputs with the match-events channel reduced to `keep` kinds and no phases / team. */
  const silent = (keep: string[] = [], tweak?: (res: DecoderResults, r: RoundData) => void) =>
    assembleMock((res, r) => {
      res.matchEvents = { events: res.matchEvents.events.filter((e) => keep.includes(e.kind)) };
      tweak?.(res, r);
    }).round;
  const end = (r: RoundData) => r.events.find((e): e is RoundEndEvent => e.kind === 'roundEnd');

  it('attacker team and action start from spawn times, phase events synthesised', () => {
    const r = silent();
    expect(r.attackerTeam).toBe(0);
    expect(r.phases.actionStart).toBeCloseTo(45, 3);
    expect(r.phases.end).toBe(r.duration);
    expect(
      r.events.filter((e) => e.kind === 'phase').map((e) => (e.kind === 'phase' ? e.phase : '')),
    ).toEqual(['prep', 'action', 'end']);
    expect(r.diagnostics.decoders.assembly?.note).toMatch(/attackers=spawn actionStart=spawn/);
  });

  it('attacker team from a single team of tracks', () => {
    const r = silent([], (res, b) => {
      res.pawns.tracks = res.pawns.tracks.filter((t) => b.players[t.playerIndex].teamIndex === 1);
      res.possession.presence = {};
    });
    expect(r.attackerTeam).toBe(0); // only defenders (present from t=0) have tracks
  });

  it('phases from the clock and the plant', () => {
    const r = silent(['plant'], (res, b) => {
      res.matchEvents.clock = b.clock;
    });
    expect(r.phases.actionStart).toBe(45);
    expect(r.phases.plantAt).toBe(157);
  });

  it('defuse win', () => {
    const r = silent(['defuse', 'plant']);
    expect(end(r)).toMatchObject({ winnerTeam: 1, reason: 'defuse', t: 202 });
  });

  it('detonation: plant and attackers win', () => {
    const b = createMockRound(1);
    b.header.finalScores = [3, 1];
    const { round: r } = assembleMock((res) => {
      res.matchEvents = { events: res.matchEvents.events.filter((e) => e.kind === 'plant') };
    }, b);
    expect(end(r)).toMatchObject({ winnerTeam: 0, reason: 'detonate', t: 157 + 45 });
  });

  it('elimination: every player of the losing team died', () => {
    const b = createMockRound(1);
    b.header.finalScores = [3, 1];
    const { round: r } = assembleMock((res) => {
      res.matchEvents = {
        events: [5, 6, 7, 8, 9].map((victim, k) => ({
          kind: 'kill' as const,
          t: 60 + k,
          killer: 0,
          victim,
          headshot: false,
          teamkill: false,
        })),
      };
    }, b);
    expect(end(r)).toMatchObject({ winnerTeam: 0, reason: 'elimination', t: 64 });
  });

  it('time: defenders win after a full action phase without a plant', () => {
    const r = silent(['kill'], (res) => {
      res.matchEvents.events = res.matchEvents.events.filter((e) => e.t < 100);
    });
    // mock duration 210 s, action from 45 s → 165 s < 177 s: not time, but the kill feed exists → other
    expect(end(r)).toMatchObject({ winnerTeam: 1, reason: 'other' });
    const b = createMockRound(1);
    b.duration = 230;
    const { round: r2 } = assembleMock((res) => {
      res.matchEvents = { events: [] };
    }, b);
    expect(end(r2)).toMatchObject({ winnerTeam: 1, reason: 'time', t: 225 });
  });

  it('no winner in the header (abandoned 0-0): no synthesized round end', () => {
    const b = createMockRound(1);
    b.header.finalScores = [...b.header.startingScores];
    const { round: r } = assembleMock((res) => {
      res.matchEvents = { events: [] };
    }, b);
    expect(end(r)).toBeUndefined();
  });

  it('the header score overrides a disagreeing decoded winner and fills a missing reason', () => {
    const { round: r } = assembleMock((res) => {
      res.matchEvents.events = res.matchEvents.events.map((e) =>
        e.kind === 'roundEnd' ? { kind: 'roundEnd', t: e.t, winnerTeam: 0 } : e,
      );
    });
    expect(end(r)).toMatchObject({ winnerTeam: 1, reason: 'defuse', t: 203 });
    expect(r.diagnostics.warnings.join('\n')).toMatch(/disagrees with the header score/);
  });
});

describe('runDecoders isolation', () => {
  const players = createMockRound(1).players;
  const ctx = (): DecodeContext => ({
    header: createMockRound(1).header,
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
  });
  const ps = {} as PacketStream;

  it('runs in dependency order, catches throws / bad results and rolls back the context', () => {
    const order: string[] = [];
    const c = ctx();
    const table: Partial<DecoderTable> = {
      possession: () => {
        order.push('possession');
        return { pawnToPlayer: { '111': 0, '222': 99 }, viewing: {}, lookAngles: {}, presence: {} };
      },
      pawns: (_ps, cx) => {
        order.push('pawns');
        expect(cx.pawnToPlayer).toEqual({ '111': 0 }); // invalid index filtered
        return { tracks: [] };
      },
      matchEvents: (_ps, cx) => {
        order.push('matchEvents');
        cx.pawnToPlayer['333'] = 1; // partial mutation, then a crash
        throw new Error('boom');
      },
      weapons: (_ps, cx) => {
        order.push('weapons');
        expect(cx.pawnToPlayer['333']).toBeUndefined(); // rolled back
        return null as never;
      },
      devices: () => {
        order.push('devices');
        return { devices: 'nope', events: [] } as never;
      },
      health: () => {
        order.push('health');
        return { health: [] } as never; // events missing → filled + warning
      },
      loadouts: () => {
        order.push('loadouts');
        return { loadouts: [] };
      },
      misc: () => {
        order.push('misc');
        return { misc: [] };
      },
    };
    const { results, reports } = runDecoders(ps, c, { decoders: { loadouts: false } }, table);
    expect(order).toEqual(['possession', 'pawns', 'matchEvents', 'weapons', 'devices', 'health', 'misc']);
    expect(reports.possession.ok).toBe(true);
    expect(reports.pawns.ok).toBe(true); // its in-decoder expectation held
    expect(reports.matchEvents).toMatchObject({ ok: false });
    expect(reports.matchEvents.note).toMatch(/Error: boom/);
    expect(reports.weapons).toMatchObject({ ok: false });
    expect(reports.weapons.note).toMatch(/invalid result/);
    expect(reports.devices.note).toMatch(/devices is not an array/);
    expect(reports.health.ok).toBe(true);
    expect(results.health.events).toEqual([]);
    expect(reports.loadouts).toEqual({ ok: true, ms: 0, note: 'disabled' });
    expect(results.matchEvents.events).toEqual([]);
    expect(c.warnings.some((w) => w.startsWith('matchEvents: failed'))).toBe(true);
    expect(c.warnings).toContain('health: result has no events[]');
  });

  it('parseRoundFromStream: a failing decoder still yields a valid round', () => {
    const b = createMockRound(1);
    const kv: [string, string][] = [];
    for (const p of b.players)
      kv.push(
        ['playerid', p.playerId],
        ['profileid', p.profileId],
        ['playername', p.name],
        ['team', String(p.teamIndex)],
        ['rolename', p.operator.name ?? ''],
      );
    kv.push(
      ['worldid', MOCK_WORLD_ID],
      ['roundnumber', '4'],
      ['startingteamscore0', '2'],
      ['startingteamscore1', '1'],
      ['teamscore0', '2'],
      ['teamscore1', '2'],
      ['recordingplayerid', b.players[0].playerId],
    );
    const res = decoderOutputs(b);
    const fake = { header: kv, duration: b.duration } as unknown as PacketStream;
    const table = Object.fromEntries(
      Object.entries(res).map(([k, v]) => [
        k,
        k === 'weapons'
          ? () => {
              throw new RangeError('offset out of bounds');
            }
          : () => v,
      ]),
    ) as unknown as DecoderTable;
    const r = parseRoundFromStream(fake, { file: 'D:/x/Match-2026-01-01_12-00-00-0000-R05.rec' }, table);
    expect(r.matchId).toBe('Match-2026-01-01_12-00-00-0000');
    expect(r.roundIndex).toBe(4);
    expect(r.mapKey).toBe('mock_house');
    expect(r.diagnostics.decoders.weapons).toMatchObject({ ok: false });
    expect(r.weapons).toEqual([]);
    expect(r.events.filter((e) => e.kind === 'kill')).toHaveLength(6);
    expect(r.tracks).toHaveLength(10);
    expect(r.attackerTeam).toBe(0);
    expect(isPlainData(r)).toBe(true);
  });
});

describe('matchIdFromFile', () => {
  it('parses match id and round index', () => {
    expect(
      matchIdFromFile('C:\\r\\Match-2026-11-26_21-21-48-3440\\Match-2026-11-26_21-21-48-3440-R03.rec'),
    ).toEqual({
      matchId: 'Match-2026-11-26_21-21-48-3440',
      roundIndex: 2,
    });
    expect(matchIdFromFile('/x/folder/odd.rec')).toEqual({ matchId: 'folder' });
  });
});
