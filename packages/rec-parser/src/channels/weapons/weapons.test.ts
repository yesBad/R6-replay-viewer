import {
  type PlayerInfo,
  type ReloadEvent,
  type ShotEvent,
  sampleStep,
  type WeaponSwitchEvent,
} from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import type { Packet, PacketStream } from '../../core/PacketStream';
import { tokenizeRecord } from '../../core/propertyTree';
import { DEFAULT_INTERVAL, deriveAmmo, estimateCadence } from './ammo';
import { buildWeaponGraph, childAt, emptyGraph, walkTokens } from './graph';
import { WH } from './hashes';
import { decodeWeapons } from './index';
import { deriveSwitches } from './switches';

// ── synthetic property-tree encoder ──
const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const u64 = (v: number | bigint) => {
  const b = BigInt(v);
  return [...u32(Number(b & 0xffffffffn)), ...u32(Number(b >> 32n))];
};
const T = {
  block: (ent: number) => [0x18, ...u64(ent), ...u32(0x09e48417), ...u32(0)],
  eprop: (ent: number, hash: number, val: number[]) => [0x23, ...u64(ent), ...u32(hash), val.length, ...val],
  prop: (hash: number, val: number[]) => [0x22, ...u32(hash), val.length, ...val],
  link: (owner: number, hash: number, child: number, cls = 0x85cc855f) => [
    0x1b,
    ...u64(owner),
    ...u32(hash),
    ...u64(child),
    ...u32(cls),
  ],
  decl: (hash: number, child: number, cls = 0x0be199af) => [0x1a, ...u32(hash), ...u64(child), ...u32(cls)],
};
const record = (...toks: number[][]) => {
  const body = toks.flat();
  return Uint8Array.from([0x04, ...u32(body.length), ...body, 0, 0]);
};
const i32 = (v: number) => u32(v);
const i8 = (v: number) => [v];
const f32 = Math.fround;

// entity ids
const ROOT = 0xf0000001;
const PLAYER = [0xf0001000, 0xf0001001];
const INV = [0xf0002000, 0xf0002001];
const SLOT_PRI = [0xf0003000, 0xf0003001];
const SLOT_SEC = [0xf0003100, 0xf0003101];
const HOLDER = [0xf0004000, 0xf0004001];
const DEF = [0xf0005000, 0xf0005001];
const AMMO_PRI = [0xf0006000, 0xf0006001];
const AMMO_SEC = [0xf0006100, 0xf0006101];
const PLAYER_IDS = [1234567890123n, 9876543210987n];
const PRIMARY_UID = [68967567508n, 1366019652n];

/** Static snapshot: 2 players, each with inventory → primary + secondary slot, primary item definition. */
function staticSnapshot(): Uint8Array {
  const toks: number[][] = [T.block(ROOT)];
  for (let p = 0; p < 2; p++) {
    toks.push(T.eprop(PLAYER[p], WH.playerId, u64(PLAYER_IDS[p])));
    toks.push(T.link(PLAYER[p], WH.inventory, INV[p], 0x7bb59f57));
    toks.push(T.link(INV[p], 0xbcace5ed, 0, 0)); // null drone slot: cursor stays on the inventory
    toks.push(T.decl(0x2ba12793, SLOT_PRI[p], 0xe02baa0e)); // inventory.primary (decl on the cursor)
    toks.push(T.eprop(SLOT_PRI[p], 0xc13fd73b, i8(0)));
    toks.push(T.decl(WH.itemHolder, HOLDER[p], 0x67de8278));
    toks.push(T.link(HOLDER[p], WH.value, DEF[p], 0xfaf85fec));
    toks.push(T.eprop(DEF[p], WH.itemUid, u64(PRIMARY_UID[p])));
    toks.push(T.link(SLOT_PRI[p], WH.value, 0, 0));
    toks.push(T.prop(WH.slotIndex, i8(2))); // belongs to the slot (cursor = link owner)
    toks.push(T.decl(WH.ammoMain, 0, 0));
    toks.push(T.link(INV[p], 0x83409903, SLOT_SEC[p], 0xe02baa0e));
    toks.push(T.eprop(SLOT_SEC[p], 0xc13fd73b, i8(0)));
    toks.push(T.link(INV[p], 0x34c6389b, 0, 0));
    toks.push(T.prop(WH.slotIndex, i8(0))); // inventory: equipped slot
    toks.push(T.prop(WH.heldSlot, i8(0))); // inventory: held slot
  }
  return record(...toks);
}

