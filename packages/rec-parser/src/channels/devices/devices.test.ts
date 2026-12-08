import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, PacketStream } from '../../core/PacketStream';
import { headerFromKV } from '../../core/summary';
import { PT } from '../loadout/playerTree';
import { decodePossession } from '../possession';
import { classifySpawn, TAG } from './classify';
import { ENT_SPAWN_MAP, emptyScan, feedEntityRecord, parseSpawnPayload, positionAt } from './entityScan';
import { decodeDevices } from './index';
import {
  despawnPayload,
  entityRecord,
  fakeCtx,
  fakeStream,
  spawnPayload,
  Tokens,
  updatePayload,
  v64,
} from './testkit';

const DRONE_TAGS = [TAG.viewable, TAG.drone, 0x8fc28a7a, TAG.thrown];

describe('entity scan', () => {
  it('parses spawn payloads', () => {
    const p = spawnPayload({
      entity: 0x1234,
      pos: [1, 2, 3],
      tags: [TAG.deployable],
      uid: 0x55,
      comps: [{ uid: 9, slot: 0x2f4a3e60 }],
    });
    const s = parseSpawnPayload(p, 7);
    expect(s).toMatchObject({ entityId: String(0x1234), uid: '85', t: 7, tags: [TAG.deployable] });
    expect(s?.pos).toEqual([1, 2, 3]);
    expect(s?.comps).toEqual([{ uid: '9', slot: 0x2f4a3e60 }]);
    expect(parseSpawnPayload(p.subarray(0, 40))).toBeUndefined();
  });

  it('tracks placements, pooling and despawns', () => {
    const scan = emptyScan();
    const id = 0x100;
    feedEntityRecord(
      scan,
      entityRecord([{ id, payload: spawnPayload({ entity: id, tags: DRONE_TAGS }) }]),
      1,
    );
    feedEntityRecord(scan, entityRecord([{ id, payload: updatePayload([0, 0, 0]) }]), 2); // placeholder
    feedEntityRecord(scan, entityRecord([{ id, payload: updatePayload([5, 5, 1], [0, 0, 0, 1]) }]), 3);
    feedEntityRecord(scan, entityRecord([{ id, payload: updatePayload([5, 5, 1]) }]), 3.5); // duplicate
    feedEntityRecord(scan, entityRecord([{ id, payload: updatePayload([0, 0, -100]) }]), 4);
    let life = scan.lives.get(String(id));
    expect(life?.t).toEqual([3]);
    expect(life?.placements).toEqual([{ first: 0, last: 0, parked: 4 }]);
    feedEntityRecord(scan, entityRecord([{ id, payload: updatePayload([6, 5, 1]) }]), 5);
    feedEntityRecord(scan, entityRecord([{ id, payload: despawnPayload() }]), 6);
    life = scan.lives.get(String(id));
    expect(life?.t).toEqual([3, 5]);
    expect(life?.placements).toEqual([
      { first: 0, last: 0, parked: 4 },
      { first: 1, last: 1 },
    ]);
    expect(life?.despawn).toBe(6);
    expect(life && positionAt(life, 4.2)).toEqual([5, 5, 1]);
    expect(life && positionAt(life, 2)).toBeUndefined();
  });

  it('starts a new life when an id spawns again after a despawn', () => {
    const scan = emptyScan();
    const spawn = (t: number, pos: [number, number, number]) =>
      feedEntityRecord(
        scan,
        entityRecord([{ id: 7, payload: spawnPayload({ entity: 7, pos, tags: [TAG.thrown] }) }]),
        t,
      );
    spawn(1, [1, 1, 1]);
    feedEntityRecord(scan, entityRecord([{ id: 7, payload: despawnPayload() }]), 2);
    spawn(5, [2, 2, 2]);
    expect(scan.retired.map((l) => [l.t, l.despawn])).toEqual([[[1], 2]]);
    expect(scan.lives.get('7')?.t).toEqual([5]);
    expect(scan.lives.get('7')?.despawn).toBeUndefined();
  });
});

