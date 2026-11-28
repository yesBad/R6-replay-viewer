import type { FxLibrary, FxLibrarySprite, Vec3 } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ATLAS_GRID, ATLAS_PX, mergeProcedural, TILE_PX } from './atlas';
import { PRIORITY, type Surface } from './catalog';
import { emitEvent, FLAT_ENV, type Particle, type Sink } from './emit';
import { FX_LIBRARY_READER_VERSION, fxUrl, loadFxLibrary, parseFxLibrary } from './library';
import { TILE } from './recipes';
import { type SpritePick, SpriteTable, setSprites, TILE_KEYS } from './sprites';
import { durationOf, type FxEvent } from './timeline';

function sprite(
  key: string,
  cell: number,
  count: number,
  mode: 'flipbook' | 'variants',
  rgb = 'grey',
): FxLibrarySprite {
  return {
    key,
    map: '1',
    effect: '2',
    verified: true,
    mode,
    rgb,
    cell,
    count,
    grid: [4, 4],
    gridSource: 'detected',
    sheetFrames: count,
    aspect: 1,
    rotated: false,
    format: 'bc3',
    width: 512,
    height: 512,
    tier: 1,
    coverage: 'alpha',
    lum: 0.5,
    sat: 0,
    mean: [0.5, 0.5, 0.5],
  } as FxLibrarySprite;
}

const SPRITES: FxLibrarySprite[] = [
  sprite('smoke', 16, 16, 'flipbook'),
  sprite('flame', 32, 16, 'flipbook', 'color'),
  sprite('debris', 48, 8, 'variants'),
  sprite('spark', 56, 1, 'variants', 'white'),
  sprite('sparkBurst', 57, 4, 'variants', 'white'),
  sprite('impact.metal.dust', 61, 8, 'variants'),
  sprite('impact.wood.debris', 69, 4, 'variants', 'color'),
  sprite('dust', 73, 16, 'flipbook'),
];

function library(over: Partial<FxLibrary> = {}): FxLibrary {
  return {
    format: 'r6-fx',
    version: FX_LIBRARY_READER_VERSION,
    builtAt: '2026-11-28T00:00:00.000Z',
    textureTier: 2,
    atlas: {
      uri: 'atlas.bin',
      width: 2048,
      height: 2048,
      format: 'rgba8',
      cell: 128,
      grid: 16,
      reserved: 16,
      pad: 2,
    },
    sprites: SPRITES,
    effects: [],
    stats: { sprites: SPRITES.length, cells: 73, missing: [], unverified: [], ms: 1 },
    ...over,
  };
}

const pick = (): SpritePick => ({ tile: -1, tile2: -1, blend: -1, colored: true });

describe('sprite table', () => {
  it('falls back to the procedural tile without a library', () => {
    const t = new SpriteTable(null);
    expect(t.grid).toBe(ATLAS_GRID);
    expect(t.library).toBe(false);
    expect(t.pick(5, 'cloud', 0.5, 0.3, pick())).toEqual({ tile: 5, tile2: 5, blend: 0, colored: false });
    expect(t.impactKey('metal', 'dust')).toBeUndefined();
  });

  it('plays flipbooks over the life fraction, blending neighbouring frames', () => {
    const t = new SpriteTable(library());
    expect(t.grid).toBe(16);
    expect(t.pick(0, undefined, 0, 0.9, pick())).toMatchObject({ tile: 16, tile2: 17, blend: 0 });
    expect(t.pick(2, undefined, 0.5, 0.9, pick())).toMatchObject({ tile: 23, tile2: 24, blend: 0.5 });
    expect(t.pick(1, undefined, 1, 0.9, pick())).toMatchObject({ tile: 30, tile2: 31, blend: 1 });
    expect(t.pick(1, undefined, 7, 0.9, pick())).toMatchObject({ tile: 30, tile2: 31, blend: 1 }); // clamped
    // u < 0: no animation, one frame per particle from its random draw
    expect(t.pick(0, undefined, -1, 0.5, pick())).toMatchObject({ tile: 24, tile2: 24, blend: 0 });
  });

  it('picks one variant per particle and prefers the layer key', () => {
    const t = new SpriteTable(library());
    expect(t.pick(TILE.debris[0], undefined, 0.4, 0.99, pick())).toMatchObject({
      tile: 55,
      tile2: 55,
      blend: 0,
    });
    expect(t.pick(TILE.debris[0], undefined, 0.4, 0, pick()).tile).toBe(48);
    expect(t.pick(TILE.glow[0], 'spark', 0.4, 0.7, pick()).tile).toBe(56);
    // unknown key → the tile's own role; a role the library lacks → the procedural tile
    expect(t.pick(TILE.debris[0], 'nope', 0.4, 0, pick()).tile).toBe(48);
    expect(t.pick(TILE.ring[0], undefined, 0.4, 0, pick())).toMatchObject({
      tile: TILE.ring[0],
      colored: false,
    });
    expect(t.pick(4, undefined, 0.2, 0, pick()).colored).toBe(true); // flame carries its colour
  });

  it('names the surface sprites it has', () => {
    const t = new SpriteTable(library());
    expect(t.impactKey('metal', 'dust')).toBe('impact.metal.dust');
    expect(t.impactKey('wood', 'debris')).toBe('impact.wood.debris');
    expect(t.impactKey('wood', 'dust')).toBeUndefined();
    expect(t.impactKey(undefined, 'dust')).toBeUndefined();
  });

  it('maps all 16 procedural tiles to a role', () => {
    expect(TILE_KEYS).toHaveLength(ATLAS_GRID * ATLAS_GRID);
    expect(TILE_KEYS[TILE.smoke[0]]).toBe('smoke');
    expect(TILE_KEYS[TILE.dust[1]]).toBe('dust');
    expect(TILE_KEYS[TILE.arc[0]]).toBe('arc');
  });
});

