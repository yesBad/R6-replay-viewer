/**
 * Weapons: catalogue, operator loadouts and replay weapon hash → name. OWNER: unit 06.
 *
 * Y11S3 kill-feed weapon hashes (property `0x65DD6CF8`, u64) are their own id space (e.g. R4-C =
 * 0x516BCCF4). They were derived from the local replays: `learn.ts` counts which operators killed with
 * each hash (`LEARNED_WEAPON_KILLS`) and the weapon is the one all those operators' loadouts share.
 *   derived — two or more operators, exactly one common weapon (after removing other derived hashes)
 *   likely  — one operator, picked by loadout + weapon-family position (hash blocks follow the season
 *             the weapon shipped in); treat as a best guess
 * Unlisted hashes resolve to undefined. Loadouts are game facts (primaries | secondaries).
 */

export type WeaponClass =
  | 'ar'
  | 'smg'
  | 'lmg'
  | 'dmr'
  | 'shotgun'
  | 'pistol'
  | 'mp'
  | 'revolver'
  | 'shield'
  | 'other';

export interface WeaponInfo {
  /** Replay weapon hash as a decimal string (U64 convention). */
  hash: string;
  name: string;
  class?: WeaponClass;
  auto?: boolean;
  /** How the hash → name link was established (see file header). */
  confidence?: 'derived' | 'likely';
  /** True for operator / universal gadgets that appear as kill "weapons". */
  gadget?: boolean;
}

/** name → [class, full-auto] for every gun in the loadout table. */
export const WEAPON_TYPES: Record<string, [WeaponClass, boolean]> = {
  // assault rifles
  '416-C CARBINE': ['ar', true],
  '552 COMMANDO': ['ar', true],
  '556XI': ['ar', true],
  'AK-12': ['ar', true],
  'AK-74M': ['ar', true],
  AR33: ['ar', true],
  ARX200: ['ar', true],
  'AUG A2': ['ar', true],
  C7E: ['ar', true],
  'C8-SFW': ['ar', true],
  F2: ['ar', true],
  F90: ['ar', true],
  G36C: ['ar', true],
  L85A2: ['ar', true],
  M4: ['ar', true],
  M762: ['ar', true],
  'MK17 CQB': ['ar', true],
  'PARA-308': ['ar', true],
  'PCX-33': ['ar', true],
  'POF-9': ['ar', true],
  'R4-C': ['ar', true],
  SC3000K: ['ar', true],
  'SPEAR .308': ['ar', true],
  'TYPE-89': ['ar', true],
  V308: ['ar', true],
  // light machine guns
  '6P41': ['lmg', true],
  'ALDA 5.56': ['lmg', true],
  DP27: ['lmg', true],
  G8A1: ['lmg', true],
  'LMG-E': ['lmg', true],
  M249: ['lmg', true],
  'M249 SAW': ['lmg', true],
  'T-95 LSW': ['lmg', true],
  // submachine guns
  '9MM C1': ['smg', true],
  '9X19VSN': ['smg', true],
  'AUG A3': ['smg', true],
  'COMMANDO 9': ['smg', true],
  'FMG-9': ['smg', true],
  K1A: ['smg', true],
  M12: ['smg', true],
  MP5: ['smg', true],
  MP5K: ['smg', true],
  MP5SD: ['smg', true],
  MP7: ['smg', true],
  MPX: ['smg', true],
  'MX4 STORM': ['smg', true],
  P90: ['smg', true],
  'P10 RONI': ['smg', true],
  PDW9: ['smg', true],
  'SCORPION EVO 3 A1': ['smg', true],
  'T-5 SMG': ['smg', true],
  UMP45: ['smg', true],
  UZK50GI: ['smg', true],
  'VECTOR .45 ACP': ['smg', true],
  // marksman / sniper
  '417': ['dmr', false],
  'AR-15.50': ['dmr', false],
  CAMRS: ['dmr', false],
  'CSRX 300': ['dmr', false],
  'MK 14 EBR': ['dmr', false],
  'OTS-03': ['dmr', false],
  'SR-25': ['dmr', false],
  // shotguns
  ACS12: ['shotgun', true],
  'BOSG.12.2': ['shotgun', false],
  'FO-12': ['shotgun', false],
  ITA12L: ['shotgun', false],
  ITA12S: ['shotgun', false],
  M1014: ['shotgun', false],
  M590A1: ['shotgun', false],
  M870: ['shotgun', false],
  'SASG-12': ['shotgun', false],
  'SG-CQB': ['shotgun', false],
  SIX12: ['shotgun', false],
  'SIX12 SD': ['shotgun', false],
  'SPAS-12': ['shotgun', false],
  'SPAS-15': ['shotgun', false],
  'SUPER 90': ['shotgun', false],
  'SUPER SHORTY': ['shotgun', false],
  SUPERNOVA: ['shotgun', false],
  TCSG12: ['shotgun', false],
  'BAILIFF 410': ['shotgun', false],
  'GLAIVE-12': ['shotgun', false],
  // handguns
  '.44 MAG SEMI-AUTO': ['pistol', false],
  '.44 VENDETTA': ['revolver', false],
  '1911 TACOPS': ['pistol', false],
  '5.7 USG': ['pistol', false],
  'D-50': ['pistol', false],
  'GSH-18': ['pistol', false],
  'KERATOS .357': ['revolver', false],
  LFP586: ['revolver', false],
  LUISON: ['pistol', false],
  'M45 MEUSOC': ['pistol', false],
  'MK1 9MM': ['pistol', false],
  'P-10C': ['pistol', false],
  P12: ['pistol', false],
  P229: ['pistol', false],
  'P226 MK 25': ['pistol', false],
  P9: ['pistol', false],
  PMM: ['pistol', false],
  PRB92: ['pistol', false],
  'Q-929': ['pistol', false],
  RG15: ['pistol', false],
  'SDP 9MM': ['pistol', false],
  USP40: ['pistol', false],
  'BEARING 9': ['mp', true],
  'C75 AUTO': ['mp', true],
  'SMG-11': ['mp', true],
  'SMG-12': ['mp', true],
  SPSMG9: ['mp', true],
  'GONNE-6': ['other', false],
  // shields
  'BALLISTIC SHIELD': ['shield', false],
  'CCE SHIELD MK2': ['shield', false],
  'G52-TACTICAL SHIELD': ['shield', false],
  'LE ROC SHIELD': ['shield', false],
};

