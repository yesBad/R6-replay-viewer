/**
 * `cli mapscene <worldId | mapKey | mock | synthetic> [options]` — OWNER: unit 12.
 * Builds `<out>/mapscene/<worldId>/` (out = `--out` or %TEMP%/r6-e2e/12), validates it, writes a GLB
 * debug export `<out>/<worldId>.glb` and previews `<out>/<worldId>-{top,top-<floor>,persp}.png`.
 *   --tier <0..4>    texture tier cap (default 2)      --cell <m>      cell size (default 32)
 *   --force          ignore the cache                  --no-merge      keep static singletons instanced
 *   --no-glb         skip the GLB                      --glb-textures  embed albedo PNGs in the GLB
 *   --no-preview     skip the PNG previews             --list          list map forges by worldId
 * An empty world (nothing placeable, e.g. while units 09–11 are stubs) prints the build report and
 * exits 3 without touching an existing scene. Reads the game install read-only; never writes outside
 * `--out`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { mapByKey, mapByWorldId } from '@r6/game-data';
import { MOCK_WORLD_ID } from '@r6/shared';
import type { JobContext } from '../contracts';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import type { Forge } from '../core/forge';
import { catalogueMapForges } from '../world';
import { MapSceneEmptyError } from './builder';
import { cachedFiles, filesFromDir } from './files';
import { createSyntheticSource, SYNTHETIC_FLOORS, SYNTHETIC_WORLD_ID } from './fixture';
import { exportMapSceneGlb } from './glb';
import { buildMapSceneDetailed } from './index';
import { writeBreakablePreviews, writeScenePreviews } from './preview';
import type { MapSceneBuildOptions, MapSceneBuildReport } from './types';
import { validateMapScene } from './validate';

function noForge(): Forge {
  return new Proxy({} as Forge, {
    get(_t, prop) {
      throw new Error(`mapscene: forge.${String(prop)} used for an offline target`);
    },
  });
}

function printReport(r: MapSceneBuildReport): void {
  console.log(
    `  entities ${r.entities} placed ${r.placed} | unresolved meshes ${r.unresolvedMeshes} (${r.unresolvedInstances} inst) empty ${r.emptyMeshes} bad matrices ${r.invalidMatrices} | deduped ${r.dedupedMeshes} variants ${r.meshVariants} mirrored ${r.mirroredInstances}`,
  );
  console.log(
    `  instanced groups ${r.instancedGroups} | merged ${r.mergedParts} parts → ${r.mergedChunks} chunks | backdrop culled ${r.culledBackdrop} reclassified ${r.reclassifiedBackdrop} lod-reduced ${r.backdropLodReduced} helper volumes dropped ${r.helperInstances}`,
  );
  console.log(
    `  materials ${r.materials} (unresolved ${r.unresolvedMaterials}) textures ${r.textures} (unresolved ${r.unresolvedTextures}, dropped ${r.droppedTextures}, trimmed ${r.trimmedTextures}, truncated ${r.truncatedMipChains}) | tris dropped: degenerate ${r.degenerateTriangles} out-of-range ${r.outOfRangeTriangles} | forges ${r.forges.length}`,
  );
  const b = r.breakables;
  if (b)
    console.log(
      `  breakables ${b.objects} (${Object.entries(b.byKind)
        .filter(([, n]) => n)
        .map(([k, n]) => `${k} ${n}`)
        .join(
          ', ',
        )}) | procedural ${b.procedural} with pieces ${b.withPieces} (${b.fragmentInstances} piece instances) | surfaces authored ${b.authoredSurfaces} derived ${b.derivedSurfaces} on pieces ${b.surfacesOnPieces} | dropped ${b.dropped}`,
    );
  for (const w of r.warnings.slice(0, 10)) console.log(`  ! ${w}`);
}

/** Positive finite number from an option, or an error message. */
function parseNum(
  name: string,
  v: string | undefined,
  min: number,
  max: number,
): number | string | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max
    ? n
    : `${name} expects a number in [${min}, ${max}], got "${v}"`;
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const force = takeFlag(args, '--force');
  const noGlb = takeFlag(args, '--no-glb');
  const glbTextures = takeFlag(args, '--glb-textures');
  const noPreview = takeFlag(args, '--no-preview');
  const noMerge = takeFlag(args, '--no-merge');
  const list = takeFlag(args, '--list');
  const tier = parseNum('--tier', takeOpt(args, '--tier'), 0, 4);
  const cell = parseNum('--cell', takeOpt(args, '--cell'), 1, 10_000);
  for (const e of [tier, cell])
    if (typeof e === 'string') {
      console.error(e);
      return 2;
    }

  if (list) {
    const forge = await ctx.forge();
    for (const m of catalogueMapForges(forge))
      console.log(
        `${m.worldId.padEnd(14)} ${(mapByWorldId(m.worldId)?.key ?? '?').padEnd(20)} ${m.packageName ?? ''} (${m.forges.length} forge${m.forges.length === 1 ? '' : 's'})`,
      );
    return 0;
  }

  const target = args[0];
  if (!target) {
    console.error(
      'usage: mapscene <worldId|mapKey|mock|synthetic> [--out dir] [--tier n] [--cell m] [--force] [--no-merge] [--no-glb] [--glb-textures] [--no-preview] | --list',
    );
    return 2;
  }
  const opts: MapSceneBuildOptions = {};
  if (typeof cell === 'number') opts.cellSize = cell;
  if (noMerge) opts.merge = false;
  let worldId: string;
  if (target === 'mock') worldId = MOCK_WORLD_ID;
  else if (target === 'synthetic') {
    worldId = SYNTHETIC_WORLD_ID;
    opts.source = createSyntheticSource({ breakables: true });
    opts.floors = SYNTHETIC_FLOORS;
  } else if (/^\d+$/.test(target)) worldId = target;
  else {
    const m = mapByKey(target);
    if (!m) {
      console.error(`unknown map "${target}" (use a worldId, a @r6/game-data map key, mock or synthetic)`);
      return 2;
    }
    worldId = m.worldIds[0];
  }
  const offline = worldId === MOCK_WORLD_ID || !!opts.source;

  const out = ctx.out('12');
  // open the install before hooking SIGINT so Ctrl+C still kills a (long) first-time indexing run
  const forge = offline ? noForge() : await ctx.forge();
  const ac = new AbortController();
  const onSigint = () => ac.abort(new Error('interrupted'));
  process.once('SIGINT', onSigint);
  const job: JobContext = {
    forge,
    cacheDir: out,
    jobId: 'cli',
    kind: 'mapScene',
    key: worldId,
    force,
    textureTier: typeof tier === 'number' ? tier : 2,
    signal: ac.signal,
    progress: (p) =>
      process.stderr.write(
        `\r${p.phase.padEnd(10)} ${p.done}/${p.total} ${(p.message ?? '').padEnd(30).slice(0, 30)}`,
      ),
    log: (m) => process.stderr.write(`\n${m}\n`),
  };
  const t0 = performance.now();
  try {
    const res = await buildMapSceneDetailed(job, worldId, opts);
    process.stderr.write('\n');
    const m = res.manifest;
    const files = cachedFiles(filesFromDir(res.dir));
    const v = res.validation ?? validateMapScene(m, files);
    console.log(
      `mapscene ${worldId} ${m.name ?? ''} ${res.cached ? '(cached) ' : ''}in ${Math.round(performance.now() - t0)} ms → ${res.dir}`,
    );
    console.log(
      `  meshes ${m.stats.meshes}  placements ${m.placements.length}  instances ${m.stats.instances}  tris ${m.stats.triangles}  materials ${m.materials.length}  textures ${m.stats.textures} (${(m.stats.textureBytes / 1048576).toFixed(1)} MiB)  cells ${m.cells?.length ?? 0}  floors ${m.floors?.map((f) => f.key).join(',') ?? '-'}`,
    );
    console.log(
      `  buffers ${m.buffers.map((b) => `${b.uri} ${(b.byteLength / 1048576).toFixed(2)} MiB`).join(', ')}`,
    );
    if (res.report) printReport(res.report);
    console.log(
      `  validator: ${v.ok ? 'OK' : 'FAILED'} (${v.errors.length} errors, ${v.warnings.length} warnings)`,
    );
    for (const e of v.errors.slice(0, 10)) console.log(`  ✗ ${e}`);
    for (const w of v.warnings.slice(0, 10)) console.log(`  ~ ${w}`);
    if (!noGlb) {
      const glb = await exportMapSceneGlb(m, files, { textures: glbTextures });
      const f = path.join(out, `${worldId}.glb`);
      fs.writeFileSync(f, glb);
      console.log(`  glb ${(glb.length / 1048576).toFixed(2)} MiB → ${f}`);
    }
    if (!noPreview && m.placements.length) {
      for (const f of writeScenePreviews(m, files, path.join(out, worldId))) console.log(`  preview → ${f}`);
      if (m.breakables?.length)
        for (const f of writeBreakablePreviews(m, files, path.join(out, worldId)))
          console.log(`  preview → ${f}`);
    }
    return v.ok ? 0 : 1;
  } catch (e) {
    process.stderr.write('\n');
    const msg = (e as Error).message;
    console.error(msg.startsWith('mapscene') ? msg : `mapscene ${worldId}: ${msg}`);
    if (e instanceof MapSceneEmptyError) {
      printReport(e.report);
      return 3;
    }
    return 1;
  } finally {
    process.off('SIGINT', onSigint);
  }
}
