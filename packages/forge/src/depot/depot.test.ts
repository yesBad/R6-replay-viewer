import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAPS } from '@r6/game-data';
import { findRepoRoot } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import {
  classifyDepotPath,
  DEPOT_FILE_FLAG,
  type DepotFile,
  type DepotListing,
  diffListings,
  filelistIncludes,
  filelistLine,
  isDepotDirectory,
  isDepotInstallScript,
  listMapGroups,
  MAP_FORGE_KEYS,
  parseFilelist,
  parseManifestListing,
  parseStreamingInstall,
  resolveMapGroup,
  selectDepotFiles,
  streamingMissionOf,
  toFilelist,
} from './index';

const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
const depotDir = path.join(root ?? '.', 'docs', 'research', 'depot');
const read = (name: string) => fs.readFileSync(path.join(depotDir, name), 'utf8');
const GAME = parseManifestListing(read('manifest_359551_4626296325385318099.txt'));
const SUPPORT = parseManifestListing(read('manifest_377237_3411406870158493012.txt'));
const byPath = (l: DepotListing, p: string) => l.files.find((f) => f.path === p);

describe('parseManifestListing', () => {
  it('reads the header and every row of the game depot', () => {
    expect(GAME.depotId).toBe('359551');
    expect(GAME.manifestId).toBe('4626296325385318099');
    expect(GAME.date).toBe('11/25/2026 22:52:33');
    expect(GAME.totalFiles).toBe(483);
    expect(GAME.totalChunks).toBe(51639);
    expect(GAME.totalBytes).toBe(52_963_963_405);
    expect(GAME.totalBytesCompressed).toBe(49_163_627_008);
    expect(GAME.files).toHaveLength(483);
    expect(GAME.files.reduce((n, f) => n + f.size, 0)).toBe(GAME.totalBytes);
    expect(GAME.files.filter((f) => f.path.endsWith('.forge'))).toHaveLength(285);
    expect(byPath(GAME, 'datapc64.forge')).toMatchObject({ size: 84_279_296, flags: 0 });
    const dir = byPath(GAME, 'BattlEye');
    expect(dir && isDepotDirectory(dir)).toBe(true);
    expect(dir?.flags).toBe(DEPOT_FILE_FLAG.directory);
    expect(dir?.sha).toBe('0'.repeat(40));
    expect(GAME.files.filter(isDepotDirectory)).toHaveLength(15);
  });

  it('reads the support depot, its install script (flag 100) and nested paths', () => {
    expect(SUPPORT).toMatchObject({ depotId: '377237', manifestId: '3411406870158493012', totalFiles: 21 });
    expect(SUPPORT.files).toHaveLength(21);
    const vdf = byPath(SUPPORT, '359550_install.vdf');
    expect(vdf?.flags).toBe(0x100);
    expect(vdf && isDepotInstallScript(vdf)).toBe(true);
    expect(byPath(SUPPORT, 'streaminginstall.ini')?.sha).toBe('1158662a4670823e9603073994721822399d84cc');
    expect(byPath(SUPPORT, 'Support\\ReadMe\\ReadMe-en.txt')?.size).toBe(12729);
  });

  it('handles CRLF, a BOM, paths with spaces and no column header', () => {
    const text = [
      '﻿Content Manifest for Depot 1 ',
      '',
      'Manifest ID / date     : 42 / 01/02/2026 03:04:05 ',
      'Total number of files  : 3 ',
      '',
      '',
      '          Size Chunks File SHA                                 Flags Name',
      `            10      1 ${'a'.repeat(40)}     0 My Folder\\file with  spaces.txt`,
      `             0      0 ${'0'.repeat(40)}    40 My Folder`,
      `             7      1 ${'B'.repeat(40)}    20 run me.exe`,
      '',
    ].join('\r\n');
    const l = parseManifestListing(text);
    expect(l).toMatchObject({ depotId: '1', manifestId: '42', date: '01/02/2026 03:04:05', totalFiles: 3 });
    expect(l.files.map((f) => f.path)).toEqual([
      'My Folder\\file with  spaces.txt',
      'My Folder',
      'run me.exe',
    ]);
    expect(l.files[2]).toMatchObject({ flags: DEPOT_FILE_FLAG.executable, sha: 'b'.repeat(40) });
    const bare = parseManifestListing(`${text.split('\r\n').slice(7).join('\n')}`);
    expect(bare.files).toHaveLength(3);
  });

  it('throws on garbage and on a broken row', () => {
    expect(() => parseManifestListing('hello\nworld')).toThrow(/not a DepotDownloader/);
    const head = read('manifest_377237_3411406870158493012.txt');
    expect(() => parseManifestListing(`${head}\n   12 oops`)).toThrow(/unreadable row/);
    const cut = head.trimEnd().split('\n').slice(0, -3).join('\n');
    expect(() => parseManifestListing(cut)).toThrow(/18 rows, header says 21/);
  });
});

