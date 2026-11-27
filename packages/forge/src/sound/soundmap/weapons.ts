/**
 * Weapon banks (sound.md §4): `BNK_S_W_<Class>_<Weapon>` names, a curated weapon → bank table that maps
 * in-game display names (as stored in replays, e.g. `R4-C`) to a `weaponKey`, and the bank-name
 * classifier. Bank ids are FNV-1 32 of the lower-case name, so the table needs no wwnames list.
 */
import { weaponKeyOf } from '@r6/shared';
import { fnv1Lower } from './fnv';

export type WeaponBankClass =
  | 'Assault'
  | 'SMG'
  | 'LMG'
  | 'Marksmen'
  | 'Pistol'
  | 'PistolAuto'
  | 'Shotgun'
  | 'Special'
  | 'Bullets'
  | 'Other';

export interface WeaponBankName {
  bankName: string;
  bankId: number;
  weaponClass: WeaponBankClass;
  /** Weapon part of the name (`AK12`, `Desert_Eagle`, …). */
  weapon: string;
  /** Skin/variant suffix (`USSS`, `JGK`) when the bank is a skin of another bank. */
  variant?: string;
  /** Expected firing mode from the class alone. */
  expect: 'auto' | 'single' | 'gadget' | 'none';
}

const CLASS_PREFIXES: [prefix: string, cls: WeaponBankClass][] = [
  ['assault', 'Assault'],
  ['smg', 'SMG'],
  ['lmg', 'LMG'],
  ['marksmen', 'Marksmen'],
  ['marksman', 'Marksmen'],
  ['pistolauto', 'PistolAuto'],
  ['pistol', 'Pistol'],
  ['shotgun', 'Shotgun'],
  ['special', 'Special'],
];

/** Classless banks that are known automatic weapons. */
const AUTO_OTHER = new Set(['qbz95']);
/** Variant suffixes that mark weapon skins (map to the base bank). */
const SKIN_SUFFIXES = ['USSS', 'JGK'];

/** Parse a weapon bank name; undefined if it is not a `BNK_S_W_*` bank. */
export function parseWeaponBankName(name: string): WeaponBankName | undefined {
  const m = /^BNK_S_W_(.+)$/i.exec(name.trim());
  if (!m) return undefined;
  const rest = m[1];
  const bankId = fnv1Lower(name.trim());
  if (/^bullets$/i.test(rest))
    return { bankName: name, bankId, weaponClass: 'Bullets', weapon: 'Bullets', expect: 'none' };
  const us = rest.indexOf('_');
  const head = (us < 0 ? rest : rest.slice(0, us)).toLowerCase();
  const cls = CLASS_PREFIXES.find(([p]) => p === head)?.[1];
  let weapon = cls && us >= 0 ? rest.slice(us + 1) : rest;
  let variant: string | undefined;
  for (const s of SKIN_SUFFIXES) {
    if (weapon.toUpperCase().endsWith(`_${s}`)) {
      variant = s;
      weapon = weapon.slice(0, -s.length - 1);
    }
  }
  const weaponClass: WeaponBankClass = cls ?? 'Other';
  const expect: WeaponBankName['expect'] =
    weaponClass === 'Special'
      ? 'gadget'
      : weaponClass === 'Assault' ||
          weaponClass === 'SMG' ||
          weaponClass === 'LMG' ||
          weaponClass === 'PistolAuto' ||
          (weaponClass === 'Other' && AUTO_OTHER.has(weapon.toLowerCase()))
        ? 'auto'
        : 'single';
  return { bankName: name, bankId, weaponClass, weapon, variant, expect };
}

/** Count weapon banks per class from names alone (non-weapon names are ignored). */
export function classifyBankNames(names: Iterable<string>): Record<string, number> {
  const out: Record<string, number> = {};
  const seen = new Set<number>();
  for (const n of names) {
    const p = parseWeaponBankName(n);
    if (!p || seen.has(p.bankId)) continue;
    seen.add(p.bankId);
    out[p.weaponClass] = (out[p.weaponClass] ?? 0) + 1;
    if (p.variant) out.skins = (out.skins ?? 0) + 1;
  }
  return out;
}

export interface WeaponRow {
  /** Bank name without `BNK_S_W_`. */
  bank: string;
  /** In-game display names (first = canonical, used for the weaponKey). Empty for gadgets/bullets. */
  names: string[];
  confidence: 'high' | 'medium' | 'low';
  /** Skin banks: the base bank (without `BNK_S_W_`). */
  skinOf?: string;
}

