/**
 * Effect catalogue (unit 42): effect kinds, the gadget name → effect mapping and the device → effect
 * resolution (name first, then the forge-generated asset table, else unknown → generic when the replay
 * records an explosion).
 *
 * Gadget kinds mirror `GadgetFx` in packages/forge/src/fx/archetypes.ts (keep the two in sync).
 */
import type { DeviceTrack } from '@r6/shared';
import { KNOWN_GADGET_ASSETS } from './knownAssets';

export type GadgetFxKind =
  | 'frag'
  | 'impact'
  | 'nitro'
  | 'claymore'
  | 'breach'
  | 'hardBreach'
  | 'breachRound'
  | 'cluster'
  | 'pellet'
  | 'smallBlast'
  | 'smoke'
  | 'microSmoke'
  | 'gas'
  | 'stun'
  | 'flashPop'
  | 'emp'
  | 'fire'
  | 'fireSpan'
  | 'volcan'
  | 'thermite'
  | 'concussion'
  | 'none';

/** Every effect the system draws (gadget families plus gameplay effects). */
export type FxKind =
  | Exclude<GadgetFxKind, 'none'>
  | 'none'
  | 'bomb'
  | 'generic'
  | 'sparks'
  | 'impactPuff'
  | 'blood'
  | 'debris';

/** How a device placement turns into an effect. */
export type FxTrigger =
  /** at the despawn (detonation) time, at the resting position */
  | 'despawn'
  /** claymore: an explosion when someone is hurt next to it, else a destroyed-gadget spark */
  | 'despawnIfHarm'
  /** burns from rest (or ignition) to despawn */
  | 'span'
  | 'none';

export const TRIGGER: Record<FxKind, FxTrigger> = {
  frag: 'despawn',
  impact: 'despawn',
  nitro: 'despawn',
  claymore: 'despawnIfHarm',
  breach: 'despawn',
  hardBreach: 'despawn',
  breachRound: 'despawn',
  cluster: 'despawn',
  pellet: 'despawn',
  smallBlast: 'despawn',
  smoke: 'despawn',
  microSmoke: 'despawn',
  gas: 'despawn',
  stun: 'despawn',
  flashPop: 'despawn',
  emp: 'despawn',
  fire: 'despawn',
  fireSpan: 'span',
  volcan: 'despawn',
  thermite: 'span',
  concussion: 'despawn',
  none: 'none',
  bomb: 'none',
  generic: 'none',
  sparks: 'none',
  impactPuff: 'none',
  blood: 'none',
  debris: 'none',
};

/**
 * Seconds an effect stays visible after it starts (span effects add their span). Smoke / gas / fire
 * lifetimes are estimates of the in-game durations (≈ 10 s of cover, then dissipating); the replay only
 * records the detonation.
 */
export const DURATION: Record<FxKind, number> = {
  frag: 6,
  impact: 5,
  nitro: 6.5,
  claymore: 5,
  breach: 6,
  hardBreach: 7,
  breachRound: 4.5,
  cluster: 3.5,
  pellet: 3,
  smallBlast: 3.5,
  smoke: 14.5,
  microSmoke: 9,
  gas: 11.5,
  stun: 3.2,
  flashPop: 2,
  emp: 1.6,
  fire: 10.5,
  fireSpan: 1.5,
  volcan: 11,
  thermite: 2.5,
  concussion: 2.5,
  none: 0,
  bomb: 9,
  generic: 3,
  sparks: 1.2,
  impactPuff: 1.6,
  blood: 1.05,
  debris: 4.5,
};

/** Fill order under the particle caps: gameplay-relevant clouds first, transient puffs last. */
export const PRIORITY: Record<FxKind, number> = {
  smoke: 0,
  microSmoke: 0,
  gas: 1,
  bomb: 2,
  frag: 2,
  nitro: 2,
  hardBreach: 2,
  breach: 2,
  claymore: 2,
  impact: 2,
  stun: 2,
  emp: 3,
  flashPop: 3,
  breachRound: 3,
  cluster: 3,
  pellet: 3,
  smallBlast: 3,
  concussion: 3,
  generic: 3,
  fire: 4,
  fireSpan: 4,
  volcan: 4,
  thermite: 4,
  debris: 5,
  sparks: 6,
  blood: 7,
  impactPuff: 8,
  none: 9,
};

