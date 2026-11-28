/**
 * Particle sprite library (phase 4, unit 44; additive contract). The game's own particle textures, taken
 * from its particle-system resources (forge kind `94329D73`: an effect references TextureMapSpecs whose
 * maps are sprite sheets: flipbooks or variant sets on a regular grid), cut into frames and packed into
 * one RGBA8 atlas, extracted once per install into the asset cache:
 *
 *   fx/library.json   FxLibrary (written last)
 *   fx/atlas.bin      RGBA8, `atlas.width` × `atlas.height`, rows bottom-up (GL order: row 0 = bottom)
 *
 * The atlas is a grid of `grid` × `grid` square cells of `cell` px; cell k sits at column k % grid, row
 * ⌊k / grid⌋ from the bottom. The first `reserved` cells are left empty for the renderer's procedural
 * sprites (unit 42's fallback atlas). Each frame keeps a transparent border of `pad` px. Straight alpha.
 * Ids are decimal-string u64.
 */
import { cacheUrl } from './assets';
import type { U64 } from './common';

/** Cache-relative directory of the fx sprite library. */
export const FX_LIBRARY_DIR = 'fx';
export const FX_LIBRARY_MANIFEST = 'library.json';

/** r6asset URL of an fx library file (default: the manifest). */
export function fxLibraryUrl(file = FX_LIBRARY_MANIFEST): string {
  return cacheUrl(`${FX_LIBRARY_DIR}/${file}`);
}

/**
 * Sprite keys the renderer understands. The first group replaces unit 42's procedural tiles of the same
 * name; `spark` / `sparkBurst` are new; `impact.<surface>.<part>` are the bullet-impact sprites of one
 * surface family (`dust` | `debris`).
 */
export type FxSpriteKey =
  | 'smoke'
  | 'cloud'
  | 'flame'
  | 'fireball'
  | 'glow'
  | 'star'
  | 'petal'
  | 'debris'
  | 'ring'
  | 'dust'
  | 'wisp'
  | 'arc'
  | 'spark'
  | 'sparkBurst'
  | `impact.${string}.${'dust' | 'debris'}`
  /** Unit 50: the player-hit effect's sheets (spray flipbooks tinted by its red colour table, droplets). */
  | `blood.${string}`
  /** Unit 50: other sheets the decoded emitters draw (fire-smoke column, nitro fireball, …). */
  | `fx.${string}`;

/** How the cells of a sprite are used. */
export type FxSpriteMode =
  /** Frames played over the particle's life (cell, cell + 1, …; blend between neighbours). */
  | 'flipbook'
  /** One cell picked per particle. */
  | 'variants';

/** What the atlas RGB holds: greyscale detail (tinted), the texture's own colour, or white (shape only). */
export type FxSpriteRgb = 'grey' | 'color' | 'white';

export interface FxLibrarySprite {
  key: FxSpriteKey;
  /** Source TextureMap uid. */
  map: U64;
  /** The particle effect (kind 94329D73) the sprite was taken from. */
  effect: U64;
  /** The effect's payload references the map (through a TextureMapSpec) — false: kept, but unverified. */
  verified: boolean;
  mode: FxSpriteMode;
  rgb: FxSpriteRgb;
  /** First atlas cell and number of cells (frames or variants). */
  cell: number;
  count: number;
  /** Sheet grid [columns, rows] and how it was obtained. */
  grid: [number, number];
  gridSource: 'detected' | 'table';
  /** Non-empty frames of the sheet (before sub-sampling to `count`). */
  sheetFrames: number;
  /** Frame aspect (width / height) of the source frame; the atlas cell is square. */
  aspect: number;
  /** Rotated a quarter turn (streak sheets: the long axis runs along the atlas cell's v). */
  rotated: boolean;
  /** Source texture: format, full size, tier read. */
  format: string;
  width: number;
  height: number;
  tier: number;
  /** Opacity came from the alpha channel or (opaque additive sheets) from brightness. */
  coverage: 'alpha' | 'luma';
  /** Coverage-weighted mean luminance / saturation of the source (before normalisation). */
  lum: number;
  sat: number;
  /** Coverage-weighted mean colour of the source, 0..1. */
  mean: [number, number, number];
}

/** A colour-over-life table of an effect: `n` entries of [A, R, G, B] (sampled down to a few). */
export interface FxEffectLut {
  /** Byte offset in the effect payload. */
  at: number;
  n: number;
  samples: [number, number, number, number][];
}

/** A game parameter `(base, random range)`: value = base + rand · range (unit 50). */
export type FxRand = [number, number];

/**
 * A curve over normalised particle life (unit 50), sampled at `samples.length` evenly spaced u ∈ [0, 1]
 * with the curve's output multiplier `k` applied. Each sample holds per component `[base, range]` when
 * `rand` (value = base + rand · range, one draw per particle) or `[value]`.
 */
