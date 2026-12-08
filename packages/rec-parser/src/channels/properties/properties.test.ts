/**
 * Synthetic token-stream tests for the match-events decoder. Every record is built byte by byte with the
 * token encoders below (layout: u8 4, then sections {u32 n, n token bytes}, zero padding).
 */
import type { GameEvent, PlayerInfo } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, type Packet } from '../../core/PacketStream';
import { TOK } from '../../core/propertyTree';
import type { EntValue } from './collect';
import {
  CLASS,
  collectFacts,
  decodeMatchEventsFrom,
  FEED_ARG,
  FEED_TEMPLATE,
  feedTemplateText,
  LINK,
  PROP,
  type PropertySource,
  walkRecord,
} from './index';
import { counterRises, normaliseText } from './resolve';

// ───────────────────────────── encoders ─────────────────────────────

const le32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const le64 = (v: number | bigint | string) => {
  const b = BigInt(v);
  return [...le32(Number(b & 0xffffffffn)), ...le32(Number(b >> 32n))];
};
const utf8 = new TextEncoder();
const V = {
  u8: (v: number) => [v & 0xff],
  u32: (v: number) => le32(v),
  i32: (v: number) => le32(v | 0),
  u64: (v: number | bigint | string) => le64(v),
  str: (s: string) => [...utf8.encode(s)],
};

class Toks {
  readonly b: number[] = [];
  block(ent: number, hash: number, count = 0) {
    this.b.push(TOK.block, ...le64(ent), ...le32(hash), ...le32(count));
    return this;
  }
  prop(hash: number, v: number[]) {
    this.b.push(TOK.prop, ...le32(hash), v.length, ...v);
    return this;
  }
  eprop(ent: number, hash: number, v: number[]) {
    this.b.push(TOK.entProp, ...le64(ent), ...le32(hash), v.length, ...v);
    return this;
  }
  arr(hash: number, index: number, v: number[]) {
    this.b.push(TOK.arr, ...le32(hash), ...le32(index), v.length, ...v);
    return this;
  }
  decl(hash: number, ent: number, cls: number) {
    this.b.push(TOK.decl, ...le32(hash), ...le64(ent), ...le32(cls));
    return this;
  }
  link(parent: number, hash: number, child: number, cls: number) {
    this.b.push(TOK.link, ...le64(parent), ...le32(hash), ...le64(child), ...le32(cls));
    return this;
  }
  aref(hash: number, index: number, ent: number, cls: number) {
    this.b.push(TOK.arrRef, ...le32(hash), ...le32(index), ...le64(ent), ...le32(cls));
    return this;
  }
  /** Append another token list (one section built from parts). */
  merge(o: Toks) {
    this.b.push(...o.b);
    return this;
  }
}
const toks = () => new Toks();

/** A record with the given sections (undefined = empty section) and trailing zero padding. */
function record(...sections: (Toks | undefined)[]): Uint8Array {
  const out = [0x04];
  for (const s of sections) {
    const b = s?.b ?? [];
    out.push(...le32(b.length), ...b);
  }
  out.push(0, 0, 0, 0, 0, 0, 0, 0);
  return Uint8Array.from(out);
}

// ───────────────────────────── synthetic round ─────────────────────────────

const ROOT = 4028123486;
const FEED_BLOCK = 0x79366538;
const PLAYER_BLOCK = 0x11111111;
const TEAM_BLOCK = 0x22222222;
const PE = (i: number) => 0xf0039b00 + i;
const ST = (i: number) => 0xf1000000 + i;
const DF = (i: number) => 0xf2000000 + i;
const TE = (t: number) => 0xf3000000 + t;
const CLOCK = 0xf4000000;
const SITE = 0xf6000000;
const pid = (i: number) => String(1000000000000000 + i);
const name = (i: number) => `Name${i}`;
const THERMITE = '92270642760';
const MUTE = '92270642318';
const NOMAD = '161289666248';
const UNKNOWN_OP = '174977508808';

class Round implements PropertySource {
  private readonly recs: Packet[] = [];
  private staticData: Uint8Array | undefined;
  private feedSeq = 0;
  duration = 0;

