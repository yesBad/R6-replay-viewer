import type { DestructionEvent, DeviceTrack, GameEvent, KillEvent, MeleeEvent } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { CHANNEL } from '../../core/PacketStream';
import { profileFor } from '../../core/profiles';
import { assembleDestruction } from '../../match/destruction';
import { ENT_SPAWN, ENT_SPAWN_MAP, ENT_UPDATE } from '../devices/entityScan';
import { Bytes, despawnPayload, entityRecord, fakeCtx, fakeStream, spawnPayload } from '../devices/testkit';
import {
  decodeDestruction,
  destructibleBit,
  destructionEvents,
  emptyDestructionScan,
  feedDestructionRecord,
  HIT_LAYOUT,
  HIT_LAYOUT_Y11S4,
  learnShooterIds,
  MELEE_MERGE_S,
  meleeEvents,
  parseElements,
  readDestructible,
  rotate,
  TAG_DEPLOYABLE,
  TAG_DESTRUCTIBLE,
} from './index';

const BULLET = 0x930b0ce3cn; // category 0, 9 mm
const PELLETS = 0x92b315eb2n; // category 2, 15 mm
const MELEE = 0x9eabf0048n; // category 22, 0.433 m
const MAP_UID = 409325897221n;
const BARRICADE = 4029625238n;
const PAWN = 4028326921n;

type V3 = [number, number, number];
interface HitSpec {
  state?: number;
  origin?: V3;
  dir?: V3;
  inst?: bigint;
  dmg?: bigint;
  k?: number;
  entries?: { p: V3; n?: V3; idx?: number; s?: number }[];
  /** Y11S4 layout: one more byte (0) after `x`, before the entry count. */
  y11s4?: boolean;
}

function hit(b: Bytes, h: HitSpec): Bytes {
  const [ox, oy, oz] = h.origin ?? [0, -1, 0];
  const [dx, dy, dz] = h.dir ?? [0, 0, 0];
  b.u8(h.state ?? 1)
    .f32(ox)
    .f32(oy)
    .f32(oz)
    .f32(1)
    .f32(dx)
    .f32(dy)
    .f32(dz)
    .f32(0);
  b.u64(h.inst ?? 0n)
    .u64(0)
    .u64(h.dmg ?? BULLET)
    .u32((h.k ?? -1) >>> 0)
    .u16(0)
    .u16(0);
  for (const v of [1, 0, 0, 0, 1, 0, 0, 0, 1]) b.f32(v);
  b.u32(0xffffffff);
  if (h.y11s4) b.u8(0);
  const es = h.entries ?? [];
  b.u32(es.length);
  for (const e of es) {
    const [nx, ny, nz] = e.n ?? [0, -1, 0];
    b.f32(e.p[0]).f32(e.p[1]).f32(e.p[2]).f32(1).f32(nx).f32(ny).f32(nz).f32(0);
    b.u32((e.idx ?? 1024) >>> 0).f32(e.s ?? 1);
  }
  return b;
}

type Element = HitSpec | 'destroyed';
function list(b: Bytes, els: Element[]): Bytes {
  b.u32(els.length);
  for (const e of els) {
    if (e === 'destroyed') b.u8(0xfe);
    else hit(b, e);
  }
  return b;
}

/** Map breakable update: delta (comps 0x40) or full (comps 0xC0 + full transform). */
function mapUpdate(els: Element[], full?: { pos: V3; q: [number, number, number, number] }): Uint8Array {
  const b = new Bytes().u32(ENT_UPDATE).u8(full ? 0xc0 : 0x40);
  if (full)
    b.u8(0x1f)
      .f32(full.pos[0])
      .f32(full.pos[1])
      .f32(full.pos[2])
      .f32(1)
      .f32(full.q[0])
      .f32(full.q[1])
      .f32(full.q[2])
      .f32(full.q[3])
      .u8(1)
      .u16(0x80)
      .u8(0);
  return list(b, els).bytes();
}

