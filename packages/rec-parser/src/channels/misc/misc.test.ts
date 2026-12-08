import type { MiscObject } from '@r6/shared';
import { primaryRound, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { CHANNEL, PacketStream } from '../../core/PacketStream';
import { headerFromKV } from '../../core/summary';
import { TAG } from '../devices/classify';
import { Bytes, despawnPayload, entityRecord, fakeCtx, fakeStream, spawnPayload } from '../devices/testkit';
import { DECAL_BLOOD, decodeMisc, parseDecals, parsePings } from './index';

function decal(b: Bytes, target: number, type: number, k: number, pos: [number, number, number]) {
  b.u64(target).u32(type).u32(k);
  for (const v of [1, 1, 1, 1]) b.f32(v);
  for (const v of pos) b.f32(v);
  for (const v of [0, 0, 1, 1, 0, 0, 0.5, 0.5]) b.f32(v);
  b.f32(0.05).u8(0).u8(0);
}
function ping(
  b: Bytes,
  pos: [number, number, number] | undefined,
  who: bigint | number,
  target: number,
  type: number,
) {
  const [x, y, z] = pos ?? [0, 0, 0];
  b.f32(x)
    .f32(y)
    .f32(z)
    .f32(pos ? 1 : 0)
    .u64(who)
    .u64(target);
  b.u32(0).u32(3).u32(14).u32(2).u32(type).u32(0).u8(0);
}

describe('decals and pings', () => {
  it('parses decal entries (82 bytes)', () => {
    const b = new Bytes().u32(3);
    decal(b, 0x77, 0x4d7f5f01, 2, [1, 2, 3]);
    decal(b, 0x78, DECAL_BLOOD, 3, [4, 5, 6]);
    decal(b, 0x79, 0x0e39e93e, 6, [7, 8, 9]);
    b.u32(0);
    const out: MiscObject[] = [];
    parseDecals(b.bytes(), 12, out);
    expect(out.map((o) => [o.kind, o.t, o.entityId, o.pos])).toEqual([
      ['impact', 12, String(0x77), [1, 2, 3]],
      ['blood', 12, String(0x78), [4, 5, 6]],
      ['decal', 12, String(0x79), [7, 8, 9]],
    ]);
    expect(out[0].data).toMatchObject({ type: '4D7F5F01', k: 2, size: 0.05, nz: 1 });
  });
  it('parses pings (57 bytes) and maps the pinger', () => {
    const ctx = fakeCtx([{ id: '1001', team: 0 }], { [String(0x50)]: 0 });
    const b = new Bytes().u16(2);
    ping(b, [10, 20, 3], 1001, 0x99, 1);
    ping(b, undefined, 0x50, 0, 6);
    const out: MiscObject[] = [];
    parsePings(b.bytes(), 5, ctx, out);
    expect(out).toEqual([
      {
        kind: 'ping',
        t: 5,
        pos: [10, 20, 3],
        playerIndex: 0,
        entityId: String(0x99),
        data: { type: 1, alliance: 3, slot: 2 },
      },
      {
        kind: 'deathMarker',
        t: 5,
        playerIndex: 0,
        entityId: String(0x50),
        data: { type: 6, alliance: 3, slot: 2 },
      },
    ]);
  });
  it('lists map barricades with their destruction time', () => {
    const ps = fakeStream({
      statics: {
        [CHANNEL.entities]: entityRecord([
          {
            id: 0x10,
            payload: spawnPayload({
              entity: 0x10,
              pos: [1, 2, 3],
              tags: [TAG.deployable, TAG.barricade],
              uid: 5,
            }),
          },
        ]),
      },
      packets: {
        [CHANNEL.entities]: [{ t: 99, data: entityRecord([{ id: 0x10, payload: despawnPayload() }]) }],
      },
    });
    const { misc } = decodeMisc(ps, fakeCtx([]));
    expect(misc).toEqual([
      {
        kind: 'barricade',
        t: 0,
        pos: [1, 2, 3],
        entityId: '16',
        assetUid: '5',
        data: { despawn: 99, qx: 0, qy: 0, qz: 0, qw: 1 },
      },
    ]);
  });
});

const env = testEnv();
describe.skipIf(!env.realReplays)('decodeMisc (real primary round)', () => {
  it('finds bullet impacts, pings and barricades', async () => {
    const f = primaryRound();
    if (!f) return;
    const ps = await PacketStream.open(f);
    const { header, players } = headerFromKV(ps.header);
    const ctx = {
      header,
      players,
      playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
      pawnToPlayer: {},
      playerEntityToPlayer: {},
      warnings: [],
    };
    const { misc } = decodeMisc(ps, ctx);
    const count = (k: string) => misc.filter((m) => m.kind === k).length;
    expect(count('impact')).toBeGreaterThan(100);
    expect(count('barricade')).toBeGreaterThan(5);
    const pings = misc.filter((m) => m.kind === 'ping');
    expect(pings.length).toBeGreaterThan(0);
    expect(pings.filter((p) => p.playerIndex !== undefined).length).toBe(pings.length);
    expect(ctx.warnings).toEqual([]);
  });
});
