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
  | `impact.${string}.${'dust' | 'debris'}`;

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

/** Research data per source effect (provenance of the sprites). */
export interface FxEffectInfo {
  uid: U64;
  size: number;
  /** TextureMap uids the effect references, in payload order (with the spec role). */
  textures: { map: U64; role: number; at: number }[];
  luts: FxEffectLut[];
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