/** Weapon creation record: slot.value → instance, slot.ammoMain → ammo with M / L / cap / T. */
function createAmmo(slot: number, inst: number, ammo: number, mag: number, reserve: number, cap: number) {
  return [
    T.link(slot, WH.value, inst),
    T.decl(WH.ammoMain, ammo),
    T.eprop(ammo, WH.magazine, i32(mag)),
    T.prop(WH.reserve, i32(reserve)),
    T.prop(WH.capacity, i32(cap)),
    T.prop(WH.total, i32(mag + reserve)),
  ];
}
const ammoUpd = (ammo: number, f: { M?: number; L?: number; T?: number }) => {
  const out: number[][] = [];
  if (f.M !== undefined) out.push(T.eprop(ammo, WH.magazine, i32(f.M)));
  if (f.L !== undefined)
    out.push(f.M !== undefined ? T.prop(WH.reserve, i32(f.L)) : T.eprop(ammo, WH.reserve, i32(f.L)));
  if (f.T !== undefined) out.push(T.prop(WH.total, i32(f.T)));
  return out;
};
const held = (inv: number, slot: number) => [
  T.eprop(inv, WH.slotIndex, i8(slot)),
  T.prop(WH.heldSlot, i8(slot)),
];

function fakeStream(stat: Uint8Array, recs: { t: number; data: Uint8Array }[]): PacketStream {
  const packets: Packet[] = recs.map((r, i) => ({ frame: i + 1, t: r.t, data: r.data }));
  return {
    static: () => stat,
    byType: () => packets,
  } as unknown as PacketStream;
}

function makeCtx(): DecodeContext {
  const players = PLAYER_IDS.map(
    (id, index) =>
      ({
        index,
        playerId: id.toString(),
        profileId: '',
        name: `P${index}`,
        teamIndex: index as 0 | 1,
        alliance: 3,
        operator: {},
        isRecordingPlayer: false,
      }) satisfies PlayerInfo,
  );
  return {
    header: {} as DecodeContext['header'],
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
  };
}

/** A small round: P0 rifle 30+1 fires, multi-round record, tactical reload, switch to pistol and fires. */
function syntheticRound() {
  const A = AMMO_PRI[0];
  const S = AMMO_SEC[0];
  const recs: { t: number; data: Uint8Array }[] = [];
  const at = (t: number, ...toks: number[][]) => recs.push({ t, data: record(T.block(ROOT), ...toks) });
  at(
    0.034,
    ...createAmmo(SLOT_PRI[0], 0xf0007000, A, 31, 150, 30),
    ...createAmmo(SLOT_SEC[0], 0xf0007100, S, 16, 60, 15),
    ...createAmmo(SLOT_PRI[1], 0xf0007001, AMMO_PRI[1], 31, 120, 30),
    ...held(INV[0], 2),
    ...held(INV[1], 2),
  );
  at(10.0, ...ammoUpd(A, { M: 30, T: 180 })); // 1 shot
  at(10.07, ...ammoUpd(A, { M: 29, T: 179 })); // 1 shot
  at(10.105, ...ammoUpd(A, { M: 27, T: 177 })); // 2 rounds in one record
  at(10.14, ...ammoUpd(A, { M: 26, T: 176 }));
  at(12.0, ...ammoUpd(A, { M: 1, L: 175, T: 176 })); // mag pulled: chamber stays (not shots!)
  at(13.6, ...ammoUpd(A, { M: 31, L: 145, T: 176 })); // refill
  at(20.0, ...held(INV[0], 0)); // transition
  at(20.2, ...held(INV[0], 3)); // pistol out
  at(21.0, ...ammoUpd(S, { M: 15, T: 75 }));
  at(21.3, ...ammoUpd(S, { M: 14, T: 74 }));
  at(25.0, ...held(INV[0], 0));
  at(26.5, ...held(INV[0], 2)); // back to rifle (no event for the 0)
  at(30.0, ...ammoUpd(AMMO_PRI[1], { M: 30, T: 150 })); // P1 shoots once
  return fakeStream(staticSnapshot(), recs);
}

