/**
 * Fx sprite library loading (unit 44): `fx/library.json` + `fx/atlas.bin` from the asset cache (built by
 * the main process: apps/desktop/src/main/assets/fx.ts). Missing or malformed → null, and the fx system
 * keeps unit 42's procedural atlas.
 */

// TODO(coordinator): import from '@r6/shared' once contracts/index.ts exports contracts/fx
import type { FxLibrary } from '@r6/shared';
import { cacheUrl } from '@r6/shared';
import { reportLibrary } from '../equipment/progress';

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

/** Builder version this renderer understands (packages/forge/src/fx/library.ts FX_LIBRARY_VERSION). */
export const FX_LIBRARY_READER_VERSION = 4;
/**
 * Older versions read as well (unit 59): v3 has no candela, screen effects or set curves; those keep the
 * estimates until the main process rebuilds the library.
 */
export const FX_LIBRARY_READER_ACCEPTS: readonly number[] = [3, 4];

/** r6asset URL of an fx library file (= contracts/fx.ts `fxLibraryUrl`). */
export function fxUrl(file = 'library.json'): string {
  return cacheUrl(`fx/${file}`);
}

/** Parse and sanity-check a library manifest (null: not a usable fx library). */
export function parseFxLibrary(json: unknown): FxLibrary | null {
  const l = json as Partial<FxLibrary> | null;
  if (
    l?.format !== 'r6-fx' ||
    !FX_LIBRARY_READER_ACCEPTS.includes(l.version ?? -1) ||
    !Array.isArray(l.sprites)
  )
    return null;
  const a = l.atlas;
  // unit 52: `grid` columns × `rows` (absent: square) cells
  const rows = a?.rows ?? a?.grid ?? 0;
  if (a?.format !== 'rgba8' || a.width !== a.grid * a.cell || a.height !== rows * a.cell) return null;
  // cells 0–15 hold the procedural 128 px tiles (atlas.ts TILE_PX)
  if (a.reserved < 16 || a.cell !== 128 || rows < a.grid) return null;
  for (const s of l.sprites) if (s.cell < a.reserved || s.cell + s.count > a.grid * rows) return null;
  return l as FxLibrary;
}

export interface LoadedFxLibrary {
  lib: FxLibrary;
  /** RGBA8 atlas, rows bottom-up. */
  atlas: Uint8Array;
}

/** Fetch the library (unit 93: each outcome is reported to the loading screen's Equipment stage). */
export async function loadFxLibrary(
  fetchBytes: FetchBytes = defaultFetchBytes,
  signal?: AbortSignal,
): Promise<LoadedFxLibrary | null> {
  const l = await fetchFxLibrary(fetchBytes, signal);
  if (!signal?.aborted) reportLibrary('fx', l ? 'loaded' : 'missing');
  return l;
}

async function fetchFxLibrary(fetchBytes: FetchBytes, signal?: AbortSignal): Promise<LoadedFxLibrary | null> {
  const buf = await fetchBytes(fxUrl(), signal);
  if (!buf) return null;
  let lib: FxLibrary | null;
  try {
    lib = parseFxLibrary(JSON.parse(new TextDecoder().decode(buf)));
  } catch {
    return null;
  }
  if (!lib) return null;
  const bin = await fetchBytes(fxUrl(lib.atlas.uri), signal);
  if (!bin || bin.byteLength !== lib.atlas.width * lib.atlas.height * 4) return null;
  return { lib, atlas: new Uint8Array(bin) };
}
