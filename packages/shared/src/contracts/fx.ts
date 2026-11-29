/**
 * Particle sprite library (phase 4, unit 44; additive contract). The game's own particle textures, taken
 * from its particle-system resources (forge kind `94329D73`: an effect references TextureMapSpecs whose
 * maps are sprite sheets: flipbooks or variant sets on a regular grid), cut into frames and packed into
 * one RGBA8 atlas, extracted once per install into the asset cache:
 *
 *   fx/library.json   FxLibrary (written last)
 *   fx/atlas.bin      RGBA8, `atlas.width` × `atlas.height`, rows bottom-up (GL order: row 0 = bottom)
 *
 * The atlas is a grid of `grid` columns × `rows` (default `grid`) square cells of `cell` px; cell k sits at
 * column k % grid, row ⌊k / grid⌋ from the bottom. The first `reserved` cells are left empty for the renderer's procedural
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
  /** Its particles spawn another emitter (unit 52: set only when `events` link one; unit 50 set it for any event module). */
  spawnsChild?: boolean;
  /** Unit 52: the event module's links to sub-emitters (type 1 on death, 2 during life). */
  events?: FxEmitterEvent[];
  /** Unit 52: renderer-module flags (docs/research/fx.md § Renderer flags). */
  render?: FxRenderFlags;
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

/**
 * Renderer-module flags of an emitter (unit 52; offsets in the renderer module data). Names follow what
 * the values do across the 4,188 renderer modules; the exe does not name them.
 */
export interface FxRenderFlags {
  /** u8 @63, the blend enum: 0 opaque cut-out (chips, leaves), 1 and 6 additive, 4 and 15 alpha. */
  blend: number;
  additive: boolean;
  /** u8 @79 = 1: emissive (unlit, colour × the colour factor); 0: lit like the scene. */
  emissive: boolean;
  /** u8 @75 = 1: a screen-space distortion pass (refraction map / red ring mask), not a visible sprite. */
  distortion: boolean;
  /** u8 @80 = 1: soft particles (depth fade near geometry) — interpretation. */
  soft: boolean;
}

/** A sub-emitter link of an emitter's event module (class B4C40B97, unit 52). */
export interface FxEmitterEvent {
  /** 1 = when the particle dies; 2 = during its life (every `interval` s from birth; once at birth when 0). */
  type: number;
  /** Child emitter uid, and its index in the effect when it is one of its emitters. */
  childUid: U64;
  child?: number;
  /** Particles spawned per event. */
  count: number;
  /** The event's float parameter: the interval in s on type 2; unknown on type 1 (0.13 + 0.24 on metal). */
  param?: FxRand;
}

/**
 * The light of a gadget or weapon effect (unit 52). Effects are placed by an effect set (kind 5903F0D0)
 * that also places a light entity (3ADFCF6C with the light component 0x0D6DBCA9, a shared template:
 * spot, 137,325 lm, range 5 or 8 m) and animates it with named parameters and keyed curves. Parameter
 * names are the CRC32s of plain names (`Light Color`, `Light Radius`, `Light Intensity` …).
 */
export interface FxEffectLight {
  /** Renderer role: `frag`, `nitro`, `stun`, `muzzle` … */
  role: string;
  /** Effect set and light entity uids. */
  set: U64;
  entity: U64;
  /** Linear RGB, max component 1: the set's `Light Color`, else the entity's colour. */
  color: [number, number, number];
  /** Metres: the set's `Light Radius`, else the entity's attenuation range. */
  radius: number;
  /** The entity's luminous power (lm) and raw colour (before normalising). */
  lumens: number;
  entityColor: [number, number, number];
  /** Named scalar parameters of the set (decoded names only). */
  params: Record<string, number>;
  /**
   * Intensity over the event's age: the set's first keyed curve (keys in 1/120 s ticks, here in s),
   * values as stored. The peak brightness is not decoded (`Light Intensity` has no known unit).
   */
  curve?: { t: number[]; v: number[] };
  /** Every keyed curve of the set: class hash, key times (s) and values. */
  curves: { cls: string; t: number[]; v: number[] }[];
  /**
   * Unit 59: luminous intensity (cd) at a curve value of 1: the entity's power / 4π × the luminance of the
   * colour as stored (the set's `Light Color`, else the entity's) × the set's multiplier. The light at an
   * age is `candela × curve(age)` (values as stored). Same convention as the map's lamps (unit 47:
   * Φ / 4π × lum(colour)), so it goes through the map's lamp scale (`LAMP_GI_PER_LUX`) and the exposure.
   */
  candela?: number;
  /** Unit 59: the multiplier in `candela` (`Light Intensity` / `Light_Intensity_Multiplier`, else 1). */
  multiplier?: number;
  /** Unit 59: the colour the luminance was taken from, as stored (linear RGB, not normalised). */
  colorRaw?: [number, number, number];
}

/**
 * Unit 59: the screen effect of a blinding gadget (stun grenade, flash pop). Its detonation (kind D62F1595)
 * gives the radii and names a status effect (9A3EB4E8) that places a screen effect set (shared by the stun
 * and the flash pop, 297391108844) and carries a fade-by-time value.
 */
