/**
 * Fallback replay weapon hash → display name for `weaponHashToKey`, used for hashes that
 * `@r6/game-data` WEAPONS (unit 06) does not name. Replay weapon hashes are item-definition uids as
 * decimal strings — the same value in the kill feed and the held-weapon stream (unit 02).
 *
 * Inferred, not extracted: each uid was matched from unit 02's per-uid evidence (slot, magazine, fire
 * interval, which operators carried it across 30+ rounds) against the Siege loadouts, then cross-checked
 * against the PLUG cadence of the matched weapon bank on the real install: 51 automatic uids compared,
 * 50 within 11 % (median ≈ 2 %); FMG-9 is 13 % off but is the only 30-round primary its operator carries.
 * `high` = one weapon fits the operator set, magazine and rate; `medium` = one fits but a figure is off or
 * the sample is tiny. Uids without a confident match (gadget slot 4, new Siege X weapons, a 100-round LMG
 * whose rate fits no LMG bank) are left out and fall back to `shot.generic`.
 * Names resolve through the curated table (weapons.ts), so they must be one of its display names.
 */
export interface WeaponUidHint {
  name: string;
  confidence: 'high' | 'medium';
}

const H = (name: string): WeaponUidHint => ({ name, confidence: 'high' });
const M = (name: string): WeaponUidHint => ({ name, confidence: 'medium' });

export const WEAPON_UID_HINTS: Readonly<Record<string, WeaponUidHint>> = {
  // ── primaries (slot 2) ──
  '1366019244': H('F2'),
  '68967567508': H('SCORPION EVO 3 A1'),
  '161289761794': H('TCSG12'),
  '1366019316': H('R4-C'),
  '1366019652': H('9X19VSN'),
  '34160268747': H('MPX'),
  '1366019340': H('556XI'),
  '1366019220': H('AK-12'),
  '1366019616': H('MP7'),
  '68967567352': H('M762'),
  '1366019628': H('P90'),
  '1366019328': H('552 COMMANDO'),
  '161289761740': H('AK-74M'),
  '372271879863': H('UZK50GI'),
  '53995319912': H('T-5 SMG'),
  '139558931671': H('M4'),
  '13333481726': H('C8-SFW'),
  '1366019592': H('MP5K'),
  '1366019508': H('M590A1'),
  '1366019352': H('G8A1'),
  '38581443640': H('PARA-308'),
  '1366019604': H('MP5'),
  '78526932091': H('MK 14 EBR'),
  '1366019364': H('6P41'),
  '1366019208': H('416-C CARBINE'),
  '161289761758': H('ARX200'),
  '1366019268': H('AR33'),
  '1366019304': H('L85A2'),
  '1366019292': H('417'),
  '1366019640': H('UMP45'),
  '44316587819': H('VECTOR .45 ACP'),
  '39149214704': H('TYPE-89'),
  '55586802503': H('SPEAR .308'),
  '127174503954': H('ALDA 5.56'),
  '9817293379': H('OTS-03'),
  '1366019256': H('G36C'),
  '55586802030': H('V308'),
  '78526932247': H('K1A'),
  '127174504008': H('MX4 STORM'),
  '168013421941': H('COMMANDO 9'),
  '168013421995': H('P10 RONI'),
  '53995319813': H('T-95 LSW'),
  '13333481354': H('9MM C1'),
  '168013421923': H('F90'),
  '1366019232': M('AUG A2'),
  '55586802095': H('ACS12'),
  '282404990418': H('DP27'),
  '39149214650': H('MP5SD'),
  '1366019988': H('FMG-9'),
  '44316587774': H('ITA12L'),
  '13333480638': H('CAMRS'),
  '409707105529': H('PCX-33'),
  '1366019532': H('M870'),
  '202492079847': H('CSRX 300'),
  '291191166795': H('SC3000K'),
  '1366019520': H('M1014'),
  '39149214686': H('SUPERNOVA'),
  '161289761812': H('AUG A3'),
  '78526932208': H('BOSG.12.2'),
  '38581443694': H('SPAS-15'),
  '1366019556': M('SG-CQB'),
  '387336878940': M('CAMRS'),
  '13333481738': H('SPAS-12'),
  '168013421959': M('M249 SAW'),
  // ── secondaries (slot 3) ──
  '1366019400': H('SMG-11'),
  '139558931725': H('SUPER SHORTY'),
  '34160268720': H('D-50'),
  '127174503972': H('BAILIFF 410'),
  '78526932130': H('SMG-12'),
  '78526932169': H('C75 AUTO'),
  '39149216440': M('ITA12S'),
  '1366019496': H('P12'),
  '127174503990': M('KERATOS .357'),
  '39149214668': H('BEARING 9'),
  '68967567430': H('RG15'),
  '139558932060': H('SPSMG9'),
  '1366019472': H('P9'),
  '1366019412': H('5.7 USG'),
  '1366019484': H('P226 MK 25'),
  '1366019460': H('PMM'),
  '405866692215': H('.44 VENDETTA'),
  '53995319945': H('Q-929'),
  '39149214734': H('P229'),
  '139558931689': M('P-10C'),
  '38581443676': H('PRB92'),
  '139558931707': H('1911 TACOPS'),
  '1366019436': H('GSH-18'),
  '1366019424': H('LFP586'),
  '39404979943': H('LUISON'),
  '1366019448': H('M45 MEUSOC'),
  '161289761776': H('.44 MAG SEMI-AUTO'),
  '13333481774': H('MK1 9MM'),
  '168013421977': H('SDP 9MM'),
};
