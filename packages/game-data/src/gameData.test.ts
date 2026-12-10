import fs from 'node:fs';
import path from 'node:path';
import { FLOOR_KEYS } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TEAM_COLORS,
  deriveFloorLevels,
  findOperator,
  floorForZ,
  floorsFor,
  floorsFromLevels,
  gameModeName,
  histPeaks,
  initials,
  MAPS,
  mapByKey,
  mapByWorldId,
  mapGlyphSvg,
  mapName,
  matchTypeName,
  OPERATORS,
  operatorById,
  operatorByUid,
  operatorGlyphSvg,
  operatorKeyFromName,
  operatorsBySide,
  registerOperator,
  resolveOperator,
  svgDataUrl,
  TEAM_COLOR_PRESETS,
  tableSide,
  WEAPONS,
  weaponByHash,
  weaponCandidates,
  weaponType,
} from './index';
import { LEARNED_MAPS, LEARNED_OPERATORS, LEARNED_WEAPON_KILLS } from './learned';
import { MAP_FLOOR_KEYS } from './maps';
import { loadoutOf, SHOT_HASHES, SHOT_LOADOUT_EXTRAS } from './weapons';

describe('maps', () => {
  it('maps by world id (current and legacy)', () => {
    expect(mapByWorldId('409325881472')?.key).toBe('villa');
    expect(mapByWorldId('88107330328')?.key).toBe('villa');
    expect(mapName('407193663917')).toBe('Clubhouse');
    expect(mapName('1')).toContain('Unknown');
    expect(mapByWorldId('419965653950')?.package).toBe('PVP29_PrivateCasino_MOD');
    expect(mapByKey('kafe')?.forgeStem).toBe('datapc64_pvp12_russiancafe_mod');
  });
  it('learned floors apply only to the measured map version', () => {
    const cur = mapByWorldId('409325881472');
    const old = mapByWorldId('88107330328');
    expect(old?.key).toBe('villa');
    expect(cur?.floors).toBe(mapByKey('villa')?.floors);
    expect(old?.floors).not.toEqual(cur?.floors);
    expect(old?.floors.find((f) => f.key === '1F')?.zMin).toBeCloseTo(-1.5, 5);
  });
  it('world ids are unique and every map has ordered contiguous floors', () => {
    const seen = new Set<string>();
    for (const m of MAPS) {
      for (const w of m.worldIds) {
        expect(seen.has(w), w).toBe(false);
        seen.add(w);
      }
      expect(m.floors.length).toBeGreaterThan(0);
      for (let i = 0; i < m.floors.length; i++) {
        const f = m.floors[i];
        expect(f.zMax, `${m.key} ${f.key}`).toBeGreaterThan(f.zMin);
        if (i) {
          expect(f.zMin).toBeCloseTo(m.floors[i - 1].zMax, 6);
          expect(FLOOR_KEYS.indexOf(f.key)).toBeGreaterThan(FLOOR_KEYS.indexOf(m.floors[i - 1].key));
        }
      }
    }
  });
});

describe('floors', () => {
  it('corpus maps put feet on the right floor', () => {
    const cases: [string, number, string][] = [
      ['villa', 14.6, '2F'],
      ['villa', 10.2, '1F'],
      ['villa', 6.0, 'B'],
      ['villa', 20.0, 'R'],
      ['clubhouse', -4.5, 'B'],
      ['clubhouse', -0.5, '1F'],
      ['clubhouse', 0.5, '1F'],
      ['clubhouse', 4.5, '2F'],
      ['clubhouse', 8.0, 'R'],
      ['border', -0.02, '1F'],
      ['border', -2.5, '1F'],
      ['border', 4.0, '2F'],
      ['oregon', -3.4, 'B'],
      ['oregon', 0.45, '1F'],
      ['oregon', 4.0, '2F'],
      ['oregon', 7.5, '3F'],
      ['chalet', -3.5, 'B'],
      ['chalet', 0.0, '1F'],
      ['chalet', 4.5, '2F'],
      ['kafe', -0.2, '1F'],
      ['kafe', 4.5, '2F'],
      ['kafe', 9.0, '3F'],
      ['kafe', 12.5, 'R'],
      ['mock_house', 3.4, '2F'],
    ];
    for (const [map, z, want] of cases) expect(floorForZ(map, z), `${map} z=${z}`).toBe(want);
  });
  it('hysteresis keeps the previous floor near a boundary', () => {
    const b = floorsFor('villa').find((f) => f.key === '2F');
    expect(b).toBeDefined();
    const edge = (b?.zMin ?? 0) - 0.2;
    expect(floorForZ('villa', edge)).toBe('1F');
    expect(floorForZ('villa', edge, '2F')).toBe('2F');
  });
  it('unknown maps get generic floors', () => {
    expect(floorForZ(undefined, 0)).toBe('1F');
    expect(floorForZ('house', 0)).toBe('1F');
    expect(floorForZ('house', -3.6)).toBe('B');
    expect(floorForZ('house', 3.6)).toBe('2F');
  });
  it('derives levels from a synthetic histogram', () => {
    const h: [number, number][] = [];
    const bump = (z: number, n: number) => {
      h.push([z - 0.5, n / 4], [z, n], [z + 0.5, n / 4]);
    };
    bump(-4, 1000);
    bump(0, 3000);
    bump(4, 2000);
    bump(8, 40);
    h.push([2, 30], [6, 20]); // stairs
    const peaks = histPeaks(h);
    expect(peaks[0].z).toBeCloseTo(0, 5);
    const levels = deriveFloorLevels(h, ['B', '1F', '2F']);
    expect(levels.map((l) => l.key)).toEqual(['B', '1F', '2F', 'R']);
    expect(levels.map((l) => l.z)).toEqual([-4, 0, 4, 8]);
    const floors = floorsFromLevels(levels);
    expect(floors[1].zMin).toBeCloseTo(-1.5, 5);
    expect(floors[2].zMin).toBeCloseTo(2.5, 5);
  });
  it('committed levels match the corpus position clouds', () => {
    const dir = path.join(testEnv().fixturesDir, 'clouds');
    if (!fs.existsSync(dir)) return;
    let n = 0;
    for (const f of fs.readdirSync(dir)) {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as {
        map: string;
        zHist: Record<string, number>;
      };
      const keys = MAP_FLOOR_KEYS[j.map];
      const learned = LEARNED_MAPS[j.map];
      if (!keys || !learned) continue;
      const fromCloud = deriveFloorLevels(j.zHist, keys);
      for (const key of keys) {
        const a = fromCloud.find((l) => l.key === key);
        const b = learned.levels.find((l) => l.key === key);
        expect(a, `${j.map} ${key}`).toBeDefined();
        expect(Math.abs((a?.z ?? 0) - (b?.z ?? 99)), `${j.map} ${key}`).toBeLessThan(0.35);
      }
      n++;
    }
    expect(n).toBeGreaterThanOrEqual(5);
  });
});

