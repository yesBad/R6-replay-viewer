/**
 * `cli world …` — OWNER: unit 09.
 *   world list                                    map forges (worldId, package, code name)
 *   world <worldId|name> [--out dir] [--size px] [--meshes] [--dump] [--no-fragments] [--no-scatter]
 *     name = corpus map (villa, clubhouse…) or package code name (italy, clubhouse…)
 * Writes summary.json, top.png, side.png and slice-<z>.png (placement boxes, replay pawn cloud as red
 * markers when `.fixtures/clouds/<map>.json` matches the worldId) to `--out` or %TEMP%/r6-e2e/09.
 * `--meshes` renders decoded LOD0 meshes (unit 10's decodeMesh) instead of boxes when available.
 */
import fs from 'node:fs';
import path from 'node:path';
import { corpus, testEnv } from '@r6/shared/node';
import type { MapPlacements, PlacementInstance } from '../contracts';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import type { Forge } from '../core/forge';
import { writePng } from '../core/png';
import { type PreviewMesh, renderPreview } from '../core/preview';
import { decodeMesh } from '../mesh';
import {
  addUpFacingArea,
  cleanCloud,
  floorHistogramFromBoxes,
  footprintAlignment,
  histogramPeaks,
  isArchitectureBox,
  kindColor,
  loadCloud,
  placementBoxes,
  solidInstances,
} from './check';
import { catalogueMapForges, MAP_PLACEMENTS_VERSION, readMapPlacements, visiblePlacements } from './index';
import type { Box } from './scan';

function resolveWorldId(forge: Forge, arg: string): string | undefined {
  if (/^\d+$/.test(arg)) return arg;
  const a = arg.toLowerCase();
  const c = corpus(true).find((m) => m.map.toLowerCase() === a);
  if (c) return c.worldId;
  return catalogueMapForges(forge).find((m) => m.codeName === a || m.packageName?.toLowerCase() === a)
    ?.worldId;
}

function subsample(points: number[], max: number): [number, number, number][] {
  const n = points.length / 3;
  const step = Math.max(1, Math.ceil(n / max));
  const out: [number, number, number][] = [];
  for (let i = 0; i < n; i += step) out.push([points[i * 3], points[i * 3 + 1], points[i * 3 + 2]]);
  return out;
}

/** Pawn-cloud bounds grown by `pad` metres horizontally (undefined for an empty cloud). */
function cloudFrame(pts: number[], pad = 25): Box | undefined {
  if (pts.length < 3) return undefined;
  const b: Box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (let i = 0; i + 2 < pts.length; i += 3)
    for (let k = 0; k < 3; k++) {
      b.min[k] = Math.min(b.min[k], pts[i + k]);
      b.max[k] = Math.max(b.max[k], pts[i + k]);
    }
  return {
    min: [b.min[0] - pad, b.min[1] - pad, b.min[2] - 5],
    max: [b.max[0] + pad, b.max[1] + pad, b.max[2] + 10],
  };
}

/**
 * Decoded LOD0 meshes as instanced preview meshes. `failed` counts meshes the decoder rejected or threw
 * on; `meshes` is undefined when nothing decoded (e.g. unit 10's stub).
 */
async function meshPreview(
  forge: Forge,
  instances: PlacementInstance[],
  hist: Map<number, number>,
): Promise<{ meshes?: PreviewMesh[]; failed: number; total: number }> {
  const byMesh = new Map<bigint, PlacementInstance[]>();
  for (const i of instances) {
    const a = byMesh.get(i.meshUid) ?? [];
    a.push(i);
    byMesh.set(i.meshUid, a);
  }
  const out: PreviewMesh[] = [];
  let failed = 0;
  for (const [uid, list] of byMesh) {
    let m: Awaited<ReturnType<typeof decodeMesh>>;
    try {
      m = await decodeMesh(forge, uid);
    } catch {
      m = undefined;
    }
    if (!m) {
      failed++;
      continue;
    }
    const lod = m.lods[0];
    const idx: number[] = [];
    if (lod?.submeshes.length)
      for (const s of lod.submeshes) for (let k = s.start; k < s.start + s.count; k++) idx.push(m.indices[k]);
    const indices = idx.length ? Uint32Array.from(idx) : m.indices;
    for (const i of list) addUpFacingArea(hist, m.positions, indices, i.matrix);
    out.push({
      positions: m.positions,
      indices,
      instances: list.map((i) => i.matrix),
      color: kindColor(list[0]),
    });
  }
  return { meshes: out.length ? out : undefined, failed, total: byMesh.size };
}