/**
 * Operator loadouts (primaries, secondaries) used to derive hashes. Operators whose current loadout is
 * not known with confidence (Solid Snake, Noor, Rauora, recruits) are left out on purpose.
 */
export const LOADOUTS: Record<string, [primary: string[], secondary: string[]]> = {
  ace: [['AK-12', 'M1014'], ['P9']],
  amaru: [
    ['G8A1', 'SUPERNOVA'],
    ['SMG-11', 'ITA12S', 'GONNE-6'],
  ],
  ash: [
    ['G36C', 'R4-C'],
    ['5.7 USG', 'M45 MEUSOC'],
  ],
  blackbeard: [['MK17 CQB', 'SR-25'], ['D-50']],
  blitz: [['G52-TACTICAL SHIELD'], ['P12']],
  brava: [
    ['PARA-308', 'CAMRS'],
    ['SUPER SHORTY', 'USP40'],
  ],
  buck: [
    ['C8-SFW', 'CAMRS'],
    ['MK1 9MM', 'GSH-18'],
  ],
  capitao: [
    ['PARA-308', 'M249'],
    ['PRB92', 'GONNE-6'],
  ],
  deimos: [['AK-74M', 'M590A1'], ['.44 VENDETTA']],
  dokkaebi: [
    ['MK 14 EBR', 'BOSG.12.2'],
    ['SMG-12', 'C75 AUTO', 'GONNE-6'],
  ],
  finka: [
    ['SPEAR .308', '6P41', 'SASG-12'],
    ['PMM', 'GSH-18'],
  ],
  flores: [['AR33', 'SR-25'], ['GSH-18']],
  fuze: [
    ['AK-12', '6P41', 'BALLISTIC SHIELD'],
    ['PMM', 'GSH-18'],
  ],
  glaz: [['OTS-03'], ['PMM', 'GSH-18', 'BEARING 9']],
  gridlock: [
    ['F90', 'M249 SAW'],
    ['SUPER SHORTY', 'SDP 9MM'],
  ],
  grim: [
    ['552 COMMANDO', 'SG-CQB'],
    ['P229', 'BAILIFF 410'],
  ],
  hibana: [
    ['TYPE-89', 'SUPERNOVA'],
    ['P229', 'BEARING 9'],
  ],
  iana: [
    ['ARX200', 'G36C'],
    ['MK1 9MM', 'GONNE-6'],
  ],
  iq: [['AUG A2', '552 COMMANDO', 'G8A1'], ['P12']],
  jackal: [
    ['C7E', 'PDW9', 'ITA12L'],
    ['USP40', 'ITA12S'],
  ],
  kali: [['CSRX 300'], ['C75 AUTO', 'SPSMG9']],
  lion: [
    ['V308', '417', 'SG-CQB'],
    ['LFP586', 'P9'],
  ],
  maverick: [['AR-15.50', 'M4'], ['1911 TACOPS']],
  montagne: [['LE ROC SHIELD'], ['P9', 'LFP586']],
  nokk: [
    ['FMG-9', 'SIX12 SD'],
    ['5.7 USG', 'D-50'],
  ],
  nomad: [
    ['AK-74M', 'ARX200'],
    ['.44 MAG SEMI-AUTO', 'PRB92'],
  ],
  osa: [['556XI', 'PDW9'], ['PMM']],
  ram: [
    ['R4-C', 'LMG-E'],
    ['MK1 9MM', 'ITA12S'],
  ],
  sens: [
    ['POF-9', '417'],
    ['SDP 9MM', 'GONNE-6'],
  ],
  sledge: [
    ['L85A2', 'M590A1'],
    ['P226 MK 25', 'SMG-11'],
  ],
  thatcher: [['AR33', 'L85A2', 'M590A1'], ['P226 MK 25']],
  thermite: [
    ['556XI', 'M1014'],
    ['5.7 USG', 'M45 MEUSOC'],
  ],
  twitch: [
    ['F2', '417', 'SG-CQB'],
    ['P9', 'LFP586'],
  ],
  ying: [['T-95 LSW', 'SIX12'], ['Q-929']],
  zero: [
    ['SC3000K', 'MP7'],
    ['5.7 USG', 'GONNE-6'],
  ],
  zofia: [['LMG-E', 'M762'], ['RG15']],
  alibi: [
    ['MX4 STORM', 'ACS12'],
    ['KERATOS .357', 'BAILIFF 410'],
  ],
  aruni: [['P10 RONI', 'MK 14 EBR'], ['PRB92']],
  azami: [['9X19VSN', 'ACS12'], ['D-50']],
  bandit: [['MP7', 'M870'], ['P12']],
  castle: [
    ['UMP45', 'M1014'],
    ['5.7 USG', 'SUPER SHORTY'],
  ],
  caveira: [['M12', 'SPAS-15'], ['LUISON']],
  clash: [['CCE SHIELD MK2'], ['SUPER SHORTY', 'SPSMG9', 'P-10C']],
  denari: [
    ['SCORPION EVO 3 A1', 'FMG-9'],
    ['P226 MK 25', 'GLAIVE-12'],
  ],
  doc: [
    ['MP5', 'P90', 'SG-CQB'],
    ['P9', 'LFP586', 'BAILIFF 410'],
  ],
  echo: [
    ['MP5SD', 'SUPERNOVA'],
    ['P229', 'BEARING 9'],
  ],
  ela: [['SCORPION EVO 3 A1', 'FO-12'], ['RG15']],
  fenrir: [
    ['MP7', 'SASG-12'],
    ['BAILIFF 410', '5.7 USG'],
  ],
  frost: [
    ['9MM C1', 'SUPER 90'],
    ['MK1 9MM', 'ITA12S'],
  ],
  goyo: [['VECTOR .45 ACP', 'TCSG12'], ['P229']],
  jager: [['416-C CARBINE', 'M870'], ['P12']],
  kaid: [
    ['AUG A3', 'TCSG12'],
    ['.44 MAG SEMI-AUTO', 'LFP586'],
  ],
  kapkan: [
    ['9X19VSN', 'SASG-12'],
    ['PMM', 'GSH-18'],
  ],
  lesion: [
    ['SIX12 SD', 'T-5 SMG'],
    ['Q-929', 'SUPER SHORTY'],
  ],
  maestro: [
    ['ALDA 5.56', 'ACS12'],
    ['BAILIFF 410', 'KERATOS .357'],
  ],
  melusi: [['MP5', 'SUPER 90'], ['RG15']],
  mira: [
    ['VECTOR .45 ACP', 'ITA12L'],
    ['USP40', 'ITA12S'],
  ],
  mozzie: [['COMMANDO 9', 'P10 RONI'], ['SDP 9MM']],
  mute: [
    ['MP5K', 'M590A1'],
    ['P226 MK 25', 'SMG-11'],
  ],
  oryx: [
    ['T-5 SMG', 'SPAS-12'],
    ['BAILIFF 410', 'USP40'],
  ],
  pulse: [
    ['UMP45', 'M1014'],
    ['5.7 USG', 'M45 MEUSOC'],
  ],
  rook: [
    ['MP5', 'P90', 'SG-CQB'],
    ['P9', 'LFP586'],
  ],
  skopos: [['PCX-33'], ['P229']],
  smoke: [
    ['FMG-9', 'M590A1'],
    ['P226 MK 25', 'SMG-11'],
  ],
  solis: [['P90', 'ITA12S'], ['SMG-11']],
  tachanka: [
    ['DP27', '9X19VSN'],
    ['PMM', 'GSH-18', 'BEARING 9'],
  ],
  thorn: [
    ['UZK50GI', 'M870'],
    ['1911 TACOPS', 'C75 AUTO'],
  ],
  thunderbird: [
    ['SPEAR .308', 'SPAS-15'],
    ['BEARING 9', 'Q-929'],
  ],
  tubarao: [['MPX', 'AR-15.50'], ['P226 MK 25']],
  valkyrie: [['MPX', 'SPAS-12'], ['D-50']],
  vigil: [
    ['K1A', 'BOSG.12.2'],
    ['C75 AUTO', 'SMG-12'],
  ],
  wamai: [
    ['AUG A2', 'MP5K'],
    ['KERATOS .357', 'P12'],
  ],
  warden: [
    ['M590A1', 'MPX'],
    ['P-10C', 'SMG-12'],
  ],
};