describe('classifySpawn', () => {
  const s = (tags: number[], cls?: number, t = 10) =>
    parseSpawnPayload(spawnPayload({ entity: 1, tags, cls }), t) ?? expect.unreachable();
  it('maps archetype tags to device kinds', () => {
    expect(classifySpawn(s(DRONE_TAGS))?.kind).toBe('drone');
    expect(classifySpawn(s([TAG.viewable, TAG.physics, TAG.thrown]))?.kind).toBe('blackEye');
    expect(classifySpawn(s([TAG.viewable], ENT_SPAWN_MAP))).toMatchObject({ kind: 'camera', map: true });
    expect(classifySpawn(s([TAG.thrown]))?.kind).toBe('projectile');
    expect(classifySpawn(s([TAG.deployable, TAG.defuser]))?.gadget).toBe('defuser');
    expect(classifySpawn(s([TAG.deployable]))?.kind).toBe('gadget');
    expect(classifySpawn(s([TAG.deployable, TAG.barricade], undefined, 0))).toBeUndefined();
    expect(classifySpawn(s([TAG.pawn, TAG.physics]))).toBeUndefined();
    expect(classifySpawn(s([TAG.item, 0x24a9ce56]))).toBeUndefined();
    expect(classifySpawn(s([TAG.physics]))).toBeUndefined();
  });
});

describe('decodeDevices (synthetic)', () => {
  // P0 defender, P1 attacker. P1's inventory → drone item → node → controller with 0AD3AA3E = drone.
  const ctx = (): DecodeContext =>
    fakeCtx(
      [
        { id: '1001', team: 0 },
        { id: '1002', team: 1 },
      ],
      { [String(0x300)]: 0 },
    );
  const props = new Tokens()
    .block(0xf010)
    .entProp(0xf010, PT.playerId, v64(1002))
    .link(0xf010, PT.inventoryLink, 0xf020)
    .link(0xf020, 0xbcace5ed, 0xf030)
    .link(0xf030, PT.itemNode, 0xf040)
    .block(0xf040)
    .arrRef(0xd261b018, 0, 0xf050)
    .entProp(0xf050, PT.owner, v64(0x100))
    .record();
  const ent = (t: number, items: { id: number; payload: Uint8Array }[]) => ({ t, data: entityRecord(items) });
  const stream = () =>
    fakeStream({
      duration: 200,
      statics: {
        [CHANNEL.properties]: props,
        [CHANNEL.entities]: entityRecord([
          {
            id: 0x300,
            payload: spawnPayload({
              entity: 0x300,
              pos: [10.5, 10, 1],
              tags: [TAG.pawn],
              comps: [{ uid: 0x777, slot: 0x1da32c08 }],
            }),
          },
          {
            id: 0x400,
            payload: spawnPayload({
              entity: 0x400,
              cls: ENT_SPAWN_MAP,
              pos: [5, 5, 3],
              tags: [TAG.viewable],
            }),
          },
          {
            id: 0x500,
            payload: spawnPayload({ entity: 0x500, pos: [7, 7, 0], tags: [TAG.deployable, TAG.barricade] }),
          },
        ]),
      },
      packets: {
        [CHANNEL.entities]: [
          ent(10, [
            {
              id: 0x100,
              payload: spawnPayload({ entity: 0x100, pos: [1, 2, 3], tags: DRONE_TAGS, uid: 0xabc }),
            },
          ]),
          ent(11, [{ id: 0x100, payload: updatePayload([2, 2, 3], [0, 0, Math.SQRT1_2, Math.SQRT1_2]) }]),
          ent(12, [{ id: 0x100, payload: updatePayload([3, 2, 3]) }]),
          // destroyed drones park at the pool spot; the despawn only comes at round end
          ent(20, [{ id: 0x100, payload: updatePayload([0, 0, -100]) }]),
          ent(199.8, [{ id: 0x100, payload: despawnPayload() }]),
          ent(30, [
            {
              id: 0x600,
              payload: spawnPayload({ entity: 0x600, pos: [4, 4, 0.5], tags: [TAG.deployable], uid: 0x777 }),
            },
          ]),
          ent(40, [{ id: 0x600, payload: despawnPayload() }]),
          ent(50, [{ id: 0x200, payload: spawnPayload({ entity: 0x200, tags: [TAG.thrown], uid: 0x999 }) }]),
          ent(60, [{ id: 0x200, payload: updatePayload([10, 10, 1]) }]),
          ent(61, [{ id: 0x200, payload: updatePayload([12, 10, 1]) }]),
          ent(62, [{ id: 0x200, payload: despawnPayload() }]),
          // a gadget picked up and redeployed: two placements of one entity
          ent(100, [
            { id: 0x700, payload: spawnPayload({ entity: 0x700, pos: [8, 8, 0], tags: [TAG.deployable] }) },
          ]),
          ent(110, [{ id: 0x700, payload: updatePayload([0, 0, -100]) }]),
          ent(120, [{ id: 0x700, payload: updatePayload([9, 8, 0]) }]),
          ent(130, [{ id: 0x700, payload: despawnPayload() }]),
        ],
      },
    });

  it('emits device tracks with owners', () => {
    const c = ctx();
    const { devices } = decodeDevices(stream(), c);
    expect(c.warnings).toEqual([]);
    expect(devices.map((d) => [d.kind, d.spawn, d.ownerPlayerIndex, d.ownerSource])).toEqual([
      ['camera', 0, undefined, undefined],
      ['drone', 10, 1, 'tree'],
      ['gadget', 30, 0, 'uid'],
      ['projectile', 60, 0, 'near'],
      ['gadget', 100, undefined, undefined],
      ['gadget', 120, undefined, undefined],
    ]);
    expect(devices.slice(4).map((d) => [d.entityId, d.despawn, Array.from(d.t)])).toEqual([
      [String(0x700), 110, [100]],
      [String(0x700), 130, [120]],
    ]);
    const drone = devices[1];
    expect(Array.from(drone.t)).toEqual([10, 11, 12]);
    expect(drone.q?.length).toBe(12);
    expect(drone.despawn).toBe(20);
    expect(drone.assetUid).toBe(String(0xabc));
    expect(devices[0].gadget).toBe('security_camera');
  });

  it('emits gadget and explosion events', () => {
    const { events } = decodeDevices(stream(), ctx());
    expect(events.map((e) => [e.kind, e.kind === 'gadget' ? e.action : '', e.t])).toEqual([
      ['gadget', 'deploy', 10],
      ['gadget', 'destroy', 20],
      ['gadget', 'deploy', 30],
      ['gadget', 'destroy', 40],
      ['gadget', 'throw', 60],
      ['explosion', '', 62],
      ['gadget', 'deploy', 100],
      ['gadget', 'pickup', 110],
      ['gadget', 'deploy', 120],
      ['gadget', 'destroy', 130],
    ]);
    const boom = events[5];
    expect(boom.kind === 'explosion' && boom.pos).toEqual([12, 10, 1]);
    expect(boom.kind === 'explosion' && boom.player).toBe(0);
  });

  it('never throws on garbage', () => {
    const c = ctx();
    const ps = fakeStream({ statics: { [CHANNEL.entities]: Uint8Array.of(5, 0, 1, 2, 3) } });
    expect(decodeDevices(ps, c).devices).toEqual([]);
  });
});