describe('classifyDepotPath', () => {
  it('splits forge names into family, patch, content, tier, language and map group', () => {
    expect(classifyDepotPath('datapc64_merged_bnk_000000005_soundbank_en-us.forge')).toEqual({
      role: 'bank',
      family: 'merged',
      patch: '000000005',
      content: 'soundbank',
      lang: 'en-us',
    });
    expect(classifyDepotPath('datapc64_merged_playgo_bnk_122675256_textures0.forge')).toMatchObject({
      family: 'merged_playgo',
      patch: '122675256',
      content: 'textures',
      tier: 0,
    });
    expect(classifyDepotPath('datapc64_pvp04_clubhouse_mod_set01_bnk_gidata.forge')).toMatchObject({
      role: 'bank',
      content: 'gidata',
      mapGroup: 'pvp04',
    });
    expect(classifyDepotPath('datapc64_pvp04_clubhouse_mod.forge')).toMatchObject({
      role: 'forge',
      mapGroup: 'pvp04',
    });
    expect(classifyDepotPath('datapc64.forge')).toEqual({ role: 'forge', family: '', mapGroup: undefined });
    expect(classifyDepotPath('datapc64_mtx.depgraphbin').role).toBe('depgraph');
    expect(classifyDepotPath('BattlEye\\BEClient_x64.dll').role).toBe('anticheat');
    expect(classifyDepotPath('RainbowSix_BE.exe').role).toBe('launcher');
    expect(classifyDepotPath('RainbowSix.exe').role).toBe('exe');
    expect(classifyDepotPath('videos\\ui\\y11s4_hub_core_playgo.webm').role).toBe('video');
  });

  it('keeps unparsable or unknown banks out of the core forges', () => {
    expect(classifyDepotPath('datapc64_merged_bnk_anim.forge')).toMatchObject({
      role: 'bank',
      family: 'merged',
      content: 'other',
      kind: 'anim',
    });
    expect(classifyDepotPath('datapc64_merged_bnk_textures10.forge')).toMatchObject({
      content: 'textures',
      tier: 10,
    });
    expect(classifyDepotPath('datapc64_merged_bnk_soundmedia_es-419.forge')).toMatchObject({
      lang: 'es-419',
    });
    expect(classifyDepotPath('datapc64_merged_bnk_.forge')).toMatchObject({ role: 'bank', content: 'other' });
    const l: DepotListing = {
      depotId: '1',
      manifestId: '2',
      files: ['datapc64_merged_bnk_anim.forge', 'datapc64_merged_bnk_textures10.forge'].map((p) => ({
        path: p,
        size: 1,
        chunks: 1,
        sha: 'a'.repeat(40),
        flags: 0,
      })),
    };
    expect(selectDepotFiles(l, { scope: 'core' }).files).toHaveLength(0);
    expect(selectDepotFiles(l, { scope: 'map', worldId: 'pvp04' }).files.map((f) => f.path)).toEqual([
      'datapc64_merged_bnk_anim.forge',
    ]);
  });

  it('knows every forge of the live listing', () => {
    for (const f of GAME.files.filter((x) => x.path.endsWith('.forge'))) {
      const c = classifyDepotPath(f.path);
      expect(c.role === 'bank' || c.role === 'forge', f.path).toBe(true);
    }
  });
});