  constructor(
    opts: {
      prior?: Record<number, { kills: number; deaths: number }>;
      noStatic?: boolean;
      sites?: 'teams' | 'single';
    } = {},
  ) {
    if (opts.noStatic) return;
    const s = toks().block(ROOT, 0x09e48417);
    s.link(ROOT, 0xfbc3463e, CLOCK, CLASS.clock);
    for (let i = 0; i < 10; i++) {
      const prior = opts.prior?.[i] ?? { kills: 0, deaths: 0 };
      s.block(PE(i), PLAYER_BLOCK)
        .eprop(PE(i), PROP.playerId, V.u64(pid(i)))
        .prop(PROP.playerName, V.str(name(i)))
        .prop(PROP.teamRef, V.u64(TE(i < 5 ? 0 : 1)))
        .link(PE(i), LINK.stats, ST(i), CLASS.stats)
        .eprop(ST(i), PROP.kills, V.i32(prior.kills))
        .prop(PROP.deaths, V.i32(prior.deaths))
        .prop(PROP.assists, V.i32(0))
        .prop(PROP.score, V.i32(10 * i))
        // the link makes the PLAYER current again: the operator below belongs to the player entity
        .link(PE(i), LINK.defuser, DF(i), CLASS.defuser)
        .prop(PROP.operatorId, V.u64(i === 2 ? UNKNOWN_OP : i < 5 ? THERMITE : MUTE))
        .eprop(DF(i), PROP.defuserState, V.u32(2));
    }
    for (const t of [0, 1]) {
      s.block(TE(t), TEAM_BLOCK);
      for (let j = 0; j < 5; j++) s.aref(PROP.teamPlayers, j, PE(t * 5 + j), CLASS.player);
      s.eprop(TE(t), PROP.score, V.i32(0));
    }
    if (opts.sites === 'single') {
      // no team links / active flags: the only named site entity is used
      s.block(ROOT, 0x09e48417).decl(0x33333333, SITE, CLASS.site);
      s.eprop(SITE, PROP.locationName, V.str('2F Kitchen<br/>2F Dining'));
      s.eprop(SITE + 1, PROP.locationName, V.str('RANDOM'));
    } else {
      // the defenders' (team 1) pick is active; team 0's stale pick comes last
      s.link(TE(1), LINK.teamSite, SITE, CLASS.site)
        .eprop(SITE, PROP.locationName, V.str('2F Kitchen<br/>2F Dining'))
        .prop(PROP.siteActive, V.u32(1));
      s.link(TE(0), LINK.teamSite, SITE + 1, CLASS.site)
        .eprop(SITE + 1, PROP.locationName, V.str('B Garage<br/>B Laundry'))
        .prop(PROP.siteActive, V.u32(2));
    }
    this.staticData = record(s);
  }

  add(t: number, s0?: Toks, s1?: Toks) {
    this.recs.push({ frame: this.recs.length, t, data: record(s0, s1) });
    this.duration = Math.max(this.duration, t);
    return this;
  }
  addRaw(t: number, data: Uint8Array) {
    this.recs.push({ frame: this.recs.length, t, data });
    return this;
  }
  clock(t: number, ms: number, state = 0) {
    return this.add(
      t,
      toks()
        .eprop(CLOCK, PROP.clockSeconds, V.u32(Math.floor(ms / 1000)))
        .prop(PROP.clockMs, V.u32(ms))
        .prop(PROP.roundState, V.u32(state)),
    );
  }
  /** Prep 45 s from t = 1, action from t = 46 sampled every 10 s up to `until`. */
  prepAndAction(until: number) {
    for (const t of [1, 11, 21, 31, 41]) this.clock(t, 45000 - (t - 1) * 1000);
    this.clock(45.9, 100);
    for (let t = 46; t <= until; t += 10) this.clock(t, 180000 - (t - 46) * 1000);
    return this;
  }
  feedEntry(fields: {
    killer?: string;
    victim?: string;
    type?: number;
    kind?: number;
    hs?: boolean;
    weapon?: string;
  }) {
    const ent = 0xf5000000 + this.feedSeq++;
    return { ent, toks: this.feedToks(ent, fields) };
  }
  feedToks(
    ent: number,
    f: { killer?: string; victim?: string; type?: number; kind?: number; hs?: boolean; weapon?: string },
  ) {
    const s = toks()
      .block(ent, FEED_BLOCK)
      .eprop(ent, PROP.feedType, V.u32(f.type ?? 0));
    if (f.killer !== undefined) s.prop(PROP.feedKiller, V.str(f.killer));
    if (f.victim !== undefined) s.prop(PROP.feedVictim, V.str(f.victim));
    s.prop(PROP.feedKind, V.u32(f.kind ?? 1));
    if (f.hs !== undefined) s.prop(PROP.feedHeadshot, V.u8(f.hs ? 1 : 0));
    if (f.weapon) s.prop(PROP.feedWeapon, V.u64(f.weapon));
    return s;
  }
  stats(i: number, v: { kills?: number; deaths?: number }, ent = ST(i)) {
    const s = toks();
    if (v.kills !== undefined) s.eprop(ent, PROP.kills, V.i32(v.kills));
    if (v.deaths !== undefined) s.eprop(ent, PROP.deaths, V.i32(v.deaths));
    return s;
  }
  defuser(t: number, i: number, state: number | undefined, timer?: string, carried?: boolean) {
    const s = toks();
    if (state !== undefined) s.eprop(DF(i), PROP.defuserState, V.u32(state));
    if (timer !== undefined) s.eprop(DF(i), PROP.defuserTimer, V.str(timer));
    if (carried !== undefined) s.eprop(DF(i), PROP.defuserCarried, V.u8(carried ? 1 : 0));
    return this.add(t, s);
  }

