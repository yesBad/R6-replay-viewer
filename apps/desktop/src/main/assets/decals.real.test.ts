/**
 * Real-data checks (R6_REAL=1), unit 41: replay decal type → definition → material → texture resolution
 * over the test corpus. Builds the decal library from the install into %TEMP%/r6-e2e/41/real-lib (never the
 * game folder), parses every corpus round, folds its decals with the renderer's model (pawn / device
 * targets skipped, removals) and asks the renderer's material planner whether each one is drawable.
 * Per-round counts go to %TEMP%/r6-e2e/41/corpus-resolution.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { openForge } from '@r6/forge';
import { parseRound } from '@r6/rec-parser';
import { corpus, corpusRounds, scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { forgeDecalSource, writeDecalLibraryDir } from '../../../../../packages/forge/src/decal/library';
import { planDecalMaterial } from '../../renderer/src/features/decals/material';
import { buildDecalModel } from '../../renderer/src/features/decals/model';

const env = testEnv();

interface RoundRow {
  round: string;
  map: string;
  entries: number;
  decals: number;
  pawnTargets: number;
  deviceTargets: number;
  unknownDef: number;
  undrawable: number;
  drawable: number;
  removed: Record<string, number>;
  byKind: Record<string, number>;
}

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('decal resolution over the corpus', () => {
  it('resolves replay decal types to drawable textures', async () => {
    const out = scratchDir('41');
    const libDir = path.join(out, 'real-lib');
    const forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    const lib = await writeDecalLibraryDir(forgeDecalSource(forge), libDir, { textureTier: 2 }).finally(() =>
      forge.close(),
    );
    const defs = new Map(lib.defs.map((d) => [d.uid, d]));
    const drawable = new Map<string, boolean>();
    const isDrawable = (uid: string) => {
      let v = drawable.get(uid);
      if (v === undefined) {
        const d = defs.get(uid);
        const m = d?.material !== undefined ? lib.materials[d.material] : undefined;
        v = !!d && !!planDecalMaterial(d, m, lib.textures);
        drawable.set(uid, v);
      }
      return v;
    };

    const rows: RoundRow[] = [];
    const unknown = new Map<string, number>();
    const undrawable = new Map<string, number>();
    for (const m of corpus()) {
      for (const file of corpusRounds(m)) {
        const round = await parseRound(file);
        const model = buildDecalModel(round, lib);
        const row: RoundRow = {
          round: path.basename(file, '.rec'),
          map: m.map,
          entries: model.stats.entries,
          decals: model.decals.length,
          pawnTargets: model.stats.pawnTargets,
          deviceTargets: model.stats.deviceTargets,
          unknownDef: 0,
          undrawable: 0,
          drawable: 0,
          removed: model.stats.removed as Record<string, number>,
          byKind: model.stats.byKind,
        };
        for (const d of model.decals) {
          if (!defs.has(d.def)) {
            row.unknownDef++;
            unknown.set(d.def, (unknown.get(d.def) ?? 0) + 1);
          } else if (!isDrawable(d.def)) {
            row.undrawable++;
            undrawable.set(d.def, (undrawable.get(d.def) ?? 0) + 1);
          } else row.drawable++;
        }
        rows.push(row);
      }
    }
    const sum = (k: keyof RoundRow) => rows.reduce((n, r) => n + (r[k] as number), 0);
    const total = {
      rounds: rows.length,
      entries: sum('entries'),
      decals: sum('decals'),
      pawnTargets: sum('pawnTargets'),
      deviceTargets: sum('deviceTargets'),
      unknownDef: sum('unknownDef'),
      undrawable: sum('undrawable'),
      drawable: sum('drawable'),
      unknownDefs: Object.fromEntries([...unknown].map(([u, n]) => [BigInt(u).toString(16), n])),
      undrawableDefs: Object.fromEntries([...undrawable].map(([u, n]) => [BigInt(u).toString(16), n])),
      library: lib.stats,
    };
    fs.writeFileSync(path.join(out, 'corpus-resolution.json'), JSON.stringify({ total, rows }, null, 1));
    expect(rows.length).toBeGreaterThan(0);
    expect(total.decals).toBeGreaterThan(0);
    // every replay decal type names a definition of the install
    expect(total.unknownDef).toBe(0);
    // and (almost) all of them have a colour texture to draw
    expect(total.drawable / total.decals).toBeGreaterThanOrEqual(0.95);
  }, 900_000);
});