describe('sprite library loading', () => {
  it('accepts a well-formed manifest and rejects the rest', () => {
    expect(parseFxLibrary(library())).not.toBeNull();
    expect(parseFxLibrary(null)).toBeNull();
    expect(parseFxLibrary({ ...library(), version: 99 })).toBeNull();
    expect(parseFxLibrary({ ...library(), format: 'r6-decals' })).toBeNull();
    const a = library().atlas;
    expect(parseFxLibrary(library({ atlas: { ...a, height: 1024 } }))).toBeNull();
    expect(parseFxLibrary(library({ atlas: { ...a, reserved: 8 } }))).toBeNull();
    // a sprite overlapping the procedural cells, or past the atlas
    expect(parseFxLibrary(library({ sprites: [sprite('smoke', 10, 4, 'flipbook')] }))).toBeNull();
    expect(parseFxLibrary(library({ sprites: [sprite('smoke', 250, 16, 'flipbook')] }))).toBeNull();
  });

  it('accepts an atlas grown by rows (unit 52)', () => {
    const a = library().atlas;
    const tall = { ...a, height: 3072, rows: 24 };
    // a sprite past the square: inside the 24 rows
    expect(
      parseFxLibrary(library({ atlas: tall, sprites: [sprite('smoke', 300, 16, 'flipbook')] })),
    ).not.toBeNull();
    expect(
      parseFxLibrary(library({ atlas: tall, sprites: [sprite('smoke', 380, 16, 'flipbook')] })),
    ).toBeNull();
    // the height must match the rows, and the atlas is never shorter than square
    expect(parseFxLibrary(library({ atlas: { ...a, rows: 24 } }))).toBeNull();
    expect(parseFxLibrary(library({ atlas: { ...a, height: 1536, rows: 12 } }))).toBeNull();
  });

  it('loads the manifest and the atlas; anything missing or short is no library', async () => {
    const json = new TextEncoder().encode(JSON.stringify(library()));
    const atlas = new Uint8Array(2048 * 2048 * 4);
    atlas[7] = 42;
    const files = new Map<string, ArrayBuffer>([
      [fxUrl(), json.buffer as ArrayBuffer],
      [fxUrl('atlas.bin'), atlas.buffer as ArrayBuffer],
    ]);
    const got = await loadFxLibrary(async (u) => files.get(u) ?? null);
    expect(got?.lib.sprites).toHaveLength(SPRITES.length);
    expect(got?.atlas[7]).toBe(42);
    expect(await loadFxLibrary(async () => null)).toBeNull();
    files.set(fxUrl('atlas.bin'), new ArrayBuffer(16));
    expect(await loadFxLibrary(async (u) => files.get(u) ?? null)).toBeNull();
    files.set(fxUrl(), new TextEncoder().encode('{not json').buffer as ArrayBuffer);
    expect(await loadFxLibrary(async (u) => files.get(u) ?? null)).toBeNull();
  });

  it('copies the procedural tiles into cells 0–15 of the library atlas', () => {
    const src = new Uint8Array(ATLAS_PX * ATLAS_PX * 4);
    for (let y = 0; y < ATLAS_PX; y++)
      for (let x = 0; x < ATLAS_PX; x++) {
        const k = Math.floor(y / TILE_PX) * ATLAS_GRID + Math.floor(x / TILE_PX);
        src.set([k, x % TILE_PX, y % TILE_PX, 255], (y * ATLAS_PX + x) * 4);
      }
    const grid = 16;
    const W = grid * TILE_PX;
    const dst = new Uint8Array(W * W * 4);
    mergeProcedural(src, dst, grid);
    const at = (x: number, y: number) => [...dst.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)];
    for (const k of [0, 5, 15]) expect(at(k * TILE_PX + 3, 9)).toEqual([k, 3, 9, 255]);
    expect(at(16 * TILE_PX - 1, TILE_PX)[3]).toBe(0); // row 1 of the big atlas is untouched
  });
});

