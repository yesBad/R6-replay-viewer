/**
 * Which files of a depot listing a download scope needs. Every rule is tied to what the app's code reads
 * (docs/units/74-depot-filelist.md has the evidence and the sizes):
 *
 * core — library, HUD, operators, characters, UI, fonts, sound, FX; no map:
 *   - `datapc64.forge` (operators, names, animations, weapon sets; also `isGameDir`'s marker, so the 349 MB exe is
 *     never needed), `ui_playgo` (fonts, GUI catalog), `ondemand*` (model containers, animations), `mtx` /
 *     `mtx_playgo` / `dmtx*` (Ubisoft's own play-go set), `r6_menuworld_playgo` (surface responses, FX library).
 *     Rule: every non-bank forge that is not a map package.
 *   - mesh + `textures{k ≤ tier}` of the play-go banks (`merged_playgo`, `mtx_playgo`, …) and `dmtx`: operator
 *     geometry is in `merged_playgo_bnk_mesh` (characters.md).
 *   - every `guitextures*` bank (operator icons and portraits are in `merged_playgo_bnk_guitextures0/1`; the GUI
 *     catalog resolves uids through the global index into any of them).
 *   - every `soundbank` / `soundmedia` bank (SOUNDBANK_FORGE_RE / SOUNDMEDIA_FORGE_RE), neutral + `languages`,
 *     except the cosmetics family `mtx` (weapon sounds are spread over `merged`, `merged_set01/02`, `merged_playgo`).
 *   - the hub videos `videos\ui\*_hub_core_*.webm` (theme backgrounds) and `streaminginstall.ini` (support depot).
 * map — core (unless `includeCore: false`) plus:
 *   - mesh + `textures{k ≤ tier}` of every other bank family except the cosmetics `mtx` (`merged`, `merged_set01`,
 *     `merged_set02`, `merged_events`, `mtx_set01`, and any family a later build adds). Which of these a map uses
 *     is only known from its `.depgraphbin` (Oodle) resolved against the banks' own indexes, so it cannot be
 *     decided offline: conservative.
 *   - every map package forge of the listing (`datapc64_pvpNN_*_mod.forge`, …): prefabs are shared between maps.
 *   - the map group's GI banks (`…_bnk_gidata`).
 * all — every file except directories, the install script, BattlEye / EasyAntiCheat / Ubisoft anti-cheat, the
 *   launchers and the redistributables; ignores `textureTier`.
 *
 * Never in core/map: `meshshape` banks (collision; no reader), `.depgraphbin`, the executables and DLLs, other
 * videos, GI banks of other maps and of the menu worlds, cosmetics banks `mtx_bnk_*`.
 */
import type { DepotScope } from '@r6/shared';
import { classifyDepotPath, type DepotFileClass } from './classify';
import { type DepotFile, type DepotListing, isDepotDirectory, isDepotInstallScript } from './listing';
import { type MapGroupMatch, resolveMapGroup } from './maps';

export interface DepotSelectOptions {
  scope: DepotScope;
  /**
   * Map for `scope: 'map'`: the replay `worldid` (also accepted: a `@r6/game-data` map key, a code name or a
   * group such as `pvp04`). Missing or unknown → the GI banks of every map are selected (noted).
   */
  worldId?: string;
  /** Max texture tier wanted (0…4, `settings.assets.textureTier`); higher `textures{k}` forges are skipped. Default 2. */
  textureTier?: number;
  /** `scope: 'map'`: include the core files too (default true, so a map selection is self-sufficient). */
  includeCore?: boolean;
  /** Include sound banks in core (default true; about 3.9 GB of the live build). */
  sound?: boolean;
  /** Voice languages of localised sound banks (default `['en-us']`; the Steam content depot only carries en-us). */
  languages?: string[];
}

export interface DepotSelection {
  files: DepotFile[];
  bytes: number;
  /** Why each pattern was chosen (for logs and the unit report). */
  notes?: string[];
  /** `scope: 'map'`: the map group the selection resolved to. */
  map?: MapGroupMatch;
}

export const DEFAULT_TEXTURE_TIER = 2;

/** Bank families Ubisoft ships in the first install chunk (play-go) besides `*_playgo`. */
const CORE_BANK_FAMILIES = new Set(['dmtx']);
/** Cosmetics (skins, charms): `mtx_bnk_*`; the app tolerates their absence (attachment bindings skip them). */
const COSMETIC_FAMILIES = new Set(['mtx']);
/** Support files worth having in core: Ubisoft's file → install chunk map. */
const CORE_SUPPORT = new Set(['streaminginstall.ini']);
const HUB_VIDEO = /^videos\\ui\\[^\\]*_hub_core_[^\\]*\.webm$/i;

type Rule = string | undefined;

function isCoreBankFamily(family: string): boolean {
  return CORE_BANK_FAMILIES.has(family) || family.endsWith('_playgo') || family === 'playgo';
}

interface Ctx {
  tier: number;
  sound: boolean;
  langs: Set<string>;
  /** Selected map group; undefined with `allMaps` = every group's GI. */
  group?: string;
  allMaps: boolean;
}