  byType(typeId: number): Packet[] {
    return typeId === CHANNEL.properties ? [...this.recs].sort((a, b) => a.t - b.t || a.frame - b.frame) : [];
  }
  static(typeId: number): Uint8Array | undefined {
    return typeId === CHANNEL.properties ? this.staticData : undefined;
  }
}

function makeCtx(finalScores: [number, number], ops: Record<number, string> = {}): DecodeContext {
  const raw: [string, string][] = [];
  const players: PlayerInfo[] = [];
  for (let i = 0; i < 10; i++) {
    raw.push(['playerid', pid(i)], ['playername', name(i)]);
    const side = i < 5 ? 'attacker' : 'defender';
    players.push({
      index: i,
      playerId: pid(i),
      profileId: `profile-${i}`,
      name: `P${i}`,
      teamIndex: i < 5 ? 0 : 1,
      alliance: i < 5 ? 3 : 4,
      operator: { side, name: ops[i] ?? (i < 5 ? 'THERMITE' : 'MUTE') },
      isRecordingPlayer: i === 0,
    });
  }
  return {
    header: {
      version: 'Y11S3_test',
      code: 0,
      datetime: '2026-01-01-00-00-00',
      matchType: 2,
      worldId: '1',
      gameModeId: '327933806',
      roundsPerMatch: 9,
      roundsPerMatchOvertime: 3,
      roundNumber: 0,
      overtimeRoundNumber: 0,
      teamNames: ['A', 'B'],
      startingScores: [0, 0],
      finalScores,
      matchUuid: 'test',
      startTime: 0,
      endTime: 0,
      recordingPlayerId: pid(0),
      recordingProfileId: 'profile-0',
      raw,
    },
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
  };
}

const ofKind = <K extends GameEvent['kind']>(events: GameEvent[], kind: K) =>
  events.filter((e): e is Extract<GameEvent, { kind: K }> => e.kind === kind);

/** The full scenario: kills (named, hidden victim, hidden killer, TK, suicide, re-send, duplicate),
 *  a prep swap, a message, a reconnect, plant → defuse cancel → defuse complete. */
function fullRound() {
  const r = new Round({ prior: { 9: { kills: 3, deaths: 2 } } }).prepAndAction(126);
  // prep swap of player 2 (unknown placeholder → NOMAD)
  r.add(5, toks().eprop(PE(2), PROP.operatorId, V.u64(NOMAD)));
  // player 0 picks up the defuser
  r.defuser(50, 0, undefined, undefined, true);
  // 1. named kill, headshot; counters move in the same record
  const k1 = r.feedEntry({ killer: name(0), victim: name(5), hs: true, weapon: '1366019628' });
  r.add(60, r.stats(0, { kills: 1 }).eprop(ST(5), PROP.deaths, V.i32(1)), k1.toks);
  // the feed re-sends the same entry entity when the feed array changes
  r.add(60.5, undefined, r.feedToks(k1.ent, { killer: name(0), victim: name(5), hs: true }));
  // 2. hidden victim: recovered from the deaths rise in the next record
  r.add(70, r.stats(1, { kills: 1 }), r.feedEntry({ killer: name(1), victim: '' }).toks);
  r.add(70.02, r.stats(6, { deaths: 1 }));
  // 3. hidden killer: recovered from the opposite team's kills rise
  r.add(
    75,
    r.stats(2, { kills: 1 }).eprop(ST(7), PROP.deaths, V.i32(1)),
    r.feedEntry({ killer: '', victim: name(7) }).toks,
  );
  // 4. team kill (no kills rise)
  r.add(80, r.stats(4, { deaths: 1 }), r.feedEntry({ killer: name(3), victim: name(4) }).toks);
  // 5. suicide
  r.add(85, r.stats(8, { deaths: 1 }), r.feedEntry({ killer: name(8), victim: name(8) }).toks);
  // 6. a second entry for an already dead victim
  r.add(86, undefined, r.feedEntry({ killer: name(1), victim: name(5) }).toks);
  // a feedback message naming a player (real names must be replaced by ctx names)
  const m = r.feedEntry({ type: 2 });
  r.add(90, undefined, m.toks.arr(PROP.feedText, 0, V.str(`${name(3)} has found the bomb`)));
  // player 9 reconnects: fresh stats entity, counters restored 0 → 3 / 2 right after
  r.add(
    100,
    toks()
      .link(PE(9), LINK.stats, ST(19), CLASS.stats)
      .merge(r.stats(9, { kills: 0, deaths: 0 }, ST(19))),
  );
  r.add(100.2, r.stats(9, { kills: 3, deaths: 2 }, ST(19)));
  // plant by player 0
  r.defuser(120, 0, 0, '7.000');
  r.defuser(123.5, 0, undefined, '3.500');
  r.defuser(127, 0, undefined, '0.000');
  r.defuser(127.05, 0, 2);
  r.clock(127.05, 45000);
  r.clock(137.05, 35000);
  // defuse by player 9: cancelled, then completed
  r.defuser(130, 9, 1, '7.000');
  r.defuser(132, 9, 2, '5.000');
  r.defuser(140, 9, 1, '7.000');
  r.defuser(147, 9, undefined, '0.000');
  r.defuser(147.05, 9, 2);
  r.clock(147.05, 25000);
  // round end: the clock is zeroed (not a natural run-out), team 1's score rises
  r.clock(147.5, 0, 3);
  r.add(147.6, toks().eprop(TE(1), PROP.score, V.i32(1)));
  return r;
}

