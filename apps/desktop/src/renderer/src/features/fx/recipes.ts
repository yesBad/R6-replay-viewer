/**
 * Effect recipes (unit 42): each kind is a few particle layers with closed-form motion, a light curve and
 * optional smoke-cloud / blind parameters. Numbers are tuned by eye against the game's look (short white
 * muzzle stars, orange frag fireball with grey-brown smoke, a dense white smoke grenade cloud that fills a
 * room for ~10 s, yellow-green gas, white stun flash). They are art parameters, not replay data.
 *
 * Unit 50: when the game's fx library is loaded, the recipes of the effects whose emitters it decodes
 * (decoded.ts) replace these per kind (`setDecodedRecipes`); `recipeOf` returns the decoded recipe
 * then, and these estimates otherwise (no library, or kinds the library does not decode).
 */
import type { FxKind, Surface } from './catalog';

export type RGB = readonly [number, number, number];
export type Range = readonly [number, number];

/** Atlas tiles (atlas.ts). */
export const TILE = {
  smoke: [0, 3] as Range,
  flame: [4, 5] as Range,
  fireball: [6, 6] as Range,
  glow: [7, 7] as Range,
  star: [8, 8] as Range,
  petal: [9, 9] as Range,
  debris: [10, 10] as Range,
  ring: [11, 11] as Range,
  dust: [12, 13] as Range,
  wisp: [14, 14] as Range,
  arc: [15, 15] as Range,
};

export type Dir = 'sphere' | 'hemi' | 'normal' | 'up' | 'ring';

export interface Layer {
  tiles: Range;
  /** 0 = alpha blended (occludes), 1 = additive light. */
  add: number;
  /** 0..1 scene lighting applied (smoke, dust); 0 for emissive layers. */
  lit: number;
  count: number;
  /** 'burst' = all particles once; 'loop' = respawn every `life` while the event's span lasts. */
  emit: 'burst' | 'loop';
  delay: Range;
  life: Range;
  speed: Range;
  dir: Dir;
  /** Cone half-angle (rad) for 'normal' / 'up'. */
  spread: number;
  /** Velocity damping (1/s). */
  drag: number;
  /** Vertical acceleration (m/s², + = buoyant). */
  accel: number;
  /** Spawn offset radius (m). */
  offset: Range;
  size: Range;
  /** End size multiplier. */
  grow: number;
  /** > 0: streak along the velocity, length = |v|·stretch. */
  stretch: number;
  fadeIn: number;
  /** Fraction of life when the fade-out starts. */
  fadeOut: number;
  alpha: number;
  color0: RGB;
  color1: RGB;
  spin: number;
  /** Keep above the ground. */
  floor: boolean;
  /**
   * Game sprite to use instead of the tile's role when the sprite library has it (unit 44, sprites.ts);
   * `tiles` stays the procedural fallback.
   */
  key?: string;
  /** Only emitted for impacts on these surfaces (e.g. sparks on metal). */
  surfaces?: readonly Surface[];
  // ── unit 50: decoded game emitters (decoded.ts) ──
  /** Colour over life, [A, R, G, B] × n samples over u ∈ [0, 1]: replaces color0/1 and the fades. */
  lut?: Float32Array;
  /** RGB scale on `lut` (the emitter's colour factor on additive layers). */
  lutScale?: number;
  /** Absolute size, [x base, x range, y base, y range] × n samples (m, × recipe scale), over life or `sizeSpan`. */
  sizeCurve?: Float32Array;
  /** `sizeCurve` spans particle age 0 … sizeSpan s (held after) instead of the life fraction. */
  sizeSpan?: number;
  /** Height / width of constant-size particles (default 1). */
  aspect?: number;
  /** Sheet frames: over life (default), at `fps` frames per s, or one random frame per particle. */
  frame?: 'life' | 'fps' | 'random';
  fps?: number;
  /** Emitter offset along the up axis / the surface normal (m). */
  lift?: number;
  /** Provenance of a decoded layer: `<effect uid>/E<emitter>`. */
  src?: string;
  // ── unit 52: sub-emitters ──
  /** A carrier: its particles are not drawn, they only move the sub-emitters they spawn. */
  hidden?: boolean;
  /**
   * A sub-emitter: spawned by the particles of layer `layer` (same recipe) — `count` per event, on death
   * (type 1) or during life (type 2, every `interval` s from birth, once at birth when 0) — starting where
   * the parent is, along its direction (`inherit`) or in this layer's cone around it.
   */
  parent?: { layer: number; type: number; count: number; interval: number; inherit: boolean };
}

