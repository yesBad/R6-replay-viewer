/**
 * Decal library loading (renderer): `decals/library.json` from the asset cache (built by the main process
 * after a map scene is ensured; unit 41's DecalLibraryService) and its textures on demand, through the map
 * texture path (BCn on the GPU, CPU decode fallback).
 */
import type { DecalDefInfo, DecalLibrary, DecalMaterialInfo, MapTexture } from '@r6/shared';
import { decalLibraryUrl } from '@r6/shared';
import * as THREE from 'three';
import { recordFallback } from '../diagnostics/fallbacks';
import { buildMapTexture, type TextureCaps } from '../engine/map/textures';
import { reportLibrary } from '../equipment/progress';
import { type DecalMaterialPlan, planDecalMaterial } from './material';

export type FetchBytes = (url: string, signal?: AbortSignal) => Promise<ArrayBuffer | null>;

export const defaultFetchBytes: FetchBytes = async (url, signal) => {
  try {
    const r = await fetch(url, { signal });
    return r.ok ? await r.arrayBuffer() : null;
  } catch (e) {
    if (signal?.aborted) throw e;
    return null;
  }
};

/** Parse and sanity-check a library manifest (null: not a decal library). */
export function parseDecalLibrary(json: unknown): DecalLibrary | null {
  const l = json as Partial<DecalLibrary> | null;
  if (l?.format !== 'r6-decals' || !Array.isArray(l.defs) || !Array.isArray(l.materials)) return null;
  if (!Array.isArray(l.textures)) return null;
  return l as DecalLibrary;
}

/** Fetch the library manifest (unit 93: each outcome is reported to the loading screen's Equipment stage). */
export async function fetchDecalLibrary(
  fetchBytes: FetchBytes,
  signal?: AbortSignal,
): Promise<DecalLibrary | null> {
  const buf = await fetchBytes(decalLibraryUrl(), signal);
  let lib: DecalLibrary | null = null;
  try {
    lib = buf ? parseDecalLibrary(JSON.parse(new TextDecoder().decode(buf))) : null;
  } catch {
    lib = null;
  }
  if (!signal?.aborted) reportLibrary('decals', lib ? 'loaded' : 'missing');
  return lib;
}

/** Library lookups by definition uid. */
export class DecalCatalog {
  readonly defs = new Map<string, DecalDefInfo>();
  private readonly plans = new Map<string, DecalMaterialPlan | null>();

  constructor(readonly lib: DecalLibrary) {
    for (const d of lib.defs) this.defs.set(d.uid, d);
  }

  material(def: DecalDefInfo): DecalMaterialInfo | undefined {
    return def.material === undefined ? undefined : this.lib.materials[def.material];
  }

  /** Material plan of a definition (null: known but nothing to draw; undefined: unknown definition). */
  plan(uid: string): DecalMaterialPlan | null | undefined {
    if (this.plans.has(uid)) return this.plans.get(uid);
    const def = this.defs.get(uid);
    if (!def) return undefined;
    const p = planDecalMaterial(def, this.material(def), this.lib.textures) ?? null;
    this.plans.set(uid, p);
    return p;
  }

  texture(id: number): MapTexture | undefined {
    return this.lib.textures[id];
  }
}

export interface TextureStoreOptions {
  caps: TextureCaps;
  anisotropy: number;
  fetchBytes?: FetchBytes;
}

/** Loads library textures once each (shared by every round). */
export class DecalTextureStore {
  private readonly loaded = new Map<number, THREE.Texture | null>();
  private readonly pending = new Map<number, Promise<THREE.Texture | null>>();
  bytes = 0;
  failed = 0;

  constructor(
    private readonly catalog: DecalCatalog,
    private readonly opts: TextureStoreOptions,
  ) {}

  get(id: number): THREE.Texture | null {
    return this.loaded.get(id) ?? null;
  }

  has(id: number): boolean {
    return this.loaded.has(id);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get loadedCount(): number {
    let n = 0;
    for (const t of this.loaded.values()) if (t) n++;
    return n;
  }

  load(id: number): Promise<THREE.Texture | null> {
    if (this.loaded.has(id)) return Promise.resolve(this.loaded.get(id) ?? null);
    const p = this.pending.get(id);
    if (p) return p;
    const run = (async () => {
      const t = this.catalog.texture(id);
      let tex: THREE.Texture | null = null;
      if (t) {
        try {
          const buf = await (this.opts.fetchBytes ?? defaultFetchBytes)(decalLibraryUrl(t.uri));
          const built = buf
            ? await buildMapTexture(t, buf, { caps: this.opts.caps, anisotropy: this.opts.anisotropy })
            : null;
          if (built) {
            tex = built.texture;
            // atlas cells: never wrap into the opposite edge
            tex.wrapS = THREE.ClampToEdgeWrapping;
            tex.wrapT = THREE.ClampToEdgeWrapping;
            tex.needsUpdate = true;
            this.bytes += built.bytes;
          }
        } catch (e) {
          console.warn('[decals] texture', id, e);
          recordFallback('textures', 'decal textures', 'decal left out', e); // unit 124
        }
      }
      if (!tex) this.failed++;
      this.loaded.set(id, tex);
      this.pending.delete(id);
      return tex;
    })();
    this.pending.set(id, run);
    return run;
  }

  dispose(): void {
    for (const t of this.loaded.values()) t?.dispose();
    this.loaded.clear();
  }
}