/** All guns an operator can carry (empty when the loadout is unknown). */
export function loadoutOf(operatorKey: string | undefined): string[] {
  const l = operatorKey ? LOADOUTS[operatorKey] : undefined;
  return l ? [...l[0], ...l[1]] : [];
}

/**
 * Candidate weapons for one hash given its killers (operator key → kills): the intersection of the
 * known loadouts (operators with unknown loadouts are ignored), minus `exclude`.
 */
export function weaponCandidates(
  killers: Record<string, number>,
  exclude: ReadonlySet<string> = new Set(),
): string[] {
  let cand: string[] | undefined;
  for (const op of Object.keys(killers)) {
    const l = loadoutOf(op);
    if (!l.length) continue;
    cand = cand ? cand.filter((w) => l.includes(w)) : l;
  }
  return (cand ?? []).filter((w) => !exclude.has(w));
}

type HashRow = [hex: string, name: string, confidence: 'derived' | 'likely', gadget?: boolean];

// Kill-feed weapon hashes seen in the local Y11S3 replays (see LEARNED_WEAPON_KILLS for the evidence).
const HASHES: HashRow[] = [
  // release-era block 0x516BCxxx
  ['0x516bcc88', '416-C CARBINE', 'likely'],
  ['0x516bcc94', 'AK-12', 'derived'],
  ['0x516bccac', 'F2', 'likely'],
  ['0x516bccb8', 'G36C', 'derived'],
  ['0x516bccc4', 'AR33', 'derived'],
  ['0x516bccdc', '417', 'derived'],
  ['0x516bcce8', 'L85A2', 'likely'],
  ['0x516bccf4', 'R4-C', 'derived'],
  ['0x516bcd00', '552 COMMANDO', 'derived'],
  ['0x516bcd0c', '556XI', 'derived'],
  ['0x516bcd18', 'G8A1', 'derived'],
  ['0x516bcd24', '6P41', 'likely'],
  ['0x516bcd48', 'SMG-11', 'derived'],
  ['0x516bcd54', 'M1014', 'likely'],
  ['0x516bcda8', 'P12', 'likely'],
  ['0x516bcdb4', 'M590A1', 'derived'],
  ['0x516bce14', 'MP5', 'derived'],
  ['0x516bce20', 'MP7', 'derived'],
  ['0x516bce2c', 'P90', 'derived'],
  ['0x516bce38', 'UMP45', 'likely'],
  ['0x516bce44', '9X19VSN', 'derived'],
  // Y1 operators
  ['0x31abcc8fe', 'C8-SFW', 'likely'],
  ['0x31abcc92e', 'MK1 9MM', 'likely'],
  ['0x7f41c55cb', 'MPX', 'derived'],
  ['0x7f41c55b0', 'D-50', 'likely'],
  ['0x8fba21c38', 'PARA-308', 'derived'],
  ['0x8fba21c5c', 'PRB92', 'likely'],
  ['0x91d799bcc', 'BEARING 9', 'derived'],
  ['0x91d799bf0', 'TYPE-89', 'likely'],
  ['0x249280243', 'OTS-03', 'likely'],
  // Y2 operators
  ['0xa5179772b', 'VECTOR .45 ACP', 'derived'],
  ['0xa517976fe', 'ITA12S', 'likely'],
  ['0xc925f3268', 'T-5 SMG', 'derived'],
  ['0x100ec99094', 'SCORPION EVO 3 A1', 'derived'],
  ['0x124891e47b', 'MK 14 EBR', 'derived'],
  ['0x124891e4a2', 'SMG-12', 'derived'],
  ['0x124891e4c9', 'C75 AUTO', 'derived'],
  ['0x124891e517', 'K1A', 'likely'],
  // Y3+ operators
  ['0xcf13b4b47', 'SPEAR .308', 'likely'],
  ['0xcf13b496e', 'V308', 'likely'],
  ['0x1d9c30ee24', 'BAILIFF 410', 'likely'],
  ['0x1d9c30ee48', 'MX4 STORM', 'likely'],
  ['0x207e5c4cd7', 'M4', 'likely'],
  ['0x258d9e73cc', 'AK-74M', 'derived'],
  ['0x258d9e73de', 'ARX200', 'likely'],
  ['0x258d9e7402', 'TCSG12', 'derived'],
  ['0x271e615d75', 'COMMANDO 9', 'likely'],
  ['0x271e615dab', 'P10 RONI', 'derived'],
  ['0x56ad2216b7', 'UZK50GI', 'likely'],
  ['0x5e7f8a3e77', '.44 VENDETTA', 'likely'],
  ['0x5f64724cf9', 'PCX-33', 'likely'],
  // gadgets that show up as the kill weapon
  ['0x1f1e397974', 'ENTRY DENIAL DEVICE', 'likely', true],
  ['0x1f1e3979b0', 'REMOTE GAS GRENADE', 'likely', true],
  ['0x1f1e397d56', 'NITRO CELL', 'likely', true],
  ['0x1f1e397d6e', 'IMPACT GRENADE', 'likely', true],
];

