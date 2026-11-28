/**
 * Node-side ray caster over a built MapScene (`<cache>/mapscene/<worldId>/`), for accuracy checks that
 * need the real map geometry without a GPU: feet-on-floor, line of sight, eye clearance.
 *
 * Geometry stays in the replay frame (metres, Z up). Each placement instance keeps its mesh-local →
 * world matrix; a ray is tested against instance AABBs first, then transformed into mesh space and
 * cast against a lazily built per-mesh BVH (LOD0 submeshes only, double sided). Hits carry the
 * material, so callers can skip see-through surfaces (glass, decals, alpha-tested fences/foliage).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MapMaterial, MapSceneManifest } from '@r6/shared';
import { Box3, BufferAttribute, BufferGeometry, DoubleSide, Matrix4, Ray, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

export type Vec3 = [number, number, number];
export type PlacementKind = MapSceneManifest['placements'][number]['kind'];

export interface MapHit {
  distance: number;
  point: Vec3;
  kind: PlacementKind;
  group: number;
  mesh: number;
  material?: MapMaterial;
}

export interface RayFilter {
  /** Placement kinds to test (default all). */
  kind?: (kind: PlacementKind) => boolean;
  /** Ignore hits on non-opaque materials (alpha mask / blend: glass, decals, fences, foliage). */
  opaqueOnly?: boolean;
}

interface Instance {
  group: number;
  mesh: number;
  kind: PlacementKind;
  matrix: Matrix4;
  inverse: Matrix4;
  box: Box3;
}

interface MeshBvh {
  bvh: MeshBVH;
  /** Cumulative triangle end per submesh, with the submesh slot. */
  triEnd: number[];
  slots: number[];
}

export class MapRaycaster {
  readonly instances: Instance[] = [];
  private readonly bvhs = new Map<number, MeshBvh | null>();
  private readonly materials = new Map<number, MapMaterial>();

  constructor(
    readonly manifest: MapSceneManifest,
    private readonly buffers: Buffer[],
  ) {
    for (const m of manifest.materials) this.materials.set(m.id, m);
    const meshById = new Map(manifest.meshes.map((m) => [m.id, m]));
    manifest.placements.forEach((g, gi) => {
      const mesh = meshById.get(g.mesh);
      if (!mesh) return;
      const local = new Box3(new Vector3(...mesh.bounds.min), new Vector3(...mesh.bounds.max));
      const mats = this.f32(g.instances.buffer, g.instances.byteOffset, g.count * 16);
      for (let i = 0; i < g.count; i++) {
        const matrix = new Matrix4().fromArray(mats, i * 16);
        this.instances.push({
          group: gi,
          mesh: g.mesh,
          kind: g.kind,
          matrix,
          inverse: matrix.clone().invert(),
          box: local.clone().applyMatrix4(matrix),
        });
      }
    });
  }

  static load(dir: string): MapRaycaster {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as MapSceneManifest;
    const buffers = manifest.buffers.map((b) => fs.readFileSync(path.join(dir, b.uri)));
    return new MapRaycaster(manifest, buffers);
  }

  /** Copy a float view out of a buffer (views may not be 4-byte aligned in the pooled Buffer). */
  private f32(buffer: number, byteOffset: number, count: number): Float32Array {
    const b = this.buffers[buffer];
    const out = new Float32Array(count);
    new Uint8Array(out.buffer).set(b.subarray(byteOffset, byteOffset + count * 4));
    return out;
  }

  private bvh(meshId: number): MeshBvh | null {
    const cached = this.bvhs.get(meshId);
    if (cached !== undefined) return cached;
    const mesh = this.manifest.meshes.find((m) => m.id === meshId);
    let out: MeshBvh | null = null;
    if (mesh && mesh.attributes.position.format === 'f32x3') {
      const pv = mesh.attributes.position.view;
      const pos = this.f32(pv.buffer, pv.byteOffset, mesh.vertexCount * 3);
      const iv = mesh.index.view;
      const raw = this.buffers[iv.buffer].subarray(iv.byteOffset, iv.byteOffset + iv.byteLength);
      const copy = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
      const all = mesh.index.type === 'u16' ? new Uint16Array(copy) : new Uint32Array(copy);
      const subs = mesh.lods[0]?.submeshes ?? [];
      const n = subs.reduce((s, sm) => s + sm.count, 0);
      const index = new Uint32Array(n);
      const triEnd: number[] = [];
      const slots: number[] = [];
      let o = 0;
      for (const sm of subs) {
        index.set(all.subarray(sm.start, sm.start + sm.count), o);
        o += sm.count;
        triEnd.push(o / 3);
        slots.push(sm.slot);
      }
      if (n >= 3) {
        const geo = new BufferGeometry();
        geo.setAttribute('position', new BufferAttribute(pos, 3));
        geo.setIndex(new BufferAttribute(index, 1));
        out = { bvh: new MeshBVH(geo), triEnd, slots };
      }
    }
    this.bvhs.set(meshId, out);
    return out;
  }

  private materialOf(inst: Instance, mb: MeshBvh, face: number): MapMaterial | undefined {
    let s = 0;
    while (s < mb.triEnd.length - 1 && face >= mb.triEnd[s]) s++;
    const id = this.manifest.placements[inst.group].materials[mb.slots[s]];
    return id === undefined ? undefined : this.materials.get(id);
  }

  /** Nearest hit along `dir` (normalised internally) from `origin` within `far` metres. */
  raycast(
    origin: Vec3,
    dir: Vec3,
    far: number,
    filter: RayFilter | ((k: PlacementKind) => boolean) = {},
  ): MapHit | undefined {
    const f: RayFilter = typeof filter === 'function' ? { kind: filter } : filter;
    const o = new Vector3(...origin);
    const d = new Vector3(...dir).normalize();
    const worldRay = new Ray(o, d);
    const tmp = new Vector3();
    let best: MapHit | undefined;
    let bestDist = far;
    for (const inst of this.instances) {
      if (f.kind && !f.kind(inst.kind)) continue;
      const enter = worldRay.intersectBox(inst.box, tmp);
      if (!enter) continue;
      if (!inst.box.containsPoint(o) && enter.distanceTo(o) > bestDist) continue;
      const mb = this.bvh(inst.mesh);
      if (!mb) continue;
      const lo = o.clone().applyMatrix4(inst.inverse);
      const ld = o.clone().add(d).applyMatrix4(inst.inverse).sub(lo);
      const scale = ld.length();
      if (!(scale > 0)) continue;
      const lray = new Ray(lo, ld.divideScalar(scale));
      const hits = f.opaqueOnly
        ? mb.bvh.raycast(lray, DoubleSide, 0, bestDist * scale).sort((a, b) => a.distance - b.distance)
        : [mb.bvh.raycastFirst(lray, DoubleSide, 0, bestDist * scale)].filter((h) => !!h);
      for (const hit of hits) {
        const mat = this.materialOf(inst, mb, hit.faceIndex ?? 0);
        if (f.opaqueOnly && mat && mat.alphaMode !== 'opaque') continue;
        const wp = hit.point.clone().applyMatrix4(inst.matrix);
        const dist = wp.distanceTo(o);
        if (dist < bestDist) {
          bestDist = dist;
          best = {
            distance: dist,
            point: [wp.x, wp.y, wp.z],
            kind: inst.kind,
            group: inst.group,
            mesh: inst.mesh,
            material: mat,
          };
        }
        break;
      }
    }
    return best;
  }
}
