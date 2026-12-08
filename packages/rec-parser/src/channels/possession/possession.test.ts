import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, PacketStream } from '../../core/PacketStream';
import { profileFor } from '../../core/profiles';
import { headerFromKV } from '../../core/summary';
import { decodePossession, possessionTimeline, presenceFromBodies } from './index';
import { POSS_Y11S4, parsePossessionRecord } from './parse';

// ── synthetic record builder ──
class W {
  b: number[] = [];
  u8(v: number) {
    this.b.push(v & 0xff);
    return this;
  }
  u16(v: number) {
    return this.u8(v).u8(v >> 8);
  }
  u32(v: number) {
    return this.u16(v & 0xffff).u16(v >>> 16);
  }
  u64(v: bigint | number) {
    const x = BigInt(v);
    return this.u32(Number(x & 0xffffffffn)).u32(Number(x >> 32n));
  }
  f32(v: number) {
    const dv = new DataView(new ArrayBuffer(4));
    dv.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) this.b.push(dv.getUint8(i));
    return this;
  }
  bytes() {
    return Uint8Array.from(this.b);
  }
}

const P0 = 0xcafe2208564ec880n;
const P1 = 0x0dcb1cf15258b21bn;

function fakeStream(staticRec: Uint8Array, recs: { t: number; data: Uint8Array }[]): PacketStream {
  return {
    static: (id: number) => (id === CHANNEL.possession ? staticRec : undefined),
    byType: (id: number) => (id === CHANNEL.possession ? recs.map((r, i) => ({ frame: i + 1, ...r })) : []),
  } as unknown as PacketStream;
}

function ctxFor(ids: bigint[]): DecodeContext {
  const players = ids.map((id, index) => ({
    index,
    playerId: id.toString(10),
    profileId: '',
    name: `P${index}`,
    teamIndex: (index % 2) as 0 | 1,
    alliance: 3,
    operator: {},
    isRecordingPlayer: index === 0,
  }));
  return {
    header: {} as DecodeContext['header'],
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
  };
}

describe('parsePossessionRecord', () => {
  it('parses every field in write order (0x1000 before 0x400/0x800)', () => {
    const rec = new W()
      .u8(3)
      // P0: slot, team, rec flag, look angles, body
      .u64(P0)
      .u16(0x1439)
      .u8(2)
      .u8(1)
      .u8(1)
      .f32(0.5)
      .f32(-0.25)
      .u64(0xf01b6bbe)
      // P1: index, view type, viewed device, look, spectating
      .u64(P1)
      .u16(0x19c0)
      .u8(4)
      .u8(1)
      .u64(0x5ecea25342)
      .f32(1.2)
      .f32(-0.1)
      .u64(P0)
      // P0 again: list (0x2000) after body = 0
      .u64(P0)
      .u16(0x2401)
      .u64(0)
      .u32(1)
      .u64(P1)
      .u8(1)
      .bytes();
    const { entries, exact } = parsePossessionRecord(rec);
    expect(exact).toBe(true);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ slot: 2, team: 1, recFlag: 1, body: String(0xf01b6bbe) });
    expect(entries[0].yaw).toBeCloseTo(0.5);
    expect(entries[0].pitch).toBeCloseTo(-0.25);
    expect(entries[1]).toMatchObject({
      index: 4,
      viewType: 1,
      viewed: String(0x5ecea25342),
      spectating: P0.toString(),
    });
    expect(entries[2].body).toBe('0');
    expect(entries[2].list).toEqual([{ playerId: P1.toString(), value: 1 }]);
  });

  it('maps an all-ones spectate id to null and flags truncated records', () => {
    const rec = new W().u8(1).u64(P1).u16(0x0800).u64(0xffffffffffffffffn).bytes();
    expect(parsePossessionRecord(rec).entries[0].spectating).toBeNull();
    const cut = rec.subarray(0, rec.length - 3);
    expect(parsePossessionRecord(cut).exact).toBe(false);
    expect(parsePossessionRecord(new Uint8Array(0)).exact).toBe(false);
  });
});

