/**
 * Y10S4 possession layout (docs/research/rec-y10s4.md §3) on synthetic records: no view-type byte, the
 * fields above it one bit lower. The byte strings mirror real Y10S4 records (ids replaced).
 */
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import { profileFor } from '../../core/profiles';
import { decodePossession, possessionBits, possessionTimeline } from './index';
import { POSS, POSS_Y10S4, parsePossessionRecord } from './parse';

class W {
  b: number[] = [];
  u8(...v: number[]) {
    for (const x of v) this.b.push(x & 0xff);
    return this;
  }
  u16(v: number) {
    return this.u8(v, v >> 8);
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

const P0 = 0x1111222233334444n;
const P1 = 0x5555666677778888n;
const Y10S4 = profileFor({ version: 'Y10S4_01', code: 9429324, containerVersion: 8 });

function ctxFor(ids: bigint[], profile = Y10S4): DecodeContext {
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
    profile,
  };
}

function fakeStream(staticRec: Uint8Array, recs: { t: number; data: Uint8Array }[]): PacketStream {
  return {
    static: (id: number) => (id === CHANNEL.possession ? staticRec : undefined),
    byType: (id: number) => (id === CHANNEL.possession ? recs.map((r, i) => ({ frame: i + 1, ...r })) : []),
  } as unknown as PacketStream;
}

// static: a defender with its body (0x239 = slot, team, rec flag, body 0x200); an attacker viewing its drone
// in prep (0xf9 = slot, team, rec flag, index 0x40, viewed 0x80)
const staticRec = () =>
  new W()
    .u8(2)
    .u64(P0)
    .u16(0x0239)
    .u8(0, 1, 1)
    .u64(0xf0012e36)
    .u64(P1)
    .u16(0x00f9)
    .u8(4, 0, 0xff, 0x0c)
    .u64(0xf0012d0b)
    .bytes();

describe('Y10S4 possession layout', () => {
  it('the Y10S4 profile carries POSS_Y10S4; Y11S3 keeps POSS', () => {
    expect(Y10S4.constants?.possession).toBe(POSS_Y10S4);
    expect(possessionBits({ profile: Y10S4 })).toBe(POSS_Y10S4);
    expect(possessionBits({})).toBe(POSS);
    expect(POSS_Y10S4).toMatchObject({
      viewType: 0,
      viewed: 0x80,
      body: 0x200,
      spectating: 0x400,
      look: 0x800,
    });
  });

  it('parses a static snapshot exactly with POSS_Y10S4 (and not with the Y11S3 layout)', () => {
    const rec = staticRec();
    const { entries, exact } = parsePossessionRecord(rec, POSS_Y10S4);
    expect(exact).toBe(true);
    expect(entries[0]).toMatchObject({ slot: 0, team: 1, recFlag: 1, body: String(0xf0012e36) });
    expect(entries[1]).toMatchObject({
      slot: 4,
      team: 0,
      recFlag: 0xff,
      index: 0x0c,
      viewed: String(0xf0012d0b),
    });
    expect(entries[1].viewType).toBeUndefined();
    expect(parsePossessionRecord(rec).exact).toBe(false);
  });

  it('reads look angles (0x800), spectating (0x400), the list (0x1000) and no-payload bits (0x01, 0x02, 0x100)', () => {
    const rec = new W()
      .u8(3)
      .u64(P0)
      .u16(0x0821)
      .u8(0xff)
      .f32(-0.75)
      .f32(-0.3)
      .u64(P1)
      .u16(0x0503)
      .u64(P0)
      .u64(P0)
      .u16(0x1000)
      .u32(1)
      .u64(P1)
      .u8(1)
      .bytes();
    const { entries, exact } = parsePossessionRecord(rec, POSS_Y10S4);
    expect(exact).toBe(true);
    expect(entries[0].yaw).toBeCloseTo(-0.75);
    expect(entries[0].pitch).toBeCloseTo(-0.3);
    expect(entries[1].spectating).toBe(P0.toString());
    expect(entries[2].list).toEqual([{ playerId: P1.toString(), value: 1 }]);
  });

  it('decodePossession maps bodies (0x200), viewing and deaths with the profile layout', () => {
    const recs = [
      // attackers spawn at prep end: body via 0x200
      { t: 43, data: new W().u8(1).u64(P1).u16(0x0221).u8(0xff).u64(0xf0015079).bytes() },
      // the defender dies
      { t: 90, data: new W().u8(1).u64(P0).u16(0x0221).u8(0xff).u64(0).bytes() },
    ];
    const ps = fakeStream(staticRec(), recs);
    const ctx = ctxFor([P0, P1]);
    const r = decodePossession(ps, ctx);
    expect(r.pawnToPlayer).toEqual({ [String(0xf0012e36)]: 0, [String(0xf0015079)]: 1 });
    expect(r.presence[0]).toEqual([{ start: 0, end: 90, pawnEntityId: String(0xf0012e36) }]);
    expect(r.presence[1]).toEqual([{ start: 43, pawnEntityId: String(0xf0015079) }]);
    expect(r.viewing[1]?.[0]).toMatchObject({ start: 0, entityId: String(0xf0012d0b) });
    expect(ctx.warnings).toEqual([]);
    const tl = possessionTimeline(ps, ctx);
    expect(tl.exact).toBe(tl.records);
  });

  it('the timeline memo is keyed by layout too', () => {
    const ps = fakeStream(staticRec(), []);
    const y10 = possessionTimeline(ps, ctxFor([P0, P1]));
    const y11 = possessionTimeline(
      ps,
      ctxFor([P0, P1], profileFor({ version: 'Y11S3_Alpha04', code: 10030685 })),
    );
    expect(y10.exact).toBe(1);
    expect(y11.exact).toBe(0);
  });
});
