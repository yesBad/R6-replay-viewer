import { FX_MUZZLE_SLOTS } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { FxSubFile } from './effect';
import { CURVE_CLASSES, KIND_EFFECT_SET, KIND_ENTITY, KIND_MESH_BINDING } from './effectSet';
import { effectSetPayload, FixtureBytes, lightEntityPayload, recordSource, refsPayload } from './fixture';
import {
  BARREL_SLOT,
  barrelSlot,
  KIND_APPEARANCE,
  KIND_BARREL,
  KIND_FIRE_RECORD,
  KIND_MESH,
  KIND_MUZZLE_TABLE,
  KIND_NAME,
  KIND_VISUAL_SET,
  KIND_WEAPON_ITEM,
  KIND_WEAPON_PART,
  muzzleTableSets,
  resolveMuzzles,
  weaponFireRecord,
  weaponMuzzleTable,
} from './muzzle';

const ITEM = 0x1c_0000_0001n;
const PART = 0x7f_0000_0001n;
const APP = 0x7e_0000_0001n;
const VSET = 0xe2_0000_0001n;
const ENT = 0x3a_0000_0001n;
const FIRE = 0x4f_0000_0001n;
const TABLE = 0xa4_0000_0001n;
const LIGHT = 0x3a_0000_0099n;
const SETS = [0x59_0000_0010n, 0x59_0000_0011n, 0x59_0000_0012n];
const BINDING = 0x7d_0000_0001n;
const MESH = 0xab_0000_0001n;
const NAME_SUP = 0x5d_0000_0001n;
const NAME_FLASH = 0x5d_0000_0002n;
const BARREL_SUP = 0x8a_0000_0001n;
const BARREL_FLASH = 0x8a_0000_0002n;

/** A tagged string record (`u32 0x5FC9CE4D, u32 length, chars`). */
function namePayload(name: string): Uint8Array {
  const w = new FixtureBytes().u32(KIND_NAME).zeros(12).u32(0x5fc9ce4d).u32(name.length);
  for (const ch of name) w.u8(ch.charCodeAt(0));
  return w.zeros(4).done();
}

function tablePayload(sets: bigint[]): Uint8Array {
  const w = new FixtureBytes().u32(KIND_MUZZLE_TABLE);
  for (let i = 0; i < 12; i++) w.u64(sets[i] ?? 0n);
  return w.done();
}

function firePayload(table: bigint): Uint8Array {
  return new FixtureBytes().u32(KIND_FIRE_RECORD).u64(table).pad(128).done();
}

const records = () =>
  new Map<bigint, FxSubFile>([
    [PART, { kind: KIND_WEAPON_PART, payload: refsPayload(KIND_WEAPON_PART, [ITEM]) }],
    [ITEM, { kind: KIND_WEAPON_ITEM, payload: refsPayload(KIND_WEAPON_ITEM, [APP]) }],
    [APP, { kind: KIND_APPEARANCE, payload: refsPayload(KIND_APPEARANCE, [VSET]) }],
    [VSET, { kind: KIND_VISUAL_SET, payload: refsPayload(KIND_VISUAL_SET, [ENT]) }],
    [ENT, { kind: KIND_ENTITY, payload: refsPayload(KIND_ENTITY, [FIRE]) }],
    [FIRE, { kind: KIND_FIRE_RECORD, payload: firePayload(TABLE) }],
    [TABLE, { kind: KIND_MUZZLE_TABLE, payload: tablePayload(SETS) }],
    // slot 0: light + flash mesh; slot 1: puff only (no light, no mesh); slot 2: light only
    [
      SETS[0],
      {
        kind: KIND_EFFECT_SET,
        payload: effectSetPayload({
          refs: [LIGHT, BINDING],
          curves: [{ cls: CURVE_CLASSES.shaped, ticks: [0, 6, 7, 60], values: [0.1, 0.1, 0, 0] }],
        }),
      },
    ],
    [SETS[1], { kind: KIND_EFFECT_SET, payload: effectSetPayload({ refs: [] }) }],
    [SETS[2], { kind: KIND_EFFECT_SET, payload: effectSetPayload({ refs: [LIGHT] }) }],
    [
      LIGHT,
      {
        kind: KIND_ENTITY,
        payload: lightEntityPayload({ color: [0.029, 0.021, 0.0119], lumens: 50.27, range: 2.4 }),
      },
    ],
    [BINDING, { kind: KIND_MESH_BINDING, payload: refsPayload(KIND_MESH_BINDING, [MESH]) }],
    [MESH, { kind: KIND_MESH, payload: new Uint8Array(16) }],
    [NAME_SUP, { kind: KIND_NAME, payload: namePayload('Suppressor') }],
    [NAME_FLASH, { kind: KIND_NAME, payload: namePayload('Flash') }],
    [BARREL_SUP, { kind: KIND_BARREL, payload: refsPayload(KIND_BARREL, [NAME_SUP]) }],
    [BARREL_FLASH, { kind: KIND_BARREL, payload: refsPayload(KIND_BARREL, [NAME_FLASH]) }],
  ]);

