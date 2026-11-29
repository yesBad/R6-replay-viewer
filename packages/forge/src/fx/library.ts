/**
 * Fx sprite library build (unit 44): the sprite table (sprites.ts) → each sheet's TextureMap (tier-capped)
 * → frame grid (detected from the pixels unless the table gives it) → frames cut, normalised and packed
 * into one RGBA8 atlas → the `FxLibrary` manifest (@r6/shared contracts/fx.ts) plus research data per
 * source effect (texture references, colour-over-life tables). Pure with respect to the filesystem except
 * `writeFxLibraryDir`, which writes `<cacheDir>/fx/` atomically (temp dir + rename, manifest last).
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  FxEffectInfo,
  FxEffectLight,
  FxEffectSetCurves,
  FxLibrary,
  FxLibrarySprite,
  FxMeshMaterial,
  FxScreenEffect,
} from '@r6/shared';
import type { MaterialDef, TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { EMISSIVE_MAX_INTENSITY, EMISSIVE_REFERENCE } from '../mapscene/materials';
import { decodeTextureData, mipForSize, readTextureMap, resolveMaterial } from '../material';
import { forgeSource } from '../material/source';
import { srgbToLinear } from '../material/tints';
import { decodeMeshSync } from '../mesh';
import { effectLuts, effectTextureRefs, type FxRefSource, KIND_EFFECT, sampleLut } from './effect';
import {
  effectSetLight,
  effectSetMeshMaps,
  effectSetMeshMaterials,
  KIND_SURFACE_RESPONSE,
  responseImpactEffect,
} from './effectSet';
import { effectEmitters } from './emitters';
import type { FxMuzzleSource } from './muzzle';
import { FX_SCREEN_DETONATIONS, readScreenEffect, readSetCurves } from './screen';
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
import {
  FX_DECODED_EFFECTS,
  FX_EFFECT_SETS,
  FX_SPRITE_TABLE,
  type FxSpriteSpec,
  impactFamilyOf,
} from './sprites';

/**
 * Bump when the library output changes for the same install (readers treat other versions as stale).
 * 2 (unit 50): decoded emitters and roles per effect, blood sprites.
 * 3 (unit 52): effect-set lights, mesh materials, surfaces, larger atlas.
 * 4 (unit 59): lights' candela, the blinding gadgets' screen effects, the smoke grenade's set curves.
 */
export const FX_LIBRARY_VERSION = 4;

/** Effect sets whose keyed curves the renderer uses without a light (unit 59). */
export const FX_SET_CURVE_ROLES: readonly string[] = ['smoke'];
export const FX_LIBRARY_DIRNAME = 'fx';
export const FX_LIBRARY_FILE = 'library.json';
export const FX_ATLAS_FILE = 'atlas.bin';
/**
 * Atlas layout: 16 columns of 128 px cells (2048 px wide, RGBA8); cells 0–15 stay free for the renderer.
 * Unit 52: the rows grow with the sheets (at least 16, at most `FX_ATLAS_MAX_ROWS`, a multiple of 4).
 */
export const FX_ATLAS_CELL = 128;
export const FX_ATLAS_GRID = 16;
export const FX_ATLAS_MAX_ROWS = 32;
export const FX_ATLAS_RESERVED = 16;
export const FX_ATLAS_PAD = 2;
/** Frames kept per sheet (longer flipbooks are sub-sampled evenly; the renderer blends neighbours). */
export const FX_MAX_FRAMES = 16;
/** Mean luminance `grey` sprites are normalised to (unit 42's procedural puffs average ≈ 0.85). */
export const FX_GREY_TARGET = 0.85;

/** Everything the build reads (the default reads the install; tests inject synthetic data). */
export interface FxBuildSource extends FxRefSource, FxMuzzleSource {
  /** Best tier ≤ `tierCap` of a TextureMap. */
  texture(uid: bigint, tierCap: number): Promise<TextureData | undefined>;
  /** Unit 52: every surface response (kind 2FDE1A62) of the install, with its payload. */
  responses?(): Iterable<[bigint, Uint8Array]>;
  /** Unit 52: a material through the forge's material parser (the effect sets' mesh materials). */
  material?(uid: bigint): MaterialDef | undefined;
  gameBuild?: string;
}