describe('operators', () => {
  it('normalises display names', () => {
    expect(operatorKeyFromName('JÄGER')).toBe('jager');
    expect(operatorKeyFromName('NØKK')).toBe('nokk');
    expect(operatorKeyFromName('CAPITÃO')).toBe('capitao');
    expect(operatorKeyFromName('SKOPÓS')).toBe('skopos');
    expect(operatorKeyFromName('TUBARÃO')).toBe('tubarao');
    expect(operatorKeyFromName('SOLID SNAKE')).toBe('solid_snake');
    expect(resolveOperator({ name: 'SOLID SNAKE' }).key).toBe('solid_snake');
  });
  it('every table operator has a key, name and side; learned ones have header uids', () => {
    const keys = new Set<string>();
    for (const o of OPERATORS) {
      expect(keys.has(o.key)).toBe(false);
      keys.add(o.key);
      expect(o.name).toBeTruthy();
      expect(['attacker', 'defender']).toContain(o.side);
      if (LEARNED_OPERATORS[o.key]) expect(o.heroNames?.length).toBe(1);
    }
    expect(OPERATORS.length).toBeGreaterThanOrEqual(79);
    expect(operatorsBySide('attacker').length).toBeGreaterThan(35);
    expect(operatorsBySide('defender').length).toBeGreaterThan(35);
  });
  it('learned sides agree with the table and uids are unique', () => {
    const uids = new Map<string, string>();
    for (const [key, l] of Object.entries(LEARNED_OPERATORS)) {
      const o = OPERATORS.find((x) => x.key === key);
      expect(o, key).toBeDefined();
      if (l.side) expect(o?.side, key).toBe(l.side);
      for (const u of [l.heroName, l.roleImage, l.rolePortrait]) {
        expect(uids.get(u) ?? key, u).toBe(key);
        uids.set(u, key);
      }
    }
  });
  it('resolves by property-tree id and by any header uid', () => {
    expect(operatorById('92270642760')?.key).toBe('thermite');
    expect(operatorById('444310693746')?.key).toBe('solid_snake');
    expect(operatorByUid('423855929')?.key).toBe('thermite');
    expect(resolveOperator({ heroName: '423855929' })).toMatchObject({ key: 'thermite', side: 'attacker' });
    expect(resolveOperator({ id: '92270642604' })).toMatchObject({
      key: 'jager',
      name: 'JÄGER',
      side: 'defender',
      heroName: '350237875',
    });
    // a localised / unexpected rolename still resolves through the uid
    expect(resolveOperator({ name: 'ТЕРМИТ', heroName: '423855929' }).key).toBe('thermite');
  });
  it('learns unknown operators from rolename without guessing a side', () => {
    const r = resolveOperator({ name: 'NEW OPERATOR', heroName: '999000111', roleImageUid: '999000112' });
    expect(r.key).toBe('new_operator');
    expect(r.side).toBeUndefined();
    const again = resolveOperator({ roleImageUid: '999000112' });
    expect(again.key).toBe('new_operator');
    expect(again.side).toBeUndefined();
    expect(operatorsBySide('attacker').some((o) => o.key === 'new_operator')).toBe(false);
    // a side given later is applied once
    registerOperator({ key: 'new_operator', side: 'defender' });
    expect(resolveOperator({ roleImageUid: '999000112' }).side).toBe('defender');
    expect(operatorsBySide('defender').some((o) => o.key === 'new_operator')).toBe(true);
  });
  it('rendering a glyph never registers an operator', () => {
    const n = OPERATORS.length;
    operatorGlyphSvg('Some Label');
    operatorGlyphSvg({ name: 'ANOTHER LABEL' });
    expect(OPERATORS.length).toBe(n);
    expect(findOperator({ name: 'Some Label' })).toBeUndefined();
    expect(tableSide('rauora')).toBe('attacker');
  });
});

