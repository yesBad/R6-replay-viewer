import { corpus, corpusRounds, primaryRound, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, PacketStream } from '../../core/PacketStream';
import { headerFromKV } from '../../core/summary';
import { TAG } from '../devices/classify';
import {
  entityRecord,
  fakeCtx,
  fakeStream,
  spawnPayload,
  Tokens,
  updatePayload,
  v32,
  v64,
} from '../devices/testkit';
import { PT } from '../loadout/playerTree';
import { decodePossession } from '../possession';
import { decodeHealth, HEALTH_STATE, healthSamples, shooterFor } from './index';

describe('healthSamples', () => {
  it('resets the stale snapshot and drops the spawn-reset glitch', () => {
    const s = healthSamples([
      { t: 0, hp: 0, max: 0, state: 2 },
      { t: 43.3, max: 110 },
      { t: 43.4, hp: 110, state: 0 },
      { t: 60, hp: 80 },
    ]);
    expect(s.map((x) => [x.t, x.hp, x.state])).toEqual([
      [0, 110, 0],
      [60, 80, 0],
    ]);
  });
  it('keeps the kill pattern and zeroes hp on death', () => {
    const s = healthSamples([
      { t: 0, hp: 100, max: 100, state: 0 },
      { t: 90, hp: 0, state: 2 },
      { t: 90.04, state: 4 },
      { t: 95, state: 4 },
    ]);
    expect(s.map((x) => [x.t, x.hp, x.state])).toEqual([
      [0, 100, 0],
      [90, 0, 2],
      [90.04, 0, 4],
    ]);
    const oneTap = healthSamples([
      { t: 0, hp: 100, max: 100, state: 0 },
      { t: 50, state: 4 },
    ]);
    expect(oneTap[1]).toMatchObject({ hp: 0, state: HEALTH_STATE.dead });
  });
});

describe('shooterFor', () => {
  const shots = [
    { t: 9.7, player: 3 },
    { t: 10.02, player: 4 },
    { t: 10.05, player: 1 },
  ];
  it('picks the enemy shot closest to the hp change', () => {
    expect(shooterFor(shots, 10, (p) => p !== 1)).toBe(4);
    expect(shooterFor(shots, 10, (p) => p === 1)).toBe(1);
    expect(shooterFor(shots, 10, (p) => p === 3)).toBeUndefined(); // outside the window
  });
});

