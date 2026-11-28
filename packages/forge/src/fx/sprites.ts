/**
 * Which game texture plays which particle role (unit 44). Every entry names the particle effect (kind
 * 94329D73) it was taken from; the library build re-reads that effect and records whether it still
 * references the map (`verified`), so the table is checked against the install on every build. Found by:
 *
 *  - gadgets: BFS from the gadget assets (unit 42's archetypes) over references including uids < 2^32:
 *    asset → appearance 7FE5F877 → E261EA92 → projectile entity 3ADFCF6C → detonation D62F1595 → effect
 *    set 5903F0D0 → FX entity 3ADFCF6C → effect 94329D73 (frag 758322989, fire 280337413708, smoke
 *    grenade 66515273410, stun 261875500, nitro 3843548757, …);
 *  - bullet impacts: decal definition 65F6B5B2 (the replay's impact type) ← decal set 4414BA06 ←
 *    surface response 2FDE1A62 → response table 37D814C2 slot 0 → effect set 5903F0D0 → FX entity →
 *    effect (concrete 27330764500, wood 27330765170, metal 27330806409, …).
 *
 * Roles follow unit 42's procedural tiles (`smoke`, `flame`, …); the sheets were looked at one by one
 * (docs/research/fx.md has the contact sheets' descriptions). `grid` is only given where the detector
 * needs help; otherwise `detectGrid` finds it.
 */
import type { FxSpriteKey, FxSpriteMode, FxSpriteRgb } from '../../../shared/src/contracts/fx';

export interface FxSpriteSpec {
  key: FxSpriteKey;
  /** TextureMap uid of the sheet. */
  map: bigint;
  /** Effect (kind 94329D73) that references it. */
  effect: bigint;
  mode: FxSpriteMode;
  rgb: FxSpriteRgb;
  /** Sheet grid [columns, rows] when the detector is not trusted for this sheet. */
  grid?: [number, number];
  /** Flipbooks: play only the first `frames` frames (in play order) of the sheet. */
  frames?: number;
  /** Rotate a quarter turn (horizontal streak sheets → the long axis along the cell's v). */
  rotate?: boolean;
  note: string;
}

/** Effects the gadget recipes come from (research data; see docs/research/fx.md). */
export const FX_GADGET_EFFECTS = {
  frag: 758322989n,
  nitro: 3843548757n,
  breach: 27735290491n,
  hardBreach: 285380328817n,
  stun: 261875500n,
  flashPop: 57476737950n,
  smoke: 66515273410n,
  gas: 149135582140n,
  emp: 381724120543n,
  fire: 280337413708n,
  bounce: 243110757526n,
} as const;

/** Bullet-impact effect per surface family (slot 0 of the surface response's table). */
export const FX_IMPACT_EFFECTS = {
  dust: 27330764500n,
  wood: 27330765170n,
  metal: 27330806409n,
  glass: 303828992699n,
  plaster: 108749797806n,
  foliage: 26357014368n,
  water: 27330809903n,
  snow: 33126764453n,
  dirt: 95547423630n,
} as const;

const G = FX_GADGET_EFFECTS;
const I = FX_IMPACT_EFFECTS;

