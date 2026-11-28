/**
 * Sprite selection (unit 44). Recipes keep naming unit 42's logical tiles (recipes.ts `TILE`: smoke 0–3,
 * flame 4–5, …); with the game's sprite library loaded (library.ts) each logical tile maps to the game
 * sprite of the same role, a layer may ask for a specific sprite (`key`, e.g. `cloud`, `spark`), and an
 * impact on a known surface uses that surface's sprites (`impact.<surface>.dust|debris`). Without the
 * library (mock mode, no install, library not built yet) every lookup falls back to the procedural tile.
 *
 * Flipbooks play over the particle's life u ∈ [0, 1] and blend neighbouring frames (`tile2`, `blend`);
 * variant sprites pick one cell per particle from its random draw. Pure functions of the inputs, so
 * seeking stays exact.
 */
import type { FxLibrary, FxLibrarySprite, FxSpriteKey, FxSpriteRgb } from '@r6/shared';
import type { Surface } from './catalog';

/** Logical tile (unit 42's atlas order) → sprite role. */
export const TILE_KEYS: readonly FxSpriteKey[] = [
  'smoke',
  'smoke',
  'smoke',
  'smoke',
  'flame',
  'flame',
  'fireball',
  'glow',
  'star',
  'petal',
  'debris',
  'ring',
  'dust',
  'dust',
  'wisp',
  'arc',
];

export interface SpriteRef {
  cell: number;
  count: number;
  flipbook: boolean;
  rgb: FxSpriteRgb;
  /** Frames of the source sheet (before sub-sampling to `count`): fps-driven sheets step through these. */
  frames: number;
}

/** Resolved cells of one particle. */
export interface SpritePick {
  tile: number;
  tile2: number;
  blend: number;
  /** The texture carries its own colour (the tint should be neutral). */
  colored: boolean;
}

export class SpriteTable {
  /** Atlas grid (cells per side): 4 for the procedural atlas, 16 for the library atlas. */
  readonly grid: number;
  private readonly byKey = new Map<string, SpriteRef>();

  constructor(lib?: Pick<FxLibrary, 'atlas' | 'sprites'> | null) {
    this.grid = lib ? lib.atlas.grid : 4;
    if (lib) for (const s of lib.sprites) this.byKey.set(s.key, refOf(s));
  }

  get library(): boolean {
    return this.byKey.size > 0;
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  get(key: string): SpriteRef | undefined {
    return this.byKey.get(key);
  }

  /**
   * Cells for a particle: `tile` is the logical tile the recipe drew (its procedural fallback), `key` an
   * optional preferred sprite, `u` the life fraction (< 0: no flipbook animation, pick a variant) and
   * `r` the particle's random draw in [0, 1).
   */
  pick(tile: number, key: string | undefined, u: number, r: number, out: SpritePick): SpritePick {
    const ref = (key && this.byKey.get(key)) || this.byKey.get(TILE_KEYS[tile] ?? '');
    if (!ref) {
      out.tile = out.tile2 = tile;
      out.blend = 0;
      out.colored = false;
      return out;
    }
    out.colored = ref.rgb === 'color';
    if (ref.flipbook && u >= 0 && ref.count > 1) {
      const f = Math.min(1, Math.max(0, u)) * (ref.count - 1);
      const i = Math.min(ref.count - 2, Math.floor(f));
      out.tile = ref.cell + i;
      out.tile2 = ref.cell + i + 1;
      out.blend = f - i;
      return out;
    }
    const v = ref.cell + Math.min(ref.count - 1, Math.floor(Math.max(0, r) * ref.count));
    out.tile = out.tile2 = v;
    out.blend = 0;
    return out;
  }

  /** Sprite key for an impact layer on `surface` (`part` = dust | debris), if the library has one. */
  impactKey(surface: Surface | undefined, part: 'dust' | 'debris'): string | undefined {
    if (!surface) return undefined;
    const k = `impact.${surface}.${part}`;
    return this.byKey.has(k) ? k : undefined;
  }
}

function refOf(s: FxLibrarySprite): SpriteRef {
  return {
    cell: s.cell,
    count: Math.max(1, s.count),
    flipbook: s.mode === 'flipbook',
    rgb: s.rgb,
    frames: Math.max(1, s.sheetFrames ?? s.count),
  };
}

/** The table every emitter uses (procedural until the library is loaded). */
let active = new SpriteTable(null);

export function sprites(): SpriteTable {
  return active;
}

export function setSprites(t: SpriteTable): void {
  active = t;
}
