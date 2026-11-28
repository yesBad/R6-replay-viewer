/**
 * Visual checks for a written MapScene: decodes its own geometry/instances buffers into
 * `core/preview.ts` meshes (LOD0, coloured by placement kind) and renders a top-down (height tinted)
 * and a perspective PNG framed on the non-backdrop bounds. Hidden `fragment` groups are left out;
 * `writeBreakablePreviews` colours `manifest.breakables` by kind (unit 34).
 */
import path from 'node:path';
import type { Box3, BreakableKind, MapPlacementGroup, MapSceneManifest, Vec3 } from '@r6/shared';
import { type PreviewMesh, writePreview } from '../core/preview';
import {
  decodeAttribute,
  decodeIndices,
  decodeInstances,
  loadBuffers,
  lodIndices,
  type SceneFiles,
} from './files';
import { emptyBox, finiteBox, isEmptyBox, unionInto } from './math';

const KIND_COLORS: Record<MapPlacementGroup['kind'], [number, number, number]> = {
  static: [205, 205, 200],
  breakable: [235, 150, 70],
  prop: [110, 170, 235],
  backdrop: [100, 140, 100],
};

/** Preview meshes of the scene as it looks intact (hidden `fragment` groups only when asked). */
export function scenePreviewMeshes(
  manifest: MapSceneManifest,
  files: SceneFiles,
  kinds: MapPlacementGroup['kind'][] = ['static', 'breakable', 'prop', 'backdrop'],
  fragments = false,
): PreviewMesh[] {
  const buffers = loadBuffers(manifest, files);
  const meshes = new Map(manifest.meshes.map((m) => [m.id, m]));
  const geo = new Map<number, { positions: Float32Array; indices: Uint32Array }>();
  const out: PreviewMesh[] = [];
  for (const p of manifest.placements) {
    if (!kinds.includes(p.kind) || (p.fragment && !fragments)) continue;
    const m = meshes.get(p.mesh);
    if (!m) continue;
    let g = geo.get(m.id);
    if (!g) {
      g = {
        positions: decodeAttribute(buffers, m.attributes.position, m.vertexCount).array,
        indices: lodIndices(decodeIndices(buffers, m), m, 0),
      };
      geo.set(m.id, g);
    }
    const inst = decodeInstances(buffers, p);
    const instances: Float32Array[] = [];
    for (let i = 0; i < p.count; i++) instances.push(inst.subarray(i * 16, i * 16 + 16));
    const mat = manifest.materials.find((x) => x.id === p.materials[0]);
    const base = KIND_COLORS[p.kind];
    const tint = mat && mat.albedo === undefined ? mat.color : [1, 1, 1];
    out.push({
      positions: g.positions,
      indices: g.indices,
      instances,
      color: [0, 1, 2].map((c) => Math.round(base[c] * (0.55 + 0.45 * Math.min(1, tint[c])))) as [
        number,
        number,
        number,
      ],
    });
  }
  return out;
}

/** Breakable preview colours by kind (docs/units/34-destruction-map.md has the legend). */
export const BREAKABLE_COLORS: Record<BreakableKind, [number, number, number]> = {
  wall: [240, 150, 60],
  floor: [70, 150, 255],
  hatch: [240, 60, 210],
  barricade: [250, 230, 60],
  window: [60, 235, 235],
  glass: [180, 245, 255],
  prop: [110, 205, 90],
  other: [235, 235, 235],
};
const CONTEXT_COLOR: [number, number, number] = [62, 64, 70];

/**
 * Intact visuals of `manifest.breakables`, one preview mesh per placement × kind holding only that
 * kind's instances (pairs decoded from the final placements), coloured by kind. `pieces` = the
 * fragment instances instead of the intact ones.
 */
