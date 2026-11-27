import { describe, expect, it } from 'vitest';
import { fnv1Lower, parseNameList } from './fnv';
import {
  classifyBankNames,
  lookupWeaponKey,
  parseWeaponBankName,
  WEAPON_TABLE,
  weaponEntries,
  weaponNameIndex,
} from './weapons';
import { WEAPON_UID_HINTS } from './weaponUids';

describe('fnv1Lower', () => {
  it('matches the Wwise ids from sound.md', () => {
    expect(fnv1Lower('BNK_S_W_Assault_AK12')).toBe(0x2a74eeda);
    expect(fnv1Lower('bnk_s_w_assault_ak12')).toBe(0x2a74eeda);
    expect(fnv1Lower('BNK_F_G_Jordan_Melee')).toBe(0xd540cbd7);
  });

  it('parses wwnames-style lists', () => {
    const m = parseNameList('### BANK NAMES\nBNK_S_W_Assault_AK12\n# 12345\n\nPlay_X  # note\n');
    expect(m.get(0x2a74eeda)).toBe('BNK_S_W_Assault_AK12');
    expect(m.get(fnv1Lower('Play_X'))).toBe('Play_X');
    expect(m.size).toBe(2);
  });
});

describe('weapon bank names', () => {
  it.each([
    ['BNK_S_W_Assault_AK12', 'Assault', 'AK12', undefined, 'auto'],
    ['BNK_S_W_SMG_SigMPX_USSS', 'SMG', 'SigMPX', 'USSS', 'auto'],
    ['BNK_S_W_Pistol_DesertEagle_JGK', 'Pistol', 'DesertEagle', 'JGK', 'single'],
    ['BNK_S_W_pistol_FN57USG', 'Pistol', 'FN57USG', undefined, 'single'],
    ['BNK_S_W_PistolAuto_Mac38', 'PistolAuto', 'Mac38', undefined, 'auto'],
    ['BNK_S_W_Marksmen_MK14EBR', 'Marksmen', 'MK14EBR', undefined, 'single'],
    ['BNK_S_W_Shotgun_STF12_Short', 'Shotgun', 'STF12_Short', undefined, 'single'],
    ['BNK_S_W_LMG_M249', 'LMG', 'M249', undefined, 'auto'],
    ['BNK_S_W_Special_Kludge', 'Special', 'Kludge', undefined, 'gadget'],
    ['BNK_S_W_QBZ95', 'Other', 'QBZ95', undefined, 'auto'],
    ['BNK_S_W_CF07', 'Other', 'CF07', undefined, 'single'],
    ['BNK_S_W_Six12_Supressed', 'Other', 'Six12_Supressed', undefined, 'single'],
    ['BNK_S_W_Bullets', 'Bullets', 'Bullets', undefined, 'none'],
  ])('%s → %s %s', (name, cls, weapon, variant, expectMode) => {
    const p = parseWeaponBankName(name);
    expect(p?.weaponClass).toBe(cls);
    expect(p?.weapon).toBe(weapon);
    expect(p?.variant).toBe(variant);
    expect(p?.expect).toBe(expectMode);
    expect(p?.bankId).toBe(fnv1Lower(name));
  });

  it('ignores non-weapon banks', () => {
    for (const n of ['BNK_Global_Foley', 'BNK_G_GDrone', 'BNK_S_Cam_GDrone', 'BNK_VO_SWAT_Thermite'])
      expect(parseWeaponBankName(n)).toBeUndefined();
  });

  it('counts the curated table per class (124 banks incl. Bullets)', () => {
    const c = classifyBankNames(weaponEntries().map((e) => e.bankName));
    expect(c).toMatchObject({
      Assault: 26,
      SMG: 22,
      Pistol: 22,
      Shotgun: 17,
      Special: 15,
      LMG: 7,
      Marksmen: 7,
      PistolAuto: 3,
      Other: 4,
      Bullets: 1,
      skins: 3,
    });
    // 123 weapon banks + BNK_S_W_Bullets (sound.md §4)
    expect(WEAPON_TABLE).toHaveLength(124);
  });
});

describe('curated weapon table', () => {
  const rows = weaponEntries();

  it('has unique banks, ids and weapon keys', () => {
    expect(new Set(rows.map((r) => r.bankName)).size).toBe(rows.length);
    expect(new Set(rows.map((r) => r.bankId)).size).toBe(rows.length);
    expect(new Set(rows.map((r) => r.weaponKey)).size).toBe(rows.length);
  });

  it('never maps one display name to two banks', () => {
    const seen = new Map<string, string>();
    for (const r of rows)
      for (const n of r.names) {
        expect(
          seen.get(n.toLowerCase()),
          `${n} in ${r.bank} and ${seen.get(n.toLowerCase())}`,
        ).toBeUndefined();
        seen.set(n.toLowerCase(), r.bank);
      }
  });

  it('skins point at a base bank in the table', () => {
    const banks = new Set(rows.map((r) => r.bank));
    for (const r of rows.filter((x) => x.skinOf)) expect(banks.has(r.skinOf as string)).toBe(true);
  });

  it('resolves every weapon of the mock round, exact and fuzzy', () => {
    const idx = weaponNameIndex();
    const names = [
      '556XI',
      'R4-C',
      'L85A2',
      'AR33',
      'TYPE-89',
      'MPX',
      'MP5K',
      '416-C CARBINE',
      'MP7',
      '9X19VSN',
      '5.7 USG',
      'P226 MK 25',
      'BEARING 9',
      'D-50',
      'SMG-11',
      'P12',
      'PMM',
    ];
    for (const n of names) expect(lookupWeaponKey(idx, n), n).toBeDefined();
    expect(lookupWeaponKey(idx, 'R4-C')).toBe('r4_c');
    expect(lookupWeaponKey(idx, 'r4c')).toBe('r4_c');
    expect(lookupWeaponKey(idx, '416-c Carbine')).toBe('416_c_carbine');
    expect(lookupWeaponKey(idx, 'MP5K')).toBe(lookupWeaponKey(idx, 'MP5'));
    expect(lookupWeaponKey(idx, 'unknown gun')).toBeUndefined();
    expect(rows.find((r) => r.weaponKey === 'r4_c')?.bankName).toBe('BNK_S_W_Assault_RemingtonR4');
  });
});

describe('replay weapon uid hints', () => {
  const idx = weaponNameIndex(weaponEntries());

  it('names a curated weapon for every hinted uid (decimal item-definition uids)', () => {
    const entries = Object.entries(WEAPON_UID_HINTS);
    expect(entries.length).toBeGreaterThanOrEqual(90);
    for (const [uid, h] of entries) {
      expect(uid, uid).toMatch(/^\d{9,12}$/);
      expect(lookupWeaponKey(idx, h.name), `${uid} ${h.name}`).toBeDefined();
    }
    expect(lookupWeaponKey(idx, WEAPON_UID_HINTS['1366019400'].name)).toBe('smg_11');
    expect(lookupWeaponKey(idx, WEAPON_UID_HINTS['139558931671'].name)).toBe('m4');
  });
});
