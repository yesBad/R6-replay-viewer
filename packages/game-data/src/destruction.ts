/**
 * Damage resources used by replay destruction hits (unit 33). Browser-safe.
 *
 * Every destruction hit in a `.rec` names a damage resource (forge kind 0x92712E48, 228 bytes; 292 / 534
 * for a few). Its u32 at payload +0x10 is a damage category and the f32 pair at +0x63 / +0x67 is the
 * destruction radius in metres (bullets ≈ 1 cm, pellets 1.5 cm, melee 0.43 m, shotgun breach 0.4 m,
 * grenades 0.7–2.3 m). The table lists every resource seen in the corpus (30 matches, 57 rounds),
 * read from the user's game install; operator names are who used it most. The category → cause mapping
 * is inferred from who uses each resource (see docs/units/33-destruction-rec.md).
 */
import type { DestructionCause } from '@r6/shared';

export interface DamageType {
  /** Damage resource uid (decimal u64 string, as in replay events). */
  uid: string;
  /** Damage category (u32 at payload +0x10). */
  category: number;
  /** Destruction radius in metres (f32 at payload +0x63). */
  radius: number;
  cause: DestructionCause;
}

/** Kill-feed weapon hash of melee kills (2 kills in 57 rounds, 0.7 / 1.5 m apart, no shots fired). */
export const MELEE_WEAPON_HASH = '3099101909';

/** Melee damage category. */
export const MELEE_CATEGORY = 22;

/** Cause per damage category. Unknown categories map to 'unknown'. */
const CATEGORY_CAUSE: Record<number, DestructionCause> = {
  0: 'bullet',
  1: 'shotgun', // slugs and shotgun blasts (Kaid / Buck / Mute …, 0.4 m "breach" blast)
  2: 'shotgun', // pellets
  3: 'shotgun', // pellets (low damage)
  4: 'explosion',
  5: 'explosion', // 2–2.3 m
  6: 'explosion',
  7: 'explosion',
  9: 'breach', // breach charges / impact grenades / Ram (0.5 m), Thermite
  10: 'unknown', // 0.17 m, every operator, mostly state 0 and close range; not identified
  11: 'breach', // Sledge's hammer
  12: 'explosion',
  13: 'unknown', // debris (no instigator, radius 0)
  15: 'breach', // Hibana
  16: 'explosion',
  17: 'gadget', // Skopós / Aruni / Gridlock
  18: 'explosion',
  22: 'melee',
  23: 'explosion',
  24: 'breach', // Kali
  25: 'breach', // Oryx
  26: 'breach', // Ace
  27: 'explosion',
  28: 'gadget', // Maestro / Twitch lasers
  29: 'breach', // Maverick's torch
  32: 'gadget',
  33: 'gadget',
  34: 'gadget', // Azami / Thorn
  36: 'explosion',
  37: 'explosion', // 1.29 m (frag-like)
};

export function causeOfCategory(category: number | undefined): DestructionCause {
  return (category !== undefined && CATEGORY_CAUSE[category]) || 'unknown';
}