describe('decodeHealth (synthetic)', () => {
  // P0 attacker (victim), P1 attacker team-mate (reviver), P2 defender (shooter, magazine 30 → 29 …).
  const players = [
    { id: '1001', team: 1 as const },
    { id: '1002', team: 1 as const },
    { id: '1003', team: 0 as const },
  ];
  const hp = (comp: number, fields: [number, number][]) => {
    const t = new Tokens();
    t.entProp(comp, fields[0][0], v32(fields[0][1]));
    for (const [h, v] of fields.slice(1)) t.prop(h, v32(v));
    return t.record();
  };
  const snapshot = new Tokens()
    .block(0xa0)
    .entProp(0xa0, PT.playerId, v64(1001))
    .link(0xa0, PT.healthLink, 0xa1)
    .block(0xb0)
    .entProp(0xb0, PT.playerId, v64(1003))
    .link(0xb0, PT.inventoryLink, 0xb1)
    .link(0xb1, 0x2ba12793, 0xb2)
    .link(0xb2, PT.itemNode, 0xb3)
    .entProp(0xb3, PT.magazine, v32(30))
    .entProp(0xa1, PT.hp, v32(0))
    .prop(PT.maxHp, v32(0))
    .prop(PT.state, v32(2))
    .record();
  const mag = (n: number) => new Tokens().entProp(0xb3, PT.magazine, v32(n)).record();
  const stream = () =>
    fakeStream({
      statics: {
        [CHANNEL.properties]: snapshot,
        [CHANNEL.entities]: entityRecord([
          { id: 0x10, payload: spawnPayload({ entity: 0x10, pos: [1, 1, 1], tags: [TAG.pawn] }) },
          { id: 0x11, payload: spawnPayload({ entity: 0x11, pos: [2, 1, 1], tags: [TAG.pawn] }) },
        ]),
      },
      packets: {
        [CHANNEL.properties]: [
          { t: 43.3, data: hp(0xa1, [[PT.maxHp, 110]]) },
          {
            t: 43.4,
            data: hp(0xa1, [
              [PT.hp, 110],
              [PT.state, 0],
            ]),
          },
          { t: 59.98, data: mag(29) },
          { t: 60, data: hp(0xa1, [[PT.hp, 80]]) },
          {
            t: 70,
            data: hp(0xa1, [
              [PT.hp, 0],
              [PT.state, 3],
            ]),
          },
          { t: 70.01, data: mag(28) },
          {
            t: 80,
            data: hp(0xa1, [
              [PT.hp, 20],
              [PT.state, 2],
            ]),
          },
          {
            t: 90,
            data: hp(0xa1, [
              [PT.hp, 0],
              [PT.state, 2],
            ]),
          },
          { t: 90.04, data: hp(0xa1, [[PT.state, 4]]) },
        ],
        [CHANNEL.entities]: [
          { t: 79, data: entityRecord([{ id: 0x11, payload: updatePayload([2, 1.5, 1]) }]) },
        ],
      },
    });

  it('builds normalised tracks and damage / dbno / revive events', () => {
    const ctx = fakeCtx(players, { [String(0x10)]: 0, [String(0x11)]: 1 });
    const { health, events } = decodeHealth(stream(), ctx);
    expect(health).toHaveLength(1);
    const tr = health[0];
    expect(tr.playerIndex).toBe(0);
    expect(tr.entityId).toBe(String(0xa1));
    expect(Array.from(tr.t).map((x) => Math.round(x * 100) / 100)).toEqual([0, 60, 70, 80, 90, 90.04]);
    expect(Array.from(tr.hp).map((x) => Math.round(x * 1000) / 1000)).toEqual([1, 0.727, 0, 0.182, 0, 0]);
    expect(Array.from(tr.dbno ?? [])).toEqual([0, 0, 1, 0, 0, 0]);
    expect(Array.from(tr.state ?? [])).toEqual([0, 0, 3, 2, 2, 4]);
    expect(tr.maxHp).toBe(110);
    expect(events).toEqual([
      { kind: 'damage', t: 60, victim: 0, amount: 30, by: 2 },
      { kind: 'damage', t: 70, victim: 0, amount: 80, by: 2 },
      { kind: 'dbno', t: 70, victim: 0, by: 2 },
      { kind: 'revive', t: 80, player: 0, by: 1 },
      { kind: 'damage', t: 90, victim: 0, amount: 20 },
    ]);
    expect(ctx.playerEntityToPlayer[String(0xa0)]).toBe(0);
  });

  it('ignores max-hp changes and finds revives whose hp arrives a record later', () => {
    const snap = new Tokens()
      .block(0xa0)
      .entProp(0xa0, PT.playerId, v64(1001))
      .link(0xa0, PT.healthLink, 0xa1)
      .entProp(0xa1, PT.hp, v32(125)) // stale: previous round's 3-armour operator
      .prop(PT.maxHp, v32(125))
      .prop(PT.state, v32(0))
      .record();
    const ps = fakeStream({
      statics: { [CHANNEL.properties]: snap },
      packets: {
        [CHANNEL.properties]: [
          {
            t: 43.3,
            data: hp(0xa1, [
              [PT.hp, 100],
              [PT.maxHp, 100],
              [PT.state, 0],
            ]),
          },
          {
            t: 70,
            data: hp(0xa1, [
              [PT.hp, 0],
              [PT.state, 3],
            ]),
          },
          { t: 80, data: hp(0xa1, [[PT.state, 2]]) },
          { t: 80.05, data: hp(0xa1, [[PT.hp, 20]]) },
        ],
      },
    });
    const { events } = decodeHealth(ps, fakeCtx(players));
    expect(events.map((e) => [e.kind, e.t])).toEqual([
      ['damage', 70],
      ['dbno', 70],
      ['revive', 80],
    ]);
  });

  it('indexes health fields that arrive before the owning link', () => {
    const snap = new Tokens()
      .entProp(0xa1, PT.hp, v32(100))
      .prop(PT.maxHp, v32(100))
      .block(0xa0)
      .entProp(0xa0, PT.playerId, v64(1001))
      .link(0xa0, PT.healthLink, 0xa1)
      .record();
    const ps = fakeStream({
      statics: { [CHANNEL.properties]: snap },
      packets: { [CHANNEL.properties]: [{ t: 60, data: hp(0xa1, [[PT.hp, 50]]) }] },
    });
    const { health } = decodeHealth(ps, fakeCtx(players));
    expect(Array.from(health[0]?.hp ?? [])).toEqual([1, 0.5]);
  });
});

const env = testEnv();
describe.skipIf(!env.realReplays)('decodeHealth (real corpus)', () => {
  const makeCtx = (ps: PacketStream): DecodeContext => {
    const { header, players } = headerFromKV(ps.header);
    const ctx: DecodeContext = {
      header,
      players,
      playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
      pawnToPlayer: {},
      playerEntityToPlayer: {},
      warnings: [],
    };
    Object.assign(ctx.pawnToPlayer, decodePossession(ps, ctx).pawnToPlayer);
    return ctx;
  };
  it('gives each of the 10 players a health track on the primary round', async () => {
    const f = primaryRound();
    if (!f) return;
    const ps = await PacketStream.open(f);
    const ctx = makeCtx(ps);
    const { health, events } = decodeHealth(ps, ctx);
    expect(ctx.players).toHaveLength(10);
    expect(new Set(health.map((h) => h.playerIndex)).size).toBe(10);
    expect(events.filter((e) => e.kind === 'damage').length).toBeGreaterThan(5);
  });
  it('produces consistent tracks on every corpus match', async () => {
    let damage = 0;
    let withBy = 0;
    for (const m of corpus()) {
      for (const f of corpusRounds(m).slice(0, 2)) {
        const ps = await PacketStream.open(f);
        const ctx = makeCtx(ps);
        const { health, events } = decodeHealth(ps, ctx);
        expect(health.length, f).toBeGreaterThanOrEqual(ctx.players.length - 1);
        for (const h of health) {
          expect(h.t[0], f).toBe(0);
          expect(h.hp.length).toBe(h.t.length);
          let dead = false;
          for (let i = 0; i < h.t.length; i++) {
            expect(h.hp[i]).toBeGreaterThanOrEqual(0);
            expect(h.hp[i]).toBeLessThanOrEqual(1);
            if (h.state?.[i] === HEALTH_STATE.dead) dead = true;
            else expect(dead, `${f} resurrection`).toBe(false);
          }
        }
        for (const e of events) {
          if (e.kind !== 'damage') continue;
          damage++;
          if (e.by !== undefined) {
            withBy++;
            expect(ctx.players[e.by].teamIndex).not.toBe(ctx.players[e.victim].teamIndex);
          }
        }
      }
    }
    expect(withBy / damage).toBeGreaterThan(0.6);
  }, 120_000);
});