export interface CloudSpec {
  tiles: Range;
  /** Game sprite for the puffs (default `cloud`: the smoke grenade's own puff sheet). */
  key?: string;
  color: RGB;
  count: number;
  /** Horizontal radius / height of the settled cloud (m). */
  radius: number;
  height: number;
  /** Seconds for the outermost puffs to reach their place. */
  expand: number;
  /** Seconds the cloud holds before dissipating (± jitter, outer puffs first). */
  hold: number;
  fade: number;
  size: Range;
  alpha: number;
  lit: number;
  /**
   * Unit 59: the effect set's fade over the event's age (key times s, values 0..1; the smoke grenade: in over
   * 0.94 s, out from 12.0 to 14.0 s); replaces the estimated fade-in and the staggered fade-out (`hold`, `fade`).
   */
  envelope?: { t: number[]; v: number[] };
  /** Unit 59: scale of the estimated drift, rise, breathing and spin (default 1; 0: the game's still puffs). */
  drift?: number;
}

export interface LightSpec {
  peak: number;
  color: RGB;
  /** Rise (s), exponential decay constant (s) and cut-off (s). */
  rise: number;
  decay: number;
  dur: number;
  /** Flicker amplitude 0..1 (fires). Loop lights last for the event span. */
  flicker: number;
  radius: number;
  /**
   * Unit 52: the effect set's intensity curve (key times s, values normalised to peak 1); replaces
   * rise / decay, and `dur` is its last key above 0.
   */
  curve?: { t: number[]; v: number[] };
  /** Provenance of a decoded light: `<effect set uid>/<light entity uid>`. */
  src?: string;
  /**
   * Unit 59: the game's peak luminous intensity (cd), from the light entity and the set's multiplier. With
   * map lighting it replaces `peak`: cd × the map's lamp scale (LAMP_GI_PER_LUX) × the exposure.
   */
  cd?: number;
}

export interface BlindSpec {
  /** Full exposure within `near` m, none beyond `far` m (with line of sight). */
  near: number;
  far: number;
  /** Full white for `hold` s at full exposure, then fades with time constant `fade`. */
  hold: number;
  fade: number;
  max: number;
  /**
   * Unit 59: the screen set's white-out over the age (key times s, values 0..1); replaces the hold and the
   * exponential fade.
   */
  curve?: { t: number[]; v: number[] };
}

export interface Recipe {
  layers: Layer[];
  cloud?: CloudSpec;
  light?: LightSpec;
  blind?: BlindSpec;
  /**
   * Unit 52: emission of a mesh effect (the muzzle flash), linear RGB: the mesh material's emissive colour ×
   * intensity × opacity.
   */
  tint?: RGB;
  /** Size / speed scale applied to all layers. */
  scale: number;
}

/** A layer with defaults for everything not given. */
export const L = (p: Partial<Layer> & Pick<Layer, 'tiles' | 'count'>): Layer => ({
  add: 0,
  lit: 1,
  emit: 'burst',
  delay: [0, 0],
  life: [1, 1],
  speed: [0, 0],
  dir: 'sphere',
  spread: 0.5,
  drag: 0,
  accel: 0,
  offset: [0, 0],
  size: [1, 1],
  grow: 1,
  stretch: 0,
  fadeIn: 0.05,
  fadeOut: 0.5,
  alpha: 1,
  color0: [1, 1, 1],
  color1: [1, 1, 1],
  spin: 0,
  floor: false,
  ...p,
});

export const COLOR = {
  smoke: [0.8, 0.8, 0.78] as RGB,
  dust: [0.56, 0.51, 0.45] as RGB,
  blastSmoke0: [0.2, 0.19, 0.18] as RGB,
  blastSmoke1: [0.47, 0.45, 0.42] as RGB,
  fireCore: [7, 3.6, 1.3] as RGB,
  fireEdge: [1.25, 0.32, 0.05] as RGB,
  flash: [6, 5, 3.8] as RGB,
  spark: [9, 4.6, 1.4] as RGB,
  sparkEnd: [2.6, 0.6, 0.08] as RGB,
  emp: [2.2, 4.6, 10] as RGB,
  gas: [0.66, 0.7, 0.33] as RGB,
  blood: [0.3, 0.015, 0.015] as RGB,
  debris: [0.11, 0.1, 0.09] as RGB,
} as const;