function summaryOf(p: MapPlacements, visible: number) {
  return {
    worldId: p.worldId,
    packageName: p.packageName,
    version: MAP_PLACEMENTS_VERSION,
    instances: p.instances.length,
    visible,
    stats: p.stats,
    detail: p.detail,
    bounds: p.bounds,
    boundsAll: p.boundsAll,
    breakables: p.breakables?.length ?? 0,
    forges: p.forges,
  };
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const size = Number(takeOpt(args, '--size') ?? 1600);
  const meshes = takeFlag(args, '--meshes');
  const dump = takeFlag(args, '--dump');
  const fragments = !takeFlag(args, '--no-fragments');
  const scatter = !takeFlag(args, '--no-scatter');
  const target = args[0];
  if (!target) {
    console.error('usage: world list | world <worldId|name> [--out dir] [--size px] [--meshes] [--dump]');
    return 2;
  }
  const forge = await ctx.forge();
  if (target === 'list') {
    for (const m of catalogueMapForges(forge))
      console.log(
        `${m.worldId.padStart(13)}  ${(m.codeName ?? '').padEnd(14)} ${(m.packageName ?? '').padEnd(28)} ${m.pvp ? 'pvp' : '   '} ${m.forges.join(', ')}`,
      );
    return 0;
  }
  const worldId = resolveWorldId(forge, target);
  if (!worldId) {
    console.error(`world: unknown map '${target}' (use a worldId or 'world list')`);
    return 1;
  }
  const out = ctx.out('09');
  const p = await readMapPlacements(forge, worldId, { fragments, scatter });
  const d = p.detail;
  const visible = visiblePlacements(p).length;
  console.log(
    `world ${worldId} ${p.packageName ?? ''}: ${p.instances.length} placements (${visible} visible + ${d?.fragments ?? 0} breakable fragments) from ${p.stats.entities} entities, ${d?.layers ?? 0} layers, ${d?.ms ?? 0} ms`,
  );
  console.log(
    `  kinds ${JSON.stringify(d?.byKind)} scatter ${d?.scatter} mirrored ${d?.mirrored} unresolved ${p.stats.unresolved} badMatrix ${d?.badMatrix} breakable objects ${p.breakables?.length} groups ${p.stats.breakableGroups} (${d?.piecelessBreakableGroups} without pieces)`,
  );
  console.log(
    `  meshes ${d?.uniqueMeshes} materials ${d?.uniqueMaterials} (material swaps on ${d?.materialSwapped} instances) forges ${p.forges.length}; bounds ${JSON.stringify(p.bounds)}`,
  );

  const summary: Record<string, unknown> = summaryOf(p, visible);
  const solid = solidInstances(p);
  const boxHist = floorHistogramFromBoxes(solid.map((i) => i.worldBounds as Box));
  const boxPeaks = histogramPeaks(boxHist);
  console.log(
    `  floor peaks (thin boxes): ${boxPeaks.map((x) => `${x.z} m ${Math.round(x.area)} m²`).join(', ')}`,
  );
  summary.floorPeaksBoxes = boxPeaks;

  let previewMeshes: PreviewMesh[] | undefined;
  if (meshes) {
    const triHist = new Map<number, number>();
    const mp = await meshPreview(forge, solid, triHist);
    previewMeshes = mp.meshes;
    if (mp.failed) console.log(`  --meshes: ${mp.failed}/${mp.total} meshes did not decode (left out)`);
    if (!previewMeshes) console.log('  --meshes: no mesh decoded (unit 10 stub?) — rendering boxes');
    else {
      const triPeaks = histogramPeaks(triHist);
      console.log(
        `  floor peaks (triangles): ${triPeaks.map((x) => `${x.z} m ${Math.round(x.area)} m²`).join(', ')}`,
      );
      summary.floorPeaksTriangles = triPeaks;
    }
  }
  // boxes: drop terrain plates / building shells (they would cover everything in a box preview)
  const scene = previewMeshes ?? placementBoxes(solid.filter((i) => isArchitectureBox(i.worldBounds as Box)));

  const cloud = loadCloud(testEnv().fixturesDir, worldId);
  let markers: [number, number, number][] = [];
  let bounds: Box = p.bounds;
  let cleaned: number[] = [];
  if (cloud) {
    cleaned = cleanCloud(cloud.points);
    const a = footprintAlignment(p, cloud.points);
    console.log(
      `  pawn cloud '${cloud.map}' ${cleaned.length / 3} pts: support identity ${(a.scores.identity * 100).toFixed(1)}% | mirrorX ${(a.scores.mirrorX * 100).toFixed(1)}% mirrorY ${(a.scores.mirrorY * 100).toFixed(1)}% rot180 ${(a.scores.rotate180 * 100).toFixed(1)}% negateX ${(a.scores.negateX * 100).toFixed(1)}% → ${a.aligned ? 'ALIGNED (no mirror)' : 'NOT aligned'}`,
    );
    summary.alignment = a;
    markers = subsample(cleaned, 1500);
    // frame the play area: pawn cloud + 25 m (placement bounds include the surroundings)
    bounds = cloudFrame(cleaned) ?? bounds;
  } else console.log('  (no pawn cloud fixture for this worldId)');

  const top = renderPreview(scene, {
    view: 'top',
    width: size,
    height: size,
    heightTint: true,
    bounds,
    markers,
  });
  writePng(path.join(out, 'top.png'), top.rgba, top.width, top.height);
  const side = renderPreview(scene, { view: 'side', width: size, height: size, bounds, markers });
  writePng(path.join(out, 'side.png'), side.rgba, side.width, side.height);
  const written = ['top.png', 'side.png'];
  // floor slice at the busiest replay height (or the strongest floor peak)
  const zHist = cloud?.zHist ? Object.entries(cloud.zHist).sort((a, b) => b[1] - a[1]) : [];
  const sliceZ = zHist.length ? Number(zHist[0][0]) : boxPeaks[0]?.z;
  if (sliceZ !== undefined) {
    const slicePts: number[] = [];
    for (let i = 0; i + 2 < cleaned.length; i += 3)
      if (Math.abs(cleaned[i + 2] - sliceZ) < 0.75) slicePts.push(cleaned[i], cleaned[i + 1], cleaned[i + 2]);
    const img = renderPreview(scene, {
      view: 'top',
      width: size,
      height: size,
      heightTint: true,
      bounds,
      zMin: sliceZ - 0.75,
      zMax: sliceZ + 2.2,
      markers: subsample(slicePts, 1500),
    });
    const name = `slice-${sliceZ.toFixed(1)}.png`;
    writePng(path.join(out, name), img.rgba, img.width, img.height);
    written.push(name);
  }
  fs.writeFileSync(
    path.join(out, 'summary.json'),
    JSON.stringify(summary, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2),
  );
  written.push('summary.json');
  if (dump) {
    const rows = p.instances.map((i) => ({
      entity: i.entityUid.toString(),
      mesh: i.meshUid.toString(),
      wrapper: i.wrapperUid?.toString(),
      materials: i.materialUids.map(String),
      wrapperMaterials: i.wrapperMaterialUids?.map(String),
      kind: i.kind,
      fragment: i.fragment || undefined,
      scatter: i.scatter || undefined,
      breakableGroup: i.breakableGroup,
      matrix: [...i.matrix].map((v) => +v.toFixed(5)),
      localBounds: i.localBounds,
    }));
    fs.writeFileSync(path.join(out, 'placements.json'), JSON.stringify(rows));
    written.push('placements.json');
  }
  console.log(`  wrote ${written.join(', ')} → ${out}`);
  return 0;
}