export function breakablePreviewMeshes(
  manifest: MapSceneManifest,
  files: SceneFiles,
  opts: { kinds?: BreakableKind[]; pieces?: boolean } = {},
): PreviewMesh[] {
  const buffers = loadBuffers(manifest, files);
  const meshes = new Map(manifest.meshes.map((m) => [m.id, m]));
  const geo = new Map<number, { positions: Float32Array; indices: Uint32Array }>();
  const inst = new Map<number, Float32Array>();
  const groups = new Map<string, PreviewMesh>();
  for (const b of manifest.breakables ?? []) {
    if (opts.kinds && !opts.kinds.includes(b.kind)) continue;
    const list = (opts.pieces ? b.fragments : b.intact) ?? [];
    for (let k = 0; k + 1 < list.length; k += 2) {
      const [gi, ii] = [list[k], list[k + 1]];
      const p = manifest.placements[gi];
      const m = p && meshes.get(p.mesh);
      if (!m) continue;
      let g = geo.get(m.id);
      if (!g) {
        g = {
          positions: decodeAttribute(buffers, m.attributes.position, m.vertexCount).array,
          indices: lodIndices(decodeIndices(buffers, m), m, 0),
        };
        geo.set(m.id, g);
      }
      let all = inst.get(gi);
      if (!all) {
        all = decodeInstances(buffers, p);
        inst.set(gi, all);
      }
      const key = `${gi}|${b.kind}`;
      let pm = groups.get(key);
      if (!pm) {
        pm = { positions: g.positions, indices: g.indices, instances: [], color: BREAKABLE_COLORS[b.kind] };
        groups.set(key, pm);
      }
      (pm.instances as Float32Array[]).push(all.subarray(ii * 16, ii * 16 + 16));
    }
  }
  return [...groups.values()];
}

/**
 * `<base>-breakables-top[-<floor>].png` (static context dark, breakables by kind; one slice per manifest
 * floor, or one view without floors) and `<base>-breakables-side.png` (breakables only, looking north).
 */
export function writeBreakablePreviews(
  manifest: MapSceneManifest,
  files: SceneFiles,
  outBase: string,
  size = 1024,
): string[] {
  // framed on the breakables (the building), not on the whole playable area
  const bb = emptyBox();
  for (const b of manifest.breakables ?? []) unionInto(bb, b.bounds);
  const bounds = isEmptyBox(bb)
    ? playableViewBounds(manifest)
    : { min: bb.min.map((v) => v - 4) as Vec3, max: bb.max.map((v) => v + 4) as Vec3 };
  const br = breakablePreviewMeshes(manifest, files);
  const context = scenePreviewMeshes(manifest, files, ['static']).map((m) => ({
    ...m,
    color: CONTEXT_COLOR,
  }));
  const out: string[] = [];
  const floors = manifest.floors?.length ? manifest.floors : [undefined];
  for (const f of floors) {
    const zMin = f?.zMin ?? -Infinity;
    const zMax = f ? Math.min(f.zMax, bounds.max[2] + 1) : Infinity;
    if (zMax <= zMin) continue;
    const file = `${outBase}-breakables-top${f ? `-${f.key}` : ''}.png`;
    writePreview(file, [...context, ...br], { view: 'top', width: size, height: size, bounds, zMin, zMax });
    out.push(file);
  }
  const side = `${outBase}-breakables-side.png`;
  writePreview(side, br, { view: 'side', width: size, height: Math.round(size * 0.6), bounds });
  out.push(side);
  return out.map((f) => path.resolve(f));
}

/** Bounds of everything but backdrop (falls back to the scene bounds). */
export function playableViewBounds(manifest: MapSceneManifest): Box3 {
  const b = emptyBox();
  for (const p of manifest.placements) if (p.kind !== 'backdrop') unionInto(b, p.bounds);
  return isEmptyBox(b) ? finiteBox(manifest.bounds) : b;
}

/**
 * Write `<base>-top.png` (everything but backdrop, height tinted), one `<base>-top-<floor>.png` slice
 * per manifest floor (triangles whose centroid lies in the floor's z band) and `<base>-persp.png`.
 * Returns the file paths.
 */
export function writeScenePreviews(
  manifest: MapSceneManifest,
  files: SceneFiles,
  outBase: string,
  size = 1024,
): string[] {
  const bounds = playableViewBounds(manifest);
  const inside = scenePreviewMeshes(manifest, files, ['static', 'breakable', 'prop']);
  const out: string[] = [];
  const top = `${outBase}-top.png`;
  writePreview(top, inside, { view: 'top', width: size, height: size, bounds, heightTint: true });
  out.push(top);
  for (const f of manifest.floors ?? []) {
    const zMax = Math.min(f.zMax, bounds.max[2] + 1);
    if (zMax <= f.zMin) continue;
    const file = `${outBase}-top-${f.key}.png`;
    writePreview(file, inside, {
      view: 'top',
      width: size,
      height: size,
      bounds: { min: [bounds.min[0], bounds.min[1], f.zMin], max: [bounds.max[0], bounds.max[1], zMax] },
      zMin: f.zMin,
      zMax,
      heightTint: true,
    });
    out.push(file);
  }
  const persp = `${outBase}-persp.png`;
  writePreview(persp, scenePreviewMeshes(manifest, files), {
    view: 'persp',
    width: size,
    height: Math.round(size * 0.66),
    bounds,
  });
  out.push(persp);
  return out.map((f) => path.resolve(f));
}