/** Normalised gadget name → effect. Accepts replay keys (`frag_grenade`) and display names. */
export function fxForName(name: string | undefined): FxKind | undefined {
  if (!name) return undefined;
  const n = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_');
  const has = (...w: string[]) => w.some((x) => n.includes(x));
  if (has('impact_emp', 'emp_grenade', 'mko_emp') || n === 'emp') return 'emp';
  if (has('micro_smoke')) return 'microSmoke';
  if (has('gas', 'toxic')) return 'gas';
  if (has('smoke')) return 'smoke';
  if (has('frag')) return 'frag';
  if (has('candela')) return 'flashPop';
  if (has('stun', 'flash')) return 'stun';
  if (has('cluster')) return 'cluster';
  if (has('hard_breach', 'hardbreach')) return 'hardBreach';
  if (has('breaching_round', 'breach_round')) return 'breachRound';
  if (has('breach')) return 'breach';
  if (has('claymore')) return 'claymore';
  if (has('nitro', 'c4')) return 'nitro';
  if (has('impact')) return 'impact';
  if (has('exothermic', 'thermite')) return 'thermite';
  if (has('volcan')) return 'volcan';
  if (has('asphyxiating', 'incendiary', 'shumikha', 'fire')) return 'fire';
  if (has('grzmot', 'concussion')) return 'concussion';
  if (has('kairos', 'pellet')) return 'pellet';
  // non-explosive device keys of the replay decoder
  if (has('drone', 'camera', 'black_eye', 'defuser')) return 'none';
  if (has('lance', 'grenade', 'explosive')) return 'smallBlast';
  return undefined;
}

/** Fields other units may add to a device track (unit 36: forge-resolved names). */
interface DeviceNames {
  assetUid?: string;
  gadgetName?: string;
  assetName?: string;
}

/**
 * Effect of a device placement: the forge asset table first (resolved through the gadget archetypes, so it is
 * more specific than names: Ying's Candela launcher is `none`, its bomblets flash), then its gadget name(s).
 * Undefined = unknown (the caller degrades to a generic effect when the replay records an explosion for it).
 */
export function fxForDevice(d: Pick<DeviceTrack, 'gadget' | 'kind'> & DeviceNames): FxKind | undefined {
  if (d.assetUid) {
    const k = KNOWN_GADGET_ASSETS[d.assetUid];
    if (k) return k;
  }
  for (const n of [d.gadgetName, d.assetName, d.gadget]) {
    const k = fxForName(n);
    if (k) return k;
  }
  if (d.kind === 'drone' || d.kind === 'camera' || d.kind === 'blackEye') return 'none';
  return undefined;
}

/**
 * Impact decal type (misc `impact` `data.type`, unit 04: the low dword of the decal definition uid, unit
 * 41) → surface family of the impact puff (sprites and colour). `dust` is concrete / stone / generic.
 *
 * From the game's own impact chain (unit 44, docs/research/fx.md): decal definition 65F6B5B2 ← decal set
 * 4414BA06 ← surface response 2FDE1A62 → response table 37D814C2, slot 0 (bullet) → effect set → particle
 * effect 94329D73. Each family is named after that effect's textures: chips + beige dust (27330764500 →
 * dust), splinters (27330765170 / 27330808890 → wood), spark streaks and bursts (27330806409 → metal),
 * glass cracks (303828992699 → glass), white plaster puffs (108749797806 / 27330806791 → plaster), leaves
 * (26357014368 → foliage), spray and splash (27330809903 → water), snow puffs (33126764453 → snow), dirt
 * clods (95547423630 → dirt). Several types have responses on more than one surface; the family is the
 * majority over the 271 (type, response) pairs found, except 4D7F5F43 (a glass-shatter decal: glass although its decal
 * set is shared with wood) and 4D7F5F69 (a dirt-brown decal: dirt although most maps use chips).
 */
export type Surface = 'dust' | 'wood' | 'metal' | 'glass' | 'dirt' | 'plaster' | 'foliage' | 'water' | 'snow';

export const IMPACT_SURFACES: Record<string, Surface> = {
  '4D7F5F08': 'wood',
  '4D7F5F09': 'wood',
  '4D7F5F1B': 'snow',
  '4D7F5F20': 'plaster',
  '4D7F5F21': 'plaster',
  '4D7F5F22': 'plaster',
  '4D7F5F30': 'plaster',
  '4D7F5F31': 'plaster',
  '4D7F5F32': 'plaster',
  '4D7F5F43': 'glass',
  '4D7F5F44': 'wood',
  '4D7F5F45': 'wood',
  '4D7F5F46': 'wood',
  '4D7F5F49': 'metal',
  '4D7F5F4A': 'metal',
  '4D7F5F4E': 'metal',
  '4D7F5F5B': 'water',
  '4D7F5F5C': 'water',
  '4D7F5F5D': 'water',
  '4D7F5F63': 'foliage',
  '4D7F5F64': 'foliage',
  '4D7F5F65': 'foliage',
  '4D7F5F69': 'dirt',
  // elongated holes (k = 88) on metal: same spark effect 27330806409
  '9C07E3D9': 'metal',
  // every other bullet type (4D7F5EFC–EFE, …0C–0E, 12–16, 26, 2A, 2E, 36, 3A, 3E, 40–42, 52, 56): chips + dust
};

export function surfaceOf(type: string | number | undefined): Surface {
  if (type === undefined) return 'dust';
  return IMPACT_SURFACES[String(type).toUpperCase()] ?? 'dust';
}