/**
 * Impact dust colour per surface. From the impact effects' colour-over-life tables where they give one
 * (unit 44, `fx effect <uid>`): concrete, plaster and wood share the beige dust table (0.741, 0.694, 0.620)
 * → (0.773, 0.725, 0.647) of 27330764500 / 108749797806 / 27330765170; water 0.892 grey (27330809903);
 * foliage 0.749 grey (26357014368); snow white (33126764453); dirt a red-brown (0.757, 0.506, 0.506) →
 * (0.331, 0.070, 0.104) (95547423630). Wood is warmed a little towards its splinters' colour and metal /
 * glass (no dust table) are the mean colour of their chip sprites — those three are interpretation.
 */
export const SURFACE_DUST: Record<Surface, RGB> = {
  dust: [0.75, 0.7, 0.63],
  wood: [0.7, 0.6, 0.47],
  metal: [0.5, 0.5, 0.51],
  glass: [0.82, 0.86, 0.9],
  dirt: [0.52, 0.36, 0.3],
  plaster: [0.86, 0.85, 0.82],
  foliage: [0.62, 0.64, 0.52],
  water: [0.82, 0.86, 0.89],
  snow: [0.95, 0.96, 0.98],
};

/**
 * Impact debris tint per surface. The game's chips / shards are greyscale shaded sprites (tinted here)
 * except wood splinters and leaves, which carry their own colour (the tint is then neutral).
 */
export const SURFACE_DEBRIS: Record<Surface, RGB> = {
  dust: [0.5, 0.47, 0.43],
  wood: [0.75, 0.75, 0.75],
  metal: [0.36, 0.36, 0.38],
  glass: [0.85, 0.9, 0.95],
  dirt: [0.3, 0.24, 0.18],
  plaster: [0.78, 0.77, 0.74],
  foliage: [0.75, 0.75, 0.75],
  water: [0.8, 0.84, 0.88],
  snow: [0.92, 0.93, 0.95],
};

/** Spark colour over life of the metal impact (27330806409's table: (1, 0.494, 0.243) → black), HDR. */
export const SPARK = { color0: [8, 3.95, 1.94] as RGB, color1: [1.5, 0.5, 0.05] as RGB };

// ── blasts ──

function blast(scale: number, o: { fire?: number; smoke?: number; light?: number } = {}): Recipe {
  const fire = o.fire ?? 1;
  const smoke = o.smoke ?? 1;
  return {
    scale,
    layers: [
      L({
        tiles: TILE.star,
        count: 1,
        add: 1,
        lit: 0,
        life: [0.07, 0.09],
        size: [3.2 * fire, 3.6 * fire],
        grow: 1.3,
        fadeIn: 0,
        fadeOut: 0.2,
        color0: COLOR.flash,
        color1: COLOR.fireCore,
        spin: 1,
      }),
      L({
        tiles: TILE.fireball,
        count: 7,
        add: 1,
        lit: 0,
        delay: [0, 0.03],
        life: [0.14, 0.3],
        speed: [1.5, 4],
        drag: 6,
        accel: 2,
        offset: [0, 0.3],
        size: [1.0 * fire, 1.7 * fire],
        grow: 1.9,
        fadeIn: 0.04,
        fadeOut: 0.3,
        color0: [2.5, 1.05, 0.3],
        color1: COLOR.fireEdge,
        spin: 3,
      }),
      L({
        tiles: TILE.glow,
        count: 26,
        add: 1,
        lit: 0,
        life: [0.25, 0.75],
        speed: [7, 17],
        dir: 'hemi',
        drag: 1.4,
        accel: -9.8,
        size: [0.035, 0.06],
        stretch: 0.045,
        fadeIn: 0,
        fadeOut: 0.55,
        color0: COLOR.spark,
        color1: COLOR.sparkEnd,
        floor: true,
      }),
      L({
        tiles: TILE.debris,
        count: 18,
        life: [0.9, 1.6],
        speed: [3.5, 9],
        dir: 'hemi',
        drag: 0.8,
        accel: -9.8,
        size: [0.04, 0.11],
        fadeIn: 0,
        fadeOut: 0.85,
        color0: COLOR.debris,
        color1: COLOR.debris,
        spin: 12,
        floor: true,
      }),
      L({
        tiles: TILE.smoke,
        count: Math.round(14 * smoke),
        delay: [0.02, 0.15],
        life: [2.6, 4.4],
        speed: [0.8, 2.6],
        drag: 1.8,
        accel: 0.35,
        offset: [0, 0.4],
        size: [1.2, 2.0],
        grow: 2.4,
        fadeIn: 0.04,
        fadeOut: 0.35,
        alpha: 0.78,
        color0: COLOR.blastSmoke0,
        color1: COLOR.blastSmoke1,
        spin: 0.6,
        floor: true,
      }),
      L({
        tiles: TILE.dust,
        count: 10,
        life: [1.2, 2.1],
        speed: [3, 6],
        dir: 'ring',
        drag: 2.2,
        accel: 0.1,
        offset: [0.1, 0.3],
        size: [0.8, 1.3],
        grow: 2.2,
        alpha: 0.5,
        color0: COLOR.dust,
        color1: COLOR.dust,
        spin: 0.4,
        floor: true,
      }),
    ],
    light: {
      peak: 140 * (o.light ?? 1),
      color: [1, 0.62, 0.32],
      rise: 0.01,
      decay: 0.07,
      dur: 0.4,
      flicker: 0,
      radius: 16,
    },
  };
}

