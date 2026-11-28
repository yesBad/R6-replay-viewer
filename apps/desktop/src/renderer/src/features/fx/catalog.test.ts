import { describe, expect, it } from 'vitest';
import { DURATION, type FxKind, fxForDevice, fxForName, PRIORITY, surfaceOf, TRIGGER } from './catalog';
import { KNOWN_GADGET_ASSETS } from './knownAssets';
import { recipeOf } from './recipes';

const KINDS = Object.keys(DURATION) as FxKind[];

describe('fxForName', () => {
  it('maps replay keys and display names to effect families', () => {
    const cases: [string, FxKind][] = [
      ['frag_grenade', 'frag'],
      ['FRAG GRENADE', 'frag'],
      ['smoke_grenade', 'smoke'],
      ['Smoke Grenade', 'smoke'],
      ['stun_grenade', 'stun'],
      ['flashbang', 'stun'],
      ['impact_grenade', 'impact'],
      ['IMPACT EMP GRENADE', 'emp'],
      ['nitro_cell', 'nitro'],
      ['C4', 'nitro'],
      ['claymore', 'claymore'],
      ['breach_charge', 'breach'],
      ['HARD BREACH CHARGE', 'hardBreach'],
      ['breaching_round', 'breachRound'],
      ['EXOTHERMIC CHARGE', 'thermite'],
      ['Volcán Shield', 'volcan'],
      ['remote_gas_grenade', 'gas'],
      ['MICRO SMOKE', 'microSmoke'],
      ['CLUSTER CHARGE', 'cluster'],
      ['candela', 'flashPop'],
      ['GRZMOT MINE', 'concussion'],
      ['X-KAIROS', 'pellet'],
      ['drone', 'none'],
      ['security_camera', 'none'],
      ['black_eye', 'none'],
    ];
    for (const [name, kind] of cases) expect(fxForName(name), name).toBe(kind);
  });

  it('returns undefined for unknown or empty names', () => {
    expect(fxForName(undefined)).toBeUndefined();
    expect(fxForName('')).toBeUndefined();
    expect(fxForName('0x1234abcd')).toBeUndefined();
  });
});

describe('fxForDevice', () => {
  it('prefers the forge asset table, then the gadget names, then the device kind', () => {
    // Ying's Candela launcher: the forge table says none (its bomblets flash), the name alone would flash
    expect(fxForDevice({ kind: 'projectile', assetUid: '370092345902', gadget: 'candela' })).toBe('none');
    expect(fxForDevice({ kind: 'projectile', assetUid: '378015312553' })).toBe('flashPop');
    expect(fxForDevice({ kind: 'projectile', gadget: 'frag_grenade' })).toBe('frag');
    expect(fxForDevice({ kind: 'projectile', gadgetName: 'SMOKE GRENADE', gadget: '0xdead' })).toBe('smoke');
    expect(fxForDevice({ kind: 'drone' })).toBe('none');
    expect(fxForDevice({ kind: 'camera' })).toBe('none');
    expect(fxForDevice({ kind: 'projectile', assetUid: '1' })).toBeUndefined();
    expect(fxForDevice({ kind: 'projectile' })).toBeUndefined();
  });

  it('suppresses non-explosive projectiles the replay reports as explosions (trax pads)', () => {
    expect(fxForDevice({ kind: 'projectile', assetUid: '396495645780' })).toBe('none');
  });
});

describe('effect tables', () => {
  it('every generated asset entry is a known effect kind', () => {
    const entries = Object.entries(KNOWN_GADGET_ASSETS);
    expect(entries.length).toBeGreaterThan(100);
    for (const [uid, kind] of entries) {
      expect(uid).toMatch(/^\d+$/);
      expect(KINDS).toContain(kind);
    }
  });

  it('every kind has a duration, a priority, a trigger and (except none) a recipe', () => {
    for (const k of KINDS) {
      expect(DURATION[k], k).toBeGreaterThanOrEqual(0);
      expect(PRIORITY[k], k).toBeTypeOf('number');
      expect(TRIGGER[k], k).toBeTypeOf('string');
      const r = recipeOf(k);
      if (k === 'none') expect(r.layers.length).toBe(0);
      else expect(r.layers.length + (r.cloud ? 1 : 0), k).toBeGreaterThan(0);
    }
  });

  it('smoke clouds outrank explosions which outrank impact puffs under the cap', () => {
    expect(PRIORITY.smoke).toBeLessThan(PRIORITY.frag);
    expect(PRIORITY.frag).toBeLessThan(PRIORITY.impactPuff);
    expect(PRIORITY.blood).toBeLessThan(PRIORITY.impactPuff);
  });

  it('unknown impact types are dust', () => {
    expect(surfaceOf(undefined)).toBe('dust');
    expect(surfaceOf('4D7F5F12')).toBe('dust');
  });
});