/** Core rule label for a file, or undefined. */
function coreRule(f: DepotFile, c: DepotFileClass, x: Ctx): Rule {
  switch (c.role) {
    case 'forge':
      return c.mapGroup ? undefined : 'core forges (data, UI, on-demand, mtx/dmtx, menu world)';
    case 'bank': {
      const fam = c.family ?? '';
      if (c.mapGroup) return undefined; // a map's own banks: mapRule
      if (c.content === 'guitextures') return 'GUI texture banks (icons, portraits)';
      if (isSound(c)) return !COSMETIC_FAMILIES.has(fam) && soundWanted(c, x) ? 'sound banks' : undefined;
      if (!isCoreBankFamily(fam)) return undefined;
      if (c.content === 'mesh') return 'play-go mesh banks';
      if (c.content === 'textures' && tierOk(c, x)) return `play-go textures ≤ ${x.tier}`;
      return undefined;
    }
    case 'video':
      return HUB_VIDEO.test(f.path.replace(/\//g, '\\')) ? 'hub videos' : undefined;
    case 'support':
      return CORE_SUPPORT.has(f.path.toLowerCase()) ? 'streaminginstall.ini' : undefined;
    default:
      return undefined;
  }
}

/** Map rule label (excluding core), or undefined. */
function mapRule(c: DepotFileClass, x: Ctx): Rule {
  if (c.role === 'forge' && c.mapGroup) return 'map package forges (shared prefabs)';
  if (c.role !== 'bank') return undefined;
  const fam = c.family ?? '';
  if (c.mapGroup) {
    const mine = x.allMaps || c.mapGroup === x.group;
    if (!mine) return undefined;
    const who = x.allMaps ? 'every map' : c.mapGroup;
    if (c.content === 'gidata') return `GI banks of ${who}`;
    if (c.content === 'meshshape') return undefined;
    if (isSound(c)) return soundWanted(c, x) ? `sound banks of ${who}` : undefined;
    if (c.content === 'textures' && !tierOk(c, x)) return undefined;
    return `other banks of ${who}`; // mesh, textures ≤ tier, GUI, unknown kinds
  }
  if (isCoreBankFamily(fam) || COSMETIC_FAMILIES.has(fam)) return undefined;
  if (c.content === 'mesh') return 'shared mesh banks';
  if (c.content === 'textures' && tierOk(c, x)) return `shared textures ≤ ${x.tier}`;
  if (c.content === 'other' && tierOk(c, x)) return 'unrecognised bank kinds (conservative)';
  return undefined;
}

const isSound = (c: DepotFileClass): boolean => c.content === 'soundbank' || c.content === 'soundmedia';
const soundWanted = (c: DepotFileClass, x: Ctx): boolean => x.sound && (!c.lang || x.langs.has(c.lang));
const tierOk = (c: DepotFileClass, x: Ctx): boolean => (c.tier ?? 0) <= x.tier;

function allRule(f: DepotFile, c: DepotFileClass): Rule {
  if (c.role === 'anticheat' || c.role === 'launcher' || c.role === 'redist') return undefined;
  if (isDepotInstallScript(f)) return undefined;
  return 'all';
}

/** Choose the files of `listing` a scope needs. Directories are never returned (DepotDownloader creates them). */
export function selectDepotFiles(listing: DepotListing, opts: DepotSelectOptions): DepotSelection {
  const tier = clampTier(opts.textureTier);
  const x: Ctx = {
    tier,
    sound: opts.sound !== false,
    langs: new Set((opts.languages ?? ['en-us']).map((l) => l.toLowerCase())),
    allMaps: false,
  };
  const notes: string[] = [];
  let map: MapGroupMatch | undefined;
  if (opts.scope === 'map') {
    if (opts.worldId) {
      map = resolveMapGroup(listing.files, opts.worldId);
      x.group = map.group;
      x.allMaps = !map.group;
      notes.push(map.group ? `map: ${map.how}` : `map: ${map.how}; selecting every map's GI banks`);
    } else {
      x.allMaps = true;
      notes.push("map: no worldId; selecting every map's GI banks");
    }
  }
  const withCore = opts.scope === 'core' || (opts.scope === 'map' && opts.includeCore !== false);
  const groups = new Map<string, { n: number; bytes: number }>();
  const files: DepotFile[] = [];
  for (const f of listing.files) {
    if (isDepotDirectory(f)) continue;
    const c = classifyDepotPath(f.path);
    let rule: Rule;
    if (opts.scope === 'all') rule = allRule(f, c);
    else {
      if (isDepotInstallScript(f)) continue;
      rule = (withCore ? coreRule(f, c, x) : undefined) ?? (opts.scope === 'map' ? mapRule(c, x) : undefined);
    }
    if (!rule) continue;
    files.push(f);
    const g = groups.get(rule) ?? { n: 0, bytes: 0 };
    g.n++;
    g.bytes += f.size;
    groups.set(rule, g);
  }
  const bytes = files.reduce((n, f) => n + f.size, 0);
  for (const [rule, g] of groups) notes.push(`${rule}: ${g.n} files, ${formatBytes(g.bytes)}`);
  notes.push(
    `${opts.scope}${opts.scope === 'all' ? '' : ` (textures ≤ ${tier})`}: ${files.length} files, ${formatBytes(bytes)}`,
  );
  return { files, bytes, notes, map };
}

function clampTier(t: number | undefined): number {
  if (t === undefined || !Number.isFinite(t)) return DEFAULT_TEXTURE_TIER;
  return Math.max(0, Math.min(4, Math.floor(t)));
}

export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} kB`;
  return `${n} B`;
}
