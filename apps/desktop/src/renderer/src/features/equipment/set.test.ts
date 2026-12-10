import { createMockRound, type FpItemAnims, type RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { heldItemUids, isModelUid, type PlayerEquipment, roundEquipment } from './set';

function round(over: Partial<RoundData> = {}): RoundData {
  const r = createMockRound(1);
  return { ...r, devices: [], misc: [], loadouts: [], events: [], ...over };
}

const device = (entityId: string, assetUid?: string) =>
  ({
    entityId,
    kind: 'gadget' as const,
    t: new Float32Array(1),
    pos: new Float32Array(3),
    spawn: 0,
    ...(assetUid !== undefined ? { assetUid } : {}),
  }) as RoundData['devices'][number];

const item = (p: Partial<FpItemAnims> & Pick<FpItemAnims, 'kind'>): FpItemAnims => ({
  itemUid: `item-${p.kind}`,
  ui: [],
  clips: {},
  ...p,
});

describe('roundEquipment', () => {
  it('collects the devices’ spawn resources, without map objects (uid 0) or repeats', () => {
    const r = round({
      devices: [device('1', '700'), device('2', '700'), device('3', '0'), device('4'), device('5', '00012')],
    });
    const eq = roundEquipment(r);
    expect(eq.devices).toEqual(['00012', '700']);
    expect(eq.gadgets).toEqual(['00012', '700']);
  });

  it('keeps only the barricades that are drawn (oriented, not parked below the map)', () => {
    const q = { qx: 0, qy: 0, qz: 0, qw: 1 };
    const r = round({
      misc: [
        { kind: 'barricade', t: 0, pos: [1, 2, 3], entityId: 'b1', assetUid: '801', data: q },
        { kind: 'barricade', t: 0, pos: [1, 2, 3], entityId: 'b2', assetUid: '802', data: { despawn: 4 } },
        { kind: 'barricade', t: 0, pos: [1, 2, -80], entityId: 'b3', assetUid: '803', data: q },
        { kind: 'barricade', t: 0, pos: [1, 2, 3], entityId: 'b4', assetUid: '804', data: { ...q, qw: '1' } },
        { kind: 'reinforcement', t: 0, pos: [1, 2, 3], entityId: 'r1', assetUid: '805', data: q },
      ],
      devices: [device('9', '900')],
    });
    const eq = roundEquipment(r);
    expect(eq.barricades).toEqual(['801', '804']);
    expect(eq.gadgets).toEqual(['801', '804', '900']);
  });

  it('lists the weapon parts with the equipped skin and the muzzle lookup', () => {
    const lo = {
      playerIndex: 0,
      items: [],
      attachments: [
        { slot: 2, part: '02302D3D', uid: '111' },
        { slot: 2, part: '486B73A0', uid: '222' },
        { slot: 2, part: '9DCD3281', uid: '333' },
        { slot: 2, part: '33E7DDEF', uid: '999' },
        { slot: 2, part: '40FCADEE', uid: '444' }, // charm: not drawn
        { slot: 3, part: '486B73A0', uid: '555' }, // no weapon model: nothing to mount on
      ],
    };
    const r = round({ loadouts: [lo] as RoundData['loadouts'] });
    const eq = roundEquipment(r);
    expect(eq.attachments).toEqual(['111-999', '222-999', '333-999']);
    expect(roundEquipment(r, false).attachments).toEqual(['111', '222', '333']);
    expect(eq.muzzles).toEqual({ weapons: ['111'], barrels: ['333'] });
  });

  it('records each player’s gadget slots, drone and melee', () => {
    const base = createMockRound(1);
    const r = round({
      loadouts: [
        {
          playerIndex: 0,
          items: [
            { slot: 1, itemUid: '10' },
            { slot: 2, itemUid: '20' },
            { slot: 4, itemUid: '40', weaponHash: '41' },
            { slot: 5, itemUid: '0', weaponHash: '50' },
          ],
        },
        { playerIndex: 99, items: [{ slot: 4, itemUid: '77' }] },
      ],
      events: [{ kind: 'melee', t: 3, player: 1 } as RoundData['events'][number]],
    });
    const eq = roundEquipment(r);
    expect(eq.players).toHaveLength(base.players.length);
    expect(eq.players[0]).toMatchObject({
      player: 0,
      gadgetIds: ['40', '41', '50'],
      drone: true,
      melee: false,
    });
    expect(eq.players[1]).toMatchObject({ gadgetIds: [], drone: false, melee: true });
    expect(eq.heroes.length).toBeGreaterThan(0);
    expect(eq.heroes).toEqual([...new Set(eq.heroes)].sort());
  });

  it('is empty for no round', () => {
    expect(roundEquipment(null)).toEqual({
      devices: [],
      barricades: [],
      gadgets: [],
      attachments: [],
      muzzles: { weapons: [], barrels: [] },
      players: [],
      heroes: [],
    });
  });
});

describe('heldItemUids', () => {
  const p = (o: Partial<PlayerEquipment> = {}): PlayerEquipment => ({
    player: 0,
    gadgetIds: [],
    drone: false,
    melee: false,
    ...o,
  });
  const items: FpItemAnims[] = [
    item({ kind: 'throwable', ui: ['40'], model: '1001' }),
    item({ kind: 'deployable', ui: ['60'], model: '1002' }),
    item({ kind: 'gadget', ui: ['41'] }), // no model
    item({ kind: 'drone', model: '1003', clips: { throw: 4 } }),
    item({ kind: 'phone', model: '1004', clips: { hold: 2 } }),
    item({ kind: 'knife', model: '1005' }),
    item({ kind: 'shield', model: '1006', shield: { held: '1007' } }),
  ];

  it('picks the gadget slots’ items by loadout id, the drone kit of a drone owner, the knife of a swinger', () => {
    expect(heldItemUids(items, [p({ gadgetIds: ['40', '41'] })]).map((x) => x.uid)).toEqual(['1001', '1007']);
    expect(heldItemUids(items, [p({ drone: true })]).map((x) => x.uid)).toEqual(['1003', '1004', '1007']);
    expect(heldItemUids(items, [p({ melee: true })]).map((x) => x.uid)).toEqual(['1005', '1007']);
    // several players of the hero (both teams can pick it in some modes): the union
    expect(
      heldItemUids(items, [p({ gadgetIds: ['60'] }), p({ player: 5, melee: true })]).map((x) => x.uid),
    ).toEqual(['1002', '1005', '1007']);
  });

  it('honours the phone, knife and shield switches and drops a drone without a throw clip', () => {
    const owner = [p({ drone: true, melee: true })];
    expect(
      heldItemUids(items, owner, { phone: false, knife: false, shields: false }).map((x) => x.uid),
    ).toEqual(['1003']);
    const noThrow = items.map((x) => (x.kind === 'drone' ? { ...x, clips: {} } : x));
    expect(heldItemUids(noThrow, owner, { shields: false }).map((x) => x.uid)).toEqual(['1004', '1005']);
  });

  it('falls back to the shield item’s own model and reports the kind', () => {
    const own = [item({ kind: 'shield', itemUid: 's', model: '2001' })];
    expect(heldItemUids(own, [p()])).toEqual([{ uid: '2001', kind: 'shield', itemUid: 's' }]);
  });

  it('accepts only real model uids', () => {
    expect(isModelUid('0')).toBe(false);
    expect(isModelUid('000')).toBe(false);
    expect(isModelUid('12a')).toBe(false);
    expect(isModelUid('123456789012345678901')).toBe(false);
    expect(isModelUid('382651791603')).toBe(true);
  });
});