// ───────────────────────────── tests ─────────────────────────────

describe('walkRecord', () => {
  it('reads every section and skips empty ones and padding', () => {
    const s0 = toks().eprop(CLOCK, PROP.clockSeconds, V.u32(44));
    const s1 = toks().block(0xf5000001, FEED_BLOCK).prop(PROP.feedKiller, V.str('x'));
    const s3 = toks().eprop(0xf7000000, 0x31c825ec, V.u32(5));
    const w = walkRecord(record(s0, s1, undefined, s3));
    expect(w.ok).toBe(true);
    expect(w.sections.map((s) => s.index)).toEqual([0, 1, 3]);
    expect(w.entries.map((e) => e.section)).toEqual([0, 1, 1, 3]);
    expect(w.entries[2].ent).toBe(String(0xf5000001));
  });

  it('makes the parent of a link the current entity', () => {
    const s = toks()
      .eprop(ST(0), PROP.kills, V.i32(0))
      .link(PE(0), LINK.defuser, DF(0), CLASS.defuser)
      .prop(PROP.operatorId, V.u64(THERMITE))
      .block(PE(1), PLAYER_BLOCK)
      .decl(0x1, 0xf8000000, 0x2)
      .prop(PROP.playerName, V.str('n'));
    const w = walkRecord(record(s));
    expect(w.entries.map((e) => e.ent)).toEqual([ST(0), PE(0), PE(0), PE(1), PE(1), PE(1)].map(String));
    // the core tokenizer keeps the stats entity current after the link
    expect(w.entries[2].tok.ent).toBe(String(ST(0)));
  });

  it('reports overrunning sections and unknown opcodes without throwing', () => {
    const bad = Uint8Array.from([0x04, ...le32(50), 0x22, 0, 0]);
    const w = walkRecord(bad);
    expect(w.ok).toBe(false);
    expect(w.issues[0]).toMatch(/overruns/);
    const unk = walkRecord(Uint8Array.from([0x04, ...le32(2), 0x99, 0x00]));
    expect(unk.ok).toBe(false);
    expect(unk.issues[0]).toMatch(/unknown op 0x99/);
    expect(walkRecord(Uint8Array.of(0x05, 0, 0, 0, 0)).ok).toBe(false);
  });
});

describe('collectFacts', () => {
  it('keeps feed fields only on feed entities and snapshots them per record', () => {
    const r = new Round();
    // the HUD reuses the killer hash on a non-feed entity: ignored
    r.add(10, toks().eprop(0xf7000000, PROP.feedKiller, V.str('hud')));
    const e = r.feedEntry({ killer: name(0), victim: name(5), hs: false });
    r.add(60, undefined, e.toks);
    const f = collectFacts(r.static(CHANNEL.properties), r.byType(CHANNEL.properties));
    expect(f.feed.length).toBe(1);
    expect(f.feed[0]).toMatchObject({ killer: name(0), victim: name(5), headshot: false, type: 0, kind: 1 });
    expect(f.operator.filter((o) => o.ent === String(PE(0))).length).toBe(1);
    expect(f.teamPlayers.get(String(TE(1)))?.length).toBe(5);
    expect(f.clockMs.length).toBe(0); // static clock values are skipped
  });
});

