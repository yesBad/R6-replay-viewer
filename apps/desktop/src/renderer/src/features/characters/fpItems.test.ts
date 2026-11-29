/**
 * Unit 58: the held item from the replay's switches, throws and deploys (`heldItemAt`), and the
 * viewmodel's own projection (`viewmodelProjection`).
 */
import { createMockRound, type GameEvent, type RoundData } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { THROW_LEAD } from './fpanim';
import { heldItemAt } from './fpItems';
import { VM_FAR, VM_NEAR, viewmodelProjection } from './viewmodel';

const sw = (t: number, player: number, slot: number) =>
  ({ kind: 'weaponSwitch', t, player, to: `${100 + slot}`, slot }) as unknown as GameEvent;
const deploy = (t: number, player: number, gadget?: string) =>
  ({ kind: 'gadget', t, action: 'deploy', player, gadget }) as GameEvent;

/** Player 0 with a drone (slot 1) and two gadgets (slots 4, 5). */
function roundWith(events: GameEvent[]): RoundData {
  const base = createMockRound(1);
  return {
    ...base,
    events,
    loadouts: [
      {
        playerIndex: 0,
        items: [
          { slot: 1, itemUid: '32318603368', weaponHash: '249219679725' },
          { slot: 2, weaponHash: '1366019316', name: 'R4-C' },
          { slot: 4, itemUid: '646423263', weaponHash: '133651069180' },
          { slot: 5, itemUid: '23802608697', weaponHash: '133651070240' },
        ],
      },
    ],
  };
}

describe('held items (unit 58)', () => {
  it('holds the drone phone before the first switch, unequipping into it', () => {
    const r = roundWith([sw(46.02, 0, 2)]);
    expect(heldItemAt(r, 0, 45.5, undefined)).toEqual({
      kind: 'phone',
      unequipFor: 45.5 - 46.02,
      model: true,
    });
    // a weapon afterwards: no item
    expect(heldItemAt(r, 0, 47, undefined)).toBeUndefined();
    // no drone in the loadout: no phone
    const d = roundWith([sw(46.02, 0, 2)]);
    d.loadouts[0].items.shift();
    expect(heldItemAt(d, 0, 45.5, undefined)).toBeUndefined();
  });

  it('equips a gadget slot, deploys it at the event, then holds no model', () => {
    const r = roundWith([sw(46, 0, 2), sw(71.6, 0, 5), deploy(73.89, 0), sw(75.33, 0, 2)]);
    const a = heldItemAt(r, 0, 72, undefined);
    expect(a).toMatchObject({ kind: 'slot', ids: ['23802608697', '133651070240'], model: true });
    expect(a?.since).toBeCloseTo(0.4, 6);
    expect(a?.deployFor).toBeCloseTo(72 - 73.89, 6);
    const b = heldItemAt(r, 0, 74.5, undefined);
    expect(b?.model).toBe(false);
    expect(b?.deployFor).toBeUndefined();
    expect(heldItemAt(r, 0, 76, undefined)).toBeUndefined();
  });

  it('starts a hand throw before the switch the replay logs at the release', () => {
    const r = roundWith([sw(46, 0, 2), sw(88.95, 0, 4), sw(90.05, 0, 2)]);
    const throws = [88.955];
    const wind = heldItemAt(r, 0, 88.955 - THROW_LEAD + 0.05, throws);
    expect(wind).toMatchObject({ kind: 'slot', ids: ['646423263', '133651069180'], model: true });
    expect(wind?.throwFor).toBeCloseTo(-THROW_LEAD + 0.05, 6);
    expect(heldItemAt(r, 0, 89.1, throws)?.model).toBe(false);
    // before the wind-up the weapon is held
    expect(heldItemAt(r, 0, 88.5, throws)).toBeUndefined();
  });

  it('throws the drone at its deploy, then holds the phone until the next switch', () => {
    const r = roundWith([sw(46, 0, 3), sw(86.39, 0, 1), deploy(86.4, 0, 'drone'), sw(87.77, 0, 3)]);
    const th = heldItemAt(r, 0, 86.2, undefined);
    expect(th).toMatchObject({ kind: 'drone', model: true });
    expect(th?.throwFor).toBeCloseTo(-0.2, 6);
    expect(heldItemAt(r, 0, 86.5, undefined)).toMatchObject({ kind: 'drone', model: false });
    const ph = heldItemAt(r, 0, 87.5, undefined);
    expect(ph).toMatchObject({ kind: 'phone', model: true });
    expect(ph?.unequipFor).toBeCloseTo(87.5 - 87.77, 6);
    expect(heldItemAt(r, 0, 88, undefined)).toBeUndefined();
  });
});

describe('viewmodel projection (unit 58)', () => {
  it('keeps the FOV terms and maps its own near / far to the depth range', () => {
    const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 2500);
    cam.updateProjectionMatrix();
    const P = viewmodelProjection(new THREE.Matrix4(), cam.projectionMatrix);
    for (const i of [0, 5, 8, 9, 11, 15]) expect(P.elements[i]).toBe(cam.projectionMatrix.elements[i]);
    const ndcZ = (z: number) => new THREE.Vector3(0, 0, -z).applyMatrix4(P).z;
    expect(ndcZ(VM_NEAR)).toBeCloseTo(-1, 6);
    expect(ndcZ(VM_FAR)).toBeCloseTo(1, 6);
    // the camera's near plane would clip 0.01 m; the viewmodel's draws it
    expect(ndcZ(0.01)).toBeGreaterThan(-1);
    expect(new THREE.Vector3(0, 0, -0.01).applyMatrix4(cam.projectionMatrix).z).toBeLessThan(-1);
    // an orthographic projection is left as it is
    const o = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    expect(viewmodelProjection(new THREE.Matrix4(), o.projectionMatrix).elements).toEqual(
      o.projectionMatrix.elements,
    );
  });
});
