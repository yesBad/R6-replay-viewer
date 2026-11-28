/**
 * Decal library build: seed definitions → every decal definition of their assets → materials (unit 11)
 * → textures (albedo, normal, role-3 mask; tier-capped and sanitised like MapScene textures) → the
 * `DecalLibrary` manifest (@r6/shared contracts/decals.ts). Pure with respect to the filesystem except
 * `writeDecalLibraryDir`, which writes `<cacheDir>/decals/` atomically (temp dir + rename, manifest
 * last). OWNER: unit 41.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DecalDefInfo, DecalLibrary, DecalMaterialInfo, MapTexture } from '@r6/shared';
import type { MaterialDef, TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { sanitizeTexture } from '../mapscene/textures';
import { readMaterial, readTextureMap } from '../material';
import { forgeSource as resourceSource } from '../material/source';
import { type DecalDefRecord, KIND_DECAL_DEF, parseDecalDef } from './def';
import { DECAL_SEED_UIDS } from './seeds';

/** Bump when the library output changes for the same install (readers treat other versions as stale). */
export const DECAL_LIBRARY_VERSION = 2;
export const DECAL_LIBRARY_FILE = 'library.json';

export interface DecalSubFile {
  uid: bigint;
  kind: number;
  payload: Uint8Array;
}

/** Everything the build reads (the default reads the install; tests inject synthetic data). */
export interface DecalBuildSource {
  /** A decal definition sub-file by uid (undefined when missing or not a definition). */
  read(uid: bigint): DecalSubFile | undefined;
  /** Every sub-file of the asset that holds `uid` (including it). */
  siblings(uid: bigint): DecalSubFile[];
  material(uid: bigint): Promise<MaterialDef | undefined>;
  /** Best tier ≤ `tierCap` of a TextureMap. */
  texture(uid: bigint, tierCap: number): Promise<TextureData | undefined>;
  gameBuild?: string;
}

export function forgeDecalSource(forge: Forge): DecalBuildSource {
  const src = resourceSource(forge);
  return {
    read: (uid) => {
      const r = src.read(uid, KIND_DECAL_DEF);
      return r ? { uid, kind: r.kind, payload: r.payload } : undefined;
    },
    siblings: (uid) => {
      try {
        const r = forge.read(uid);
        return r ? r.siblings.map((s) => ({ uid: s.uid, kind: s.kind, payload: s.payload })) : [];
      } catch {
        return [];
      }
    },
    material: (uid) => readMaterial(forge, uid),
    texture: (uid, tier) => readTextureMap(forge, uid, tier),
  };
}

export interface DecalBuildOptions {
  /** Texture tier cap 0..4 (settings.assets.textureTier). */
  textureTier: number;
  /** Seed definitions (default `DECAL_SEED_UIDS`). */
  seeds?: readonly bigint[];
  /** Expand seeds to every definition of their assets (default true). */
  expand?: boolean;
  fingerprint?: string;
  progress?(phase: string, done: number, total: number): void;
  signal?: AbortSignal;
}

export interface DecalWriter {
  write(uri: string, bytes: Uint8Array): void;
}

/** Seeds plus (when `expand`) every decal definition in the seeds' assets, sorted by uid. */
export function collectDecalDefs(
  src: DecalBuildSource,
  seeds: readonly bigint[],
  expand = true,
): DecalDefRecord[] {
  const out = new Map<bigint, DecalDefRecord>();
  const add = (s: DecalSubFile) => {
    if (s.kind !== KIND_DECAL_DEF || out.has(s.uid)) return;
    const d = parseDecalDef(s.uid, s.payload);
    if (d) out.set(s.uid, d);
  };
  const seenSiblings = new Set<bigint>();
  for (const uid of seeds) {
    const r = src.read(uid);
    if (r) add(r);
    if (!expand || seenSiblings.has(uid)) continue;
    for (const s of src.siblings(uid)) {
      seenSiblings.add(s.uid);
      add(s);
    }
  }
  return [...out.values()].sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
}

type Role = NonNullable<MapTexture['role']>;

/** Textures a decal material uses: albedo, normal, and the role-3 texture as mask when there is no albedo. */
export function decalMaterialTextures(m: MaterialDef): [Role, bigint][] {
  const out: [Role, bigint][] = [];
  if (m.albedo) out.push(['albedo', m.albedo]);
  else if (m.detail) out.push(['mask', m.detail]);
  if (m.normal) out.push(['normal', m.normal]);
  return out;
}