describe('decodeMatchEvents (synthetic round)', () => {
  const ctx = makeCtx([0, 1], { 2: 'NOMAD' });
  const res = decodeMatchEventsFrom(fullRound(), ctx);
  const kills = ofKind(res.events, 'kill');

  it('resolves the kill feed, including hidden names', () => {
    expect(kills.length).toBe(5);
    expect(kills.map((k) => [k.killer, k.victim])).toEqual([
      [0, 5],
      [1, 6],
      [2, 7],
      [3, 4],
      [undefined, 8],
    ]);
    expect(kills[0]).toMatchObject({ headshot: true, teamkill: false, weaponHash: '1366019628' });
    expect(kills[3].teamkill).toBe(true);
    expect(kills[4].teamkill).toBe(false);
    expect(ctx.warnings).toContain(
      'matchEvents: 2 hidden kill-feed names recovered from scoreboard counters',
    );
    expect(ctx.warnings.some((w) => w.includes('1 duplicate kill-feed'))).toBe(true);
    expect(ctx.warnings.some((w) => w.includes('did not resolve'))).toBe(false);
  });

  it('ignores the reconnect restore of a fresh stats entity', () => {
    expect(kills.some((k) => k.victim === 9 || k.killer === 9)).toBe(false);
    expect(ctx.warnings.some((w) => w.includes('no kill-feed entry'))).toBe(false);
    expect(res.scoreboard?.find((r) => r.playerIndex === 9)).toEqual({
      playerIndex: 9,
      score: 0,
      kills: 3,
      assists: 0,
    });
    expect(res.scoreboard?.find((r) => r.playerIndex === 0)).toEqual({
      playerIndex: 0,
      score: 0,
      kills: 1,
      assists: 0,
    });
    expect(res.scoreboard?.length).toBe(10);
  });

  it('reports the start operators and the prep swap', () => {
    expect(res.startOperators?.[0]?.id).toBe(THERMITE);
    expect(res.startOperators?.[0]?.name).toBe('THERMITE');
    expect(res.startOperators?.[2]?.id).toBe(UNKNOWN_OP);
    const swaps = ofKind(res.events, 'operatorSwap');
    expect(swaps.length).toBe(1);
    expect(swaps[0]).toMatchObject({
      t: 5,
      player: 2,
      from: { id: UNKNOWN_OP },
      to: { id: NOMAD, name: 'NOMAD' },
    });
  });

  it('normalises messages to the caller’s player names', () => {
    const msgs = ofKind(res.events, 'message');
    expect(msgs.map((m) => m.text)).toEqual(['P3 has found the bomb']);
  });

  it('decodes the clock and phases', () => {
    expect(res.phases).toEqual({ prepStart: 1, actionStart: 46, plantAt: 127.05, end: 147.5 });
    const c = res.clock;
    expect(c).toBeDefined();
    if (!c) return;
    expect(c.remaining[0]).toBeCloseTo(45, 3);
    expect([...new Set(c.phase)]).toEqual([0, 1, 2]);
    for (let i = 1; i < c.t.length; i++) expect(c.t[i]).toBeGreaterThan(c.t[i - 1]);
    // collinear samples are dropped: look up the last kept sample at or before t
    const at = (t: number) => c.t.findLastIndex((x) => x <= t + 1e-4);
    expect(c.phase[at(41)]).toBe(0);
    expect(c.remaining[at(46)]).toBeCloseTo(180, 3);
    expect(c.phase[at(100)]).toBe(1);
    expect(c.remaining[at(127.05)]).toBeCloseTo(45, 3);
    expect(c.phase[at(127.05)]).toBe(2);
    // 19 raw samples; the linear countdown runs collapse to their end points
    expect(c.t.length).toBeLessThan(19);
    expect(ofKind(res.events, 'phase').map((p) => p.phase)).toEqual(['prep', 'action', 'postPlant', 'end']);
  });

  it('decodes plant, defuse cancel / complete, the site and the winner', () => {
    expect(ofKind(res.events, 'plant').map((p) => [p.phase, p.player, p.t])).toEqual([
      ['start', 0, 120],
      ['complete', 0, 127.05],
    ]);
    expect(ofKind(res.events, 'defuse').map((p) => [p.phase, p.player, p.t])).toEqual([
      ['start', 9, 130],
      ['cancel', 9, 132],
      ['start', 9, 140],
      ['complete', 9, 147.05],
    ]);
    expect(ofKind(res.events, 'plant')[0].site).toBe('2F Kitchen / 2F Dining');
    expect(res.site).toBe('2F Kitchen / 2F Dining');
    expect(res.attackerTeam).toBe(0);
    expect(ofKind(res.events, 'detonate').length).toBe(0);
    expect(ofKind(res.events, 'roundEnd')).toEqual([
      { kind: 'roundEnd', t: 147.5, winnerTeam: 1, reason: 'defuse' },
    ]);
    expect(ctx.warnings.some((w) => w.includes('round winner'))).toBe(false);
  });

  it('maps player entities to player indices', () => {
    const m = res.playerEntityToPlayer ?? {};
    expect(m[String(PE(3))]).toBe(3);
    expect(m[String(PE(9))]).toBe(9);
    expect(Object.keys(m).length).toBe(10);
    // child entities (stats, defuser) resolve internally but are not player entities
    expect(m[String(ST(3))]).toBeUndefined();
    expect(m[String(DF(7))]).toBeUndefined();
  });

  it('sorts events by time', () => {
    for (let i = 1; i < res.events.length; i++)
      expect(res.events[i].t).toBeGreaterThanOrEqual(res.events[i - 1].t);
  });
});