class Rec implements Sink {
  ps: Particle[] = [];
  push(p: Particle): boolean {
    this.ps.push({ ...p });
    return true;
  }
}

function impact(surface: Surface, id = 11): FxEvent {
  const t = 10;
  const pos: Vec3 = [0, 0, 1];
  return {
    id,
    kind: 'impactPuff',
    t,
    end: t + durationOf('impactPuff', 0),
    pos,
    normal: [1, 0, 0],
    span: 0,
    source: 'impact',
    priority: PRIORITY.impactPuff,
    surface,
  };
}

function emit(e: FxEvent, age: number): Particle[] {
  const s = new Rec();
  emitEvent(e, age, FLAT_ENV, s);
  return s.ps;
}

describe('emitters with the game sprites', () => {
  afterEach(() => setSprites(new SpriteTable(null)));

  it('metal impacts throw sparks, other surfaces do not', () => {
    setSprites(new SpriteTable(library()));
    const spark = (p: Particle) => p.tile >= 56 && p.tile <= 60;
    expect(emit(impact('metal'), 0.03).filter(spark).length).toBeGreaterThan(0);
    for (const s of ['wood', 'dust', 'glass'] as const)
      expect(emit(impact(s), 0.03).filter(spark)).toEqual([]);
  });

  it('impacts use the surface sprites; coloured sprites get a neutral tint', () => {
    setSprites(new SpriteTable(library()));
    const metal = emit(impact('metal'), 0.05);
    expect(metal.some((p) => p.tile >= 61 && p.tile < 69)).toBe(true); // impact.metal.dust
    const wood = emit(impact('wood'), 0.05);
    const chips = wood.filter((p) => p.tile >= 69 && p.tile < 73);
    expect(chips.length).toBeGreaterThan(0);
    for (const p of chips) {
      expect(p.g).toBeCloseTo(p.r, 6);
      expect(p.b).toBeCloseTo(p.r, 6);
    }
    // no surface sprite for wood dust: the generic dust flipbook
    expect(wood.some((p) => p.tile >= 73 && p.tile < 89)).toBe(true);
  });

  it('stays a pure function of age with flipbooks in use', () => {
    setSprites(new SpriteTable(library()));
    const e = {
      ...impact('metal'),
      kind: 'frag' as const,
      end: 10 + durationOf('frag', 0),
      priority: PRIORITY.frag,
    };
    const a = emit(e, 0.4);
    emit(e, 2);
    emit(e, 0.01);
    expect(emit(e, 0.4)).toEqual(a);
    for (const p of a) {
      expect(p.blend).toBeGreaterThanOrEqual(0);
      expect(p.blend).toBeLessThanOrEqual(1);
      expect(p.tile2 === p.tile || p.tile2 === p.tile + 1).toBe(true);
    }
    // flipbook frames advance with age
    const early = emit(e, 0.05).filter((p) => p.tile >= 16 && p.tile < 32);
    const late = emit(e, 1.5).filter((p) => p.tile >= 16 && p.tile < 32);
    const mean = (ps: Particle[]) => ps.reduce((s, p) => s + p.tile + p.blend, 0) / Math.max(1, ps.length);
    expect(early.length && late.length).toBeGreaterThan(0);
    expect(mean(late)).toBeGreaterThan(mean(early));
  });

  it('without the library the emitters draw the procedural tiles only', () => {
    for (const p of emit(impact('metal'), 0.05)) {
      expect(p.tile).toBeLessThan(16);
      expect(p.tile2).toBe(p.tile);
      expect(p.blend).toBe(0);
    }
  });
});