// ── clouds ──

function cloud(c: Partial<CloudSpec> & Pick<CloudSpec, 'color'>): CloudSpec {
  return {
    tiles: TILE.smoke,
    count: 60,
    radius: 3.6,
    height: 2.6,
    expand: 2.6,
    hold: 9,
    fade: 2.8,
    size: [2.3, 3.3],
    alpha: 0.86,
    lit: 1,
    ...c,
  };
}

const popPuffs = (color: RGB, n = 6): Layer =>
  L({
    tiles: TILE.smoke,
    count: n,
    life: [1, 1.7],
    speed: [2, 4],
    dir: 'hemi',
    drag: 2.5,
    accel: 0.2,
    size: [0.6, 1],
    grow: 2.6,
    alpha: 0.7,
    color0: color,
    color1: color,
    spin: 0.8,
    floor: true,
  });

// ── fire ──

function fireLayers(radius: number): Layer[] {
  return [
    L({
      tiles: TILE.flame,
      count: 24,
      emit: 'loop',
      add: 1,
      lit: 0,
      life: [0.5, 0.95],
      speed: [0.6, 1.4],
      dir: 'up',
      spread: 0.35,
      accel: 1.5,
      offset: [0, radius],
      size: [0.5, 0.95],
      grow: 0.45,
      fadeIn: 0.15,
      fadeOut: 0.45,
      color0: COLOR.fireCore,
      color1: [1.6, 0.4, 0.06],
      spin: 1,
    }),
    L({
      tiles: TILE.glow,
      count: 10,
      emit: 'loop',
      add: 1,
      lit: 0,
      life: [0.8, 1.6],
      speed: [0.8, 2.2],
      dir: 'up',
      spread: 0.6,
      drag: 0.6,
      accel: 1,
      offset: [0, radius],
      size: [0.025, 0.04],
      stretch: 0.03,
      fadeIn: 0,
      fadeOut: 0.4,
      color0: COLOR.spark,
      color1: COLOR.sparkEnd,
    }),
    L({
      tiles: TILE.smoke,
      count: 10,
      emit: 'loop',
      life: [2.5, 3.6],
      speed: [0.6, 1.2],
      dir: 'up',
      spread: 0.4,
      drag: 0.3,
      accel: 0.6,
      offset: [0, radius * 0.7],
      size: [0.8, 1.3],
      grow: 2.6,
      alpha: 0.55,
      color0: [0.13, 0.12, 0.11],
      color1: [0.3, 0.29, 0.28],
      spin: 0.5,
    }),
    L({
      tiles: TILE.glow,
      count: 2,
      emit: 'loop',
      add: 1,
      lit: 0,
      life: [0.22, 0.32],
      offset: [0, radius * 0.4],
      size: [radius * 2.2 + 1, radius * 2.6 + 1.2],
      fadeIn: 0.3,
      fadeOut: 0.6,
      alpha: 0.55,
      color0: [1.3, 0.5, 0.1],
      color1: [1.3, 0.5, 0.1],
    }),
  ];
}