export interface FxCurve {
  dim: number;
  rand: boolean;
  /** Source domain (normalised life; the curve holds its ends outside), multiplier and key count. */
  t0: number;
  t1: number;
  k: number;
  n: number;
  samples: number[][];
  /**
   * The samples span particle age 0 … `age` s instead of normalised life (size curves: their domain is
   * seconds of age, see docs/research/fx.md); held at the last sample after that.
   */
  age?: number;
}

/**
 * Decoded parameters of one emitter of a particle effect (unit 50; layout in docs/research/fx.md).
 * Times in s, lengths in m (effect frame: local Z = up for gadgets, the surface normal for impacts),
 * angles in rad unless named `…deg`. Fields are absent when the emitter has no such module.
 */
export interface FxEmitterInfo {
  uid: U64;
  /** Module classes (8-hex), in the emitter's order. */
  modules: string[];
  /** TextureMap of the emitter's sheet (first spec slot of its renderer module). */
  map?: U64;
  /** Sprite key of `map` in this library, when the library carries that sheet. */
  sprite?: FxSpriteKey;
  /** No spawn module: a sub-emitter spawned by another emitter's particles. */
  child?: boolean;
  /** Its particles spawn another emitter. */
  spawnsChild?: boolean;
  spawn?: {
    /** All particles at once (flag 1); otherwise `rate` per s over `duration`. */
    burst: boolean;
    count: FxRand;
    rate: FxRand;
    duration: number;
    /** Third float parameter of the spawn module (1 + 0 almost everywhere; 0 + 2 on the smoke grenade). */
    extra?: FxRand;
  };
  life?: FxRand;
  speed?: FxRand;
  /** Velocity module mode (0 = cone around the axis, 4 = mostly from the spawn shape) and cone half-angle. */
  velocityMode?: number;
  cone?: number;
  /** Constant acceleration [base xyz, range xyz] (m/s²). */
  accel?: [number[], number[]];
  /** Velocity damping (1/s). */
  drag?: FxRand;
  /** Scalar curve over life of the 6713F006 module (meaning not settled). */
  lifeCurve?: FxCurve;
  /** Velocity streak module present: its first float. */
  stretch?: number;
  /** Size vector (x = width, y = height): the size when there is no size curve. */
  size?: { base: [number, number]; range: [number, number] };
  /** Absolute size over the particle's age (x, y components; `age` set), when the emitter animates it. */
  sizeCurve?: FxCurve;
  sizeMode?: number;
  /** Initial sprite roll and roll speed, degrees and degrees per s. */
  rotation?: FxRand;
  spin?: FxRand;
  /** Colour over life, [A, R, G, B] (dim 4, no random range). */
  color?: FxCurve;
  /** Fourth float of the colour module (0.2 … 5; an emissive scale on additive emitters — interpretation). */
  colorFactor?: number;
  sheet?: {
    /** Frames play in order (mode 2); otherwise one random frame per particle. */
    animated: boolean;
    /** Frames per s. */
    rate: FxRand;
    grid: [number, number];
    /** A frame-over-life curve drives the frames instead of `rate`. */
    overLife: boolean;
  };
  /** Emitter transform and spawn shape: type 0 point, 2 box, 3 sphere, 6 cone; offset in the effect frame. */
  shape?: { type: number; radius: number; angle: number; offset: number[]; axis: number[] };
}

/** Research data per source effect (provenance of the sprites). */
export interface FxEffectInfo {
  uid: U64;
  size: number;
  /** TextureMap uids the effect references, in payload order (with the spec role). */
  textures: { map: U64; role: number; at: number }[];
  luts: FxEffectLut[];
  /** Unit 50: what the renderer uses the effect for (`frag`, `blood`, `impact.wood`, …). */
  role?: string;
  /** Unit 50: decoded emitters, in effect order (absent when the effect layout does not parse). */
  emitters?: FxEmitterInfo[];
}

export interface FxLibraryStats {
  sprites: number;
  cells: number;
  /** Table entries whose texture did not resolve (the renderer keeps the procedural sprite). */
  missing: string[];
  /** Sprites whose effect did not reference the map. */
  unverified: string[];
  ms: number;
}

export interface FxLibrary {
  format: 'r6-fx';
  /** Builder version (`FX_LIBRARY_VERSION`); a reader treats another value as stale. */
  version: number;
  builtAt: string;
  gameBuild?: string;
  textureTier: number;
  /** Install fingerprint the library was built from (asset service). */
  fingerprint?: string;
  atlas: {
    uri: string;
    width: number;
    height: number;
    format: 'rgba8';
    cell: number;
    grid: number;
    /** Cells 0 … reserved − 1 are empty (procedural sprites). */
    reserved: number;
    pad: number;
  };
  sprites: FxLibrarySprite[];
  effects: FxEffectInfo[];
  stats: FxLibraryStats;
}