export interface FxScreenEffect {
  /** Renderer role (`stun`, `flashPop`). */
  role: string;
  detonation: U64;
  status: U64;
  set: U64;
  /** Detonation radii (m, f32 @42 / @46). */
  inner: number;
  outer: number;
  /** The status effect's `…FadeByTimeStrengthModifier` value (s): 2.8 for the stun, 1.6 for the flash pop. */
  fadeTime?: number;
  /** The screen set's white-out curve (the one that starts at 1 and ends at 0), key times in s. */
  curve?: { t: number[]; v: number[] };
  /** Every keyed curve of the screen set. */
  curves: { cls: string; t: number[]; v: number[] }[];
}

/** Unit 59: keyed curves of an effect set the renderer uses without a light (the smoke grenade's fade). */
export interface FxEffectSetCurves {
  role: string;
  set: U64;
  curves: { cls: string; t: number[]; v: number[] }[];
}

/**
 * Unit 59: barrel slots of a weapon's muzzle table (kind A4E78159): the barrel item's name picks the slot.
 * Slots 6–11 of a table hold the same flash meshes, spawned by rate and without the flash light; they are
 * not used.
 */
export const FX_MUZZLE_SLOTS = [
  'none',
  'suppressor',
  'flashHider',
  'compensator',
  'muzzleBrake',
  'heavy',
] as const;
export type FxMuzzleSlotName = (typeof FX_MUZZLE_SLOTS)[number];

/** Unit 59: one barrel slot of a muzzle table: its effect set, light and flash mesh. */
export interface FxMuzzleSlot {
  slot: number;
  set: U64;
  light?: FxEffectLight;
  /** The flash mesh (binding 7DFEB735 → mesh ABEB2DFB); absent: no flash mesh (the suppressor). */
  mesh?: {
    uid: U64;
    /** Bounding-box size (m): x, y across the barrel, z along it. */
    extent: [number, number, number];
  };
}

/** Unit 59: a weapon's muzzle table (weapon item → appearance → visual set → entity → fire record 4FD6E6D3). */
export interface FxMuzzleTable {
  uid: U64;
  /** The fire record (4FD6E6D3) that names the table. */
  fire: U64;
  /** Slots 0–5 (`FX_MUZZLE_SLOTS`); null where the table has no set. */
  slots: (FxMuzzleSlot | null)[];
}

export interface FxMuzzleRequest {
  /** Weapon item uids (1C5C0E2D) or loadout weapon part uids (7FF0E4DF). */
  weapons: U64[];
  /** Loadout barrel part uids (8AA20BD3). */
  barrels: U64[];
}

export interface FxMuzzleAnswer {
  weapons: Record<U64, FxMuzzleTable | null>;
  /** Barrel uid → its name and slot (`FX_MUZZLE_SLOTS` index); null when unreadable or unnamed. */
  barrels: Record<U64, { name?: string; slot: number } | null>;
}

declare module './ipc' {
  interface IpcInvokeMap {
    /** Unit 59: muzzle tables of the given weapons and slots of the given barrels (empty under R6_MOCK). */
    'assets:fxMuzzles': { args: [FxMuzzleRequest]; result: FxMuzzleAnswer };
  }
}

/**
 * Unit 52: the emissive material of an effect set's mesh (the muzzle flash: binding 7DFEB735 → material
 * 505A2021), read with the forge's material parser.
 */
export interface FxMeshMaterial {
  /** Renderer role (`muzzle`). */
  role: string;
  set: U64;
  material: U64;
  /** Emissive map (TextureMap uid). */
  map?: U64;
  /** Emissive colour as stored (sRGB). */
  emissiveColor: [number, number, number];
  /** The same in linear RGB. */
  color: [number, number, number];
  /** Emissive strength as stored. */
  emissiveStrength: number;
  /** The viewer's intensity for that strength, as map materials get it (strength / (24 / 1024), at most 16). */
  intensity: number;
  /** Alpha of the material colour, as stored (the flash's is 15/255). */
  opacity: number;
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
    /**
     * Unit 52: rows of cells (`height` = rows × cell); `grid` is then the column count. Absent: a square
     * `grid` × `grid` atlas (v1, v2).
     */
    rows?: number;
  };
  sprites: FxLibrarySprite[];
  effects: FxEffectInfo[];
  /** Unit 52: lights of the effect sets the renderer uses. */
  lights?: FxEffectLight[];
  /** Unit 52: emissive mesh materials of the effect sets the renderer uses (the muzzle flash). */
  meshes?: FxMeshMaterial[];
  /**
   * Unit 52: surface response uid (kind 2FDE1A62, as in `MapBreakable.surfaceTypes`) → the impact surface
   * family of its bullet-impact effect (`dust`, `wood`, `metal` …), for responses whose effect is one of
   * the families the renderer draws.
   */
  surfaces?: Record<U64, string>;
  /** Unit 59: the stun's and the flash pop's screen effects. */
  screens?: FxScreenEffect[];
  /** Unit 59: keyed curves of effect sets without a light (the smoke grenade). */
  setCurves?: FxEffectSetCurves[];
  stats: FxLibraryStats;
}
