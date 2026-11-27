/**
 * Visual checks for a written MapScene: decodes its own geometry/instances buffers into
 * `core/preview.ts` meshes (LOD0, coloured by placement kind) and renders a top-down (height tinted)
 * and a perspective PNG framed on the non-backdrop bounds.
 */
import path from 'node:path';
import type { Box3, MapPlacementGroup, MapSceneManifest } from '@r6/shared';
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

export function scenePreviewMeshes(
  manifest: MapSceneManifest,
  files: SceneFiles,
  kinds: MapPlacementGroup['kind'][] = ['static', 'breakable', 'prop', 'backdrop'],
): PreviewMesh[] {
  const buffers = loadBuffers(manifest, files);
  const meshes = new Map(manifest.meshes.map((m) => [m.id, m]));
  const geo = new Map<number, { positions: Float32Array; indices: Uint32Array }>();
  const out: PreviewMesh[] = [];
  for (const p of manifest.placements) {
    if (!kinds.includes(p.kind)) continue;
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
