/**
 * `Forge` facade: install dir + index + Oodle + reader. Every forge unit takes a `Forge`.
 *   const forge = await openForge({ gameDir, indexPath });   // builds/refreshes the index if needed
 *   const res = forge.read(uid);                              // Resource (kind + payload)
 */
import fs from 'node:fs';
import path from 'node:path';
import { toUid } from './bytes';
import {
  type BuildIndexOptions,
  buildIndex,
  FORGE_INFO_VERSION,
  type ForgeIndex,
  loadIndex,
  saveIndex,
  staleForges,
} from './forgeIndex';
import { loadOodle, type Oodle } from './oodle';
import { ForgeReader, type Resource } from './reader';
import { decodeTextureRgba, parseTexturePayload, type TexturePayload } from './texture';

export interface OpenForgeOptions {
  gameDir: string;
  /** Where the persistent index lives (read, and written after (re)building). */
  indexPath?: string;
  oodlePath?: string;
  /** Rebuild stale forges (default true). False = use the index as-is even if stale. */
  refresh?: boolean;
  /**
   * Forge names to walk again even when unchanged (refresh only), e.g. the package forge of a World the index
   * should hold but does not. Unknown names are ignored.
   */
  rewalk?: readonly string[];
  onIndexProgress?: BuildIndexOptions['onProgress'];
  cacheBytes?: number;
}

export interface Forge {
  gameDir: string;
  index: ForgeIndex;
  oodle: Oodle;
  reader: ForgeReader;
  read(uid: bigint | string | number): Resource | undefined;
  kindOf(uid: bigint | string | number): number | undefined;
  has(uid: bigint | string | number): boolean;
  /** Parse a compiled texture payload by uid. */
  texture(uid: bigint | string | number): TexturePayload | undefined;
  /** Decode a texture uid to RGBA (largest stored mip unless `mip`). */
  textureRgba(
    uid: bigint | string | number,
    mip?: number,
  ): Promise<{ rgba: Uint8Array; width: number; height: number } | undefined>;
  close(): void;
}

export async function openForge(opts: OpenForgeOptions): Promise<Forge> {
  const oodle = await loadOodle(opts.oodlePath);
  let index = opts.indexPath ? loadIndex(opts.indexPath, opts.gameDir) : undefined;
  if (index && path.resolve(index.gameDir) !== path.resolve(opts.gameDir)) index = undefined;
  const rewalk =
    opts.refresh !== false ? (opts.rewalk ?? []).filter((n) => index?.forgeIndexOf(n) !== -1) : [];
  const needBuild =
    !index ||
    (opts.refresh !== false &&
      ((index.d.infoVersion ?? 1) < FORGE_INFO_VERSION ||
        rewalk.length > 0 ||
        staleForges(index, opts.gameDir, path.basename(oodle.path)).length > 0));
  if (needBuild) {
    index = buildIndex(opts.gameDir, { oodle, previous: index, rewalk, onProgress: opts.onIndexProgress });
    if (opts.indexPath) saveIndex(index, opts.indexPath);
  }
  const idx = index as ForgeIndex;
  const reader = new ForgeReader(idx, oodle, { cacheBytes: opts.cacheBytes });
  const forge: Forge = {
    gameDir: opts.gameDir,
    index: idx,
    oodle,
    reader,
    read: (uid) => reader.read(toUid(uid)),
    kindOf: (uid) => reader.kindOf(toUid(uid)),
    has: (uid) => idx.has(toUid(uid)),
    texture: (uid) => {
      const r = reader.read(toUid(uid));
      return r ? parseTexturePayload(r.payload) : undefined;
    },
    textureRgba: async (uid, mip = 0) => {
      const r = reader.read(toUid(uid));
      const t = r ? parseTexturePayload(r.payload) : undefined;
      return t ? decodeTextureRgba(t, mip) : undefined;
    },
    close: () => reader.close(),
  };
  return forge;
}

/** Ensure a directory exists and return it. */
export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