const FIRE_LIGHT: LightSpec = {
  peak: 26,
  color: [1, 0.5, 0.18],
  rise: 0.3,
  decay: 0,
  dur: 0,
  flicker: 0.35,
  radius: 11,
};

const STUN_BLIND: BlindSpec = { near: 3, far: 10, hold: 0.7, fade: 1.3, max: 1 };

const STUN_LAYERS: Layer[] = [
  L({
    tiles: TILE.star,
    count: 1,
    add: 1,
    lit: 0,
    life: [0.12, 0.13],
    size: [6, 6.5],
    grow: 1.4,
    fadeIn: 0,
    fadeOut: 0.15,
    color0: [22, 21, 20],
    color1: [8, 8, 8],
    spin: 0.5,
  }),
  L({
    tiles: TILE.glow,
    count: 2,
    add: 1,
    lit: 0,
    life: [0.3, 0.4],
    size: [3.5, 4.5],
    grow: 1.6,
    fadeIn: 0,
    fadeOut: 0.1,
    color0: [7, 7, 7],
    color1: [1.5, 1.5, 1.6],
  }),
  L({
    tiles: TILE.glow,
    count: 10,
    add: 1,
    lit: 0,
    life: [0.15, 0.4],
    speed: [5, 10],
    drag: 2,
    accel: -9.8,
    size: [0.03, 0.05],
    stretch: 0.04,
    fadeIn: 0,
    color0: [9, 9, 8],
    color1: [3, 2.4, 1.6],
  }),
  L({
    tiles: TILE.smoke,
    count: 6,
    delay: [0.02, 0.1],
    life: [1.5, 2.8],
    speed: [0.6, 1.6],
    drag: 2,
    accel: 0.25,
    size: [0.5, 0.9],
    grow: 2.6,
    alpha: 0.6,
    color0: [0.7, 0.7, 0.69],
    color1: [0.75, 0.75, 0.74],
    spin: 0.5,
    floor: true,
  }),
];

// ── table ──