/** Build the library: definitions, materials and textures (textures go through `writer`). */
export async function buildDecalLibrary(
  src: DecalBuildSource,
  writer: DecalWriter,
  opts: DecalBuildOptions,
): Promise<DecalLibrary> {
  const t0 = performance.now();
  const tier = Math.max(0, Math.min(4, Math.round(Number.isFinite(opts.textureTier) ? opts.textureTier : 2)));
  const check = () => opts.signal?.throwIfAborted();
  opts.progress?.('definitions', 0, 1);
  const recs = collectDecalDefs(src, opts.seeds ?? DECAL_SEED_UIDS, opts.expand !== false);
  check();

  const materials: DecalMaterialInfo[] = [];
  const matIndex = new Map<bigint, number>();
  const textures: MapTexture[] = [];
  const texIndex = new Map<bigint, number>();
  let textureBytes = 0;
  let unresolvedMaterials = 0;
  let unresolvedTextures = 0;

  const texture = async (uid: bigint, role: Role): Promise<number | undefined> => {
    const hit = texIndex.get(uid);
    if (hit !== undefined) return hit;
    const data = await src.texture(uid, tier);
    const r = data ? sanitizeTexture(data, tier) : undefined;
    if (!r?.ok) {
      unresolvedTextures++;
      return undefined;
    }
    const t = r.tex;
    const id = textures.length;
    const uri = `textures/${id}.bin`;
    writer.write(uri, t.data);
    textureBytes += t.data.length;
    textures.push({
      id,
      uid: uid.toString(),
      uri,
      format: t.format,
      width: t.width,
      height: t.height,
      srgb: t.srgb,
      mips: t.mips,
      role,
    });
    texIndex.set(uid, id);
    return id;
  };

  const defs: DecalDefInfo[] = [];
  let textured = 0;
  for (let i = 0; i < recs.length; i++) {
    check();
    opts.progress?.('materials', i, recs.length);
    const d = recs[i];
    let mi = matIndex.get(d.material);
    if (mi === undefined && d.material !== 0n) {
      const m = await src.material(d.material);
      if (!m) unresolvedMaterials++;
      else {
        const info: DecalMaterialInfo = {
          id: materials.length,
          uid: d.material.toString(),
          color: m.color,
          alphaMode: m.alphaMode,
        };
        if (m.alphaCutoff !== undefined) info.alphaCutoff = m.alphaCutoff;
        if (m.shaderClass !== undefined) info.shaderClass = m.shaderClass;
        if (m.hint) info.hint = m.hint;
        for (const [role, uid] of decalMaterialTextures(m)) {
          const id = await texture(uid, role);
          if (id === undefined) continue;
          if (role === 'albedo') info.albedo = id;
          else if (role === 'mask') info.mask = id;
          else if (role === 'normal') info.normal = id;
        }
        mi = info.id;
        materials.push(info);
        matIndex.set(d.material, mi);
      }
    }
    const def: DecalDefInfo = {
      uid: d.uid.toString(),
      size: d.size,
      jitter: d.jitter,
      depth: d.depth,
      atlas: [d.cols, d.rows],
      tinted: d.tinted,
      flags: d.flags,
    };
    if (d.fade) def.fade = d.fade;
    if (mi !== undefined) {
      def.material = mi;
      const m = materials[mi];
      if (m.albedo !== undefined || m.mask !== undefined) textured++;
    }
    defs.push(def);
  }
  opts.progress?.('materials', recs.length, recs.length);

  const lib: DecalLibrary = {
    format: 'r6-decals',
    version: DECAL_LIBRARY_VERSION,
    builtAt: new Date().toISOString(),
    textureTier: tier,
    defs,
    materials,
    textures,
    stats: {
      defs: defs.length,
      textured,
      materials: materials.length,
      textures: textures.length,
      textureBytes,
      unresolvedMaterials,
      unresolvedTextures,
      ms: Math.round(performance.now() - t0),
    },
  };
  if (src.gameBuild) lib.gameBuild = src.gameBuild;
  if (opts.fingerprint) lib.fingerprint = opts.fingerprint;
  return lib;
}

function rmQuiet(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // locked by a reader (Windows); the next build cleans it up
  }
}

/** Directory writer (creates sub-directories). */
export function dirDecalWriter(dir: string): DecalWriter {
  return {
    write(uri, bytes) {
      const f = path.join(dir, ...uri.split('/'));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, bytes);
    },
  };
}

/** Publish a library directory: write `library.json` last into `tmp`, then swap `tmp` → `dir`. */
export function publishDecalLibrary(tmp: string, dir: string, lib: DecalLibrary): void {
  fs.writeFileSync(path.join(tmp, DECAL_LIBRARY_FILE), JSON.stringify(lib));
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
 * Build the library from the install into `<cacheDir>/decals/` (temp dir, manifest last, then swapped in
 * so a failed or cancelled build never leaves a half-written library).
 */
export async function writeDecalLibraryDir(
  src: DecalBuildSource,
  cacheDir: string,
  opts: DecalBuildOptions,
): Promise<DecalLibrary> {
  const dir = path.join(cacheDir, 'decals');
  const tmp = `${dir}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const lib = await buildDecalLibrary(src, dirDecalWriter(tmp), opts);
    opts.signal?.throwIfAborted();
    publishDecalLibrary(tmp, dir, lib);
    return lib;
  } catch (e) {
    rmQuiet(tmp);
    throw e;
  }
}

/** Read a published library (undefined when missing or unreadable). */
export function readDecalLibrary(cacheDir: string): DecalLibrary | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cacheDir, 'decals', DECAL_LIBRARY_FILE), 'utf8'));
    return j && j.format === 'r6-decals' ? (j as DecalLibrary) : undefined;
  } catch {
    return undefined;
  }
}
