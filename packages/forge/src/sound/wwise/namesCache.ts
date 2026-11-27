/**
 * wwnames in the asset cache (node only): the app downloads the list at first run to
 * `<cacheDir>/sound/wwnames.txt` (WWNAMES_CACHE_FILE). It is never bundled or committed; without it
 * every name falls back to bank-embedded names and 0x hashes.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WwiseBank } from '../../contracts';
import { loadNames, WWNAMES_URL } from './names';

/** Path of the wwnames list relative to the asset cache dir. */
export const WWNAMES_CACHE_FILE = 'sound/wwnames.txt';

export function wwnamesPath(cacheDir: string): string {
  return path.join(cacheDir, ...WWNAMES_CACHE_FILE.split('/'));
}

export interface EnsureWwnamesOptions {
  /** Download even when the file exists. */
  force?: boolean;
  /** Override the source (default WWNAMES_URL). */
  url?: string;
  /** Injected fetch (tests / offline); default globalThis.fetch. */
  fetch?: (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

export interface EnsureWwnamesResult {
  /** Path of the list when present after the call. */
  file?: string;
  downloaded: boolean;
  /** Why the download failed (the app keeps working hash-only). */
  error?: string;
}

/**
 * First-run download of the wwnames list into `<cacheDir>/sound/wwnames.txt` (atomic write).
 * Never throws: on a network error an existing file is kept, otherwise `file` is undefined.
 */
export async function ensureWwnames(
  cacheDir: string,
  opts: EnsureWwnamesOptions = {},
): Promise<EnsureWwnamesResult> {
  const file = wwnamesPath(cacheDir);
  const have = fs.existsSync(file);
  if (have && !opts.force) return { file, downloaded: false };
  const get = opts.fetch ?? ((u: string) => fetch(u));
  try {
    const res = await get(opts.url ?? WWNAMES_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    return { file, downloaded: true };
  } catch (e) {
    return {
      file: have ? file : undefined,
      downloaded: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Names from the cached list (empty when absent) plus bank-embedded names when `banks` is given. */
export function loadCachedNames(
  cacheDir: string,
  banks?: Iterable<WwiseBank> | Map<number, WwiseBank>,
): Map<number, string> {
  const file = wwnamesPath(cacheDir);
  return loadNames(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', banks);
}
