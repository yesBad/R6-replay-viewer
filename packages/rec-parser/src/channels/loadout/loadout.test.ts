import { primaryRound, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, PacketStream } from '../../core/PacketStream';
import { headerFromKV } from '../../core/summary';
import { TAG } from '../devices/classify';
import { entityRecord, fakeCtx, fakeStream, spawnPayload, Tokens, v64 } from '../devices/testkit';
import { decodePossession } from '../possession';
import { decodeLoadouts } from './index';
import { indexPropertyRecords, PT, playerEntityIndex } from './playerTree';

const SLOT = { drone: 0xbcace5ed, primary: 0x2ba12793, secondary: 0x83409903, extra: 0x34c6389b };

/** player 0xa0 (pid 1001) → inventory 0xa1 → slots; item → X (decl 16579CD1) → Y (asset props). */
function inventoryRecords() {
  const item = (tok: Tokens, ent: number, x: number, y: number, asset: number, uid2 = 0) =>
    tok
      .block(ent)
      .decl(PT.itemHolder, x)
      .link(x, PT.itemNode, y)
      .entProp(y, PT.assetId, v64(asset))
      .prop(PT.assetUid2, v64(uid2));
  const snap = new Tokens()
    .block(0xa0)
    .entProp(0xa0, PT.playerId, v64(1001))
    .link(0xa0, PT.inventoryLink, 0xa1)
    .link(0xa1, SLOT.drone, 0xb0)
    .link(0xa1, SLOT.extra, 0xf0)
    .block(0xa1)
    .decl(SLOT.primary, 0xc0); // slot as a decl in the inventory's context
  item(snap, 0xb0, 0xb1, 0xb2, 249219679725, 0x78656c068);
  item(snap, 0xf0, 0xf1, 0xf2, 555);
  // 0xc0's asset props follow a link owned by 0xc2 while the tokenizer's entity is still 0x77
  snap
    .block(0xc0)
    .decl(PT.itemHolder, 0xc1)
    .link(0xc1, PT.itemNode, 0xc2)
    .block(0x77)
    .link(0xc2, 0x11111111, 0x78)
    .prop(PT.assetId, v64(1366019304))
    .prop(PT.assetUid2, v64(0));
  // prep re-pick: primary replaced, secondary added, the drone slot cleared and re-sent, the extra
  // slot emptied for good
  const repick = new Tokens()
    .link(0xa1, SLOT.primary, 0xd0)
    .link(0xa1, SLOT.secondary, 0xe0)
    .link(0xa1, SLOT.drone, 0)
    .link(0xa1, SLOT.drone, 0xb0)
    .link(0xa1, SLOT.extra, 0);
  item(repick, 0xd0, 0xd1, 0xd2, 1366019244);
  item(repick, 0xe0, 0xe1, 0xe2, 1366019484);
  return { snap: snap.record(), repick: repick.record() };
}

describe('player tree index', () => {
  it('follows slot links / decls and the item → asset chain', () => {
    const { snap, repick } = inventoryRecords();
    const tree = indexPropertyRecords([
      { t: 0, data: snap },
      { t: 20, data: repick },
    ]);
    expect(tree.playerIdByEntity.get(String(0xa0))).toBe('1001');
    expect(tree.inventoryOwner.get(String(0xa1))).toBe(String(0xa0));
    expect(tree.slots.get(String(0xa1))?.map((s) => [s.t, s.slot])).toEqual([
      [0, 1],
      [0, 6],
      [0, 2],
      [20, 2],
      [20, 3],
      [20, 1],
      [20, 1],
      [20, 6],
    ]);
    expect(tree.itemAssetNode.get(String(0xc0))).toBe(String(0xc2));
    // 0x22 after a 0x1b link belongs to the link owner (the context), not the tokenizer's entity
    expect(tree.assets.get(String(0xc2))).toEqual({ asset: '1366019304', uid2: '0' });
  });

  it('pairs a single unmatched tree player with a single unmatched header player', () => {
    const rec = (...ids: [number, number][]) => {
      const tok = new Tokens();
      for (const [ent, pid] of ids) tok.block(ent).entProp(ent, PT.playerId, v64(pid));
      return [{ t: 0, data: tok.record() }];
    };
    const one = indexPropertyRecords(rec([0xa0, 1001], [0xa1, 7777]));
    expect([...playerEntityIndex(one, { '1001': 0, '1002': 1 })]).toEqual([
      [String(0xa0), 0],
      [String(0xa1), 1],
    ]);
    // two unknowns (or none missing): no guessing
    const two = indexPropertyRecords(rec([0xa0, 1001], [0xa1, 7777], [0xa2, 8888]));
    expect(playerEntityIndex(two, { '1001': 0, '1002': 1 }).size).toBe(1);
    expect(playerEntityIndex(one, { '1001': 0 }).size).toBe(1);
  });
});

