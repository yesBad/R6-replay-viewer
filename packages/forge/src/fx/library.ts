/**
 * Fx sprite library build (unit 44): the sprite table (sprites.ts) → each sheet's TextureMap (tier-capped)
 * → frame grid (detected from the pixels unless the table gives it) → frames cut, normalised and packed
 * into one RGBA8 atlas → the `FxLibrary` manifest (@r6/shared contracts/fx.ts) plus research data per
 * source effect (texture references, colour-over-life tables). Pure with respect to the filesystem except
 * `writeFxLibraryDir`, which writes `<cacheDir>/fx/` atomically (temp dir + rename, manifest last).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FxEffectInfo, FxLibrary, FxLibrarySprite } from '@r6/shared';
import type { TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { decodeTextureData, mipForSize, readTextureMap } from '../material';
import { forgeSource } from '../material/source';
import { effectLuts, effectTextureRefs, type FxRefSource, KIND_EFFECT, sampleLut } from './effect';
import { effectEmitters } from './emitters';
import {
  blitCell,
  cellFilled,
  colorStats,
  coverageSource,
  cutFrame,
  detectGrid,
  type Rgba,
  subsample,
} from './sheet';
import { FX_DECODED_EFFECTS, FX_SPRITE_TABLE, type FxSpriteSpec } from './sprites';

/**
 * Bump when the library output changes for the same install (readers treat other versions as stale).
 * 2 (unit 50): decoded emitters and roles per effect, blood sprites.
 */
export const FX_LIBRARY_VERSION = 2;
export const FX_LIBRARY_DIRNAME = 'fx';
export const FX_LIBRARY_FILE = 'library.json';
export const FX_ATLAS_FILE = 'atlas.bin';
/** Atlas layout: 16 × 16 cells of 128 px (2048² RGBA8, 16 MiB); cells 0–15 stay free for the renderer. */
export const FX_ATLAS_CELL = 128;
export const FX_ATLAS_GRID = 16;
export const FX_ATLAS_RESERVED = 16;
export const FX_ATLAS_PAD = 2;
/** Frames kept per sheet (longer flipbooks are sub-sampled evenly; the renderer blends neighbours). */
export const FX_MAX_FRAMES = 16;
/** Mean luminance `grey` sprites are normalised to (unit 42's procedural puffs average ≈ 0.85). */
export const FX_GREY_TARGET = 0.85;

/** Everything the build reads (the default reads the install; tests inject synthetic data). */
export interface FxBuildSource extends FxRefSource {
  /** Best tier ≤ `tierCap` of a TextureMap. */
  texture(uid: bigint, tierCap: number): Promise<TextureData | undefined>;
  gameBuild?: string;
}

export function forgeFxSource(forge: Forge): FxBuildSource {
  const src = forgeSource(forge);
  return {
    has: (uid) => src.has(uid),
    read: (uid, kind) => src.read(uid, kind),
    texture: (uid, tier) => readTextureMap(forge, uid, tier),
  };
}

export interface FxBuildOptions {
  /** Texture tier cap (0..4); the sheets are read at the best tier ≤ this. Default 2. */
  textureTier?: number;
  fingerprint?: string;
  /** Sprite table (default FX_SPRITE_TABLE). */
  table?: readonly FxSpriteSpec[];
  /** Effects decoded for the renderer, by role (default FX_DECODED_EFFECTS). */
  decoded?: Readonly<Record<string, bigint>>;
  signal?: AbortSignal;
  progress?: (phase: string, done: number, total: number) => void;
}

export interface FxBuildResult {
  lib: FxLibrary;
  /** RGBA8 atlas, rows bottom-up. */
  atlas: Uint8Array;
}

/**
 * Research data of one effect: texture references, colour tables and (unit 50) its decoded emitters, with
 * each emitter's sheet named by the sprite key `spriteOf` gives its map (undefined when unreadable).
 */
export function readEffectInfo(
  src: FxRefSource,
  uid: bigint,
  spriteOf?: (map: string) => FxSpriteSpec['key'] | undefined,
): FxEffectInfo | undefined {
  const r = src.read(uid, KIND_EFFECT);
  if (!r || r.kind !== KIND_EFFECT) return undefined;
  const refs = effectTextureRefs(src, r.payload, uid);
  const emitters = effectEmitters(r.payload, refs);
  if (spriteOf)
    for (const e of emitters) {
      const k = e.map ? spriteOf(e.map) : undefined;
      if (k) e.sprite = k;
    }
  const info: FxEffectInfo = {
    uid: uid.toString(),
    size: r.payload.length,
    textures: refs.map((t) => ({
      map: t.map.toString(),
      role: t.role,
      at: t.at,
    })),
    luts: effectLuts(r.payload).map((l) => ({ at: l.at, n: l.n, samples: sampleLut(l) })),
  };
  if (emitters.length) info.emitters = emitters;
  return info;
}