function toDec(hex: string): string {
  return BigInt(hex).toString();
}

export const WEAPONS: WeaponInfo[] = HASHES.map(([hex, name, confidence, gadget]) => {
  const t = WEAPON_TYPES[name];
  return {
    hash: toDec(hex),
    name,
    class: gadget ? 'other' : t?.[0],
    auto: gadget ? false : t?.[1],
    confidence,
    gadget: gadget || undefined,
  };
});

/** Normalise a hash given as decimal (`"1365… "`), `0x`-hex or a bigint to the decimal U64 string. */
export function normalizeWeaponHash(hash: string | bigint | number | undefined): string | undefined {
  if (hash === undefined || hash === '') return undefined;
  try {
    return BigInt(hash).toString();
  } catch {
    return undefined;
  }
}

let weaponIndex: Map<string, WeaponInfo> | undefined;
export function weaponByHash(hash: string | undefined): WeaponInfo | undefined {
  const h = normalizeWeaponHash(hash);
  if (!h) return undefined;
  weaponIndex ??= new Map(WEAPONS.map((w) => [w.hash, w]));
  return weaponIndex.get(h);
}

/** Catalogue entry for a weapon display name (case-insensitive). */
export function weaponType(name: string | undefined): { class: WeaponClass; auto: boolean } | undefined {
  if (!name) return undefined;
  const t = WEAPON_TYPES[name.toUpperCase()];
  return t ? { class: t[0], auto: t[1] } : undefined;
}