const RECIPES: Partial<Record<FxKind, Recipe>> = {
  frag: blast(1),
  impact: blast(0.85),
  nitro: blast(1.15, { light: 1.2 }),
  claymore: blast(0.85),
  breach: blast(0.9, { fire: 0.6, smoke: 1.3 }),
  hardBreach: blast(1.25, { light: 1.3 }),
  breachRound: blast(0.7, { fire: 0.7 }),
  cluster: blast(0.55, { smoke: 0.5 }),
  pellet: blast(0.45, { smoke: 0.4, light: 0.5 }),
  smallBlast: blast(0.6, { smoke: 0.6, light: 0.6 }),
  generic: blast(0.5, { smoke: 0.5, light: 0.5 }),
  bomb: blast(2.6, { light: 3, smoke: 1.6 }),
  smoke: {
    scale: 1,
    layers: [popPuffs(COLOR.smoke)],
    cloud: cloud({ color: COLOR.smoke }),
  },
  microSmoke: {
    scale: 1,
    layers: [popPuffs(COLOR.smoke, 4)],
    cloud: cloud({
      color: COLOR.smoke,
      count: 30,
      radius: 2.2,
      height: 1.9,
      expand: 1.6,
      hold: 6.5,
      fade: 2,
    }),
  },
  gas: {
    scale: 1,
    layers: [popPuffs(COLOR.gas, 5)],
    cloud: cloud({
      color: COLOR.gas,
      count: 44,
      radius: 3.2,
      height: 2.2,
      expand: 2.2,
      hold: 8.6,
      fade: 2.4,
      size: [2, 2.9],
      alpha: 0.42,
      lit: 0.9,
    }),
  },
  stun: {
    scale: 1,
    layers: STUN_LAYERS,
    light: { peak: 320, color: [1, 1, 0.97], rise: 0.005, decay: 0.07, dur: 0.4, flicker: 0, radius: 18 },
    blind: STUN_BLIND,
  },
  flashPop: {
    scale: 0.55,
    layers: STUN_LAYERS,
    light: { peak: 130, color: [1, 1, 0.97], rise: 0.005, decay: 0.06, dur: 0.3, flicker: 0, radius: 12 },
    blind: { near: 2, far: 6, hold: 0.35, fade: 0.9, max: 0.85 },
  },
  emp: {
    scale: 1,
    layers: [
      L({
        tiles: TILE.ring,
        count: 1,
        add: 1,
        lit: 0,
        life: [0.35, 0.36],
        size: [0.5, 0.5],
        grow: 10,
        fadeIn: 0,
        fadeOut: 0.3,
        color0: COLOR.emp,
        color1: [0.4, 1, 2.6],
      }),
      L({
        tiles: TILE.arc,
        count: 7,
        add: 1,
        lit: 0,
        delay: [0, 0.35],
        life: [0.06, 0.18],
        offset: [0, 0.8],
        size: [0.6, 1.3],
        fadeIn: 0,
        fadeOut: 0.4,
        color0: [5, 8, 14],
        color1: [2, 4, 10],
        spin: 2,
      }),
      L({
        tiles: TILE.glow,
        count: 1,
        add: 1,
        lit: 0,
        life: [0.25, 0.26],
        size: [2.4, 2.4],
        grow: 1.4,
        fadeIn: 0,
        fadeOut: 0.1,
        color0: [3, 5, 10],
        color1: [0.5, 1, 2.5],
      }),
      L({
        tiles: TILE.glow,
        count: 14,
        add: 1,
        lit: 0,
        life: [0.2, 0.5],
        speed: [4, 9],
        drag: 1.5,
        accel: -9.8,
        size: [0.03, 0.045],
        stretch: 0.04,
        fadeIn: 0,
        color0: [4, 7, 14],
        color1: [0.8, 1.6, 4],
        floor: true,
      }),
    ],
    light: { peak: 80, color: [0.55, 0.75, 1], rise: 0.005, decay: 0.08, dur: 0.4, flicker: 0, radius: 12 },
  },
  concussion: {
    scale: 1,
    layers: [
      L({
        tiles: TILE.ring,
        count: 1,
        add: 1,
        lit: 0,
        life: [0.4, 0.42],
        size: [0.4, 0.4],
        grow: 12,
        fadeIn: 0,
        fadeOut: 0.2,
        alpha: 0.6,
        color0: [1.6, 1.5, 1.4],
        color1: [0.4, 0.4, 0.4],
      }),
      L({
        tiles: TILE.star,
        count: 1,
        add: 1,
        lit: 0,
        life: [0.06, 0.07],
        size: [1.4, 1.6],
        fadeIn: 0,
        color0: [10, 9, 8],
        color1: [3, 3, 3],
      }),
      L({
        tiles: TILE.dust,
        count: 9,
        life: [1, 1.8],
        speed: [3, 6],
        dir: 'ring',
        drag: 2.5,
        accel: 0.1,
        size: [0.6, 1],
        grow: 2.2,
        alpha: 0.45,
        color0: COLOR.dust,
        color1: COLOR.dust,
        spin: 0.4,
        floor: true,
      }),
    ],
    light: { peak: 50, color: [1, 0.9, 0.8], rise: 0.005, decay: 0.05, dur: 0.25, flicker: 0, radius: 10 },
  },
  fire: {
    scale: 1,
    layers: [...blast(0.45, { smoke: 0.4, light: 0.4 }).layers, ...fireLayers(1.5)],
    light: FIRE_LIGHT,
  },
  fireSpan: { scale: 1, layers: fireLayers(0.9), light: { ...FIRE_LIGHT, peak: 18 } },
  volcan: { scale: 1, layers: [...blast(0.6, { smoke: 0.5 }).layers, ...fireLayers(1.8)], light: FIRE_LIGHT },
  thermite: {
    scale: 1,
    layers: [
      L({
        tiles: TILE.glow,
        count: 44,
        emit: 'loop',
        add: 1,
        lit: 0,
        life: [0.45, 0.95],
        speed: [3, 7.5],
        dir: 'normal',
        spread: 1.1,
        drag: 0.6,
        accel: -9.8,
        offset: [0, 0.25],
        size: [0.025, 0.045],
        stretch: 0.05,
        fadeIn: 0,
        fadeOut: 0.6,
        color0: [12, 8, 4],
        color1: COLOR.sparkEnd,
        floor: true,
      }),
      L({
        tiles: TILE.glow,
        count: 2,
        emit: 'loop',
        add: 1,
        lit: 0,
        life: [0.12, 0.18],
        offset: [0, 0.2],
        size: [0.8, 1.2],
        fadeIn: 0.2,
        fadeOut: 0.5,
        color0: [10, 7, 3.5],
        color1: [6, 3, 1],
      }),
      L({
        tiles: TILE.smoke,
        count: 8,
        emit: 'loop',
        life: [2, 3],
        speed: [0.5, 1.1],
        dir: 'normal',
        spread: 0.8,
        drag: 0.5,
        accel: 0.7,
        size: [0.5, 0.9],
        grow: 2.6,
        alpha: 0.5,
        color0: [0.66, 0.64, 0.6],
        color1: [0.7, 0.69, 0.67],
        spin: 0.5,
      }),
    ],
    light: { peak: 40, color: [1, 0.78, 0.5], rise: 0.4, decay: 0, dur: 0, flicker: 0.3, radius: 9 },
  },
  sparks: {
    scale: 1,
    layers: [
      L({
        tiles: TILE.glow,
        count: 14,
        add: 1,
        lit: 0,
        life: [0.2, 0.6],
        speed: [2, 6],
        dir: 'hemi',
        drag: 1,
        accel: -9.8,
        size: [0.02, 0.035],
        stretch: 0.035,
        fadeIn: 0,
        color0: [8, 6, 3],
        color1: COLOR.sparkEnd,
        floor: true,
      }),
      L({
        tiles: TILE.glow,
        count: 1,
        add: 1,
        lit: 0,
        life: [0.08, 0.09],
        size: [0.6, 0.7],
        fadeIn: 0,
        color0: [6, 5, 4],
        color1: [2, 1.5, 1],
      }),
      L({
        tiles: TILE.smoke,
        count: 3,
        life: [0.8, 1.3],
        speed: [0.2, 0.6],
        drag: 1,
        accel: 0.4,
        size: [0.2, 0.35],
        grow: 2.5,
        alpha: 0.55,
        color0: [0.2, 0.2, 0.2],
        color1: [0.35, 0.35, 0.35],
      }),
    ],
    light: { peak: 12, color: [1, 0.85, 0.6], rise: 0.005, decay: 0.04, dur: 0.12, flicker: 0, radius: 6 },
  },
  impactPuff: {
    scale: 1,
    layers: [
      L({
        tiles: TILE.dust,
        count: 4,
        life: [0.35, 0.8],
        speed: [0.6, 2.2],
        dir: 'normal',
        spread: 0.6,
        drag: 4,
        accel: 0.3,
        size: [0.08, 0.16],
        grow: 3.2,
        fadeIn: 0.02,
        fadeOut: 0.25,
        alpha: 0.75,
        color0: SURFACE_DUST.dust,
        color1: SURFACE_DUST.dust,
        spin: 1.5,
      }),
      L({
        tiles: TILE.debris,
        count: 3,
        life: [0.25, 0.5],
        speed: [2, 5],
        dir: 'normal',
        spread: 0.8,
        accel: -9.8,
        size: [0.012, 0.024],
        fadeIn: 0,
        fadeOut: 0.8,
        color0: COLOR.debris,
        color1: COLOR.debris,
        spin: 15,
        floor: true,
      }),
      // unit 44: metal hits spark like the game's metal impact effect (spark streaks + a burst)
      L({
        tiles: TILE.glow,
        key: 'spark',
        surfaces: ['metal'],
        count: 6,
        add: 1,
        lit: 0,
        life: [0.1, 0.28],
        speed: [3, 8],
        dir: 'normal',
        spread: 0.9,
        drag: 1.5,
        accel: -9.8,
        size: [0.01, 0.018],
        stretch: 0.035,
        fadeIn: 0,
        fadeOut: 0.6,
        color0: SPARK.color0,
        color1: SPARK.color1,
      }),
      L({
        tiles: TILE.star,
        key: 'sparkBurst',
        surfaces: ['metal'],
        count: 1,
        add: 1,
        lit: 0,
        life: [0.05, 0.08],
        dir: 'normal',
        size: [0.14, 0.2],
        fadeIn: 0,
        fadeOut: 0.3,
        color0: [6, 4, 2.2],
        color1: [3, 1.6, 0.6],
      }),
    ],
  },
  blood: {
    scale: 1,
    layers: [
      L({
        tiles: TILE.dust,
        count: 6,
        life: [0.2, 0.45],
        speed: [0.6, 1.8],
        dir: 'normal',
        spread: 0.7,
        drag: 3,
        accel: -1,
        size: [0.12, 0.22],
        grow: 2.5,
        fadeIn: 0.02,
        fadeOut: 0.3,
        alpha: 0.85,
        lit: 0.6,
        color0: COLOR.blood,
        color1: [0.18, 0.01, 0.01],
        spin: 1,
      }),
    ],
  },
  debris: {
    scale: 1,
    layers: [
      L({
        tiles: TILE.dust,
        count: 14,
        life: [1.5, 3],
        speed: [2, 6],
        dir: 'normal',
        spread: 0.9,
        drag: 2.5,
        accel: 0.15,
        offset: [0, 0.4],
        size: [0.7, 1.3],
        grow: 2.5,
        alpha: 0.6,
        color0: COLOR.dust,
        color1: COLOR.dust,
        spin: 0.5,
        floor: true,
      }),
      L({
        tiles: TILE.debris,
        count: 20,
        life: [0.8, 1.6],
        speed: [3, 8],
        dir: 'normal',
        spread: 0.8,
        drag: 0.6,
        accel: -9.8,
        size: [0.05, 0.16],
        fadeIn: 0,
        fadeOut: 0.85,
        color0: COLOR.debris,
        color1: COLOR.debris,
        spin: 10,
        floor: true,
      }),
    ],
  },
};