/** Forges holding the surface responses (unit 40's surface scan reads the same: base + per-map). */
const RESPONSE_FORGES = /^datapc64(_pvp\d+\w*_mod|_tdm\d+\w*|_r6_menuworld_playgo)?\.forge$/i;

/** Surface responses of the base and per-map forges (≈ 25 files). */
function* forgeResponses(forge: Forge): Iterable<[bigint, Uint8Array]> {
  const idx = forge.index;
  const seen = new Set<bigint>();
  for (let f = 0; f < idx.forges.length; f++) {
    if (!RESPONSE_FORGES.test(idx.forges[f].name)) continue;
    const assets = new Set<number>();
    for (const e of idx.entriesOfForge(f)) assets.add(idx.d.entryAsset[e]);
    for (const a of assets) {
      let item: ReturnType<typeof forge.reader.readAsset>;
      try {
        item = forge.reader.readAsset(a);
      } catch {
        continue;
      }
      for (const s of item.subs)
        if (s.kind === KIND_SURFACE_RESPONSE && !seen.has(s.uid)) {
          seen.add(s.uid);
          yield [s.uid, s.payload];
        }
    }
  }
}

export function forgeFxSource(forge: Forge): FxBuildSource {
  const src = forgeSource(forge);
  return {
    has: (uid) => src.has(uid),
    read: (uid, kind) => src.read(uid, kind),
    texture: (uid, tier) => readTextureMap(forge, uid, tier),
    responses: () => forgeResponses(forge),
    material: (uid) => resolveMaterial(src, uid),
    meshExtent: (uid) => meshExtentOf(forge, uid),
  };
}