describe('weapons: synthetic encoder sanity', () => {
  it('tokenizes the synthetic snapshot fully', () => {
    const r = tokenizeRecord(staticSnapshot());
    expect(r.ok).toBe(true);
  });
  it('cursor model: link sets the cursor to its owner, decl keeps it', () => {
    const g = emptyGraph();
    const st = staticSnapshot();
    walkTokens(g, st, tokenizeRecord(st).tokens, 0);
    // decl primary slot lands on the inventory (cursor after `link inv -BCACE5ED-> 0`)
    expect(childAt(g, String(INV[0]), 0x2ba12793, 0)).toBe(String(SLOT_PRI[0]));
    // prop after `link slot -value-> 0` belongs to the slot
    expect(g.ints.get(String(SLOT_PRI[0]))?.get(WH.slotIndex)?.[0].v).toBe(2);
    // prop after `link inv -34C6389B-> 0` belongs to the inventory
    expect(g.ints.get(String(INV[0]))?.get(WH.heldSlot)?.[0].v).toBe(0);
    expect(g.ids.get(String(DEF[0]))?.get(WH.itemUid)?.[0].v).toBe(PRIMARY_UID[0].toString());
  });
});

describe('deriveAmmo', () => {
  it('single shots decrement the total', () => {
    const d = deriveAmmo([
      { t: 0, mag: 31, reserve: 150, total: 181, capacity: 30 },
      { t: 1, mag: 30, total: 180 },
      { t: 1.1, mag: 29, total: 179 },
    ]);
    expect(d.shots.map((s) => [s.t, s.count, s.magazine])).toEqual([
      [1, 1, 30],
      [1.1, 1, 29],
    ]);
    expect(d.reloads).toEqual([]);
    expect(d.capacity).toBe(30);
    expect(d.inconsistent).toBe(0);
  });

  it('a multi-round record is one event with count > 1 and an interval', () => {
    const d = deriveAmmo([
      { t: 0, mag: 20, reserve: 0, total: 20 },
      { t: 1, mag: 19, total: 19 },
      { t: 1.07, mag: 18, total: 18 },
      { t: 1.14, mag: 17, total: 17 },
      { t: 1.21, mag: 14, total: 14 },
    ]);
    expect(d.shots.map((s) => s.count)).toEqual([1, 1, 1, 3]);
    expect(d.shots[3].interval).toBeCloseTo(d.cadence as number, 6);
    expect(d.cadence).toBeCloseTo(0.21 / 5, 6);
    expect(d.shots[0].interval).toBeUndefined();
  });

  it('tactical reload: magazine pulled to the chamber round is not a shot', () => {
    const d = deriveAmmo([
      { t: 0, mag: 10, reserve: 90, total: 100, capacity: 15 },
      { t: 5, mag: 1, reserve: 99, total: 100 },
      { t: 6.4, mag: 16, reserve: 84, total: 100 },
    ]);
    expect(d.shots).toEqual([]);
    expect(d.reloads).toEqual([{ t: 6.4, start: 5, magazine: 16, reserve: 84, rounds: 15, tactical: true }]);
    expect(d.magazine).toEqual([10, 1, 16]);
    expect(d.reserve).toEqual([90, 99, 84]);
  });

  it('empty reload (no mag-out step) and refill + shot in one record', () => {
    const d = deriveAmmo([
      { t: 0, mag: 1, reserve: 34, total: 35, capacity: 4 },
      { t: 1, mag: 0, total: 34 },
      { t: 4, mag: 3, reserve: 30, total: 33 }, // +4 loaded, 1 fired
    ]);
    expect(d.shots.map((s) => [s.t, s.count, s.magazine])).toEqual([
      [1, 1, 0],
      [4, 1, 3],
    ]);
    expect(d.reloads).toEqual([{ t: 4, magazine: 4, reserve: 30, rounds: 4, tactical: false }]);
    expect(d.inconsistent).toBe(0);
  });

  it('shell-by-shell loading merges into one reload; a shot breaks the chain', () => {
    const d = deriveAmmo([
      { t: 0, mag: 0, reserve: 20, total: 20, capacity: 7 },
      { t: 1, mag: 1, reserve: 19 },
      { t: 1.6, mag: 2, reserve: 18 },
      { t: 2.2, mag: 3, reserve: 17 },
      { t: 2.5, mag: 2, total: 19 },
      { t: 3, mag: 3, reserve: 16 },
    ]);
    expect(d.reloads).toHaveLength(2);
    expect(d.reloads[0]).toMatchObject({ t: 1, end: 2.2, rounds: 3, magazine: 3, reserve: 17 });
    expect(d.reloads[1]).toMatchObject({ t: 3, rounds: 1 });
    expect(d.shots).toHaveLength(1);
  });

  it('works without a total field (derived from magazine + reserve) and counts resupply', () => {
    const d = deriveAmmo([
      { t: 0, mag: 10, reserve: 20 },
      { t: 1, mag: 8 },
      { t: 2, reserve: 50 },
    ]);
    expect(d.shots.map((s) => s.count)).toEqual([2]);
    expect(d.resupplied).toBe(30);
    expect(d.reloads).toEqual([]);
  });

  it('never reports more rounds than the magazine held', () => {
    const d = deriveAmmo([
      { t: 0, mag: 2, reserve: 0, total: 2 },
      { t: 1, mag: 0, total: -5 }, // corrupt total
    ]);
    expect(d.shots[0].count).toBe(2);
    expect(d.inconsistent).toBe(1);
  });

  it('a magazine change without TOTAL (split records) is not a shot', () => {
    const d = deriveAmmo([
      { t: 0, mag: 10, reserve: 90, total: 100, capacity: 30 },
      { t: 5, mag: 1 }, // mag pulled, reserve arrives in the next record
      { t: 5.03, reserve: 99 },
      { t: 6.5, mag: 31, reserve: 69 },
    ]);
    expect(d.shots).toEqual([]);
    expect(d.inconsistent).toBe(1);
    expect(d.reloads).toEqual([
      { t: 6.5, start: 5.03, magazine: 31, reserve: 69, rounds: 30, tactical: true },
    ]);
  });

  it('a shot and a magazine pull in one record: shot first, then a tactical reload', () => {
    const d = deriveAmmo([
      { t: 0, mag: 10, reserve: 90, total: 100 },
      { t: 5, mag: 0, reserve: 99, total: 99 },
      { t: 7, mag: 31, reserve: 68, total: 99 },
    ]);
    expect(d.shots.map((s) => [s.t, s.count])).toEqual([[5, 1]]);
    expect(d.reloads).toEqual([{ t: 7, start: 5, magazine: 31, reserve: 68, rounds: 31, tactical: true }]);
    expect(d.inconsistent).toBe(0);
  });

  it('cadence needs bursts; isolated shots fall back to the default interval', () => {
    expect(
      estimateCadence([
        { t: 0, count: 1 },
        { t: 5, count: 2 },
      ]),
    ).toBeUndefined();
    const d = deriveAmmo([
      { t: 0, mag: 5, reserve: 0 },
      { t: 3, mag: 3 },
    ]);
    expect(d.shots[0].interval).toBe(DEFAULT_INTERVAL);
  });
});

