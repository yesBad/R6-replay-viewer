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
import type { FxSpriteKey, FxSpriteMode, FxSpriteRgb } from '@r6/shared';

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
  /** Keep at most this many frames (default FX_MAX_FRAMES; unit 50 trims sheets to fit the atlas). */
  max?: number;
  /**
   * Maps this sprite stands in for: decoded emitters that draw one of them get this sprite (unit 50; only
   * where the emitter's own map holds no usable image).
   */
  stands?: bigint[];
  /**
   * Unit 52: cut the sheet from this part of the texture first, [u0, v0, u1, v1] (v from the top) — for
   * textures that pack several sheets side by side (the muzzle-flash mesh maps three columns).
   */
  crop?: [number, number, number, number];
  /**
   * Unit 52: effect set whose mesh (binding 7DFEB735 → material 505A2021) maps the sheet: verified there
   * instead of in `effect` (mesh-drawn parts such as the muzzle flash).
   */
  set?: bigint;
  note: string;
}

/**
 * Surface family of a bullet-impact effect (unit 52): the `FX_IMPACT_EFFECTS` families plus the slot-0
 * effects of the decal survey that share a family's look (docs/research/fx.md § How effects are reached).
 */
export function impactFamilyOf(effect: bigint): string | undefined {
  for (const [k, v] of Object.entries(FX_IMPACT_EFFECTS)) if (v === effect) return k;
  return FX_IMPACT_EXTRA[effect.toString()];
}

const FX_IMPACT_EXTRA: Readonly<Record<string, string>> = {
  '27330764835': 'dust',
  '27330806791': 'plaster',
  '27330808890': 'wood',
};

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

/**
 * Effect sets (kind 5903F0D0) whose light the renderer uses, by role (unit 52; chains in
 * docs/research/fx.md § Effect lights): detonation D62F1595 → effect set → FX entity + light entity; the
 * muzzle set is slot 0 of a weapon's muzzle table (weapon item → 7FE5F877 → E261EA92 → 3ADFCF6C →
 * 4FD6E6D3 → A4E78159). Every weapon checked uses the same muzzle light entity (141709032485).
 */
export const FX_EFFECT_SETS: Readonly<Record<string, bigint>> = {
  frag: 755139546n,
  nitro: 13159102487n,
  breach: 2439242220n,
  hardBreach: 285380329407n,
  breachRound: 6798395880n,
  stun: 2439246751n,
  flashPop: 53352485036n,
  emp: 386515701681n,
  fire: 244963865692n,
  smoke: 27012166679n,
  muzzle: 145062899709n,
};