export const FX_SPRITE_TABLE: readonly FxSpriteSpec[] = [
  // ── replacements for unit 42's procedural tiles ──
  {
    key: 'smoke',
    map: 3117336035n,
    effect: G.frag,
    mode: 'flipbook',
    rgb: 'grey',
    note: 'smoke puff growing from thin wisps to a full puff, 8×4 flipbook (BC3); the most shared effect texture (230 effect references)',
  },
  {
    key: 'cloud',
    map: 45416147883n,
    effect: G.smoke,
    mode: 'variants',
    rgb: 'grey',
    note: 'smoke grenade cloud puffs, 8×4 (white RGB, shape in alpha)',
  },
  {
    key: 'flame',
    map: 918029180n,
    effect: G.fire,
    mode: 'flipbook',
    rgb: 'color',
    note: 'fire tongues, 8×4 flipbook in colour (orange)',
  },
  {
    key: 'fireball',
    map: 845085680n,
    effect: G.frag,
    mode: 'flipbook',
    rgb: 'color',
    // 8 × 8 frames of 64 px (every row border is empty), but only the bottom two rows hold the fireball
    // (coverage 0.04 → 0.36 → 0.03); rows 0–5 are faint remnants (≤ 0.02) the recipe's own smoke layers
    // already draw, and they fail the detector's half-filled rule (it would pick 8 × 4: two frames per cell)
    grid: [8, 8],
    frames: 16,
    note: 'frag fireball flipbook, 8×8 (first 16 frames), BC1 without alpha (drawn additively: brightness = coverage)',
  },
  {
    key: 'glow',
    map: 1078766403n,
    effect: G.frag,
    mode: 'variants',
    rgb: 'white',
    note: 'soft round glows, 2×2 with three cells used (BC1)',
  },
  {
    key: 'star',
    map: 63030207n,
    effect: G.bounce,
    mode: 'variants',
    rgb: 'white',
    note: 'four-ray star flash (grenade bounce sparks), BC1',
  },
  {
    key: 'petal',
    map: 2638406842n,
    effect: 1077435804n,
    mode: 'variants',
    rgb: 'white',
    rotate: true,
    note: 'tapered streak, 128×32, rotated so it runs along the particle streak',
  },
  {
    key: 'debris',
    map: 3117347197n,
    effect: G.frag,
    mode: 'variants',
    rgb: 'grey',
    note: 'flat shards and fragments, 4×2',
  },
  {
    key: 'ring',
    map: 38859515n,
    effect: G.frag,
    mode: 'variants',
    rgb: 'white',
    note: 'soft shock ring; the RGB is a packed mask (red), the shape is in alpha',
  },
  {
    key: 'dust',
    map: 27330867958n,
    effect: I.dust,
    mode: 'flipbook',
    rgb: 'grey',
    note: 'bullet impact dust puff, 4×4 flipbook (concrete / generic impacts)',
  },
  {
    key: 'wisp',
    map: 2441411061n,
    effect: G.stun,
    mode: 'variants',
    rgb: 'grey',
    note: 'thin rising smoke trails, 4×1',
  },
  {
    key: 'arc',
    map: 2441411140n,
    effect: G.nitro,
    mode: 'variants',
    rgb: 'white',
    note: 'electric arcs, 4×1',
  },
  {
    key: 'spark',
    map: 1513096709n,
    effect: I.metal,
    mode: 'variants',
    rgb: 'white',
    rotate: true,
    note: 'spark streak 128×32 (BC1), rotated along the streak',
  },
  {
    key: 'sparkBurst',
    map: 21325288081n,
    effect: I.metal,
    mode: 'variants',
    rgb: 'white',
    note: 'spark bursts, 2×2 (three used)',
  },
  // ── bullet impacts by surface family ──
  {
    key: 'impact.dust.debris',
    map: 2183825301n,
    effect: I.dust,
    mode: 'variants',
    rgb: 'grey',
    note: 'concrete chips, 2×2',
  },
  {
    key: 'impact.wood.debris',
    map: 534335550n,
    effect: I.wood,
    mode: 'variants',
    rgb: 'color',
    note: 'brown wood splinters, 2×2 (BC1)',
  },
  {
    key: 'impact.metal.debris',
    map: 1214958085n,
    effect: I.metal,
    mode: 'variants',
    rgb: 'grey',
    note: 'smooth metal chunks, 2×2',
  },
  {
    key: 'impact.metal.dust',
    map: 3117347178n,
    effect: I.metal,
    mode: 'variants',
    rgb: 'grey',
    note: 'motion-blurred grey chips, 4×2',
  },
  {
    key: 'impact.glass.debris',
    map: 3634951035n,
    effect: 410388100913n,
    mode: 'variants',
    rgb: 'white',
    note: 'glass shards, 2×2 (BC1)',
  },
  {
    key: 'impact.glass.dust',
    map: 98929785398n,
    effect: I.glass,
    mode: 'variants',
    rgb: 'grey',
    note: 'fine glass splinters, 2×2',
  },
  {
    key: 'impact.plaster.dust',
    map: 4445565642n,
    effect: I.plaster,
    mode: 'variants',
    rgb: 'grey',
    note: 'white plaster / drywall puffs, 2×2',
  },
  {
    key: 'impact.foliage.debris',
    map: 3488029220n,
    effect: I.foliage,
    mode: 'variants',
    rgb: 'color',
    note: 'leaves, 2×2 (BC1)',
  },
  {
    key: 'impact.water.dust',
    map: 3232340703n,
    effect: I.water,
    mode: 'flipbook',
    rgb: 'grey',
    note: 'water spray, 8×4 flipbook',
  },
  {
    key: 'impact.water.debris',
    map: 46454940750n,
    effect: I.water,
    mode: 'variants',
    rgb: 'grey',
    note: 'water splash crown',
  },
  {
    key: 'impact.snow.dust',
    map: 2441411104n,
    effect: I.snow,
    mode: 'variants',
    rgb: 'grey',
    note: 'snow puffs, 2×2',
  },
  {
    key: 'impact.dirt.debris',
    map: 68959984n,
    effect: I.dirt,
    mode: 'variants',
    rgb: 'grey',
    note: 'dirt clods, 4×4',
  },
];
