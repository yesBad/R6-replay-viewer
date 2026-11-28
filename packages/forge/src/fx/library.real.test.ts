/**
 * Real-data checks (R6_REAL=1): the particle sprite library built from the install. Writes the library
 * to %TEMP%/r6-e2e/44/library (never to the game folder, never to the app's asset cache).
 */
import fs from 'node:fs';
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import {
  FX_ATLAS_GRID,
  FX_ATLAS_RESERVED,
  forgeFxSource,
  readEffectInfo,
  readFxLibrary,
  writeFxLibraryDir,
} from './library';
import { FX_GADGET_EFFECTS, FX_IMPACT_EFFECTS, FX_SPRITE_TABLE } from './sprites';

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('fx sprite library (real install)', () => {
  let forge: Forge;
  const out = scratchDir(path.join('44', 'library'));
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it('every effect of the table is a particle system that references textures', () => {
    const src = forgeFxSource(forge);
    for (const [name, uid] of [...Object.entries(FX_GADGET_EFFECTS), ...Object.entries(FX_IMPACT_EFFECTS)]) {
      const info = readEffectInfo(src, BigInt(uid));
      expect(info, name).toBeDefined();
      expect(info?.textures.length, name).toBeGreaterThan(0);
    }
  });

  it('resolves and verifies every sprite of the table', async () => {
    const lib = await writeFxLibraryDir(forgeFxSource(forge), out, { textureTier: 2 });
    fs.writeFileSync(path.join(out, 'stats.json'), JSON.stringify(lib.stats, null, 1));
    expect(lib.stats.missing).toEqual([]);
    // every sprite's sheet is referenced by the effect it is attributed to
    expect(lib.stats.unverified).toEqual([]);
    expect(lib.sprites.map((s) => s.key)).toEqual(FX_SPRITE_TABLE.map((s) => s.key));
    expect(lib.stats.cells).toBeLessThanOrEqual(FX_ATLAS_GRID * FX_ATLAS_GRID - FX_ATLAS_RESERVED);
    const by = new Map<string, (typeof lib.sprites)[number]>(lib.sprites.map((s) => [s.key, s]));
    // sheet grids measured on Y11S3 (detected, not tabled)
    const grids: Record<string, [number, number]> = {
      smoke: [8, 4],
      cloud: [8, 4],
      flame: [8, 4],
      fireball: [8, 8],
      dust: [4, 4],
      debris: [4, 2],
      'impact.water.dust': [8, 4],
    };
    for (const [k, g] of Object.entries(grids)) expect(by.get(k)?.grid, k).toEqual(g);
    // flipbooks and variant sets are sub-sampled to at most 16 cells
    for (const s of lib.sprites) {
      expect(s.count, s.key).toBeGreaterThan(0);
      expect(s.count, s.key).toBeLessThanOrEqual(16);
      if (s.mode === 'variants') expect(s.count, s.key).toBe(Math.min(16, s.sheetFrames));
    }
    expect(readFxLibrary(out)?.stats.sprites).toBe(lib.sprites.length);
  });

  it('reads the metal sparks colour table of the metal impact effect', () => {
    const info = readEffectInfo(forgeFxSource(forge), BigInt(FX_IMPACT_EFFECTS.metal));
    // first entry [A, R, G, B] of the 21-entry table: hot orange
    const sparks = info?.luts.find((l) => l.n === 21);
    expect(sparks?.samples[0]).toEqual([0.933, 1, 0.494, 0.243]);
  });
});