/** [uid hex, category, radius m]; comment: hits in the corpus and main users. */
const ROWS: readonly (readonly [string, number, number])[] = [
  ['930b0ce3c', 0, 0.009], // 7791 Solid Snake / Ace / Twitch
  ['930b0ce39', 0, 0.008], // 4745 Denari / Lesion / Mute
  ['930b0ce3f', 0, 0.01], // 3264 Zofia / Nomad / Dokkaebi
  ['7f1a5c23a', 0, 0.007], // 1237 Fenrir / Montagne / Goyo
  ['3bdc1e1ead', 0, 0.011], // 649 Dokkaebi / Rauora / Twitch
  ['930b0ce42', 0, 0.011], // 552 Azami / Bandit / Valkyrie
  ['f55e560aa', 0, 0.011], // 210 Glaz
  ['532a508d7c', 0, 0.011], // 69 Tachanka
  ['3487575577', 0, 0.011], // 40 Kali
  ['309b7854fb', 1, 0.4], // 3191 Kaid / Mute / Wamai
  ['1932fdc0eb', 1, 0.011], // 1184 Kaid / Denari / Goyo
  ['92b315ea4', 1, 0.015], // 215 Wamai / Mute / Smoke
  ['a4c4f934c', 1, 0.4], // 165 Buck
  ['3ea4172a81', 1, 0.01], // 99 Tachanka
  ['92b315e96', 1, 0.01], // 68 Doc / Alibi / Grim
  ['92b315ea0', 1, 0.025], // 18 Buck
  ['92b315eb2', 2, 0.015], // 1884 Mute / Wamai / Smoke
  ['61d06c97a8', 2, 0.011], // 496 Kaid / Goyo / Denari
  ['92b315ea9', 2, 0.01], // 267 Doc / Alibi / Noor
  ['92b315eb1', 2, 0.025], // 193 Buck
  ['3ea4172a82', 2, 0.01], // 25 Tachanka
  ['92b31727d', 3, 0.015], // 577 Mute / Smoke / Wamai
  ['61d06c97fc', 3, 0.01], // 278 Kaid / Sentry / Denari
  ['92b31727b', 3, 0.01], // 41 Pulse / Doc / Grim
  ['92b31727c', 3, 0.025], // 25 Buck
  ['7f1a5c267', 4, 1], // 81
  ['7f1a5c256', 4, 1], // 69
  ['7f1a5c260', 4, 1.22], // 64
  ['61397f6ead', 4, 0.7], // 38
  ['27aeefb30e', 4, 1.5], // 8 Mute
  ['7f1a5c257', 4, 0], // 4
  ['946880d44', 4, 0], // 4
  ['628147e98c', 4, 1], // 1
  ['94688197c', 5, 2.293], // 91
  ['7f1a5c26a', 5, 2.005], // 26
  ['a75ac52fe', 6, 0.7], // 193
  ['7f1a5c26e', 6, 0.6], // 113
  ['108f84dcb1', 6, 0.7], // 52
  ['543d851aba', 6, 0.18], // 21
  ['612412a7f1', 6, 0.7], // 17
  ['7f1a5c26f', 7, 0.08], // 11
  ['f55e49b50', 9, 3], // 434
  ['3922eba95e', 9, 0.5], // 222 Ram / Thatcher / Thermite
  ['9be7fe382', 9, 0], // 203 Thermite / Skopós / Mute
  ['3f78b7d30a', 9, 0.5], // 29 Doc / Jäger / Bandit
  ['9be7fe387', 9, 0], // 14 Denari / Ace / Fenrir
  ['577355c4d7', 9, 0.7], // 9
  ['3f45434745', 9, 0.05], // 8 Ace
  ['37dbd106f9', 9, 0.5], // 4 Grim / Ash
  ['7f1a5c282', 10, 0.173], // 508 Ela / Solid Snake / Thorn
  ['7f1a5c286', 11, 0.953], // 28 Sledge
  ['8d34ebcbe', 12, 0.332], // 7
  ['9be7ea505', 13, 0], // 745 (debris)
  ['9be7c7be6', 15, 0.4], // 4 Hibana
  ['a376aa833', 16, 0.4], // 30
  ['42aa403174', 17, 0.364], // 168 Skopós / Aruni
  ['2b2e724adf', 17, 0.5], // 3 Gridlock
  ['3cda35d68c', 18, 0.838], // 24
  ['9eabf0048', 22, 0.433], // 438 melee (every operator)
  ['54cbc72893', 22, 0.433], // 17 melee (no instigator)
  ['220f3a8b48', 22, 0.433], // 1 Pulse
  ['3643f0902c', 23, 0.2], // 47
  ['4a46d19692', 23, 0.5], // 3
  ['3805a8fef5', 24, 0.1], // 3 Kali
  ['38970ee545', 25, 1.5], // 1 Oryx
  ['4186fa2ef1', 26, 0.1], // 191 Ace
  ['38fd1cf6ee', 27, 0.934], // 221
  ['1b14662c4e', 28, 0.01], // 8 Maestro / Twitch
  ['2418efe317', 29, 0.2], // 232 Maverick
  ['1ffe78791b', 29, 0.2], // 129 Maverick
  ['27efaf08c0', 29, 0.2], // 46 Maverick
  ['42751fb110', 32, 0.05], // 24
  ['446adb3656', 33, 0.01], // 86 Grim / Zofia / Montagne
  ['57b5acef35', 34, 0.1], // 15 Azami / Thorn
  ['592f1a4da1', 36, 0.5], // 51
  ['5c9f2f26cd', 37, 1.286], // 464
];

const DAMAGE_TYPES = new Map<string, DamageType>(
  ROWS.map(([hex, category, radius]) => {
    const uid = BigInt(`0x${hex}`).toString(10);
    return [uid, { uid, category, radius, cause: causeOfCategory(category) }];
  }),
);

/** Damage resource by uid (decimal string, bigint or number); undefined if not in the table. */
export function damageByUid(uid: string | bigint | number): DamageType | undefined {
  return DAMAGE_TYPES.get(typeof uid === 'string' ? uid : BigInt(uid).toString(10));
}

/** Every known damage resource. */
export function damageTypes(): DamageType[] {
  return [...DAMAGE_TYPES.values()];
}