/** The muzzle flash: a mesh (binding 141709239997 → mesh 141709239999) whose material maps this texture. */
export const FX_MUZZLE = {
  texture: 141709239972n,
  mesh: 141709239999n,
  /** Smoke puff effect of the same effect set (the texture is the mesh material's, not an effect's). */
  effect: 145062924182n,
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

/**
 * Player-hit effects (unit 50). Character entities (kind 3ADFCF6C, 28 in the base and on-demand forges)
 * reference the blood-pool decal (k = 92) and the flesh surface response 1041175148 (2FDE1A62), whose
 * response table 541451937 (37D814C2) holds only dark-red effects: slot 0 (the slot every bullet impact
 * uses) → effect set 1480682965 → FX entity 1473888716 → **1473888717**; slot 1 → 1473888552, slots 2 / 4 →
 * 68959184, slot 9 → 2811389683, slot 11 → 30685837137 (via 30685837110). They share the same six emitters
 * (mist, two spray flipbooks, an unseen 1×1 emitter, two droplet emitters) with an [A, R, G, B] table of
 * (1, 0.69, 0, 0) → (0, 0, 0, 0).
 */
export const FX_BLOOD_EFFECTS = {
  hit: 1473888717n,
  slot1: 1473888552n,
  slot2: 68959184n,
  slot9: 2811389683n,
  slot11: 30685837137n,
} as const;

/**
 * Effects whose emitters the library decodes for the renderer (unit 50), by role. Roles are the
 * renderer's: an fx kind (`frag`, `smoke`, …), `impact.<surface>` or `blood`.
 */
export const FX_DECODED_EFFECTS: Readonly<Record<string, bigint>> = {
  frag: FX_GADGET_EFFECTS.frag,
  nitro: FX_GADGET_EFFECTS.nitro,
  breach: FX_GADGET_EFFECTS.breach,
  hardBreach: FX_GADGET_EFFECTS.hardBreach,
  stun: FX_GADGET_EFFECTS.stun,
  flashPop: FX_GADGET_EFFECTS.flashPop,
  smoke: FX_GADGET_EFFECTS.smoke,
  gas: FX_GADGET_EFFECTS.gas,
  emp: FX_GADGET_EFFECTS.emp,
  fire: FX_GADGET_EFFECTS.fire,
  ...Object.fromEntries(Object.entries(FX_IMPACT_EFFECTS).map(([k, v]) => [`impact.${k}`, v])),
  blood: FX_BLOOD_EFFECTS.hit,
};

const G = FX_GADGET_EFFECTS;
const I = FX_IMPACT_EFFECTS;
const B = FX_BLOOD_EFFECTS;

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
    max: 12,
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
    max: 8,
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
    max: 8,
    effect: I.dirt,
    mode: 'variants',
    rgb: 'grey',
    note: 'dirt clods, 4×4',
  },
  // ── unit 50: the player-hit (blood) effect's sheets, white shapes tinted by its dark-red table ──
  {
    key: 'blood.mist',
    max: 8,
    map: 264603169577n,
    effect: B.hit,
    mode: 'flipbook',
    rgb: 'grey',
    note: 'blood mist puff, 8×4 flipbook (BC3), emitter 0 of the hit effect',
  },
  {
    key: 'blood.spray',
    max: 8,
    map: 27470496796n,
    effect: B.hit,
    mode: 'flipbook',
    rgb: 'white',
    note: 'blood spray fan, 6×4 flipbook (BC3), emitter 1',
  },
  {
    key: 'blood.burst',
    max: 8,
    map: 27470481622n,
    effect: B.hit,
    mode: 'flipbook',
    rgb: 'white',
    note: 'blood burst → threads, 6×4 flipbook (BC3), emitter 2',
  },
  {
    key: 'blood.drops',
    grid: [2, 2],
    map: 991658654n,
    stands: [263565666956n],
    effect: B.slot9,
    mode: 'variants',
    rgb: 'color',
    note: 'dark-red droplet clusters, 2×2 (BC1); from the slot-9 sibling effect, because the hit effect draws its droplet emitters with a near-empty map (263565666956, one lit pixel)',
  },
  // ── unit 50: sheets the decoded gadget emitters draw that unit 42 had no role for ──
  {
    key: 'fx.fireSmoke',
    map: 13158906119n,
    effect: G.frag,
    mode: 'flipbook',
    rgb: 'grey',
    max: 8,
    note: 'small fire burst → rising smoke column, 9×9 flipbook (BC3); frag, nitro, breach and EMP emitters',
  },
  {
    key: 'fx.wisp',
    map: 3192013401n,
    effect: G.frag,
    mode: 'flipbook',
    rgb: 'grey',
    max: 8,
    note: 'thin streaky smoke, 4×4 (BC3); the frag slow white → grey smoke emitter',
  },
  {
    key: 'fx.ball',
    map: 835237263n,
    effect: G.nitro,
    mode: 'flipbook',
    rgb: 'grey',
    max: 8,
    note: 'white fireball → dark smoke, 8×8 (BC3); the nitro main emitter',
  },
  {
    key: 'fx.puff',
    map: 3734775768n,
    effect: G.nitro,
    mode: 'flipbook',
    rgb: 'grey',
    max: 8,
    note: 'dense smoke puff → wisps, 10×10 (BC3); the nitro smoke emitter',
  },
  {
    key: 'fx.glitter',
    map: 1453207145n,
    effect: G.nitro,
    mode: 'variants',
    rgb: 'white',
    max: 4,
    note: 'sparse bright specks, 4×4 (BC3); the nitro spark emitter',
  },
  {
    key: 'fx.soot',
    map: 16953877336n,
    effect: G.stun,
    mode: 'flipbook',
    rgb: 'grey',
    max: 4,
    note: 'smoke puffs, 4×4 (BC3); the stun grenade black puff emitter',
  },
  {
    key: 'fx.flare',
    map: 2225895920n,
    effect: G.stun,
    mode: 'variants',
    rgb: 'color',
    grid: [2, 2],
    note: 'white-hot spark flares, 2×2 (shape in alpha); the stun flash and the EMP pop (the frag-family flare emitters carry no lifetime or colour, see decoded.ts)',
  },
  {
    key: 'fx.arc',
    map: 9472197961n,
    effect: G.emp,
    mode: 'flipbook',
    rgb: 'color',
    grid: [4, 4],
    max: 8,
    note: 'blue electric arcs, 4×4 played at 5 frames/s; the EMP arc emitter',
  },
  // ── unit 52: sheets the full atlas had no room for (sub-emitters, impact puffs) ──
  {
    key: 'fx.tendril',
    map: 12136488728n,
    effect: G.frag,
    mode: 'flipbook',
    rgb: 'grey',
    grid: [3, 6],
    note: 'smoke tendril, 3×6 flipbook; the trail smoke the frag and nitro carriers spawn (frag E14, nitro E17)',
  },
  {
    key: 'fx.glassDust',
    map: 365593146955n,
    effect: I.glass,
    mode: 'flipbook',
    rgb: 'grey',
    grid: [8, 4],
    note: 'glass-hit dust, 8×4 flipbook (glass impact E2, E4)',
  },
  {
    key: 'fx.glassPuff',
    map: 365593146985n,
    effect: I.glass,
    mode: 'flipbook',
    rgb: 'grey',
    grid: [4, 4],
    note: 'glass-hit puff, 4×4 flipbook (glass impact E3)',
  },
  {
    key: 'fx.snowPuff',
    map: 33126765107n,
    effect: I.snow,
    mode: 'flipbook',
    rgb: 'grey',
    grid: [6, 3],
    note: 'snow-hit puff, 6×3 flipbook (snow impact E1)',
  },
  {
    key: 'fx.snowDust',
    map: 178419125n,
    effect: I.snow,
    mode: 'flipbook',
    rgb: 'grey',
    grid: [8, 4],
    note: 'snow-hit dust, 8×4 flipbook (snow impact E3)',
  },
  {
    key: 'fx.dirtSpeck',
    map: 3232340712n,
    effect: I.dirt,
    mode: 'variants',
    rgb: 'grey',
    grid: [1, 1],
    note: 'dirt-hit speck, one frame (dirt impact E1)',
  },
  // the muzzle-flash mesh's three parts, cut by the mesh's UVs: side flames (two crossed planes along the
  // barrel, u 0–0.488), small flames (u 0.491–0.763) and the front star (u 0.736–0.977); 8 variant rows
  {
    key: 'fx.muzzleSide',
    map: FX_MUZZLE.texture,
    effect: FX_MUZZLE.effect,
    set: FX_EFFECT_SETS.muzzle,
    mode: 'variants',
    rgb: 'color',
    grid: [1, 8],
    crop: [0, 0, 0.488, 1],
    rotate: true,
    note: 'muzzle flash side flame (mesh planes 0.70 × 0.48 m along the barrel), 8 variants',
  },
  {
    key: 'fx.muzzleMid',
    map: FX_MUZZLE.texture,
    effect: FX_MUZZLE.effect,
    set: FX_EFFECT_SETS.muzzle,
    mode: 'variants',
    rgb: 'color',
    grid: [1, 8],
    crop: [0.491, 0, 0.763, 1],
    note: 'muzzle flash small flames (mesh planes ≈ 0.35 m), 8 variants',
  },
  {
    key: 'fx.muzzleStar',
    map: FX_MUZZLE.texture,
    effect: FX_MUZZLE.effect,
    set: FX_EFFECT_SETS.muzzle,
    mode: 'variants',
    rgb: 'color',
    grid: [1, 8],
    crop: [0.736, 0, 0.977, 1],
    note: 'muzzle flash front star (mesh plane 0.59 m square across the barrel), 8 variants',
  },
];
