import type { RoundData, U64 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  CHARGE_PIECES,
  ChargeDebris,
  chargeDetonations,
  chargeKindOfName,
  DEBRIS_LINGER_S,
  debrisPieces,
} from './chargeDebris';
import { pieceOffset } from './debris';

const kinds: Record<string, 'breach' | 'hard'> = { '238373642425': 'hard', '248730238851': 'breach' };
const kindOf = (uid: U64 | undefined) => (uid ? kinds[uid] : undefined);

function track(entityId: string, assetUid: string, t: number[], pos: number[], despawn?: number) {
  return {
    entityId,
    kind: 'gadget',
    assetUid,
    t: Float32Array.from(t),
    pos: Float32Array.from(pos),
    spawn: t[0],
    despawn,
  };
}

describe('breach-charge debris', () => {
  it('names the charges with debris meshes', () => {
    expect(chargeKindOfName('Exothermic Charge')).toBe('hard');
    expect(chargeKindOfName('Hard Breach Charge')).toBe('hard');
    expect(chargeKindOfName('Breach Charge')).toBe('breach');
    expect(chargeKindOfName('Nitro Cell')).toBeUndefined();
    expect(CHARGE_PIECES.hard).toHaveLength(4);
    expect(CHARGE_PIECES.breach).toHaveLength(7);
    for (const s of CHARGE_PIECES.breach) {
      expect(Math.max(s[0], s[1])).toBeGreaterThanOrEqual(0.11);
      expect(Math.max(s[0], s[1])).toBeLessThanOrEqual(0.27);
      expect(s[2]).toBeGreaterThanOrEqual(0.03);
      expect(s[2]).toBeLessThanOrEqual(0.04);
    }
  });

  it('detonates at the first hit the charge instigated, from its own position, out along the normal', () => {
    const round = {
      devices: [
        track('C1', '238373642425', [84.6, 90], [1, 2, 1.4, 1, 2, 1.4], 90.9),
        track('C2', '248730238851', [10, 12], [5, 5, 1, 5, 5, 1], 12.5), // picked up: no hit
        track('C3', '999', [10], [0, 0, 0]), // not a charge
      ],
      events: [
        {
          kind: 'destruction',
          t: 90.95,
          action: 'hole',
          instigator: 'C1',
          pos: [1.3, 2, 1.4],
          normal: [1, 0, 0],
        },
        { kind: 'destruction', t: 91.2, action: 'hole', instigator: 'C1', pos: [1.3, 2, 1.4] },
        { kind: 'destruction', t: 11, action: 'hole', instigator: 'C3', pos: [0, 0, 0] },
      ],
    } as unknown as RoundData;
    const d = chargeDetonations(round, kindOf);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ entityId: 'C1', kind: 'hard', t: 90.95, normal: [1, 0, 0] });
    expect(d[0].pos[0]).toBeCloseTo(1);
  });

  it('flies the pieces out of the wall onto the floor, then fades them; seek-exact', () => {
    const det = {
      entityId: 'C1',
      kind: 'hard' as const,
      t: 10,
      pos: [0, 0, 1.4] as [number, number, number],
      normal: [1, 0, 0] as [number, number, number],
    };
    const pieces = debrisPieces([det], () => 0);
    expect(pieces).toHaveLength(4);
    for (const p of pieces) {
      expect(p.motion.v0[0]).toBeGreaterThan(0); // away from the wall, on the charge's side
      const landed = pieceOffset(p.motion, p.motion.tLand + 0.5);
      expect(p.pivot[2] + landed.offset[2]).toBeLessThan(0.4);
      expect(pieceOffset(p.motion, p.motion.tLand + DEBRIS_LINGER_S + 5).scale).toBe(0);
    }
    const layer = new ChargeDebris();
    layer.bind([det], () => 0);
    expect(layer.summary(9)).toMatchObject({ pieces: 4, flying: 0, landed: 0 });
    expect(layer.summary(10.05).flying).toBe(4);
    layer.update(10.3);
    const a = layer.group.children.map((m) => m.position.toArray());
    layer.update(40);
    layer.update(10.3);
    expect(layer.group.children.map((m) => m.position.toArray())).toEqual(a);
    expect(layer.group.children.every((m) => m.visible)).toBe(true);
    layer.update(5);
    expect(layer.group.children.some((m) => m.visible)).toBe(false);
    layer.dispose();
  });
});