const H = 'high' as const;
const M = 'medium' as const;
const L = 'low' as const;

/**
 * Curated weapon → bank table (124 `BNK_S_W_*` banks). Names are the uppercase in-game names stored in
 * replays. `medium`/`low` rows are inferred (most auto rows were checked against the PLUG fire cadence of the
 * real install, e.g. SC3000K 800 rpm, AR33 743, T-5 900, SMG-11 1268); override with a `bank:<id>` tag.
 */
export const WEAPON_TABLE: WeaponRow[] = [
  // assault rifles
  { bank: 'Assault_AK12', names: ['AK-12'], confidence: H },
  { bank: 'Assault_AK74', names: ['AK-74M'], confidence: H },
  { bank: 'Assault_ARX200', names: ['ARX200'], confidence: H },
  { bank: 'Assault_C7E', names: ['C7E'], confidence: H },
  { bank: 'Assault_C8SFW', names: ['C8-SFW'], confidence: H },
  { bank: 'Assault_Commando9', names: ['COMMANDO 9'], confidence: H },
  { bank: 'Assault_F2', names: ['F2'], confidence: H },
  { bank: 'Assault_F90', names: ['F90'], confidence: H },
  { bank: 'Assault_FN2000', names: ['SC3000K'], confidence: M },
  { bank: 'Assault_G36C', names: ['G36C'], confidence: H },
  { bank: 'Assault_HK416', names: ['416-C CARBINE', '416-C'], confidence: H },
  { bank: 'Assault_HKUMP45', names: ['UMP45'], confidence: H },
  { bank: 'Assault_Kriss308', names: ['V308'], confidence: M },
  { bank: 'Assault_L85A2', names: ['L85A2'], confidence: H },
  { bank: 'Assault_M4A1', names: ['M4'], confidence: H },
  { bank: 'Assault_M762', names: ['M762'], confidence: H },
  { bank: 'Assault_PARAFAL', names: ['PARA-308'], confidence: H },
  { bank: 'Assault_PCX33', names: ['PCX-33'], confidence: H },
  { bank: 'Assault_POF9', names: ['POF-9'], confidence: H },
  { bank: 'Assault_RemingtonR4', names: ['R4-C'], confidence: H },
  { bank: 'Assault_Saritch308', names: ['SPEAR .308'], confidence: M },
  { bank: 'Assault_ScarH', names: ['MK17 CQB'], confidence: H },
  { bank: 'Assault_Sig552', names: ['552 COMMANDO'], confidence: H },
  { bank: 'Assault_Sig556', names: ['556XI'], confidence: H },
  { bank: 'Assault_SteyrAug', names: ['AUG A2'], confidence: H },
  { bank: 'Assault_Type89CQB', names: ['TYPE-89'], confidence: H },
  // classless rifles / shotguns
  { bank: 'CF07', names: ['Q-929'], confidence: M },
  { bank: 'QBZ95', names: ['T-95 LSW'], confidence: M },
  { bank: 'Six12_Regular', names: ['SIX12'], confidence: H },
  { bank: 'Six12_Supressed', names: ['SIX12 SD'], confidence: H },
  // light machine guns
  { bank: 'LMG_AmeliMG82', names: ['ALDA 5.56'], confidence: H },
  { bank: 'LMG_DP28', names: ['DP27'], confidence: H },
  { bank: 'LMG_FNMinimi', names: ['M249 SAW'], confidence: L, skinOf: 'LMG_M249' },
  { bank: 'LMG_HK21', names: ['G8A1'], confidence: H },
  { bank: 'LMG_M249', names: ['M249'], confidence: H },
  { bank: 'LMG_MK249', names: ['LMG-E'], confidence: M },
  { bank: 'LMG_Pecheneg', names: ['6P41'], confidence: H },
  // marksman rifles
  { bank: 'Marksmen_Beowulf50', names: ['AR-15.50'], confidence: H },
  { bank: 'Marksmen_C1A1', names: ['CAMRS'], confidence: L },
  { bank: 'Marksmen_CSRX300', names: ['CSRX 300'], confidence: H },
  { bank: 'Marksmen_Dragunov', names: ['OTS-03'], confidence: M },
  { bank: 'Marksmen_HK417', names: ['417'], confidence: H },
  { bank: 'Marksmen_MK11', names: ['SR-25'], confidence: M },
  { bank: 'Marksmen_MK14EBR', names: ['MK 14 EBR'], confidence: H },
  // machine pistols
  { bank: 'PistolAuto_CZ7S', names: ['C75 AUTO'], confidence: H },
  { bank: 'PistolAuto_Mac38', names: ['SMG-11'], confidence: H },
  { bank: 'PistolAuto_Mac38_USSS', names: [], confidence: M, skinOf: 'PistolAuto_Mac38' },
  // pistols
  { bank: 'Pistol_44Automag', names: ['.44 MAG SEMI-AUTO', '44 MAG SEMI-AUTO'], confidence: H },
  { bank: 'Pistol_44_Vendetta', names: ['.44 VENDETTA'], confidence: H },
  { bank: 'Pistol_Baliff410', names: ['BAILIFF 410'], confidence: H },
  { bank: 'Pistol_Beretta92', names: ['PRB92', 'LUISON'], confidence: M },
  { bank: 'Pistol_Browning', names: ['MK1 9MM'], confidence: M },
  { bank: 'Pistol_CZP10', names: ['P-10C'], confidence: M },
  { bank: 'Pistol_Classic_586', names: ['LFP586'], confidence: M },
  { bank: 'Pistol_DesertEagle_JGK', names: [], confidence: M, skinOf: 'Pistol_Desert_Eagle' },
  { bank: 'Pistol_Desert_Eagle', names: ['D-50'], confidence: H },
  { bank: 'Pistol_FNP9', names: ['P9'], confidence: M },
  { bank: 'Pistol_GSH18', names: ['GSH-18'], confidence: H },
  { bank: 'Pistol_Keratos357', names: ['KERATOS .357'], confidence: H },
  { bank: 'Pistol_M45', names: ['M45 MEUSOC'], confidence: H },
  { bank: 'Pistol_Makarov', names: ['PMM'], confidence: H },
  { bank: 'Pistol_PR15', names: ['RG15'], confidence: L },
  { bank: 'Pistol_Sig1911', names: ['1911 TACOPS'], confidence: M },
  { bank: 'Pistol_Sig226', names: ['P226 MK 25'], confidence: H },
  { bank: 'Pistol_Sig229', names: ['P229'], confidence: H },
  { bank: 'Pistol_Sphinx', names: ['SDP 9MM'], confidence: L },
  { bank: 'Pistol_USP45', names: ['P12'], confidence: M },
  { bank: 'Pistol_USPC40', names: ['USP40'], confidence: M },
  { bank: 'pistol_FN57USG', names: ['5.7 USG'], confidence: H },
  // submachine guns
  { bank: 'SMG_Angstandt', names: [], confidence: L },
  { bank: 'SMG_CZP09_Roni', names: ['P10 RONI'], confidence: M },
  { bank: 'SMG_FMG9', names: ['FMG-9'], confidence: H },
  { bank: 'SMG_HK33', names: ['AR33'], confidence: H },
  { bank: 'SMG_JS9', names: ['T-5 SMG'], confidence: M },
  { bank: 'SMG_K1A1', names: ['K1A'], confidence: H },
  { bank: 'SMG_KrissVector', names: ['VECTOR .45 ACP'], confidence: H },
  { bank: 'SMG_M12', names: ['M12'], confidence: H },
  { bank: 'SMG_MP5', names: ['MP5', 'MP5K', 'MP5SD'], confidence: H },
  { bank: 'SMG_MP7', names: ['MP7'], confidence: H },
  { bank: 'SMG_Mac10', names: ['SMG-12'], confidence: M },
  { bank: 'SMG_Minebea', names: ['BEARING 9'], confidence: H },
  { bank: 'SMG_P90', names: ['P90'], confidence: H },
  { bank: 'SMG_ScorpionEvo3', names: ['SCORPION EVO 3 A1'], confidence: H },
  { bank: 'SMG_SigMPX', names: ['MPX'], confidence: H },
  { bank: 'SMG_SigMPX_USSS', names: [], confidence: M, skinOf: 'SMG_SigMPX' },
  { bank: 'SMG_SterlingC1', names: ['9MM C1'], confidence: H },
  { bank: 'SMG_SteyrAugA3', names: ['AUG A3'], confidence: H },
  { bank: 'SMG_StormMX4', names: ['MX4 STORM'], confidence: H },
  { bank: 'SMG_TP9', names: ['SPSMG9'], confidence: H },
  { bank: 'SMG_UZK50GI', names: ['UZK50GI'], confidence: H },
  { bank: 'SMG_VityazSN', names: ['9X19VSN'], confidence: H },
  // shotguns
  { bank: 'Shotgun_ACS12', names: ['ACS12'], confidence: H },
  { bank: 'Shotgun_Akdal', names: ['TCSG12'], confidence: L },
  { bank: 'Shotgun_BenelliM3', names: ['SUPER 90'], confidence: H },
  { bank: 'Shotgun_Benelli_Supernova_Tactical', names: ['SUPERNOVA'], confidence: H },
  { bank: 'Shotgun_Bosg122', names: ['BOSG.12.2'], confidence: H },
  { bank: 'Shotgun_Fabarm', names: ['SG-CQB'], confidence: L },
  { bank: 'Shotgun_M104', names: ['M1014'], confidence: M },
  { bank: 'Shotgun_Masterkey', names: ['MASTERKEY'], confidence: M },
  { bank: 'Shotgun_Mossberg', names: ['M590A1'], confidence: H },
  { bank: 'Shotgun_Origin12', names: ['FO-12'], confidence: M },
  { bank: 'Shotgun_RemingtonM870', names: ['M870'], confidence: H },
  { bank: 'Shotgun_SPAS15', names: ['SPAS-15'], confidence: H },
  { bank: 'Shotgun_STF12_Short', names: ['ITA12S'], confidence: M },
  { bank: 'Shotgun_STF12_Standard', names: ['ITA12L'], confidence: M },
  { bank: 'Shotgun_Saiga12', names: ['SASG-12'], confidence: H },
  { bank: 'Shotgun_Serbu12', names: ['SUPER SHORTY'], confidence: H },
  { bank: 'Shotgun_Spas12', names: ['SPAS-12'], confidence: H },
  // gadget weapons and shared bullets
  { bank: 'Special_AutoTurret', names: [], confidence: H },
  { bank: 'Special_BonfireLauncher', names: [], confidence: H },
  { bank: 'Special_Boomstick', names: [], confidence: H },
  { bank: 'Special_DocLauncher', names: [], confidence: H },
  { bank: 'Special_DroneCatcher_Launcher', names: [], confidence: H },
  { bank: 'Special_Grenadier', names: [], confidence: H },
  { bank: 'Special_HammerDrill_Launcher', names: [], confidence: H },
  { bank: 'Special_Kawan_Launcher', names: [], confidence: H },
  { bank: 'Special_Kludge', names: [], confidence: H },
  { bank: 'Special_Payback_Launcher', names: [], confidence: H },
  { bank: 'Special_Scout_DrillCam_Laser', names: [], confidence: H },
  { bank: 'Special_Scout_DrillCam_Launcher', names: [], confidence: H },
  { bank: 'Special_ShockDrone', names: [], confidence: H },
  { bank: 'Special_SlicerLauncher', names: [], confidence: H },
  { bank: 'Special_TachankaGrenade', names: [], confidence: H },
  { bank: 'Bullets', names: [], confidence: H },
];

