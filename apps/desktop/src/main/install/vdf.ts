/**
 * Valve KeyValues (VDF/ACF text) parser for Steam `libraryfolders.vdf` and `appmanifest_*.acf`.
 * Grammar: `"key" "value"` | `"key" { … }`; tokens may be quoted (with \\ \" \n \t escapes) or bare;
 * `//` comments; `[$WIN32]`-style conditionals after a token are ignored. Keys are case-insensitive in
 * Steam, so lookups go through `vdfGet`. Duplicate keys: last one wins.
 */

export type VdfValue = string | VdfObject;
export interface VdfObject {
  [key: string]: VdfValue;
}

type Tok = { t: 'str'; v: string } | { t: 'open' } | { t: 'close' };

function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  const s = text.replace(/^\uFEFF/, '');
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i++;
    } else if (c === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === '{') {
      out.push({ t: 'open' });
      i++;
    } else if (c === '}') {
      out.push({ t: 'close' });
      i++;
    } else if (c === '"') {
      let v = '';
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) {
          const n = s[i + 1];
          v += n === 'n' ? '\n' : n === 't' ? '\t' : n;
          i += 2;
        } else v += s[i++];
      }
      i++; // closing quote
      out.push({ t: 'str', v });
    } else if (c === '[') {
      while (i < s.length && s[i] !== ']') i++; // conditional, e.g. [$WIN32]
      i++;
    } else {
      let v = '';
      while (i < s.length && !/[\s{}"]/.test(s[i])) v += s[i++];
      out.push({ t: 'str', v });
    }
  }
  return out;
}

export function parseVdf(text: string): VdfObject {
  const toks = tokenize(text);
  let i = 0;
  const parseObject = (): VdfObject => {
    const obj: VdfObject = {};
    while (i < toks.length) {
      const k = toks[i];
      if (k.t === 'close') {
        i++;
        return obj;
      }
      if (k.t !== 'str') {
        i++; // stray '{' — skip
        continue;
      }
      i++;
      const v = toks[i];
      if (!v) break;
      if (v.t === 'open') {
        i++;
        obj[k.v] = parseObject();
      } else if (v.t === 'str') {
        i++;
        obj[k.v] = v.v;
      } else {
        // key directly followed by '}' — treat as empty value and let the loop close the object
        obj[k.v] = '';
      }
    }
    return obj;
  };
  return parseObject();
}

/** Case-insensitive path lookup. */
export function vdfGet(obj: VdfValue | undefined, ...keys: string[]): VdfValue | undefined {
  let cur: VdfValue | undefined = obj;
  for (const key of keys) {
    if (cur === undefined || typeof cur === 'string') return undefined;
    const lk = key.toLowerCase();
    let found: VdfValue | undefined;
    for (const [k, v] of Object.entries(cur)) if (k.toLowerCase() === lk) found = v;
    cur = found;
  }
  return cur;
}

export function vdfString(obj: VdfValue | undefined, ...keys: string[]): string | undefined {
  const v = vdfGet(obj, ...keys);
  return typeof v === 'string' ? v : undefined;
}

export function vdfObject(obj: VdfValue | undefined, ...keys: string[]): VdfObject | undefined {
  const v = vdfGet(obj, ...keys);
  return v !== undefined && typeof v !== 'string' ? v : undefined;
}

export interface SteamLibrary {
  path: string;
  /** App ids listed under the library (new format only; empty when unknown). */
  apps: string[];
}

/**
 * Library folders from `steamapps/libraryfolders.vdf`. Handles the current format
 * (`"0" { "path" "…" "apps" { "359550" "…" } }`) and the legacy one (`"1" "D:\\SteamLibrary"`).
 */
export function steamLibrariesFromVdf(text: string): SteamLibrary[] {
  const root = vdfObject(parseVdf(text), 'libraryfolders');
  if (!root) return [];
  const out: SteamLibrary[] = [];
  for (const [k, v] of Object.entries(root)) {
    if (!/^\d+$/.test(k)) continue;
    if (typeof v === 'string') {
      if (v) out.push({ path: v, apps: [] });
      continue;
    }
    const p = vdfString(v, 'path');
    if (!p) continue;
    const apps = vdfObject(v, 'apps');
    out.push({ path: p, apps: apps ? Object.keys(apps) : [] });
  }
  return out;
}

export interface SteamAppManifest {
  appId?: string;
  installDir?: string;
  buildId?: string;
  name?: string;
  stateFlags?: number;
  /** `LastUpdated`: epoch seconds of the last update Steam applied to the install. */
  lastUpdated?: number;
  /** `InstalledDepots`: depot id → manifest id (decimal strings) of the files on disk. */
  installedDepots?: Record<string, string>;
}

/** Depot id → manifest id from an `InstalledDepots` block (`"359551" { "manifest" "…" "size" "…" }`). */
export function installedDepotsOf(st: VdfObject | undefined): Record<string, string> | undefined {
  const block = vdfObject(st, 'InstalledDepots');
  if (!block) return undefined;
  const out: Record<string, string> = {};
  for (const [depot, v] of Object.entries(block)) {
    if (!/^\d+$/.test(depot) || typeof v === 'string') continue;
    const manifest = vdfString(v, 'manifest');
    if (manifest && /^\d+$/.test(manifest)) out[depot] = manifest;
  }
  return Object.keys(out).length ? out : undefined;
}

const num = (v: string | undefined): number | undefined =>
  v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined;

export function parseAppManifest(text: string): SteamAppManifest {
  const st = vdfObject(parseVdf(text), 'AppState');
  if (!st) return {};
  const out: SteamAppManifest = {
    appId: vdfString(st, 'appid'),
    installDir: vdfString(st, 'installdir'),
    buildId: vdfString(st, 'buildid'),
    name: vdfString(st, 'name'),
    stateFlags: num(vdfString(st, 'StateFlags')),
  };
  const lastUpdated = num(vdfString(st, 'LastUpdated'));
  if (lastUpdated !== undefined) out.lastUpdated = lastUpdated;
  const depots = installedDepotsOf(st);
  if (depots) out.installedDepots = depots;
  return out;
}