describe('decodeMatchEvents (round endings)', () => {
  it('detects a time-out', () => {
    const r = new Round().prepAndAction(216);
    r.clock(225, 1000).clock(226, 0).clock(226.2, 0, 3);
    const res = decodeMatchEventsFrom(r, makeCtx([0, 1]));
    expect(ofKind(res.events, 'roundEnd')[0]).toMatchObject({ winnerTeam: 1, reason: 'time' });
  });

  it('does not mistake the round-end zeroing for a time-out or detonation', () => {
    const r = new Round().prepAndAction(126);
    r.clock(126.5, 0, 3);
    const res = decodeMatchEventsFrom(r, makeCtx([1, 0]));
    expect(ofKind(res.events, 'roundEnd')[0]).toMatchObject({
      t: 126.5,
      winnerTeam: 0,
      reason: 'elimination',
    });
  });

  it('detects a detonation after a completed plant', () => {
    const r = new Round().prepAndAction(96);
    r.defuser(93, 1, 0, '7.000').defuser(100, 1, undefined, '0.000').defuser(100.05, 1, 2);
    r.clock(100.05, 45000).clock(120, 25000).clock(144, 1000).clock(145, 0).clock(145.3, 0, 3);
    const res = decodeMatchEventsFrom(r, makeCtx([1, 0]));
    expect(ofKind(res.events, 'detonate').map((d) => d.t)).toEqual([145]);
    expect(ofKind(res.events, 'roundEnd')[0]).toMatchObject({ winnerTeam: 0, reason: 'detonate' });
    expect(res.phases?.plantAt).toBe(100.05);
    expect(res.attackerTeam).toBe(0);
  });

  it('cancels a plant that the round end cut off', () => {
    const r = new Round().prepAndAction(116);
    r.defuser(125, 3, 0, '7.000');
    r.clock(126, 100000).clock(126.5, 0, 3);
    r.defuser(131, 3, undefined, '0.000').defuser(132, 3, 2);
    const res = decodeMatchEventsFrom(r, makeCtx([0, 1]));
    expect(ofKind(res.events, 'plant').map((p) => [p.phase, p.t])).toEqual([
      ['start', 125],
      ['cancel', 126.5],
    ]);
    expect(res.phases?.plantAt).toBeUndefined();
    expect(ofKind(res.events, 'roundEnd')[0]).toMatchObject({ winnerTeam: 1, reason: 'elimination' });
  });

  it('recovers a death the feed missed from paired counters', () => {
    const r = new Round().prepAndAction(126);
    r.add(70, r.stats(6, { kills: 1 }).eprop(ST(2), PROP.deaths, V.i32(1)));
    // a stat correction during prep has no partner and is ignored
    r.add(20, r.stats(3, { deaths: 1 }));
    r.clock(126.5, 0, 3);
    const ctx = makeCtx([0, 1]);
    const res = decodeMatchEventsFrom(r, ctx);
    expect(ofKind(res.events, 'kill').map((k) => [k.killer, k.victim])).toEqual([[6, 2]]);
    expect(ctx.warnings.some((w) => w.includes('no kill-feed entry'))).toBe(true);
  });
});