const env = testEnv();
describe.skipIf(!env.realReplays)('decodeDevices (real corpus)', () => {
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
  it('finds plausible prep drones owned by attackers on every corpus match', async () => {
    for (const m of corpus()) {
      const files = corpusRounds(m).slice(0, 2);
      for (const f of files) {
        const ps = await PacketStream.open(f);
        const ctx = makeCtx(ps);
        const { devices, events } = decodeDevices(ps, ctx);
        const prep = devices.filter((d) => d.kind === 'drone' && d.spawn < 45);
        // attackers throw one drone each in prep (one may be skipped / a Twitch drone added)
        expect(prep.length, f).toBeGreaterThanOrEqual(3);
        expect(prep.length, f).toBeLessThanOrEqual(10);
        const owners = prep.map((d) => d.ownerPlayerIndex).filter((o) => o !== undefined);
        expect(owners.length, f).toBeGreaterThanOrEqual(3);
        const teams = new Set(owners.map((o) => ctx.players[o as number].teamIndex));
        expect(teams.size, f).toBe(1);
        expect(devices.filter((d) => d.kind === 'camera').length, f).toBeGreaterThan(3);
        for (const d of devices) {
          expect(d.t.length).toBe(d.pos.length / 3);
          if (d.q) expect(d.q.length).toBe(d.t.length * 4);
          expect(Number.isFinite(d.pos[0])).toBe(true);
        }
        for (const e of events) expect(e.t).toBeLessThanOrEqual(ps.duration + 1);
      }
    }
  }, 120_000);
});
