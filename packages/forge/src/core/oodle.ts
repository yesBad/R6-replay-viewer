/**
 * Oodle (Kraken/Leviathan) decompression through the user's own `oo2core_*_win64.dll`, loaded with
 * koffi. Siege links Oodle statically, so we discover a DLL from another installed game. The DLL is
 * never bundled or copied.
 *
 * Discovery order: explicit path → R6_OODLE_DLL → known paths → every Steam library's
 * `steamapps/common/<game>/…` (depth ≤ 3) found through `libraryfolders.vdf`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { OodleCandidate } from '@r6/shared';

export interface Oodle {
  path: string;
  /** Decompress `src` into exactly `rawLen` bytes (throws on failure). */
  decompress(src: Uint8Array, rawLen: number): Uint8Array;
  /** Decompress into an existing buffer slice; returns bytes written. */
  decompressInto(src: Uint8Array, dst: Uint8Array): number;
}

const STEAM_ROOTS = [
  'C:\\Program Files (x86)\\Steam',
  'C:\\Program Files\\Steam',
  'D:\\Steam',
  'D:\\SteamLibrary',
  'E:\\SteamLibrary',
  'F:\\SteamLibrary',
];

const DLL_RE = /^oo2core_(\d+)_win64\.dll$/i;

function exists(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Steam library roots from libraryfolders.vdf (plus well-known defaults). */
export function steamLibraries(): string[] {
  const libs = new Set<string>();
  for (const root of STEAM_ROOTS) {
    const vdf = path.join(root, 'steamapps', 'libraryfolders.vdf');
    if (exists(path.join(root, 'steamapps'))) libs.add(root);
    if (!exists(vdf)) continue;
    const text = fs.readFileSync(vdf, 'utf8');
    for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) libs.add(m[1].replace(/\\\\/g, '\\'));
  }
  return [...libs].filter((l) => exists(path.join(l, 'steamapps', 'common')));
}

function scanDir(dir: string, depth: number, out: OodleCandidate[], source: OodleCandidate['source']) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile()) {
      const m = DLL_RE.exec(e.name);
      if (m) out.push({ path: full, version: Number(m[1]), source, size: safeSize(full) });
    } else if (e.isDirectory() && depth > 0 && !e.name.startsWith('.')) {
      scanDir(full, depth - 1, out, source);
    }
  }
}

function safeSize(p: string): number | undefined {
  try {
    return fs.statSync(p).size;
  } catch {
    return undefined;
  }
}

/** All Oodle DLL candidates, best first (prefer v8/v9, then newest). Fast (directory walk only). */
export function findOodleCandidates(opts: { explicit?: string; deep?: boolean } = {}): OodleCandidate[] {
  const out: OodleCandidate[] = [];
  const add = (p: string | undefined, source: OodleCandidate['source']) => {
    if (!p || !exists(p)) return;
    const m = DLL_RE.exec(path.basename(p));
    out.push({ path: p, version: m ? Number(m[1]) : 0, source, size: safeSize(p) });
  };
  add(opts.explicit, 'settings');
  add(process.env.R6_OODLE_DLL, 'env');
  for (const lib of steamLibraries()) {
    const common = path.join(lib, 'steamapps', 'common');
    let games: string[] = [];
    try {
      games = fs.readdirSync(common);
    } catch {
      continue;
    }
    for (const g of games) scanDir(path.join(common, g), opts.deep === false ? 1 : 3, out, 'steam');
  }
  const seen = new Set<string>();
  const uniq = out.filter((c) => {
    const k = c.path.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const rank = (c: OodleCandidate) =>
    (c.source === 'settings' ? 1000 : c.source === 'env' ? 900 : 0) +
    (c.version === 8 ? 90 : c.version === 9 ? 80 : (c.version ?? 0) * 5);
  return uniq.sort((a, b) => rank(b) - rank(a));
}

export function findOodleDll(explicit?: string): string | undefined {
  return findOodleCandidates({ explicit })[0]?.path;
}

const loaded = new Map<string, Oodle>();

/** Load an Oodle DLL (cached per path). Throws if the DLL or the export is missing. */
export async function loadOodle(dllPath?: string): Promise<Oodle> {
  const p = dllPath ?? findOodleDll();
  if (!p) throw new Error('No Oodle DLL found (oo2core_*_win64.dll). Set it in Settings or R6_OODLE_DLL.');
  const hit = loaded.get(p);
  if (hit) return hit;
  const mod = (await import('koffi')) as unknown as {
    default?: typeof import('koffi');
  } & typeof import('koffi');
  const koffi = mod.default ?? mod;
  const lib = koffi.load(p);
  // OodleLZ_Decompress(compBuf, compBufSize, rawBuf, rawLen, fuzzSafe, checkCRC, verbosity,
  //   decBufBase, decBufSize, fpCallback, callbackUserData, decoderMemory, decoderMemorySize, threadPhase)
  const fn = lib.func(
    'int64_t OodleLZ_Decompress(const uint8_t *src, int64_t srcLen, _Out_ uint8_t *dst, int64_t rawLen, int fuzz, int crc, int verb, void *base, int64_t baseSize, void *cb, void *cbData, void *mem, int64_t memSize, int phase)',
  );
  const decompressInto = (src: Uint8Array, dst: Uint8Array): number => {
    const n = Number(fn(src, src.length, dst, dst.length, 0, 0, 0, null, 0, null, null, null, 0, 3));
    return n;
  };
  const o: Oodle = {
    path: p,
    decompressInto,
    decompress(src, rawLen) {
      const dst = new Uint8Array(rawLen);
      const n = decompressInto(src, dst);
      if (n !== rawLen) throw new Error(`Oodle: decompressed ${n} of ${rawLen} bytes`);
      return dst;
    },
  };
  loaded.set(p, o);
  return o;
}