describe('parsePossessionRecord, Y11S4 layout', () => {
  // Y11S4 (build 10050079): no index / view type; viewed 0x40, body 0x100, spectating 0x200, look 0x400, list 0x800
  it('parses every field with the Y11S4 bits, in the same write order (look before body)', () => {
    const rec = new W()
      .u8(3)
      // P0 static-style entry: slot, team, rec flag, look angles (0x400), body (0x100)
      .u64(P0)
      .u16(0x0539)
      .u8(4)
      .u8(1)
      .u8(0xff)
      .f32(-0.44)
      .f32(-0.43)
      .u64(0xf037fce4)
      // P1: rec flag, viewed device (0x40), look (0x400), spectating (0x200)
      .u64(P1)
      .u16(0x0661)
      .u8(0xff)
      .u64(0x5ee462ff60)
      .f32(0)
      .f32(-0.17)
      .u64(P0)
      // P0: list (0x800)
      .u64(P0)
      .u16(0x0801)
      .u32(1)
      .u64(P1)
      .u8(1)
      .bytes();
    const { entries, exact } = parsePossessionRecord(rec, POSS_Y11S4);
    expect(exact).toBe(true);
    expect(entries[0]).toMatchObject({ slot: 4, team: 1, recFlag: 0xff, body: String(0xf037fce4) });
    expect(entries[0].yaw).toBeCloseTo(-0.44);
    expect(entries[0].index).toBeUndefined();
    expect(entries[1]).toMatchObject({ viewed: String(0x5ee462ff60), spectating: P0.toString() });
    expect(entries[1].viewType).toBeUndefined();
    expect(entries[1].pitch).toBeCloseTo(-0.17);
    expect(entries[2].list).toEqual([{ playerId: P1.toString(), value: 1 }]);
    // the Y11S3 bits misread it (0x40 as a 1-byte index, 0x100 as the viewed device …)
    expect(parsePossessionRecord(rec).exact).toBe(false);
  });

  it('0x80 carries no payload in Y11S4 (0x200 in Y11S3)', () => {
    const rec = new W().u8(1).u64(P1).u16(0x00a1).u8(0xff).bytes();
    expect(parsePossessionRecord(rec, POSS_Y11S4)).toMatchObject({
      exact: true,
      entries: [{ recFlag: 0xff }],
    });
  });
});