const Q90Z: [number, number, number, number] = [0, 0, Math.SQRT1_2, Math.SQRT1_2];

describe('destruction byte layout', () => {
  it('maps the destructible tag to its component bit', () => {
    expect(destructibleBit([TAG_DESTRUCTIBLE])).toBe(0x40);
    expect(destructibleBit([TAG_DEPLOYABLE, TAG_DESTRUCTIBLE])).toBe(0x20);
    expect(destructibleBit([TAG_DEPLOYABLE])).toBeUndefined();
  });

  it('parses hits, entries and the destroyed mark', () => {
    const bytes = list(new Bytes(), [
      {
        state: 1,
        inst: PAWN,
        dmg: PELLETS,
        k: 7,
        entries: [{ p: [1, 0, 2], idx: 1024, s: 1 }, { p: [1.1, 0, 2] }],
      },
      'destroyed',
    ]).bytes();
    const r = parseElements(bytes, 4, bytes.length, 2);
    expect(r?.end).toBe(bytes.length);
    const [h, fe] = r?.elements ?? [];
    expect(fe).toEqual({ destroyed: true });
    if (!h || h.destroyed) throw new Error('expected a hit');
    expect(h.state).toBe(1);
    expect(h.instigator).toBe(PAWN.toString());
    expect(h.damage).toBe(PELLETS.toString());
    expect(h.k).toBe(7);
    expect(h.entries).toHaveLength(2);
    expect(h.entries[0].p[0]).toBeCloseTo(1);
    expect(h.entries[0].idx).toBe(1024);
    // a state byte that is not 0..3 / 0xFE fails
    const bad = Uint8Array.from(bytes);
    bad[4] = 7;
    expect(parseElements(bad, 4, bad.length, 2)).toBeUndefined();
  });

  it('reads the Y11S4 hit layout (109-byte header, count at +105) only with its profile layout', () => {
    const spec: HitSpec = { inst: PAWN, k: 2, entries: [{ p: [1, 0, 2], idx: 1024 }, { p: [1.5, 0, 2] }] };
    const bytes = list(new Bytes(), [{ ...spec, y11s4: true }, 'destroyed']).bytes();
    expect(HIT_LAYOUT_Y11S4).toEqual({ hitHead: 109, hitCountAt: 105 });
    const r = parseElements(bytes, 4, bytes.length, 2, HIT_LAYOUT_Y11S4);
    expect(r?.end).toBe(bytes.length);
    const [h, fe] = r?.elements ?? [];
    expect(fe).toEqual({ destroyed: true });
    if (!h || h.destroyed) throw new Error('expected a hit');
    expect(h).toMatchObject({ instigator: PAWN.toString(), k: 2, x: -1 });
    expect(h.entries.map((e) => e.p[0])).toEqual([1, 1.5]);
    expect(h.entries[0].idx).toBe(1024);
    // the Y11S3 layout misreads the count and fails; the Y11S3 bytes still parse with it
    expect(parseElements(bytes, 4, bytes.length, 2, HIT_LAYOUT)).toBeUndefined();
    const y3 = list(new Bytes(), [spec]).bytes();
    expect(parseElements(y3, 4, y3.length, 1)?.end).toBe(y3.length);
    // same hit identity (bytes without the state byte) regardless of the copy
    const again = parseElements(bytes, 4, bytes.length, 2, HIT_LAYOUT_Y11S4)?.elements[0];
    expect(again && !again.destroyed && again.key).toBe(h.key);
  });

  it('frames map-object updates (delta and full)', () => {
    const tags = [TAG_DESTRUCTIBLE];
    const delta = readDestructible(mapUpdate([{ entries: [{ p: [0, 0, 0] }] }]), 0x40, tags);
    expect(delta).toMatchObject({ ok: true, framing: 'exact' });
    const full = mapUpdate([], { pos: [1, 2, 3], q: [0, 0, 0, 1] });
    expect(new DataView(full.buffer).getUint32(42, true)).toBe(0); // count at offset 42
    expect(readDestructible(full, 0x40, tags)).toEqual({ ok: true, elements: [], framing: 'exact' });
    // an update without the component
    const other = new Bytes().u32(ENT_UPDATE).u8(0x80).u8(0x01).f32(0).f32(0).f32(0).f32(1).bytes();
    expect(readDestructible(other, 0x40, tags)).toBeUndefined();
  });

  it('sizes the deployable component of barricades (compact in full updates, u64 in deltas)', () => {
    const tags = [TAG_DEPLOYABLE, TAG_DESTRUCTIBLE];
    const full = new Bytes().u32(ENT_UPDATE).u8(0xe0).u8(0x1f);
    for (let i = 0; i < 8; i++) full.f32(i < 7 ? 0 : 1);
    full.u8(1).u16(0x80).u8(0); // transform props 0x04 / 0x08 / 0x10
    full.raw([0x01, 0xcf, 0x00, 0x02]); // deployable: field 0x01, compact value
    list(full, []);
    expect(readDestructible(full.bytes(), 0x20, tags)).toMatchObject({ ok: true, elements: [] });
    // fields 0x02 (compact) + 0x04 (u64) in a full update
    const full2 = new Bytes().u32(ENT_UPDATE).u8(0xe0).u8(0x1f);
    for (let i = 0; i < 8; i++) full2.f32(i < 7 ? 0 : 1);
    full2.u8(1).u16(0x80).u8(0).raw([0x06, 0xcf, 0x00, 0x01]).u64(0xcb77e614530da69en);
    list(full2, ['destroyed']);
    expect(readDestructible(full2.bytes(), 0x20, tags)).toMatchObject({
      ok: true,
      elements: [{ destroyed: true }],
    });
    const delta = new Bytes().u32(ENT_UPDATE).u8(0x60).u8(0x04).u64(0x5ecea247adn); // field 0x04, u64
    list(delta, [{ entries: [{ p: [0, 0, 0], idx: 5 }] }]);
    const r = readDestructible(delta.bytes(), 0x20, tags);
    expect(r).toMatchObject({ ok: true, framing: 'exact' });
    if (r?.ok) expect(r.elements).toHaveLength(1);
  });

  it('rotates by a quaternion', () => {
    const v = rotate(Q90Z, [1, 0, 0]);
    expect(v[0]).toBeCloseTo(0);
    expect(v[1]).toBeCloseTo(1);
    expect(v[2]).toBeCloseTo(0);
  });
});