/** Bounding-box size (m) of a mesh, or undefined when it does not decode. */
function meshExtentOf(forge: Forge, uid: bigint): [number, number, number] | undefined {
  const m = decodeMeshSync(forge, uid, {
    maxLods: 1,
    skip: { normals: true, tangents: true, uvs: true, colors: true, skin: true },
  });
  const b = m?.bounds;
  if (!b) return undefined;
  return [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
}

export interface FxBuildOptions {
  /** Texture tier cap (0..4); the sheets are read at the best tier ≤ this. Default 2. */
  textureTier?: number;
  fingerprint?: string;
  /** Sprite table (default FX_SPRITE_TABLE). */
  table?: readonly FxSpriteSpec[];
  /** Effects decoded for the renderer, by role (default FX_DECODED_EFFECTS). */
  decoded?: Readonly<Record<string, bigint>>;
  /** Effect sets whose light the renderer uses, by role (default FX_EFFECT_SETS). */
  sets?: Readonly<Record<string, bigint>>;
  /** Unit 59: detonations of the blinding gadgets, by role (default FX_SCREEN_DETONATIONS). */
  screens?: Readonly<Record<string, bigint>>;
  /** Roles in `sets` whose mesh material the renderer uses (default `muzzle`). */
  meshRoles?: readonly string[];
  /** Most cell rows the atlas may grow to (default FX_ATLAS_MAX_ROWS). */
  maxRows?: number;
  /** Resolve the install's surface responses to surface families (default true when the source can list them). */
  responses?: boolean;
  signal?: AbortSignal;
  progress?: (phase: string, done: number, total: number) => void;
}

export interface FxBuildResult {
  lib: FxLibrary;
  /** RGBA8 atlas, rows bottom-up. */
  atlas: Uint8Array;
}

const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

/**
 * The first emissive material of an effect set's meshes, as an `FxMeshMaterial`: colour as stored and
 * linear, strength as stored and the intensity map materials get for it (`EMISSIVE_REFERENCE`), and the
 * material colour's alpha. Undefined without a source material parser or an emissive mesh material.
 */
export function effectSetMeshMaterial(
  src: FxBuildSource,
  set: bigint,
  role: string,
): FxMeshMaterial | undefined {
  for (const uid of effectSetMeshMaterials(src, set)) {
    const def = src.material?.(uid);
    const ec = def?.emissiveColor;
    const es = def?.emissiveStrength;
    if (!def || !ec || es === undefined || !Number.isFinite(es)) continue;
    const out: FxMeshMaterial = {
      role,
      set: set.toString(),
      material: uid.toString(),
      emissiveColor: [round4(ec[0]), round4(ec[1]), round4(ec[2])],
      color: [round4(srgbToLinear(ec[0])), round4(srgbToLinear(ec[1])), round4(srgbToLinear(ec[2]))],
      emissiveStrength: round4(es),
      intensity: round4(Math.min(EMISSIVE_MAX_INTENSITY, Math.max(0, es / EMISSIVE_REFERENCE))),
      opacity: round4(def.color[3] ?? 1),
    };
    const map = def.emissive ?? def.albedo;
    if (map !== undefined) out.map = map.toString();
    return out;
  }
  return undefined;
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
function mipForFrames(
  t: TextureData,
  cols: number,
  rows: number,
  cell: number,
  part?: FxSpriteSpec['crop'],
): number {
  const cw = part ? part[2] - part[0] : 1;
  const ch = part ? part[3] - part[1] : 1;
  for (let i = t.mips.length - 1; i >= 0; i--) {
    const m = t.mips[i];
    if (Math.min((m.width * cw) / cols, (m.height * ch) / rows) >= cell) return i;
  }
  return 0;
}

/** The `part` of an image ([u0, v0, u1, v1], v from the top), or the image itself. */
export function crop<T extends Rgba | undefined | null>(img: T, part?: FxSpriteSpec['crop']): T {
  if (!img || !part) return img;
  const x0 = Math.max(0, Math.floor(part[0] * img.width));
  const x1 = Math.min(img.width, Math.max(x0 + 1, Math.round(part[2] * img.width)));
  const y0 = Math.max(0, Math.floor(part[1] * img.height));
  const y1 = Math.min(img.height, Math.max(y0 + 1, Math.round(part[3] * img.height)));
  const w = x1 - x0;
  const h = y1 - y0;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    rgba.set(img.rgba.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x1) * 4), y * w * 4);
  return { ...img, rgba, width: w, height: h } as T;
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
  const maxRows = Math.max(FX_ATLAS_GRID, opts.maxRows ?? FX_ATLAS_MAX_ROWS);
  const full = new Uint8Array(W * maxRows * FX_ATLAS_CELL * 4);
  const sprites: FxLibrarySprite[] = [];
  const missing: string[] = [];
  const unverified: string[] = [];
  const meshMaps = new Map<bigint, bigint[]>();
  const meshMapsOf = (set: bigint) => {
    let m = meshMaps.get(set);
    if (!m) {
      m = effectSetMeshMaps(src, set);
      meshMaps.set(set, m);
    }
    return m;
  };
  const effects = new Map<string, FxEffectInfo | null>();
  // one sprite per map (the first table entry wins), so decoded emitters can name their sheet
  const keyOfMap = new Map<string, FxSpriteSpec['key']>();
  for (const s of table) if (!keyOfMap.has(s.map.toString())) keyOfMap.set(s.map.toString(), s.key);
  for (const s of table)
    for (const m of s.stands ?? []) if (!keyOfMap.has(m.toString())) keyOfMap.set(m.toString(), s.key);
  const spriteOf = (map: string) => keyOfMap.get(map);
  let next = FX_ATLAS_RESERVED;
  const capacity = FX_ATLAS_GRID * maxRows;
  for (const [i, spec] of table.entries()) {
    opts.signal?.throwIfAborted();
    opts.progress?.('sprites', i, table.length);
    const ek = spec.effect.toString();
    if (!effects.has(ek)) effects.set(ek, readEffectInfo(src, spec.effect, spriteOf) ?? null);
    const eff = effects.get(ek);
    const setMaps = spec.set !== undefined ? meshMapsOf(spec.set) : undefined;
    const verified = setMaps
      ? setMaps.includes(spec.map)
      : !!eff?.textures.some((t) => t.map === spec.map.toString());
    const t = await src.texture(spec.map, tier);
    if (!t) {
      missing.push(spec.key);
      continue;
    }
    const probe = crop(await decodeTextureData(t, mipForSize(t, 512)), spec.crop);
    if (!probe) {
      missing.push(spec.key);
      continue;
    }
    const guess = spec.grid ? undefined : detectGrid(probe);
    const [cols, rows] = spec.grid ?? [guess?.cols ?? 1, guess?.rows ?? 1];
    const img = crop(
      await decodeTextureData(t, mipForFrames(t, cols, rows, FX_ATLAS_CELL - 2 * FX_ATLAS_PAD, spec.crop)),
      spec.crop,
    );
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
      blitCell(full, FX_ATLAS_GRID, FX_ATLAS_CELL, next++, tile);
    }
    if (!verified) unverified.push(spec.key);
    const cw = spec.crop ? spec.crop[2] - spec.crop[0] : 1;
    const ch = spec.crop ? spec.crop[3] - spec.crop[1] : 1;
    const fw = (t.width * cw) / cols;
    const fh = (t.height * ch) / rows;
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
  // unit 52: the lights of the effect sets the renderer uses
  const lights: FxEffectLight[] = [];
  for (const [role, set] of Object.entries(opts.sets ?? FX_EFFECT_SETS)) {
    opts.signal?.throwIfAborted();
    const l = effectSetLight(src, set, role);
    if (l) lights.push(l);
  }
  // unit 52: the emissive material of the sets' meshes (the muzzle flash's colour and strength)
  const meshes: FxMeshMaterial[] = [];
  for (const role of src.material ? (opts.meshRoles ?? ['muzzle']) : []) {
    const set = (opts.sets ?? FX_EFFECT_SETS)[role];
    const m = set !== undefined ? effectSetMeshMaterial(src, set, role) : undefined;
    if (m) meshes.push(m);
  }
  // unit 59: the blinding gadgets' screen effects and the light-less sets' curves
  const screens: FxScreenEffect[] = [];
  for (const [role, det] of Object.entries(opts.screens ?? FX_SCREEN_DETONATIONS)) {
    opts.signal?.throwIfAborted();
    const sc = readScreenEffect(src, role, det);
    if (sc) screens.push(sc);
  }
  const setCurves: FxEffectSetCurves[] = [];
  for (const role of FX_SET_CURVE_ROLES) {
    const set = (opts.sets ?? FX_EFFECT_SETS)[role];
    const c = set !== undefined ? readSetCurves(src, role, set) : undefined;
    if (c) setCurves.push(c);
  }
  // unit 52: surface family of every surface response (breakables name theirs: MapBreakable.surfaceTypes)
  const surfaces: Record<string, string> = {};
  if (src.responses && opts.responses !== false) {
    const memo = new Map<bigint, bigint | undefined>();
    for (const [uid, payload] of src.responses()) {
      opts.signal?.throwIfAborted();
      const fx = responseImpactEffect(src, payload, memo);
      const fam = fx !== undefined ? impactFamilyOf(fx) : undefined;
      if (fam) surfaces[uid.toString()] = fam;
    }
  }
  // the atlas keeps the rows in use (a multiple of 4, at least square)
  const used = Math.ceil(next / FX_ATLAS_GRID);
  const atlasRows = Math.min(maxRows, Math.max(FX_ATLAS_GRID, Math.ceil(used / 4) * 4));
  const atlas = full.slice(0, W * atlasRows * FX_ATLAS_CELL * 4);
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
      height: atlasRows * FX_ATLAS_CELL,
      format: 'rgba8',
      cell: FX_ATLAS_CELL,
      grid: FX_ATLAS_GRID,
      reserved: FX_ATLAS_RESERVED,
      pad: FX_ATLAS_PAD,
      rows: atlasRows,
    },
    sprites,
    effects: [...effects.values()].filter((e): e is FxEffectInfo => !!e),
    lights,
    meshes,
    surfaces,
    screens,
    setCurves,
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