describe('decodePossession (synthetic)', () => {
  it('builds pawn mapping, presence spans (shell swaps, death), viewing and look angles', () => {
    const st = new W().u8(2).u64(P0).u16(0x0439).u8(0).u8(1).u8(1).u64(0xf0000010).u64(P1).u16(0x01f9);
    st.u8(1).u8(0).u8(0xff).u8(9).u8(4).u64(0xf0000a00); // P1 views its drone in prep
    const recs = [
      { t: 10, data: new W().u8(1).u64(P0).u16(0x0421).u8(0xff).u64(0xf0000020).bytes() }, // shell swap
      { t: 20, data: new W().u8(1).u64(P0).u16(0x0421).u8(0xff).u64(0xf0000010).bytes() }, // swap back
      {
        t: 43,
        data: new W().u8(1).u64(P1).u16(0x05e1).u8(0xff).u8(0xff).u8(0).u64(0).u64(0xf0000030).bytes(),
      },
      { t: 60, data: new W().u8(1).u64(P1).u16(0x1001).f32(0.3).f32(-0.2).bytes() },
      { t: 90, data: new W().u8(1).u64(P0).u16(0x0401).u64(0).bytes() }, // death
      { t: 95, data: new W().u8(1).u64(P0).u16(0x0801).u64(P1).bytes() }, // spectate teammate
    ];
    const ps = fakeStream(st.bytes(), recs);
    const ctx = ctxFor([P0, P1]);
    const r = decodePossession(ps, ctx);
    expect(r.pawnToPlayer).toEqual({
      [String(0xf0000010)]: 0,
      [String(0xf0000020)]: 0,
      [String(0xf0000030)]: 1,
    });
    expect(r.presence[0]).toEqual([
      { start: 0, end: 10, pawnEntityId: String(0xf0000010) },
      { start: 10, end: 20, pawnEntityId: String(0xf0000020) },
      { start: 20, end: 90, pawnEntityId: String(0xf0000010) },
    ]);
    expect(r.presence[1]).toEqual([{ start: 43, pawnEntityId: String(0xf0000030) }]);
    expect(r.viewing[1]).toEqual([{ start: 0, end: 43, entityId: String(0xf0000a00), viewType: 4 }]);
    expect(Array.from(r.lookAngles[1].t)).toEqual([60]);
    expect(r.lookAngles[1].yaw[0]).toBeCloseTo(0.3);
    expect(r.spectating?.[0]).toEqual([{ start: 95, playerId: P1.toString(), playerIndex: 1 }]);
    expect(possessionTimeline(ps, ctx).exact).toBe(possessionTimeline(ps, ctx).records);
    expect(ctx.warnings).toEqual([]);
  });

  it('uses the possession bits of the context profile (Y11S4)', () => {
    const st = new W().u8(2).u64(P0).u16(0x0079).u8(0).u8(1).u8(1).u64(0xf0000a00); // P0 views a drone (0x40)
    st.u64(P1).u16(0x0139).u8(1).u8(0).u8(0xff).u64(0xf0000010); // P1 has a body
    const recs = [
      { t: 42, data: new W().u8(1).u64(P0).u16(0x0161).u8(0xff).u64(0).u64(0xf0000020).bytes() }, // prep end
      { t: 60, data: new W().u8(1).u64(P1).u16(0x0401).f32(0.3).f32(-0.2).bytes() },
      { t: 90, data: new W().u8(1).u64(P1).u16(0x0101).u64(0).bytes() }, // death
      { t: 95, data: new W().u8(1).u64(P1).u16(0x0201).u64(P0).bytes() }, // spectate teammate
    ];
    const ps = fakeStream(st.bytes(), recs);
    const ctx = ctxFor([P0, P1]);
    ctx.profile = profileFor({ version: 'Y11S4_Alpha05', code: 10050079, containerVersion: 8 });
    const r = decodePossession(ps, ctx);
    expect(r.pawnToPlayer).toEqual({ [String(0xf0000020)]: 0, [String(0xf0000010)]: 1 });
    expect(r.presence[1]).toEqual([{ start: 0, end: 90, pawnEntityId: String(0xf0000010) }]);
    expect(r.viewing[0]).toEqual([{ start: 0, end: 42, entityId: String(0xf0000a00) }]);
    expect(r.lookAngles[1].yaw[0]).toBeCloseTo(0.3);
    expect(r.spectating?.[1]).toEqual([{ start: 95, playerId: P0.toString(), playerIndex: 0 }]);
    expect(possessionTimeline(ps, ctx).exact).toBe(possessionTimeline(ps, ctx).records);
    expect(ctx.warnings).toEqual([]);
    // the same stream without the profile (Y11S3 bits) does not parse exactly
    const y3 = ctxFor([P0, P1]);
    decodePossession(ps, y3);
    expect(y3.warnings.join(' ')).toMatch(/did not parse exactly/);
  });

  it('presenceFromBodies ignores repeats and zero bodies', () => {
    expect(
      presenceFromBodies([
        { t: 0, pawn: '0' },
        { t: 1, pawn: '5' },
        { t: 2, pawn: '5' },
        { t: 3, pawn: '0' },
        { t: 4, pawn: '6' },
      ]),
    ).toEqual([
      { start: 1, end: 3, pawnEntityId: '5' },
      { start: 4, pawnEntityId: '6' },
    ]);
  });
});

const env = testEnv();
describe.skipIf(!env.realReplays)('possession on the real corpus', () => {
  const files = corpus().flatMap((m) => corpusRounds(m));
  it('parses ≥ 99 % of records exactly and attributes a body to every header player', async () => {
    expect(files.length).toBeGreaterThan(0);
    let records = 0;
    let exact = 0;
    for (const f of files) {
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
      const r = decodePossession(ps, ctx);
      const tl = possessionTimeline(ps, ctx);
      records += tl.records;
      exact += tl.exact;
      const owners = new Set(Object.values(r.pawnToPlayer));
      expect(owners.size, f).toBe(players.length);
      for (const p of players)
        expect(r.presence[p.index]?.length, `${f} player ${p.index}`).toBeGreaterThan(0);
    }
    expect(exact / records).toBeGreaterThanOrEqual(0.99);
  }, 300_000);
});