function stream(
  records: { t: number; items: { id: bigint; payload: Uint8Array }[] }[],
  statics?: Uint8Array,
) {
  return fakeStream({
    statics: statics ? { [CHANNEL.entities]: statics } : {},
    packets: { [CHANNEL.entities]: records.map((r) => ({ t: r.t, data: entityRecord(r.items) })) },
  });
}

const mapSpawn = () =>
  spawnPayload({ cls: ENT_SPAWN_MAP, entity: MAP_UID, pos: [10, 0, 0], q: Q90Z, tags: [TAG_DESTRUCTIBLE] });

describe('decodeDestruction (synthetic)', () => {
  const players = [
    { id: 'a', team: 0 as const },
    { id: 'b', team: 1 as const },
  ];

  it('turns map-object hits into world-space holes, dedupes predicted copies and attributes breaks', () => {
    const shot: HitSpec = {
      state: 2,
      inst: PAWN,
      k: 3,
      origin: [1, -1, 1],
      dir: [0, 1, 0],
      entries: [{ p: [1, 0, 1], n: [0, -1, 0] }],
    };
    const ps = stream([
      { t: 5, items: [{ id: MAP_UID, payload: mapSpawn() }] },
      { t: 5.01, items: [{ id: MAP_UID, payload: mapUpdate([shot]) }] },
      { t: 5.05, items: [{ id: MAP_UID, payload: mapUpdate([{ ...shot, state: 3 }]) }] }, // confirmed copy
      {
        t: 6,
        items: [
          {
            id: MAP_UID,
            payload: mapUpdate([
              {
                inst: PAWN,
                dmg: PELLETS,
                entries: [{ p: [0, 0, 0] }, { p: [0.1, 0, 0] }, { p: [0.1, 0, 0] }],
              },
              'destroyed',
            ]),
          },
        ],
      },
    ]);
    const ctx = fakeCtx(players, { [PAWN.toString()]: 1 });
    const { events } = decodeDestruction(ps, ctx);
    const d = events.filter((e): e is DestructionEvent => e.kind === 'destruction');
    expect(d.map((e) => e.action)).toEqual(['hole', 'hole', 'break']);
    const [first, pellets, brk] = d;
    expect(first.t).toBe(5.01);
    expect(first.target).toBe(MAP_UID.toString());
    expect(first.entityId).toBeUndefined();
    // local (1,0,1) rotated 90° about Z → (0,1,1), plus (10,0,0)
    expect(first.pos).toEqual([10, 1, 1]);
    expect(first.dir?.[0]).toBeCloseTo(-1);
    expect(first.normal?.[0]).toBeCloseTo(1);
    expect(first.radius).toBe(0.009);
    expect(first.cause).toBe('bullet');
    expect(first.player).toBe(1);
    expect(first.instigator).toBe(PAWN.toString());
    expect(first.damageUid).toBe(BULLET.toString());
    expect(pellets.cause).toBe('shotgun');
    expect(pellets.points).toHaveLength(1); // the duplicate point is dropped
    expect(brk).toMatchObject({
      t: 6,
      action: 'break',
      cause: 'shotgun',
      player: 1,
      target: MAP_UID.toString(),
    });
  });

  it('decodes barricade hits in the barricade frame and emits one melee event per swing', () => {
    const spawn = spawnPayload({
      cls: ENT_SPAWN,
      entity: BARRICADE,
      tags: [TAG_DEPLOYABLE, TAG_DESTRUCTIBLE],
    });
    const place = new Bytes().u32(ENT_UPDATE).u8(0x80).u8(0x03).f32(5).f32(5).f32(1).f32(1);
    place.f32(0).f32(0).f32(0).f32(1);
    const swing = (s: number): Element => ({
      inst: PAWN,
      dmg: MELEE,
      origin: [0, 0, 0],
      entries: [{ p: [0, 0, 0], s }],
    });
    const melee = (els: Element[]) => list(new Bytes().u32(ENT_UPDATE).u8(0x20), els).bytes();
    const ps = stream([], undefined);
    const ps2 = stream([
      { t: 1, items: [{ id: BARRICADE, payload: spawn }] },
      { t: 2, items: [{ id: BARRICADE, payload: place.bytes() }] },
      { t: 10, items: [{ id: BARRICADE, payload: melee([swing(1), swing(0.5)]) }] },
      { t: 10.04, items: [{ id: BARRICADE, payload: melee([swing(0.25)]) }] },
      { t: 12, items: [{ id: BARRICADE, payload: melee([swing(0.125), 'destroyed']) }] },
      { t: 20, items: [{ id: BARRICADE, payload: despawnPayload() }] },
      { t: 21, items: [{ id: BARRICADE, payload: melee([swing(0.9)]) }] }, // after despawn: ignored
    ]);
    expect(decodeDestruction(ps, fakeCtx(players)).events).toEqual([]);
    const ctx = fakeCtx(players, { [PAWN.toString()]: 0 });
    const { events } = decodeDestruction(ps2, ctx);
    const d = events.filter((e): e is DestructionEvent => e.kind === 'destruction');
    const m = events.filter((e): e is MeleeEvent => e.kind === 'melee');
    expect(d).toHaveLength(5); // 4 hits + 1 break
    expect(d[0]).toMatchObject({
      entityId: BARRICADE.toString(),
      pos: [5, 5, 1],
      cause: 'melee',
      radius: 0.433,
    });
    expect(d[0].target).toBeUndefined();
    expect(m.map((e) => e.t)).toEqual([10, 12]);
    expect(m[0]).toMatchObject({
      player: 0,
      target: BARRICADE.toString(),
      pos: [5, 5, 1],
      hit: true,
      source: 'destruction',
    });
    expect(d.at(-1)).toMatchObject({ action: 'break', t: 12, cause: 'melee', player: 0 });
  });

  it('decodes Y11S4 hits with the profile on the context (and reports them unparsed without it)', () => {
    const shot: HitSpec = {
      inst: PAWN,
      origin: [1, -1, 1],
      dir: [0, 1, 0],
      entries: [{ p: [1, 0, 1] }],
      y11s4: true,
    };
    const ps = stream([
      { t: 5, items: [{ id: MAP_UID, payload: mapSpawn() }] },
      { t: 6, items: [{ id: MAP_UID, payload: mapUpdate([shot]) }] },
    ]);
    const ctx = fakeCtx(players, { [PAWN.toString()]: 1 });
    ctx.profile = profileFor({ version: 'Y11S4_Alpha05', code: 10050079, containerVersion: 8 });
    const d = decodeDestruction(ps, ctx).events.filter(
      (e): e is DestructionEvent => e.kind === 'destruction',
    );
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ action: 'hole', player: 1, pos: [10, 1, 1] });
    expect(ctx.warnings).toEqual([]);
    const y3 = fakeCtx(players, { [PAWN.toString()]: 1 });
    expect(decodeDestruction(ps, y3).events).toEqual([]);
    expect(y3.warnings).toEqual(['destruction: 1 destructible update(s) not parsed']);
  });

  it('keeps hits from the static snapshot and leaves unattributed hits without a player', () => {
    const statics = entityRecord([
      { id: MAP_UID, payload: mapSpawn() },
      { id: MAP_UID, payload: mapUpdate([{ state: 0, entries: [{ p: [0, 0, 0], idx: 3 }] }]) },
    ]);
    const ps = stream([], statics);
    const { events } = decodeDestruction(ps, fakeCtx(players));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ t: 0, action: 'hole', pieces: [2] }); // entry idx 3 = fragment 2
    expect((events[0] as DestructionEvent).player).toBeUndefined();
    expect((events[0] as DestructionEvent).instigator).toBeUndefined();
  });

  it('learns the per-player shooter id from pawn hits', () => {
    const scan = emptyDestructionScan();
    const live = new Map();
    feedDestructionRecord(scan, live, entityRecord([{ id: MAP_UID, payload: mapSpawn() }]), 0);
    const els: Element[] = [
      { inst: PAWN, k: 9, entries: [{ p: [0, 0, 0] }] },
      { inst: PAWN, k: 9, entries: [{ p: [0, 0, 0.1] }] },
      { inst: 777n, k: 9, entries: [{ p: [0, 0, 0.2] }] }, // a projectile of the same player
    ];
    feedDestructionRecord(scan, live, entityRecord([{ id: MAP_UID, payload: mapUpdate(els) }]), 1);
    const pawnToPlayer = { [PAWN.toString()]: 1 };
    expect([...learnShooterIds(scan.lives, pawnToPlayer)]).toEqual([[9, 1]]);
    const { events, counts } = destructionEvents(scan, pawnToPlayer);
    expect(events.map((e) => (e as DestructionEvent).player)).toEqual([1, 1, 1]);
    expect(counts).toMatchObject({ objects: 1, mapObjects: 1, hits: 3, holes: 3, attributed: 3 });
  });
});

