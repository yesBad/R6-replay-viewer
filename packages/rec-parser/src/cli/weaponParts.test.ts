import type { Loadout } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { collectWeaponParts } from './weaponParts';

type WithParts = Loadout & { attachments: { slot: number; part: string; uid: string }[] };

const loadout = (playerIndex: number, weaponUid: string, sight: string, skin?: string): WithParts => ({
  playerIndex,
  items: [{ slot: 2, name: 'R4-C' }, { slot: 3 }],
  attachments: [
    { slot: 2, part: '02302D3D', uid: weaponUid },
    { slot: 2, part: '486b73a0', uid: sight },
    { slot: 2, part: '40FCADEE', uid: '77' }, // charm: not drawn, not listed
    { slot: 2, part: '9DCD3281', uid: '0' }, // no part
    ...(skin ? [{ slot: 2, part: '33E7DDEF', uid: skin }] : []),
    { slot: 3, part: '486B73A0', uid: '50' }, // a sight without a weapon part: dropped
  ],
});

describe('collectWeaponParts', () => {
  it('lists each distinct weapon once per build, with the rounds that used it', () => {
    const ops = new Map([
      [0, 'ASH'],
      [1, 'THERMITE'],
    ]);
    const r1 = { code: 10030685, loadouts: [loadout(0, '10', '20'), loadout(1, '10', '20')], operators: ops };
    const r2 = {
      code: 10030685,
      loadouts: [loadout(0, '10', '20'), loadout(1, '11', '20', '9')],
      operators: ops,
    };
    const r3 = { code: 10050079, loadouts: [loadout(0, '10', '20')] };
    const out = collectWeaponParts([r1, r2, r3]);
    expect(out).toEqual([
      {
        code: 10030685,
        slot: 2,
        weapon: 'R4-C',
        operator: 'ASH',
        parts: { weapon: '10', sight: '20' },
        rounds: 2,
      },
      {
        code: 10030685,
        slot: 2,
        weapon: 'R4-C',
        operator: 'THERMITE',
        parts: { weapon: '11', sight: '20' },
        skin: '9',
        rounds: 1,
      },
      { code: 10050079, slot: 2, weapon: 'R4-C', parts: { weapon: '10', sight: '20' }, rounds: 1 },
    ]);
  });
});