describe('MAP_FORGE_KEYS', () => {
  it('matches the live listing group by group', () => {
    const groups = listMapGroups(GAME.files);
    expect([...groups.keys()].sort()).toEqual(MAP_FORGE_KEYS.map((k) => k.group).sort());
    for (const k of MAP_FORGE_KEYS) {
      expect([...(groups.get(k.group) ?? [])].sort(), k.group).toEqual(k.stems);
      const files = GAME.files.filter((f) => classifyDepotPath(f.path).mapGroup === k.group);
      expect(
        files.reduce((n, f) => n + f.size, 0),
        k.group,
      ).toBe(k.bytes);
    }
  });

  it('every game-data map with a package resolves to its group, by worldId and by key', () => {
    let n = 0;
    for (const m of MAPS) {
      if (!m.package) continue;
      const k = MAP_FORGE_KEYS.find((x) => x.mapKey === m.key);
      expect(k, m.key).toBeDefined();
      for (const id of [m.worldIds[0], m.key]) {
        const r = resolveMapGroup(GAME.files, id);
        expect(r.group, `${m.key} ${id} ${r.how}`).toBe(k?.group);
      }
      n++;
    }
    expect(n).toBe(30);
  });

  it('finds a renumbered map by code name and reports unknown maps', () => {
    const renumbered = GAME.files.map((f) => ({ ...f, path: f.path.replace('pvp20_italy', 'pvp31_italy') }));
    expect(resolveMapGroup(renumbered, '409325881472')).toMatchObject({ group: 'pvp31', codeName: 'italy' });
    expect(resolveMapGroup(GAME.files, '127951053400').group).toBeUndefined(); // Hereford: no package
    expect(resolveMapGroup(GAME.files, '999')).toEqual({ how: 'no map known for 999' });
    expect(resolveMapGroup(GAME.files, 'pvp04').group).toBe('pvp04');
    expect(resolveMapGroup(GAME.files, 'italy').group).toBe('pvp20');
  });
});