/** Mip whose frames are at least `cell` px (the smallest such), else the largest mip. */
function mipForFrames(t: TextureData, cols: number, rows: number, cell: number): number {
  for (let i = t.mips.length - 1; i >= 0; i--) {
    const m = t.mips[i];
    if (Math.min(m.width / cols, m.height / rows) >= cell) return i;
  }
  return 0;
}

/**
 * Sheet cells in play order, as cell indices k (column k % cols, row ⌊k / cols⌋ from the top of the
 * decoded image): **rows from the bottom up**, left to right within a row. Evidence: the frag fireball
 * flipbook (845085680) has its small → large bright fireballs in the bottom row and dim smoke remnants
 * in the top rows, and the smoke puff sheet (3117336035) runs dense (bottom) → thin wisps (top).
 */
export function playOrder(cols: number, rows: number): number[] {
  const out: number[] = [];
  for (let r = rows - 1; r >= 0; r--) for (let c = 0; c < cols; c++) out.push(r * cols + c);
  return out;
}

/** Frames to keep, in play order: every filled cell (variants) or first..last filled (flipbook). */
export function sheetFrames(img: Rgba, cols: number, rows: number, mode: FxSpriteSpec['mode']): number[] {
  const order = playOrder(cols, rows);
  const filled = order.map((k) => cellFilled(img, cols, rows, k % cols, Math.floor(k / cols)));
  if (mode === 'variants') return order.filter((_, i) => filled[i]);
  const first = filled.indexOf(true);
  const last = filled.lastIndexOf(true);
  return first < 0 ? [] : order.slice(first, last + 1);
}

export async function buildFxLibrary(src: FxBuildSource, opts: FxBuildOptions = {}): Promise<FxBuildResult> {
  const t0 = Date.now();
  const table = opts.table ?? FX_SPRITE_TABLE;
  const tier = opts.textureTier ?? 2;
  const W = FX_ATLAS_GRID * FX_ATLAS_CELL;
  const atlas = new Uint8Array(W * W * 4);
  const sprites: FxLibrarySprite[] = [];
  const missing: string[] = [];
  const unverified: string[] = [];
  const effects = new Map<string, FxEffectInfo | null>();
  // one sprite per map (the first table entry wins), so decoded emitters can name their sheet
  const keyOfMap = new Map<string, FxSpriteSpec['key']>();
  for (const s of table) if (!keyOfMap.has(s.map.toString())) keyOfMap.set(s.map.toString(), s.key);
  for (const s of table)
    for (const m of s.stands ?? []) if (!keyOfMap.has(m.toString())) keyOfMap.set(m.toString(), s.key);
  const spriteOf = (map: string) => keyOfMap.get(map);
  let next = FX_ATLAS_RESERVED;
  const capacity = FX_ATLAS_GRID * FX_ATLAS_GRID;
  for (const [i, spec] of table.entries()) {
    opts.signal?.throwIfAborted();
    opts.progress?.('sprites', i, table.length);
    const ek = spec.effect.toString();
    if (!effects.has(ek)) effects.set(ek, readEffectInfo(src, spec.effect, spriteOf) ?? null);
    const eff = effects.get(ek);
    const verified = !!eff?.textures.some((t) => t.map === spec.map.toString());
    const t = await src.texture(spec.map, tier);
    if (!t) {
      missing.push(spec.key);
      continue;
    }
    const probe = await decodeTextureData(t, mipForSize(t, 512));
    if (!probe) {
      missing.push(spec.key);
      continue;
    }
    const guess = spec.grid ? undefined : detectGrid(probe);
    const [cols, rows] = spec.grid ?? [guess?.cols ?? 1, guess?.rows ?? 1];
    const img = await decodeTextureData(t, mipForFrames(t, cols, rows, FX_ATLAS_CELL - 2 * FX_ATLAS_PAD));
    if (!img) {
      missing.push(spec.key);
      continue;
    }
    const sheet = sheetFrames(img, cols, rows, spec.mode);
    const all = spec.frames && spec.mode === 'flipbook' ? sheet.slice(0, spec.frames) : sheet;
    const frames = subsample(all, Math.min(FX_MAX_FRAMES, spec.max ?? FX_MAX_FRAMES));
    if (!frames.length || next + frames.length > capacity) {
      missing.push(spec.key);
      continue;
    }
    const cov = coverageSource(img);
    const st = colorStats(img, cov);
    const gain =
      spec.rgb === 'grey' && st.lum > 0.02 ? Math.min(3, Math.max(0.5, FX_GREY_TARGET / st.lum)) : 1;
    const cell = next;
    for (const k of frames) {
      const tile = cutFrame(img, cols, rows, k % cols, Math.floor(k / cols), FX_ATLAS_CELL, FX_ATLAS_PAD, {
        src: cov,
        rgb: spec.rgb,
        gain,
        rotate: spec.rotate,
      });
      blitCell(atlas, FX_ATLAS_GRID, FX_ATLAS_CELL, next++, tile);
    }
    if (!verified) unverified.push(spec.key);
    const fw = t.width / cols;
    const fh = t.height / rows;
    sprites.push({
      key: spec.key,
      map: spec.map.toString(),
      effect: ek,
      verified,
      mode: spec.mode,
      rgb: spec.rgb,
      cell,
      count: frames.length,
      grid: [cols, rows],
      gridSource: spec.grid ? 'table' : 'detected',
      sheetFrames: sheet.length,
      aspect: Math.round((spec.rotate ? fh / fw : fw / fh) * 1000) / 1000,
      rotated: !!spec.rotate,
      format: t.format,
      width: t.width,
      height: t.height,
      tier: t.tier,
      coverage: cov,
      lum: Math.round(st.lum * 1000) / 1000,
      sat: Math.round(st.sat * 1000) / 1000,
      mean: st.mean.map((v) => Math.round(v * 1000) / 1000) as [number, number, number],
    });
  }
  opts.progress?.('sprites', table.length, table.length);
  // unit 50: the effects the renderer's recipes come from, decoded, with their role
  const roles = opts.decoded ?? FX_DECODED_EFFECTS;
  for (const [role, uid] of Object.entries(roles)) {
    opts.signal?.throwIfAborted();
    const ek = uid.toString();
    if (!effects.has(ek)) effects.set(ek, readEffectInfo(src, uid, spriteOf) ?? null);
    const e = effects.get(ek);
    if (e && !e.role) e.role = role;
  }
  // sprites whose map is gone are not in the atlas: drop their keys from the emitters
  const present = new Set(sprites.map((s) => s.key as string));
  for (const e of effects.values())
    for (const em of e?.emitters ?? []) if (em.sprite && !present.has(em.sprite)) delete em.sprite;
  const lib: FxLibrary = {
    format: 'r6-fx',
    version: FX_LIBRARY_VERSION,
    builtAt: new Date().toISOString(),
    textureTier: tier,
    atlas: {
      uri: FX_ATLAS_FILE,
      width: W,
      height: W,
      format: 'rgba8',
      cell: FX_ATLAS_CELL,
      grid: FX_ATLAS_GRID,
      reserved: FX_ATLAS_RESERVED,
      pad: FX_ATLAS_PAD,
    },
    sprites,
    effects: [...effects.values()].filter((e): e is FxEffectInfo => !!e),
    stats: {
      sprites: sprites.length,
      cells: next - FX_ATLAS_RESERVED,
      missing,
      unverified,
      ms: Date.now() - t0,
    },
  };
  if (src.gameBuild) lib.gameBuild = src.gameBuild;
  if (opts.fingerprint) lib.fingerprint = opts.fingerprint;
  return { lib, atlas };
}