describe('deriveSwitches', () => {
  it('skips 0 (transition) and same-slot returns, flags the initial item', () => {
    const s = deriveSwitches([
      { t: 0, v: 0 },
      { t: 0.03, v: 2 },
      { t: 5, v: 0 },
      { t: 6, v: 2 },
      { t: 7, v: 3 },
      { t: 8, v: 4 },
      { t: 9, v: 0 },
      { t: 9.2, v: 3 },
    ]);
    expect(s).toEqual([
      { t: 0.03, slot: 2, to: '2', initial: true },
      { t: 7, slot: 3, fromSlot: 2, to: '3', from: '2', initial: false },
      { t: 8, slot: 4, fromSlot: 3, to: '4', from: '3', initial: false },
      { t: 9.2, slot: 3, fromSlot: 4, to: '3', from: '4', initial: false, holsterAt: 9 },
    ]);
  });

  it('holsterAt: the start of the empty-hand span a switch ends, only on that switch', () => {
    const items = (slot: number, t: number) => (slot === 2 ? (t < 30 ? 'rifleA' : 'rifleB') : `s${slot}`);
    const s = deriveSwitches(
      [
        { t: 1, v: 2 },
        { t: 10, v: 0 }, // holster starts
        { t: 10.4, v: 0 }, // a repeated 0 keeps the span's start
        { t: 10.7, v: 3 }, // drawn: switch 2 → 3 with holsterAt 10
        { t: 20, v: 0 },
        { t: 21, v: 3 }, // back to the same item: no switch, and the span is spent
        { t: 25, v: 2 }, // direct switch: no span
        { t: 35, v: 0 },
        { t: 36, v: 2 }, // same slot, but the item was re-created at 30 (switch at 30, below)
      ],
      items,
      [30],
    );
    expect(s.map((x) => [x.t, x.to, x.holsterAt])).toEqual([
      [1, 'rifleA', undefined],
      [10.7, 's3', 10],
      [25, 'rifleA', undefined],
      [30, 'rifleB', undefined],
    ]);
  });

  it('a re-created item in the held slot is a switch to the new item', () => {
    const items = (slot: number, t: number) => (slot === 2 ? (t < 40 ? 'rifleA' : 'rifleB') : 'pistol');
    const s = deriveSwitches(
      [
        { t: 1, v: 2 },
        { t: 50, v: 3 },
      ],
      items,
      [0, 40],
    );
    expect(s.map((x) => [x.t, x.slot, x.from, x.to])).toEqual([
      [1, 2, undefined, 'rifleA'],
      [40, 2, 'rifleA', 'rifleB'],
      [50, 3, 'rifleB', 'pistol'],
    ]);
  });
});