describe('modes and colours', () => {
  it('names modes and match types', () => {
    expect(gameModeName('327933806')).toBe('Bomb');
    expect(gameModeName('1983085217')).toBe('Secure Area');
    expect(gameModeName('1')).toBe('Unknown mode');
    expect(matchTypeName(2)).toBe('Ranked');
    expect(matchTypeName(99)).toBe('Match');
  });
  it('team colour presets are valid hex pairs', () => {
    expect(TEAM_COLOR_PRESETS[0].colors).toEqual(DEFAULT_TEAM_COLORS);
    for (const p of TEAM_COLOR_PRESETS) for (const c of p.colors) expect(c).toMatch(/^#[0-9A-F]{6}$/i);
  });
});

describe('weapons', () => {
  it('looks up by decimal or hex hash', () => {
    expect(weaponByHash('0x516bccf4')?.name).toBe('R4-C');
    expect(weaponByHash(String(0x516bccf4))?.name).toBe('R4-C');
    expect(weaponByHash('0x516bccf4')?.class).toBe('ar');
    expect(weaponByHash('not a hash')).toBeUndefined();
    expect(weaponByHash(undefined)).toBeUndefined();
    expect(weaponType('r4-c')).toEqual({ class: 'ar', auto: true });
  });
  it('every named hash is consistent with who killed with it', () => {
    const derived = new Set(WEAPONS.filter((w) => w.confidence === 'derived').map((w) => w.name));
    for (const w of WEAPONS) {
      expect(w.hash).toMatch(/^\d+$/);
      if (w.gadget || w.evidence === 'shots') continue;
      const killers = LEARNED_WEAPON_KILLS[`0x${BigInt(w.hash).toString(16)}`];
      expect(killers, w.name).toBeDefined();
      const cand = weaponCandidates(killers ?? {});
      if (cand.length) expect(cand, `${w.name} ← ${JSON.stringify(killers)}`).toContain(w.name);
      if (w.confidence === 'derived') {
        const others = new Set([...derived].filter((n) => n !== w.name));
        expect(weaponCandidates(killers ?? {}, others), w.name).toEqual([w.name]);
      }
    }
  });
  it('shot-stream hashes: one row per hash, a catalogued gun its top shooter carries', () => {
    const hashes = WEAPONS.map((w) => w.hash);
    expect(new Set(hashes).size).toBe(hashes.length);
    for (const [hex, name, magazine, shooters] of SHOT_HASHES) {
      const w = weaponByHash(hex);
      expect(w, hex).toMatchObject({ name, evidence: 'shots', confidence: 'likely' });
      expect(w?.class, name).toBeDefined();
      expect(magazine).toBeGreaterThan(0);
      const ranked = Object.entries(shooters).sort((a, b) => b[1] - a[1]);
      expect(
        ranked.reduce((n, [, s]) => n + s, 0),
        name,
      ).toBeGreaterThanOrEqual(5);
      const top = ranked[0][0];
      const carried = [...loadoutOf(top), ...(SHOT_LOADOUT_EXTRAS[top] ?? [])];
      expect(carried, `${name} ← top shooter ${top}`).toContain(name);
    }
    // a Y10S4/Y11S1 secondary and primary that only the shot stream names
    expect(weaponByHash('1366019448')?.name).toBe('M45 MEUSOC');
    expect(weaponByHash('10929932395')?.name).toBe('MK17 CQB');
  });
});

describe('svg placeholders', () => {
  it('operator glyphs', () => {
    expect(initials('SOLID SNAKE')).toBe('SS');
    expect(initials('THERMITE')).toBe('TH');
    const svg = operatorGlyphSvg('thermite');
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('>TH<');
    expect(svg).toContain('#F58223'); // attacker marker
    expect(operatorGlyphSvg({ name: '<X & Y>' })).not.toContain('<X');
    expect(svgDataUrl(svg).startsWith('data:image/svg+xml')).toBe(true);
  });
  it('map glyphs are deterministic per map', () => {
    const a = mapGlyphSvg('villa');
    expect(a).toBe(mapGlyphSvg('409325881472'));
    expect(a).toContain('VILLA');
    expect(a).not.toBe(mapGlyphSvg('clubhouse'));
    expect(mapGlyphSvg('123')).toContain('MAP 123');
  });
});