describe('decodeMatchEvents (feed rows and bomb edge cases)', () => {
  it('keeps a recycled feed entity’s new row and its fields sent before the type token', () => {
    const r = new Round().prepAndAction(126);
    const e = r.feedEntry({ killer: name(0), victim: name(5) });
    r.add(60, r.stats(0, { kills: 1 }).eprop(ST(5), PROP.deaths, V.i32(1)), e.toks);
    // the same entity later carries another kill (re-used row) …
    r.add(
      70,
      r.stats(1, { kills: 1 }).eprop(ST(6), PROP.deaths, V.i32(1)),
      r.feedToks(e.ent, { killer: name(1), victim: name(6) }),
    );
    // … and a new row whose names arrive before its type token in the same record
    const ent = 0xf5000100;
    const early = toks()
      .eprop(ent, PROP.feedKiller, V.str(name(2)))
      .prop(PROP.feedVictim, V.str(name(7)))
      .prop(PROP.feedType, V.u32(0))
      .prop(PROP.feedKind, V.u32(1));
    r.add(80, toks().aref(0x22747cc0, 0, ent, CLASS.feedEntry), undefined);
    r.add(80.01, r.stats(2, { kills: 1 }).eprop(ST(7), PROP.deaths, V.i32(1)), early);
    // two messages on one entity (the first re-sent)
    const m = r.feedEntry({ type: 2 });
    r.add(90, undefined, m.toks.arr(PROP.feedText, 0, V.str('first')));
    r.add(91, undefined, r.feedToks(m.ent, { type: 2 }).arr(PROP.feedText, 0, V.str('first')));
    r.add(95, undefined, r.feedToks(m.ent, { type: 2 }).arr(PROP.feedText, 0, V.str('second')));
    r.clock(126.5, 0, 3);
    const ctx = makeCtx([1, 0]);
    const res = decodeMatchEventsFrom(r, ctx);
    expect(ofKind(res.events, 'kill').map((k) => [k.killer, k.victim])).toEqual([
      [0, 5],
      [1, 6],
      [2, 7],
    ]);
    expect(ofKind(res.events, 'message').map((x) => x.text)).toEqual(['first', 'second']);
    expect(ctx.warnings).toEqual([]);
  });

  it('renders the Y11S4 localised "found the bombs" message (template id + arguments, no literal text)', () => {
    const r = new Round().prepAndAction(96);
    const m = r.feedEntry({ type: 2 });
    const loc = m.toks
      .prop(PROP.feedText, V.u64(FEED_TEMPLATE.bombsFound))
      .arr(PROP.feedText, 1, V.u8(3))
      .arr(PROP.feedText, 2, V.u32(FEED_ARG.player))
      .arr(PROP.feedText, 3, V.str(name(3)))
      .arr(PROP.feedText, 4, V.u32(FEED_ARG.site1))
      .arr(PROP.feedText, 5, V.str('2F Office'))
      .arr(PROP.feedText, 6, V.u32(FEED_ARG.site2))
      .arr(PROP.feedText, 7, V.str('2F Bedroom'));
    r.add(90, undefined, loc);
    // an unknown template is not rendered
    const u = r.feedEntry({ type: 2 });
    r.add(
      92,
      undefined,
      u.toks
        .prop(PROP.feedText, V.u64(0x6500000000012345n))
        .arr(PROP.feedText, 1, V.u8(1))
        .arr(PROP.feedText, 2, V.u32(FEED_ARG.player))
        .arr(PROP.feedText, 3, V.str(name(4))),
    );
    r.clock(126.5, 0, 3);
    const ctx = makeCtx([1, 0]);
    const res = decodeMatchEventsFrom(r, ctx);
    expect(ofKind(res.events, 'message').map((x) => [x.t, x.text])).toEqual([[90, 'P3 has found the bombs']]);
    expect(ctx.warnings).toEqual([]);
  });

  it('feedTemplateText needs a known template and its player argument', () => {
    const args = { [FEED_ARG.player]: 'A', [FEED_ARG.site1]: 'x' };
    expect(feedTemplateText(FEED_TEMPLATE.bombsFound, args)).toBe('A has found the bombs');
    expect(feedTemplateText(FEED_TEMPLATE.bombsFound, { [FEED_ARG.site1]: 'x' })).toBeUndefined();
    expect(feedTemplateText('18446744073709551615', args)).toBeUndefined();
    expect(feedTemplateText(undefined, undefined)).toBeUndefined();
  });

  it('completes a defuse whose idle state arrives after the round end', () => {
    const r = new Round().prepAndAction(96);
    r.defuser(93, 1, 0, '7.000').defuser(100, 1, undefined, '0.001').defuser(100.05, 1, 2);
    r.clock(100.05, 45000);
    r.defuser(110, 7, 1, '7.000').defuser(117, 7, undefined, '0.002');
    r.clock(117, 28000, 3);
    r.defuser(117.3, 7, 2);
    const res = decodeMatchEventsFrom(r, makeCtx([0, 1]));
    expect(ofKind(res.events, 'defuse').map((d) => [d.phase, d.t])).toEqual([
      ['start', 110],
      ['complete', 117],
    ]);
    expect(ofKind(res.events, 'roundEnd')[0]).toMatchObject({ winnerTeam: 1, reason: 'defuse' });
  });

  it('completes an action still running at the round end whose countdown ran out', () => {
    const r = new Round().prepAndAction(96);
    r.defuser(93, 1, 0, '7.000').defuser(100, 1, undefined, '0.000');
    r.clock(100, 45000).clock(144, 1000).clock(145, 0).clock(145.3, 0, 3);
    const res = decodeMatchEventsFrom(r, makeCtx([1, 0]));
    expect(ofKind(res.events, 'plant').map((p) => [p.phase, p.t])).toEqual([
      ['start', 93],
      ['complete', 100],
    ]);
    expect(res.phases?.plantAt).toBe(100);
  });

  it('does not let a stale timer complete the next action', () => {
    const r = new Round().prepAndAction(126);
    r.defuser(93, 1, 0, '7.000').defuser(95, 1, undefined, '0.050');
    // a glitch: the plant goes idle with ~0 left but the clock never reset, then a new plant starts
    // in a record without a timer and is cancelled
    r.defuser(95.1, 1, 2);
    r.defuser(100, 1, 0).defuser(102, 1, 2, '5.000');
    r.clock(126.5, 0, 3);
    const res = decodeMatchEventsFrom(r, makeCtx([1, 0]));
    expect(ofKind(res.events, 'plant').map((p) => p.phase)).toEqual(['start', 'complete', 'start', 'cancel']);
  });

  it('falls back to the only named site entity and ignores RANDOM', () => {
    const r = new Round({ sites: 'single' }).prepAndAction(126);
    r.clock(126.5, 0, 3);
    expect(decodeMatchEventsFrom(r, makeCtx([1, 0])).site).toBe('2F Kitchen / 2F Dining');
  });
});