const EMPTY: Recipe = { scale: 1, layers: [] };

/** Unit 50: decoded recipes by role (an fx kind, `impact.<surface>`); empty without the library. */
let decoded: ReadonlyMap<string, Recipe> = new Map();

export function setDecodedRecipes(m: ReadonlyMap<string, Recipe>): void {
  decoded = m;
}

export function decodedRecipes(): ReadonlyMap<string, Recipe> {
  return decoded;
}

/** The estimate (unit 42) recipe of a kind, ignoring decoded ones. */
export function estimateOf(kind: FxKind): Recipe {
  return RECIPES[kind] ?? EMPTY;
}

/** Recipe of a kind (impact puffs: of the hit surface): the decoded one when there is one. */
export function recipeOf(kind: FxKind, surface?: Surface): Recipe {
  if (decoded.size) {
    const d = decoded.get(kind === 'impactPuff' ? `impact.${surface ?? 'dust'}` : kind);
    if (d) return d;
  }
  return RECIPES[kind] ?? EMPTY;
}

// ── muzzle flash ──

export const MUZZLE = {
  /** Flash visible for this long after a round is fired (Siege flashes last 1–3 frames). */
  flash: 0.05,
  /** Muzzle smoke wisp life. */
  wisp: 0.9,
  /** Wisps kept per shooter (most recent rounds). */
  maxWisps: 6,
  light: { peak: 6, color: [1, 0.72, 0.38] as RGB, dur: 0.06, radius: 7 },
  core: [7, 5, 2.4] as RGB,
  petal: [5, 2.9, 1.1] as RGB,
  wispColor: [0.72, 0.72, 0.71] as RGB,
  /**
   * Unit 52: the flash mesh's part sizes (m, from mesh 141709239999's vertices): side planes [length,
   * width], small flames and star (square) and how far out along the barrel their centres sit.
   */
  mesh: { side: [0.7, 0.48] as const, mid: 0.35, midAt: 0.09, star: 0.59, starAt: 0.03 },
  /** Unit 59: bounding-box size (m: across, across, along) of that mesh, the reference for other barrels' meshes. */
  meshExtent: [0.5923, 0.5923, 0.7845] as const,
};

/** The estimated muzzle light as a recipe light: linear fade over `dur` (unit 42's). */
export const MUZZLE_LIGHT: LightSpec = {
  peak: MUZZLE.light.peak,
  color: MUZZLE.light.color,
  rise: 0,
  decay: MUZZLE.light.dur,
  dur: MUZZLE.light.dur,
  flicker: 0,
  radius: MUZZLE.light.radius,
  curve: { t: [0, MUZZLE.light.dur], v: [1, 0] },
};

/** The muzzle light: the weapon effect set's (decoded, unit 52) when the library has it, else the estimate. */
export function muzzleLight(): LightSpec {
  return decoded.get('muzzle')?.light ?? MUZZLE_LIGHT;
}

/**
 * Colour of the game's flash mesh, side flames and small flames / star: the flash material's (decoded,
 * unit 52) when the library has it, else unit 42's estimated petal and core colours.
 */
export function muzzleFlashTint(): { side: RGB; core: RGB } {
  const t = decoded.get('muzzle')?.tint;
  return t ? { side: t, core: t } : { side: MUZZLE.petal, core: MUZZLE.core };
}