function rmQuiet(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // locked by a reader (Windows); the next build cleans it up
  }
}

/** Publish a library directory: atlas, then `library.json` last into `tmp`, then swap `tmp` → `dir`. */
export function publishFxLibrary(tmp: string, dir: string, res: FxBuildResult): void {
  fs.writeFileSync(path.join(tmp, FX_ATLAS_FILE), res.atlas);
  fs.writeFileSync(path.join(tmp, FX_LIBRARY_FILE), JSON.stringify(res.lib));
  const old = `${dir}.old-${process.pid}-${Date.now().toString(36)}`;
  const had = fs.existsSync(dir);
  if (had) fs.renameSync(dir, old);
  try {
    fs.renameSync(tmp, dir);
  } catch (e) {
    if (had) fs.renameSync(old, dir);
    throw e;
  }
  if (had) rmQuiet(old);
}

/**
 * Build the library from the install into `<cacheDir>/fx/` (temp dir, manifest last, then swapped in so
 * a failed or cancelled build never leaves a half-written library).
 */
export async function writeFxLibraryDir(
  src: FxBuildSource,
  cacheDir: string,
  opts: FxBuildOptions = {},
): Promise<FxLibrary> {
  const dir = path.join(cacheDir, FX_LIBRARY_DIRNAME);
  const tmp = `${dir}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const res = await buildFxLibrary(src, opts);
    opts.signal?.throwIfAborted();
    publishFxLibrary(tmp, dir, res);
    return res.lib;
  } catch (e) {
    rmQuiet(tmp);
    throw e;
  }
}

/** Read a published library manifest (undefined when missing or unreadable). */
export function readFxLibrary(cacheDir: string): FxLibrary | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cacheDir, FX_LIBRARY_DIRNAME, FX_LIBRARY_FILE), 'utf8'));
    return j && j.format === 'r6-fx' && Array.isArray(j.sprites) ? (j as FxLibrary) : undefined;
  } catch {
    return undefined;
  }
}