const source = () => ({
  ...recordSource(records()),
  meshExtent: (uid: bigint) =>
    uid === MESH ? ([0.5923, 0.5923, 0.7845] as [number, number, number]) : undefined,
});

describe('muzzle tables (unit 59)', () => {
  it('follows weapon item → appearance → visual set → entity → fire record', () => {
    const src = source();
    expect(weaponFireRecord(src, ITEM)).toBe(FIRE);
    expect(weaponFireRecord(src, APP)).toBeUndefined(); // not an item
  });

  it('reads the 12 sets of a table and decodes slots 0–5', () => {
    expect(muzzleTableSets(tablePayload(SETS))).toHaveLength(12);
    const t = weaponMuzzleTable(source(), PART);
    expect(t?.uid).toBe(TABLE.toString());
    expect(t?.fire).toBe(FIRE.toString());
    expect(t?.slots).toHaveLength(FX_MUZZLE_SLOTS.length);
    const [s0, s1, s2, s3] = t?.slots ?? [];
    expect(s0?.mesh).toEqual({ uid: MESH.toString(), extent: [0.5923, 0.5923, 0.7845] });
    expect(s0?.light?.curve?.v).toEqual([0.1, 0.1, 0, 0]);
    // 4.0 cd (50.27 lm / 4π) × lum(0.029, 0.021, 0.0119) ≈ 0.0882 cd at a curve value of 1 (the game's T3)
    expect(s0?.light?.candela).toBeCloseTo(0.0882, 3);
    expect(s1?.light).toBeUndefined();
    expect(s1?.mesh).toBeUndefined();
    expect(s2?.light).toBeDefined();
    expect(s2?.mesh).toBeUndefined();
    expect(s3).toBeNull();
  });

  it('names barrels and maps them to slots', () => {
    const src = source();
    expect(barrelSlot(src, BARREL_SUP)).toEqual({ name: 'Suppressor', slot: 1 });
    expect(barrelSlot(src, BARREL_FLASH)).toEqual({ name: 'Flash', slot: 2 });
    expect(barrelSlot(src, ITEM)).toBeUndefined();
    expect(BARREL_SLOT).toMatchObject({ remove: 0, compensator: 3, 'muzzle brake': 4, heavy: 5 });
  });

  it('answers a request, null where a chain is missing', () => {
    const a = resolveMuzzles(source(), {
      weapons: [ITEM.toString(), '12345', 'x'],
      barrels: [BARREL_SUP.toString(), '777'],
    });
    expect(a.weapons[ITEM.toString()]?.uid).toBe(TABLE.toString());
    expect(a.weapons['12345']).toBeNull();
    expect('x' in a.weapons).toBe(false);
    expect(a.barrels[BARREL_SUP.toString()]).toEqual({ name: 'Suppressor', slot: 1 });
    expect(a.barrels['777']).toBeNull();
  });
});