describe('selectDepotFiles', () => {
  const names = (s: { files: DepotFile[] }) => new Set(s.files.map((f) => f.path));
  const core = selectDepotFiles(GAME, { scope: 'core', textureTier: 2 });
  const club = selectDepotFiles(GAME, { scope: 'map', worldId: '407193663917', textureTier: 2 });
  const all = selectDepotFiles(GAME, { scope: 'all' });

  it('core: the data the app reads, never the exe, collision banks, depgraphs or other maps', () => {
    const n = names(core);
    for (const p of [
      'datapc64.forge',
      'datapc64_ui_playgo.forge',
      'datapc64_ondemand.forge',
      'datapc64_ondemand_playgo.forge',
      'datapc64_r6_menuworld_playgo.forge',
      'datapc64_merged_playgo_bnk_mesh.forge',
      'datapc64_merged_playgo_bnk_guitextures0.forge',
      'datapc64_merged_playgo_bnk_guitextures1.forge',
      'datapc64_merged_playgo_bnk_textures2.forge',
      'datapc64_merged_set02_bnk_soundbank.forge',
      'datapc64_merged_bnk_soundmedia_en-us.forge',
      'videos\\ui\\y11s4_hub_core_playgo.webm',
    ])
      expect(n.has(p), p).toBe(true);
    for (const p of [
      'RainbowSix.exe',
      'datapc64_merged_playgo_bnk_textures3.forge',
      'datapc64_merged_playgo_bnk_meshshape.forge',
      'datapc64_merged_bnk_mesh.forge',
      'datapc64_mtx_bnk_textures0.forge',
      'datapc64_mtx_bnk_soundbank.forge',
      'datapc64_pvp04_clubhouse_mod.forge',
      'datapc64_mtx.depgraphbin',
      'BattlEye\\BEClient_x64.dll',
      'videos\\y11s4_battlepass.webm',
    ])
      expect(n.has(p), p).toBe(false);
    expect(core.files.some(isDepotDirectory)).toBe(false);
    expect(core.bytes).toBe(core.files.reduce((s, f) => s + f.size, 0));
    expect(core.notes?.at(-1)).toMatch(/^core \(textures ≤ 2\): \d+ files/);
  });

  it('map: core + shared banks + every map package + only its own GI', () => {
    const n = names(club);
    for (const f of core.files) expect(n.has(f.path), f.path).toBe(true);
    expect(club.map?.group).toBe('pvp04');
    for (const p of [
      'datapc64_merged_bnk_mesh.forge',
      'datapc64_merged_bnk_textures2.forge',
      'datapc64_merged_bnk_000000006_textures1.forge',
      'datapc64_merged_set01_bnk_textures0.forge',
      'datapc64_merged_events_bnk_mesh.forge',
      'datapc64_pvp04_clubhouse_mod.forge',
      'datapc64_pvp04_clubhouse_mod_set01_bnk_gidata.forge',
      'datapc64_pvp04_clubhouse_mod_set02_bnk_gidata.forge',
      'datapc64_pvp01_house_v3_mod.forge',
      'datapc64_pvp05_plane_v2.forge',
      'datapc64_tdm01_mtown.forge',
    ])
      expect(n.has(p), p).toBe(true);
    for (const p of [
      'datapc64_merged_bnk_textures3.forge',
      'datapc64_merged_bnk_meshshape.forge',
      'datapc64_pvp01_house_v3_bnk_gidata.forge',
      'datapc64_r6_menuworld_playgo_bnk_gidata.forge',
      'datapc64_lgm01_heroes_bnk_gidata.forge',
      'datapc64_mtx_bnk_mesh.forge',
    ])
      expect(n.has(p), p).toBe(false);
    const delta = selectDepotFiles(GAME, {
      scope: 'map',
      worldId: 'clubhouse',
      includeCore: false,
      textureTier: 2,
    });
    expect(delta.bytes + core.bytes).toBe(club.bytes);
  });

  it('map without a known map takes every GI bank and says so', () => {
    const s = selectDepotFiles(GAME, { scope: 'map', worldId: '127951053400', includeCore: false });
    expect(s.notes?.[0]).toMatch(/every map's GI/);
    const gi = GAME.files.filter((f) => {
      const c = classifyDepotPath(f.path);
      return c.content === 'gidata' && c.mapGroup;
    });
    for (const f of gi) expect(names(s).has(f.path), f.path).toBe(true);
  });

  it('respects textureTier and the sound switch', () => {
    const t0 = selectDepotFiles(GAME, { scope: 'map', worldId: 'clubhouse', textureTier: 0 });
    expect(t0.files.some((f) => /textures[1-4]\.forge$/.test(f.path) && !/guitextures/.test(f.path))).toBe(
      false,
    );
    const quiet = selectDepotFiles(GAME, { scope: 'core', sound: false });
    expect(quiet.files.some((f) => /_sound(bank|media)/.test(f.path))).toBe(false);
    expect(quiet.bytes).toBeLessThan(core.bytes);
  });

  it('all: everything but anti-cheat, launchers, redistributables, directories and the install script', () => {
    const n = names(all);
    expect(n.has('RainbowSix.exe')).toBe(true);
    expect(n.has('datapc64_merged_bnk_textures3.forge')).toBe(true);
    expect(n.has('datapc64_mtx.depgraphbin')).toBe(true);
    expect(n.has('Support\\Benchmark\\font1')).toBe(true);
    for (const f of all.files) {
      const c = classifyDepotPath(f.path);
      expect(['anticheat', 'launcher', 'redist'].includes(c.role), f.path).toBe(false);
    }
    expect(n.has('RainbowSixLauncher.exe')).toBe(false);
    expect(n.has('sen_client.dll')).toBe(false);
    expect(all.files.some(isDepotDirectory)).toBe(false);
    const sup = selectDepotFiles(SUPPORT, { scope: 'all' });
    expect(sup.files.some(isDepotInstallScript)).toBe(false);
    expect(selectDepotFiles(SUPPORT, { scope: 'core' }).files.map((f) => f.path)).toEqual([
      'streaminginstall.ini',
    ]);
  });
});

describe('toFilelist', () => {
  it('writes plain / paths that DepotDownloader matches to exactly the selection', () => {
    const sel = selectDepotFiles(GAME, { scope: 'map', worldId: 'villa', textureTier: 1 });
    const text = toFilelist(sel.files);
    expect(text.split('\n').filter(Boolean)).toHaveLength(sel.files.length);
    expect(text).not.toMatch(/regex:/);
    const fl = parseFilelist(text);
    const want = new Set(sel.files.map((f) => f.path));
    for (const f of GAME.files) expect(filelistIncludes(fl, f.path), f.path).toBe(want.has(f.path));
  });

  it('matches case-insensitively with either separator, and escapes only where a line cannot be plain', () => {
    const fl = parseFilelist('VIDEOS\\UI\\Y11S4_HUB_CORE_PLAYGO.WEBM\r\n\r\nsupport/benchmark/font1\n');
    expect(filelistIncludes(fl, 'videos\\ui\\y11s4_hub_core_playgo.webm')).toBe(true);
    expect(filelistIncludes(fl, 'Support\\Benchmark\\font1')).toBe(true);
    expect(filelistIncludes(fl, 'Support\\Benchmark\\font2')).toBe(false);
    expect(filelistLine('My Folder\\a (1).txt')).toBe('My Folder/a (1).txt');
    const odd = 'regex:weird [name].txt';
    const line = filelistLine(odd);
    expect(line).toBe('regex:^regex:weird \\[name\\]\\.txt$');
    const p = parseFilelist(`${line}\n`);
    expect(filelistIncludes(p, odd)).toBe(true);
    expect(filelistIncludes(p, 'xregex:weird [name].txt')).toBe(false);
    expect(filelistIncludes(p, 'regex:weird n.txt')).toBe(false);
    expect(toFilelist([{ path: 'a\\B' }, { path: 'A/b' }])).toBe('a/B\n');
    expect(toFilelist([])).toBe('');
  });
});

describe('diffListings', () => {
  it('splits identical, changed, added and removed files', () => {
    const b = parseManifestListing(read('manifest_377237_3411406870158493012.txt'));
    const a: DepotListing = {
      ...b,
      files: b.files
        .filter((f) => f.path !== 'localization.lang')
        .map((f) => (f.path === 'defaultargs.dll' ? { ...f, sha: 'f'.repeat(40) } : f))
        .concat([{ path: 'OLD.TXT', size: 5, chunks: 1, sha: 'c'.repeat(40), flags: 0 }])
        .map((f) => (f.path === 'streaminginstall.ini' ? { ...f, path: 'StreamingInstall.INI' } : f)),
    };
    const d = diffListings(a, b);
    expect(d.added.map((f) => f.path)).toEqual(['localization.lang']);
    expect(d.changed.map((c) => c.to.path)).toEqual(['defaultargs.dll']);
    expect(d.removed.map((f) => f.path)).toEqual(['OLD.TXT']);
    expect(d.same).toHaveLength(b.files.filter((f) => !isDepotDirectory(f)).length - 2);
    expect(d.same.some((f) => f.path === 'streaminginstall.ini')).toBe(true);
    expect(d.newBytes).toBe(14 + 5_443_232);
    expect(d.sameBytes + d.newBytes).toBe(b.files.reduce((n, f) => n + f.size, 0));
    expect(diffListings(GAME, GAME.files).newBytes).toBe(0);
  });
});

describe('parseStreamingInstall', () => {
  it('maps files to chunks and chunks to missions', () => {
    const si = parseStreamingInstall(
      '[MissionToChunk]\r\n1=0,1,47\r\n2=10,11,\r\n3=\r\n[FileToChunk]\r\ndatapc64.forge=0\r\nSupport/Cleaner/Cleaner.exe=0\r\ndatapc64_pvp04_clubhouse_mod.forge=10\r\n',
    );
    expect(si.missions.get(2)).toEqual([10, 11]);
    expect(streamingMissionOf(si, 'Support\\Cleaner\\Cleaner.exe')).toBe(1);
    expect(streamingMissionOf(si, 'DATAPC64_PVP04_CLUBHOUSE_MOD.forge')).toBe(2);
    expect(streamingMissionOf(si, 'nope')).toBeUndefined();
  });
});