describe('decodeLoadouts (synthetic)', () => {
  it('keeps the last assignment per slot and adds weapon parts', () => {
    const { snap, repick } = inventoryRecords();
    const pawn = spawnPayload({
      entity: 0x50,
      pos: [1, 1, 1],
      tags: [TAG.pawn],
      comps: [
        { uid: 0x900, slot: 0xc2cfdc64 },
        { uid: 0, slot: 0x70d8a5b4 },
      ],
    });
    const weapon = spawnPayload({
      entity: 0x60,
      pos: [1, 1, 1],
      tags: [TAG.item, 0x24a9ce56],
      uid: 0x900,
      comps: [
        { uid: 0x901, slot: 0x9dcd3281 },
        { uid: 0, slot: 0x49ce4b2e },
      ],
    });
    const ps = fakeStream({
      statics: {
        [CHANNEL.properties]: snap,
        [CHANNEL.entities]: entityRecord([
          { id: 0x50, payload: pawn },
          { id: 0x60, payload: weapon },
        ]),
      },
      packets: { [CHANNEL.properties]: [{ t: 20, data: repick }] },
    });
    const ctx = fakeCtx([{ id: '1001', team: 1 }], { [String(0x50)]: 0 });
    const { loadouts } = decodeLoadouts(ps, ctx);
    expect(loadouts).toHaveLength(1);
    expect(loadouts[0]).toMatchObject({ playerIndex: 0, playerId: '1001', entityId: String(0xa0) });
    // toMatchObject: weapon names resolve once unit 06's table knows the hash (1366019244 = F2)
    expect(loadouts[0].items).toMatchObject([
      { slot: 1, weaponHash: '249219679725', itemUid: String(0x78656c068) },
      { slot: 2, weaponHash: '1366019244' },
      { slot: 3, weaponHash: '1366019484' },
    ]);
    expect(loadouts[0].attachments).toEqual([{ slot: 2, part: '9DCD3281', uid: String(0x901) }]);
    expect(ctx.warnings).toEqual([]);
  });

  it('ignores a fresh all-empty inventory near the round end', () => {
    const { snap, repick } = inventoryRecords();
    const fresh = new Tokens().link(0xa0, PT.inventoryLink, 0xa9);
    for (const slot of [SLOT.drone, SLOT.primary, SLOT.secondary, SLOT.extra]) fresh.link(0xa9, slot, 0);
    const ps = fakeStream({
      statics: { [CHANNEL.properties]: snap },
      packets: {
        [CHANNEL.properties]: [
          { t: 20, data: repick },
          { t: 210, data: fresh.record() },
        ],
      },
    });
    const { loadouts } = decodeLoadouts(ps, fakeCtx([{ id: '1001', team: 1 }]));
    expect(loadouts[0].items.map((i) => i.slot)).toEqual([1, 2, 3]);
  });
});

const env = testEnv();
describe.skipIf(!env.realReplays)('decodeLoadouts (real primary round)', () => {
  it('decodes all 10 loadouts with primary and secondary weapons', async () => {
    const f = primaryRound();
    if (!f) return;
    const ps = await PacketStream.open(f);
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
    const { loadouts } = decodeLoadouts(ps, ctx);
    expect(loadouts.filter((l) => l.playerIndex !== undefined)).toHaveLength(10);
    let drones = 0;
    for (const lo of loadouts) {
      const slots = lo.items.map((i) => i.slot);
      expect(slots).toContain(2);
      expect(slots).toContain(3);
      if (slots.includes(1)) drones++;
    }
    expect(drones).toBe(5); // attackers only
  });
});
