/**
 * Real-install check for unit 40 (R6_REAL=1): the surface scan and the destruction rules over the user's
 * install. Uses the media index of `R6_SOUND_CACHE` (default `%TEMP%/r6-e2e/40/assets`, a copy of the seed
 * cache) or builds it. Writes `soundmap.json` + `destruction-stats.json` to `%TEMP%/r6-e2e/40/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SoundMap } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobContext, MediaIndex } from '../../contracts';
import { type Forge, openForge } from '../../core/forge';
import { buildMediaIndex } from '../media';
import { parseNameList } from './fnv';
import { buildSoundMap } from './index';
import { DESTRUCTION_CATEGORIES } from './rules';
import { scanSurfaces } from './surfaces';

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)(
  'destruction sound on the real install',
  () => {
    let forge: Forge;
    let media: MediaIndex;
    const out = scratchDir('40');
    const cacheDir = process.env.R6_SOUND_CACHE ?? path.join(out, 'assets');

    beforeAll(async () => {
      forge = await openForge({
        gameDir: env.gameDir,
        indexPath: env.forgeIndex,
        oodlePath: env.oodleDll,
        refresh: false,
        cacheBytes: 256 << 20,
      });
      const file = path.join(cacheDir, 'sound', 'media-index.json');
      media = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : await buildMediaIndex(forge);
    }, 900_000);
    afterAll(() => forge?.close());

    it('maps every impact decal type of the scan to the material switch group', () => {
      const s = scanSurfaces(forge);
      fs.writeFileSync(path.join(out, 'surface-scan.json'), JSON.stringify(s));
      console.log(JSON.stringify(s.stats));
      expect(s.groupId).toBeDefined();
      expect(Object.keys(s.impactTypes).length).toBeGreaterThan(50);
      expect(s.objects.length).toBeGreaterThan(100);
      expect(Object.keys(s.entities).length).toBeGreaterThan(1000);
      for (const t of Object.keys(s.impactTypes)) expect(t).toMatch(/^[0-9A-F]{8}$/);
    }, 300_000);

    it('builds the unit-40 categories, per-material recipes and object sounds', async () => {
      const logs: string[] = [];
      const ctx: JobContext = {
        forge,
        cacheDir,
        jobId: 'real-40',
        kind: 'sound',
        textureTier: 0,
        progress: () => {},
        log: (m) => logs.push(m),
      };
      const ww = process.env.R6_WWNAMES;
      const names = ww && fs.existsSync(ww) ? parseNameList(fs.readFileSync(ww, 'utf8')) : undefined;
      const t0 = performance.now();
      const map: SoundMap = await buildSoundMap(ctx, media, names ? { names } : {});
      const ms = Math.round(performance.now() - t0);
      fs.writeFileSync(path.join(out, 'soundmap.json'), JSON.stringify(map));
      const d = map.stats?.destruction;
      const firstOf = Object.fromEntries(
        DESTRUCTION_CATEGORIES.map((c) => {
          const id = map.destruction?.categories[c]?.[0];
          const r = id ? map.recipes[id] : undefined;
          return [
            c,
            r
              ? `${id} ← ${r.source?.bankName ?? r.source?.bankId} #${r.source?.eventId} (${r.source?.rule}, ${r.source?.confidence})`
              : null,
          ];
        }),
      );
      const summary = {
        ms,
        wwnames: !!names,
        recipes: map.stats?.recipes,
        categories: map.stats?.categories,
        destruction: d,
        firstRecipe: firstOf,
        bulletImpact: map.categories['bullet.impact']?.map(
          (id) => `${id} (${map.recipes[id]?.source?.rule})`,
        ),
        soundmapBytes: JSON.stringify(map).length,
        log: logs.filter((l) => /surfaces|destruction/.test(l)),
      };
      fs.writeFileSync(path.join(out, 'destruction-stats.json'), JSON.stringify(summary, null, 1));
      console.log(JSON.stringify(summary, null, 1));
      expect(d).toBeDefined();
      expect(d?.impactTypes ?? 0).toBeGreaterThan(50);
      expect(d?.materialRecipes['bullet.impact'] ?? 0).toBeGreaterThan(5);
      expect(d?.materialRecipes['melee.hit'] ?? 0).toBeGreaterThan(3);
      expect(d?.byCategory['melee.hit']).toBeGreaterThan(0);
      expect(d?.byCategory['barricade.hit']).toBeGreaterThan(0);
      expect(d?.byCategory['barricade.break']).toBeGreaterThan(0);
      expect(d?.objectEntities ?? 0).toBeGreaterThan(1000);
      // every per-material recipe plays real media
      for (const m of Object.values(map.destruction?.surfaces?.recipes ?? {}))
        for (const id of Object.values(m ?? {}))
          expect(map.recipes[id]?.variants.flat().length).toBeGreaterThan(0);
    }, 900_000);
  },
);