describe('decodeMatchEvents (odd data)', () => {
  it('drops a token whose value runs past its section', () => {
    // prop header fits, its 9-byte value does not
    const s = [TOK.prop, ...le32(PROP.kills), 9, 1, 2];
    const w = walkRecord(Uint8Array.from([0x04, ...le32(s.length), ...s, ...le32(0)]));
    expect(w.entries.length).toBe(0);
    expect(w.ok).toBe(false);
  });

  it('warns when there are no property records', () => {
    const ctx = makeCtx([0, 0]);
    expect(decodeMatchEventsFrom(new Round(), ctx)).toEqual({ events: [] });
    expect(ctx.warnings).toEqual(['matchEvents: no property-tree records']);
  });

  it('survives broken records and missing entities', () => {
    const r = new Round({ noStatic: true }).prepAndAction(56);
    r.addRaw(50, Uint8Array.from([0x04, ...le32(3), 0x99, 1, 2]));
    r.add(52, undefined, r.feedEntry({ killer: 'stranger', victim: 'nobody' }).toks);
    const ctx = makeCtx([0, 0]);
    const res = decodeMatchEventsFrom(r, ctx);
    expect(ofKind(res.events, 'kill').length).toBe(0);
    expect(ctx.warnings.some((w) => w.includes('did not tokenize cleanly'))).toBe(true);
    expect(ctx.warnings.some((w) => w.includes('10 header players have no property-tree entity'))).toBe(true);
    expect(ctx.warnings.some((w) => w.includes('did not resolve'))).toBe(true);
    expect(res.phases?.actionStart).toBe(46);
  });
});

describe('helpers', () => {
  it('normaliseText replaces whole names in one pass', () => {
    expect(normaliseText('Name1 and Name10', ['Name1', 'Name10'], ['P1', 'P10'])).toBe('P1 and P10');
    // a name inside a longer word is left alone
    expect(normaliseText('Al found Alpha', ['Al'], ['P3'])).toBe('P3 found Alpha');
    // a replacement is never rewritten by a later name
    expect(normaliseText('Bob and Al', ['Bob', 'Al'], ['Alpha', 'X'])).toBe('Alpha and X');
    expect(normaliseText('x.Y-z has the bomb', ['x.Y-z'], ['P0'])).toBe('P0 has the bomb');
  });

  it('counterRises skips static values and reconnect restores', () => {
    const v = (t: number, ent: string, x: number, initial = false): EntValue<number> => ({
      t,
      ent,
      v: x,
      initial,
    });
    const rises = counterRises([
      v(0, 'a', 2, true),
      v(10, 'a', 3),
      v(20, 'b', 0),
      v(20.2, 'b', 3),
      v(30, 'b', 4),
      v(40, 'a', 3),
    ]);
    expect(rises).toEqual([
      { t: 10, ent: 'a', by: 1 },
      { t: 30, ent: 'b', by: 1 },
    ]);
  });
});