describe('decodeWeapons (synthetic round)', () => {
  const ctx = makeCtx();
  const res = decodeWeapons(syntheticRound(), ctx);
  const shots = res.events.filter((e): e is ShotEvent => e.kind === 'shot');
  const reloads = res.events.filter((e): e is ReloadEvent => e.kind === 'reload');
  const switches = res.events.filter((e): e is WeaponSwitchEvent => e.kind === 'weaponSwitch');

  it('builds one track per ammo object with owner, slot and weapon hash', () => {
    expect(res.weapons).toHaveLength(3);
    const pri = res.weapons.find((w) => w.entityId === String(AMMO_PRI[0]));
    expect(pri).toMatchObject({
      ownerPlayerIndex: 0,
      slot: 2,
      capacity: 30,
      weaponHash: PRIMARY_UID[0].toString(),
      slotEntity: String(SLOT_PRI[0]),
      pool: 'main',
    });
    expect(Array.from(pri?.magazine ?? [])).toEqual([31, 30, 29, 27, 26, 1, 31]);
    expect(Array.from(pri?.reserve ?? [])).toEqual([150, 150, 150, 150, 150, 175, 145]);
    expect(res.weapons.find((w) => w.entityId === String(AMMO_SEC[0]))).toMatchObject({
      ownerPlayerIndex: 0,
      slot: 3,
    });
    expect(res.weapons.find((w) => w.entityId === String(AMMO_PRI[1]))).toMatchObject({
      ownerPlayerIndex: 1,
      weaponHash: PRIMARY_UID[1].toString(),
    });
    expect(res.playerEntityToPlayer?.[String(PLAYER[1])]).toBe(1);
    expect(ctx.playerEntityToPlayer).toEqual({}); // learned map is returned, ctx untouched
  });

  it('emits attributed shots with ms record times and multi-round counts', () => {
    expect(shots.map((s) => [s.t, s.player, s.count])).toEqual([
      [10.0, 0, 1],
      [f32(10.07), 0, 1],
      [f32(10.105), 0, 2],
      [f32(10.14), 0, 1],
      [21.0, 0, 1],
      [f32(21.3), 0, 1],
      [30.0, 1, 1],
    ]);
    expect(shots.every((s) => s.player !== undefined)).toBe(true);
    expect(shots[2].interval).toBeGreaterThan(0);
    expect(shots[2]).toMatchObject({ weaponEntity: String(AMMO_PRI[0]), slot: 2, magazine: 27 });
    expect(res.stats?.shots).toBe(8);
    expect(res.stats?.shotsByPlayer).toEqual([7, 1]);
  });

  it('emits the tactical reload with its start time', () => {
    expect(reloads).toHaveLength(1);
    expect(reloads[0]).toMatchObject({
      t: f32(13.6),
      start: 12.0,
      player: 0,
      magazine: 31,
      rounds: 30,
      tactical: true,
    });
  });

  it('emits weapon switches between the slot items', () => {
    expect(switches.map((s) => [s.t, s.player, s.slot, s.fromSlot, s.initial ?? false])).toEqual([
      [f32(0.034), 0, 2, undefined, true],
      [f32(0.034), 1, 2, undefined, true],
      [f32(20.2), 0, 3, 2, false],
      [26.5, 0, 2, 3, false],
    ]);
    expect(switches[0].to).toBe(String(AMMO_PRI[0]));
    expect(switches[2].to).toBe(String(AMMO_SEC[0]));
    expect(switches[2].from).toBe(String(AMMO_PRI[0]));
    expect(ctx.warnings).toEqual([]);
  });

  it('events are time-sorted and the result is structured-clone safe', () => {
    for (let i = 1; i < res.events.length; i++)
      expect(res.events[i].t).toBeGreaterThanOrEqual(res.events[i - 1].t);
    expect(() => structuredClone(res)).not.toThrow();
  });

  it('sampling a track at an event time returns the post-event value', () => {
    const pri = res.weapons.find((w) => w.entityId === String(AMMO_PRI[0]));
    if (!pri) throw new Error('no primary track');
    for (const e of shots.filter((s) => s.weaponEntity === pri.entityId))
      expect(sampleStep(pri.t, pri.magazine, e.t)).toBe(e.magazine);
    expect(sampleStep(pri.t, pri.magazine, reloads[0].t)).toBe(31);
  });

  it('edge cases: shared launcher pool, re-created held weapon, sentinel values, truncated records', () => {
    const SLOT_GAD = 0xf0003200;
    const LAUNCHER = 0xf0006200;
    const A2 = 0xf0006010;
    const recs: { t: number; data: Uint8Array }[] = [];
    const at = (t: number, ...toks: number[][]) => recs.push({ t, data: record(T.block(ROOT), ...toks) });
    at(
      0.034,
      T.link(INV[0], 0xc7a0d64c, SLOT_GAD, 0x0a69449f),
      ...createAmmo(SLOT_PRI[0], 0xf0007000, AMMO_PRI[0], 31, 150, 30),
      ...createAmmo(SLOT_GAD, 0xf0007200, LAUNCHER, 3, 0, 3),
      T.link(SLOT_PRI[0], WH.ammoAlt, LAUNCHER, 0x0be199af), // same object as the rifle's alt pool, sent last
      ...held(INV[0], 2),
    );
    at(5, ...ammoUpd(LAUNCHER, { M: 2, T: 2 })); // launcher round: not a gunshot
    at(6, T.eprop(AMMO_PRI[0], WH.magazine, u32(0xffffffff))); // −1 sentinel: ignored
    at(7, ...ammoUpd(AMMO_PRI[0], { M: 30, T: 180 }));
    at(40, ...createAmmo(SLOT_PRI[0], 0xf0007010, A2, 31, 120, 30)); // re-created while held
    at(41, ...ammoUpd(A2, { M: 30, T: 150 }));
    // truncated last token: declared length cuts the MAG value in half → dropped, not read as 0
    const cut = record(T.block(ROOT), T.eprop(A2, WH.magazine, i32(29)));
    cut[1] -= 2;
    recs.push({ t: 42, data: cut });
    const c = makeCtx();
    const r = decodeWeapons(fakeStream(staticSnapshot(), recs), c);
    const sh = r.events.filter((e): e is ShotEvent => e.kind === 'shot');
    const sw = r.events.filter((e): e is WeaponSwitchEvent => e.kind === 'weaponSwitch');
    expect(r.weapons.find((w) => w.entityId === String(LAUNCHER))).toMatchObject({ slot: 4, pool: 'main' });
    expect(sh.map((s) => [s.t, s.weaponEntity])).toEqual([
      [7, String(AMMO_PRI[0])],
      [41, String(A2)],
    ]);
    expect(r.stats?.gadgetRounds).toBe(1);
    expect(sw.map((s) => [s.t, s.from, s.to])).toEqual([
      [f32(0.034), undefined, String(AMMO_PRI[0])],
      [40, String(AMMO_PRI[0]), String(A2)],
    ]);
    expect(Array.from(r.weapons.find((w) => w.entityId === String(A2))?.magazine ?? [])).toEqual([31, 30]);
    expect(r.stats?.badRecords).toBe(1);
  });

  it('never throws on garbage and reports it', () => {
    const c = makeCtx();
    const bad = fakeStream(Uint8Array.of(0x04, 5, 0, 0, 0, 0x99), [{ t: 1, data: Uint8Array.of(1, 2, 3) }]);
    const r = decodeWeapons(bad, c);
    expect(r.weapons).toEqual([]);
    expect(c.warnings.some((w) => w.startsWith('weapons:'))).toBe(true);
    // graph building over an empty stream is fine too
    expect(buildWeaponGraph(fakeStream(new Uint8Array(0), [])).records).toBe(0);
  });
});