describe('assembleDestruction', () => {
  it('attributes gadget hits to the device owner and turns melee kills into melee events', () => {
    const hole: DestructionEvent = {
      kind: 'destruction',
      t: 3,
      action: 'hole',
      target: '1',
      instigator: '55',
    };
    const devices = [{ entityId: '55', kind: 'gadget', ownerPlayerIndex: 4 } as DeviceTrack];
    const kills: GameEvent[] = [
      {
        kind: 'kill',
        t: 9,
        killer: 2,
        victim: 7,
        headshot: false,
        teamkill: false,
        weaponHash: '3099101909',
      } as KillEvent,
      {
        kind: 'kill',
        t: 11,
        killer: 3,
        victim: 8,
        headshot: false,
        teamkill: false,
        weaponHash: '1',
      } as KillEvent,
    ];
    const out = assembleDestruction([hole], devices, kills);
    expect(out[0]).toMatchObject({ player: 4 });
    expect(out.filter((e) => e.kind === 'melee')).toEqual([
      { kind: 'melee', t: 9, player: 2, victim: 7, hit: true, source: 'kill' },
    ]);
  });

  it('gives a melee kill to the swing that also hit an object (one event per swing)', () => {
    const swing: MeleeEvent = {
      kind: 'melee',
      t: 20,
      player: 2,
      hit: true,
      target: '42',
      pos: [1, 2, 3],
      source: 'destruction',
    };
    const other: MeleeEvent = { ...swing, t: 30 };
    const kill = (t: number, killer: number): KillEvent => ({
      kind: 'kill',
      t,
      killer,
      victim: 7,
      headshot: false,
      teamkill: false,
      weaponHash: '3099101909',
    });
    const out = assembleDestruction([swing, other], [], [kill(20.2, 2), kill(30.1, 5)]);
    expect(out.filter((e) => e.kind === 'melee')).toEqual([
      { ...swing, victim: 7, source: 'kill' },
      other, // another player's kill at the same time stays separate
      { kind: 'melee', t: 30.1, player: 5, victim: 7, hit: true, source: 'kill' },
    ]);
  });
});

