/**
 * What a depot file is, from its path alone (no game data needed). Built from the live listing of depot 359551
 * (manifest 4626296325385318099, Y11S4 content) and Ubisoft's own `streaminginstall.ini` (support depot 377237),
 * which groups the files into install "missions":
 *
 *   mission 1  (chunk 0)   "playgo": exe, `datapc64.forge`, `ui_playgo`, `ondemand_playgo`, `mtx`, `mtx_playgo*`,
 *                          `dmtx`, `merged_playgo_bnk_*`, the menu world, the tutorials, every `.depgraphbin`
 *   mission 2  (chunk 10)  `merged_set01_bnk_*`, `ondemand_set01`, `mtx_set01*`, Clubhouse (`pvp04_clubhouse_mod`)
 *   mission 5  (chunk 22)  `merged_set02_bnk_*`, `ondemand_set02`
 *   mission 11 (chunk 37)  `merged_bnk_*`, `merged_events_bnk_*`, `mtx_bnk_*`, `dmtx_bnk_*`, `ondemand`, every
 *                          other map forge and every map's GI data
 *   chunks 1–9, 11–19, 23–31, 38–46: one voice language each; chunks 47–50: `textures4` (not in the Steam depot)
 *
 * Forge names follow `datapc64[_<family>][_bnk_[<patch>_]<content>[<tier>][_<lang>]].forge`:
 *   family   merged | merged_playgo | merged_set01 | merged_set02 | merged_events | mtx | mtx_playgo | mtx_set01 |
 *            dmtx | ui_playgo | ondemand[_playgo|_set01|_set02] | <map stem> (`pvp04_clubhouse_mod`, …)
 *   patch    numbered layers on top of the base bank (`000000005`, `000000006`, `122675256`; Y11S3 had `117497391`)
 *   content  mesh | meshshape | textures{0-4} | guitextures{0-1} | soundbank | soundmedia | gidata
 */

export type DepotFileRole =
  /** A forge that is not a bank: `datapc64.forge`, `datapc64_ui_playgo.forge`, a map package forge, … */
  | 'forge'
  /** A `…_bnk_….forge` bank (mesh, textures, sound, GI data, …). */
  | 'bank'
  /** `.depgraphbin` (dependency graphs; the app never reads them). */
  | 'depgraph'
  /** `RainbowSix.exe` / `RainbowSixHelper.exe` (349 MB each; the app never reads them). */
  | 'exe'
  | 'launcher'
  /** BattlEye, EasyAntiCheat, Ubisoft anti-cheat (`Sentinel\`). */
  | 'anticheat'
  /** Redistributables and installers (`Support\Redist`, firewall helper, cleaner). */
  | 'redist'
  | 'video'
  /** Native DLLs and other engine binaries (`*.dll`, shader caches). */
  | 'binary'
  /** Small support files (`streaminginstall.ini`, `localization.lang`, readmes, benchmark template). */
  | 'support'
  | 'other';

export type BankContent =
  | 'mesh'
  | 'meshshape'
  | 'textures'
  | 'guitextures'
  | 'soundbank'
  | 'soundmedia'
  | 'gidata'
  /** A bank kind this module does not know (a later build); `kind` holds its name. */
  | 'other';

export interface DepotFileClass {
  role: DepotFileRole;
  /** Forge family (see header); for a non-bank forge, its stem after `datapc64_` (`''` for `datapc64.forge`). */
  family?: string;
  content?: BankContent;
  /** Raw bank kind name when `content` is `other` (`anim`, …). */
  kind?: string;
  /** `textures{k}` / `guitextures{k}`. */
  tier?: number;
  /** Numbered patch layer of a bank. */
  patch?: string;
  /** Voice language of a sound bank (`en-us`). */
  lang?: string;
  /** Map group (`pvp04`, `tdm01`, `onb00`, `evn14`) for map packages and their GI data. */
  mapGroup?: string;
}

const BANK_RE = /^(.*?)_bnk_(?:(\d{6,})_)?([a-z]+?)(\d*)(?:_([a-z]{2}-[a-z0-9]{2,4}))?$/;
const KNOWN_CONTENT = new Set<string>([
  'mesh',
  'meshshape',
  'textures',
  'guitextures',
  'soundbank',
  'soundmedia',
  'gidata',
]);
const MAP_GROUP_RE = /^((?:pvp|tdm|onb|evn)\d+)_/;
const LAUNCHERS = new Set([
  'rainbowsixlauncher.exe',
  'rainbowsix_be.exe',
  'rainbowsix_eac.exe',
  'sen_launcher.exe',
]);

/** Map group of a forge family or stem (`pvp04_clubhouse_mod` → `pvp04`). */
export function mapGroupOf(stem: string): string | undefined {
  return MAP_GROUP_RE.exec(stem.toLowerCase())?.[1];
}

export function classifyDepotPath(p: string): DepotFileClass {
  const parts = p.replace(/\//g, '\\').toLowerCase().split('\\');
  const top = parts[0];
  const name = parts[parts.length - 1];
  if (parts.length > 1) {
    if (top === 'battleye' || top === 'easyanticheat' || top === 'sentinel') return { role: 'anticheat' };
    if (top === 'videos')
      return { role: name.endsWith('.webm') || name.endsWith('.mp4') ? 'video' : 'other' };
    if (top === 'support')
      return { role: /^(redist|firewallhelper|cleaner)$/.test(parts[1] ?? '') ? 'redist' : 'support' };
    return { role: 'other' };
  }
  const fm = /^datapc64(?:_(.+))?\.(forge|depgraphbin)$/.exec(name);
  if (fm) {
    const stem = fm[1] ?? '';
    if (fm[2] === 'depgraphbin') return { role: 'depgraph', family: stem, mapGroup: mapGroupOf(stem) };
    const bm = BANK_RE.exec(stem);
    if (!bm) {
      const at = stem.indexOf('_bnk_');
      if (at < 0) return { role: 'forge', family: stem, mapGroup: mapGroupOf(stem) };
      // A bank whose name does not parse is still a bank: never a core forge.
      const fam = stem.slice(0, at);
      return {
        role: 'bank',
        family: fam,
        content: 'other',
        kind: stem.slice(at + 5),
        mapGroup: mapGroupOf(fam),
      };
    }
    const known = KNOWN_CONTENT.has(bm[3]);
    const c: DepotFileClass = {
      role: 'bank',
      family: bm[1],
      content: known ? (bm[3] as BankContent) : 'other',
    };
    if (!known) c.kind = bm[3];
    if (bm[2]) c.patch = bm[2];
    if (bm[4]) c.tier = Number(bm[4]);
    if (bm[5]) c.lang = bm[5];
    const g = mapGroupOf(bm[1]);
    if (g) c.mapGroup = g;
    return c;
  }
  if (LAUNCHERS.has(name)) return { role: 'launcher' };
  if (name.startsWith('sen_')) return { role: 'anticheat' }; // Ubisoft anti-cheat client (`sen_client.dll`)
  if (name === 'rainbowsix.exe' || name === 'rainbowsixhelper.exe') return { role: 'exe' };
  if (/\.(dll|exe|bin)$/.test(name)) return { role: 'binary' };
  if (/\.(ini|lang|txt|vdf)$/.test(name)) return { role: 'support' };
  return { role: 'other' };
}
