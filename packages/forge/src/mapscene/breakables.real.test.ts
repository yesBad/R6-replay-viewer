/**
 * Unit 34 real-data checks (R6_REAL=1; read-only): MapScenes of Clubhouse, Villa and Outback with
 * `breakables` + hidden fragment groups. Counts per kind, procedural vs pieces, the pair invariant (via
 * the validator), authored surfaces, hatch boards and kind-coloured previews. Scenes are built without
 * textures (not needed here) into %TEMP%/r6-e2e/34/real (cached between runs); a summary goes to
 * %TEMP%/r6-e2e/34/real/summary.json. The replay join lives in apps/desktop/e2e/34-destruction-map.spec.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { mapByKey } from '@r6/game-data';
import type { BreakableKind, MapSceneManifest } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobContext } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import { filesFromDir } from './files';
import { buildMapSceneDetailed } from './index';
import { writeBreakablePreviews } from './preview';
import { forgeSource } from './source';
import type { MapSceneBuildReport } from './types';
import { validateMapScene } from './validate';

const env = testEnv();
const MAPS = ['clubhouse', 'villa', 'outback'] as const;

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('real breakables (unit 34)', () => {
  let forge: Forge;
  const out = path.join(scratchDir('34'), 'real');
  const summary: Record<string, unknown> = {};
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
      cacheBytes: 256 << 20,
    });
  });
  afterAll(() => {
    forge?.close();
    fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
  });

  for (const key of MAPS) {
    it(`${key}: breakables, fragment groups, surfaces`, { timeout: 600_000 }, async () => {
      const worldId = mapByKey(key)?.worldIds[0] as string;
      const job: JobContext = {
        forge,
        cacheDir: out,
        jobId: `34-${key}`,
        kind: 'mapScene',
        key: worldId,
        textureTier: 0,
        progress: () => {},
        log: () => {},
      };
      const source = { ...forgeSource(forge), texture: async () => undefined };
      const res = await buildMapSceneDetailed(job, worldId, { source });
      const m: MapSceneManifest = res.manifest;
      const files = filesFromDir(res.dir);
      const v = validateMapScene(m, files);
      expect(v.errors).toEqual([]);
      const list = m.breakables ?? [];
      const byKind = Object.fromEntries(
        (['wall', 'floor', 'hatch', 'barricade', 'window', 'glass', 'prop', 'other'] as BreakableKind[]).map(
          (k) => [k, list.filter((b) => b.kind === k).length],
        ),
      );
      const frag = m.placements.filter((p) => p.fragment);
      const r = res.report as MapSceneBuildReport | undefined;
      // every map has soft walls, floors, hatches, windows and props; no barricade is map data
      expect(list.length).toBeGreaterThan(1000);
      for (const k of ['wall', 'floor', 'hatch', 'window', 'prop'] as const)
        expect(byKind[k]).toBeGreaterThan(0);
      expect(byKind.barricade).toBe(0);
      // pieces only in fragment groups (validator: pairs, ownership); fragments are never merged
      expect(frag.length).toBeGreaterThan(0);
      expect(frag.every((p) => p.kind === 'breakable' && p.entityUids?.length === p.count)).toBe(true);
      const pieces = list.reduce((s, b) => s + (b.fragments?.length ?? 0) / 2, 0);
      expect(pieces).toBe(frag.reduce((s, p) => s + p.count, 0));
      // hatches: two 1.97 m boards on pre-fractured pieces
      for (const h of list.filter((b) => b.kind === 'hatch')) {
        expect(h.surfaces?.length).toBe(2);
        for (const s of h.surfaces ?? []) {
          expect(Math.abs(Math.abs(s.normal[2]) - 1)).toBeLessThan(0.01);
          expect(s.piece).toBeDefined();
          expect(Math.min(...s.size)).toBeGreaterThan(1.5);
        }
      }
      // authored surfaces: 2 cm slabs; soft-wall faces upright with horizontal u
      const surfaces = list.flatMap((b) => b.surfaces ?? (b.surface ? [b.surface] : []));
      const thin = surfaces.filter((s) => Math.abs(s.thickness - 0.02) < 0.002).length;
      expect(thin / surfaces.length).toBeGreaterThan(0.9);
      const walls = list.filter((b) => b.kind === 'wall' && b.procedural && b.surface);
      expect(walls.length).toBeGreaterThan(50);
      for (const w of walls) expect(Math.abs(w.surface?.u?.[2] ?? 1)).toBeLessThan(0.01);
      const previews = writeBreakablePreviews(m, files, path.join(out, key));
      summary[key] = {
        worldId,
        breakables: list.length,
        byKind,
        procedural: list.filter((b) => b.procedural).length,
        withPieces: list.filter((b) => b.fragments?.length).length,
        pieces,
        fragmentGroups: frag.length,
        placements: m.placements.length,
        instances: m.stats.instances,
        triangles: m.stats.triangles,
        fragmentTriangles: frag.reduce(
          (s, p) =>
            s + p.count * (m.meshes[p.mesh]?.lods[0].submeshes.reduce((a, x) => a + x.count / 3, 0) ?? 0),
          0,
        ),
        geometryBytes: m.buffers.reduce((s, b) => s + b.byteLength, 0),
        surfaces: surfaces.length,
        surfacesOnPieces: surfaces.filter((s) => s.piece !== undefined).length,
        shapedOutlines: surfaces.filter((s) => (s.outlineVertices ?? 4) > 4).length,
        rules: r?.breakables?.rules,
        previews,
        warnings: v.warnings.length,
      };
    });
  }
});