describe('meleeEvents', () => {
  const hole = (t: number, player: number, target = '9'): DestructionEvent => ({
    kind: 'destruction',
    t,
    action: 'hole',
    target,
    player,
    pos: [t, 0, 0],
    cause: 'melee',
    damageUid: MELEE.toString(),
  });

  it('merges the hits of one swing within MELEE_MERGE_S of its first hit', () => {
    // one swing replicating neighbouring cells 0.05 / 0.14 / 0.31 s apart, then the next swing 0.93 s later
    const hits = [hole(10, 1), hole(10.05, 1), hole(10.14, 1, '8'), hole(10.31, 1), hole(11.24, 1)];
    const m = meleeEvents(hits);
    expect(m.map((e) => e.t)).toEqual([10, 11.24]);
    expect(m[0]).toEqual({
      kind: 'melee',
      t: 10,
      player: 1,
      hit: true,
      source: 'destruction',
      target: '9',
      pos: [10, 0, 0],
    });
  });

  it('does not chain hits beyond the window and keeps players apart', () => {
    // hits 0.3 s apart: the third is 0.6 s after the swing's first hit → a new swing
    const m = meleeEvents([hole(5, 0), hole(5.3, 0), hole(5.6, 0), hole(5.1, 3)]);
    expect(m.map((e) => [e.t, e.player])).toEqual([
      [5, 0],
      [5.1, 3],
      [5.6, 0],
    ]);
    expect(MELEE_MERGE_S).toBeLessThan(0.66); // fastest consecutive swings in the corpus
  });

  it('ignores non-melee and unattributed hits', () => {
    const bullet = { ...hole(1, 0), damageUid: BULLET.toString(), cause: 'bullet' as const };
    const anon = { ...hole(2, 0), player: undefined };
    expect(meleeEvents([bullet, anon])).toEqual([]);
  });
});