export interface WeaponEntry extends WeaponRow {
  bankName: string;
  bankId: number;
  weaponKey: string;
  parsed: WeaponBankName;
}

/** Normalised name for fuzzy lookups: lower-case alphanumerics only (`416-C Carbine` → `416ccarbine`). */
export function normWeaponName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function entryOf(row: WeaponRow): WeaponEntry {
  const bankName = `BNK_S_W_${row.bank}`;
  const parsed = parseWeaponBankName(bankName) as WeaponBankName;
  const weaponKey = row.names[0] ? weaponKeyOf(row.names[0]) : `bank_${weaponKeyOf(row.bank)}`;
  return { ...row, bankName, bankId: parsed.bankId, weaponKey, parsed };
}

let entries: WeaponEntry[] | undefined;
/** The curated table with bank ids and weapon keys resolved. */
export function weaponEntries(): WeaponEntry[] {
  entries ??= WEAPON_TABLE.map(entryOf);
  return entries;
}

/** All aliases (lower-case display name + normalised form) → weaponKey. */
export function weaponNameIndex(rows: WeaponEntry[] = weaponEntries()): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    for (const n of r.names) {
      out[n.toLowerCase()] ??= r.weaponKey;
      out[normWeaponName(n)] ??= r.weaponKey;
    }
  }
  return out;
}

/** Look up a weaponKey for a display name (exact lower-case first, then normalised). */
export function lookupWeaponKey(index: Record<string, string>, name: string | undefined): string | undefined {
  if (!name) return undefined;
  return index[name.toLowerCase()] ?? index[normWeaponName(name)];
}
