/**
 * Compose the replay's weapon with its real attachments (unit 55): the weapon GLB (weapon frame) plus each
 * attachment GLB (mount frame) placed at its weapon socket, as a `LoadedWeapon` the character / viewmodel
 * weapon holders draw. Lens glass and reticles are not part of the shared geometry: `decorate` adds them per
 * holder (their materials differ between the world and the viewmodel). Sight line = the real aim node.
 */
import type { AttachmentAsset, AttachmentNode, AttachmentReticle, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import {
  type LoadedPart,
  type LoadedWeapon,
  type RigidSource,
  weaponFrame,
  weaponSight,
} from '../characters/assets';
import {
  createAperture,
  createGlassMaterial,
  createReticleMaterial,
  reticleAperture,
  trackEye,
} from './reticle';

export interface LoadedAttachment {
  asset: AttachmentAsset;
  part?: LoadedPart;
}

export interface ComposeStats {
  /** Attachments drawn from their real model. */
  real: number;
  /** Attachments with a model but no socket on this weapon (not drawn). */
  unplaced: number;
  /** Sights with a magnifying / non-magnifying model that failed: the procedural rail optic stands in. */
  fallbackOptic: boolean;
  /** Primitives (≈ draw calls) and triangles of the weapon + attachments, per holder. */
  draws: number;
  triangles: number;
}

export interface ComposedWeapon extends LoadedWeapon {
  stats: ComposeStats;
}

interface Reticle {
  def: AttachmentReticle;
  aperture: [number, number];
  /** Holder frame (offset × socket). */
  matrix: THREE.Matrix4;
  map: THREE.Texture;
}

interface Glass {
  geometry: THREE.BufferGeometry;
  matrix: THREE.Matrix4;
  color: [number, number, number];
}

export function nodeMatrix(n: AttachmentNode): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    new THREE.Vector3(n.p[0], n.p[1], n.p[2]),
    new THREE.Quaternion(n.q[0], n.q[1], n.q[2], n.q[3]),
    new THREE.Vector3(1, 1, 1),
  );
}

/** Socket of an attachment on a weapon: the weapon skeleton's, else the attachment's own weapon-frame mount. */
export function socketOf(weapon: AttachmentAsset, a: AttachmentAsset): AttachmentNode | undefined {
  if (!a.mount) return undefined;
  return weapon.weapon?.sockets[a.mount] ?? a.mountInWeapon;
}

function opticOf(m: THREE.Material | THREE.Material[]): string | undefined {
  const one = Array.isArray(m) ? m[0] : m;
  const r6 = (one?.userData as { r6?: { optic?: string } } | undefined)?.r6;
  return r6?.optic;
}

function trianglesOf(g: THREE.BufferGeometry): number {
  return Math.round((g.index ? g.index.count : (g.getAttribute('position')?.count ?? 0)) / 3);
}

const tmp = new THREE.Vector3();

/**
 * Build the composed weapon. `textures`: reticle mask per URL (missing → that reticle is not drawn).
 * Returns undefined when the weapon model itself is missing (the operator export stays).
 */
export function composeWeapon(
  slot: number,
  weapon: LoadedAttachment,
  attachments: LoadedAttachment[],
  textures: ReadonlyMap<string, THREE.Texture>,
): ComposedWeapon | undefined {
  const wa = weapon.asset;
  if (!weapon.part || !wa.weapon) return undefined;
  const stats: ComposeStats = { real: 0, unplaced: 0, fallbackOptic: false, draws: 0, triangles: 0 };
  const rigid: RigidSource[] = [];
  const box = new THREE.Box3();
  const addBox = (g: THREE.BufferGeometry, m: THREE.Matrix4, into: THREE.Box3) => {
    if (!g.boundingBox) g.computeBoundingBox();
    if (g.boundingBox) into.union(g.boundingBox.clone().applyMatrix4(m));
  };
  for (const r of weapon.part.rigid) {
    rigid.push(r);
    addBox(r.geometry, r.matrix, box);
  }
  for (const s of weapon.part.skinned) {
    rigid.push({ geometry: s.geometry, material: s.material, matrix: new THREE.Matrix4() });
    addBox(s.geometry, new THREE.Matrix4(), box);
  }
  // grip frame from the bare weapon (like the character weapons), so sockets keep their meaning
  const frame = weaponFrame(box);
  const offset = new THREE.Matrix4().makeTranslation(frame.offset[0], frame.offset[1], frame.offset[2]);
  const toHolder = (p: Vec3): Vec3 => [
    p[0] + frame.offset[0],
    p[1] + frame.offset[1],
    p[2] + frame.offset[2],
  ];

  let muzzle: Vec3 | undefined = wa.weapon.muzzle ? toHolder(wa.weapon.muzzle) : undefined;
  let aim: Vec3 | undefined;
  let eyepiece: number | undefined;
  let magnification: number | undefined;
  let sightModel = false;
  let wantsOptic = false;
  const reticles: Reticle[] = [];
  const glass: Glass[] = [];

  for (const a of attachments) {
    const asset = a.asset;
    if (asset.role === 'sight' && asset.sight) {
      magnification = asset.sight.magnification;
      if (asset.sight.category === 'magnifying' || asset.sight.category === 'nonMagnifying')
        wantsOptic = true;
    }
    if (!a.part || asset.none) continue;
    const socket = socketOf(wa, asset);
    if (!socket) {
      stats.unplaced++;
      continue;
    }
    const sm = nodeMatrix(socket);
    stats.real++;
    for (const r of a.part.rigid) {
      const m = sm.clone().multiply(r.matrix);
      const optic = opticOf(r.material);
      if (optic === 'glass') {
        const one = (Array.isArray(r.material) ? r.material[0] : r.material) as THREE.MeshStandardMaterial;
        const c = one.color ?? new THREE.Color(0.2, 0.2, 0.2);
        glass.push({ geometry: r.geometry, matrix: offset.clone().multiply(m), color: [c.r, c.g, c.b] });
        continue;
      }
      rigid.push({ geometry: r.geometry, material: r.material, matrix: m, socket: asset.mount });
    }
    if (asset.role === 'barrel') {
      const n = asset.nodes?.['092BA12D'];
      if (n)
        muzzle = toHolder(
          tmp
            .set(...n.p)
            .applyMatrix4(sm)
            .toArray() as Vec3,
        );
    }
    if (asset.role === 'sight' && asset.sight) {
      sightModel = true;
      if (asset.sight.aim)
        aim = toHolder(
          tmp
            .set(...asset.sight.aim)
            .applyMatrix4(sm)
            .toArray() as Vec3,
        );
      const rear = asset.sight.lenses.find((l) => l.side === 'rear');
      if (rear)
        eyepiece = toHolder(
          tmp
            .set(...rear.center)
            .applyMatrix4(sm)
            .toArray() as Vec3,
        )[1];
      for (const r of asset.sight.reticles) {
        const map = r.textureUrl ? textures.get(r.textureUrl) : undefined;
        if (!map) continue;
        reticles.push({
          def: r,
          aperture: reticleAperture(r, asset.sight.lenses),
          matrix: offset.clone().multiply(sm),
          map,
        });
      }
    }
  }
  if (!muzzle) muzzle = frame.muzzle;
  // pistols aim over their own iron sights (weapon skeleton aim node)
  if (!aim && !sightModel && wa.weapon.ironAim) aim = toHolder(wa.weapon.ironAim);

  const part: LoadedPart = { rigid, skinned: [] };
  for (const r of rigid) {
    stats.draws += Array.isArray(r.material) ? r.material.length : 1;
    stats.triangles += trianglesOf(r.geometry);
  }
  stats.draws += glass.length + reticles.length;
  for (const g of glass) stats.triangles += trianglesOf(g.geometry);
  stats.triangles += reticles.length * 2;

  let sightHeight: number;
  let optic: LoadedWeapon['optic'];
  if (aim) sightHeight = aim[2];
  else {
    // no aim node (sight model failed): the bounds heuristic, with the rail optic when the replay names one
    const pts: number[] = [];
    const v = new THREE.Vector3();
    for (const r of rigid) {
      const pos = r.geometry.getAttribute('position');
      if (!pos) continue;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(r.matrix);
        pts.push(v.x + frame.offset[0], v.y + frame.offset[1], v.z + frame.offset[2]);
      }
    }
    const s = weaponSight(pts);
    sightHeight = s.sightHeight;
    if (wantsOptic && s.optic) {
      optic = s.optic;
      stats.fallbackOptic = true;
    }
  }

  const keyParts = [wa.uid, ...attachments.map((a) => a.asset.uid)].join('+');
  const decorate =
    glass.length || reticles.length
      ? (group: THREE.Group, viewmodel: boolean, renderOrder: number) => {
          const objs: THREE.Mesh[] = [];
          const mats: THREE.Material[] = [];
          const geos: THREE.BufferGeometry[] = [];
          for (const g of glass) {
            const mat = createGlassMaterial(g.color);
            mats.push(mat);
            const mesh = new THREE.Mesh(g.geometry, mat);
            mesh.matrixAutoUpdate = false;
            mesh.matrix.copy(g.matrix);
            mesh.renderOrder = renderOrder + 1;
            mesh.frustumCulled = false;
            mesh.name = 'r6-lens';
            objs.push(mesh);
          }
          for (const r of reticles) {
            const mat = createReticleMaterial(r.def, r.map);
            const geo = createAperture(r.def, r.aperture);
            mats.push(mat);
            geos.push(geo);
            const mesh = new THREE.Mesh(geo, mat);
            mesh.matrixAutoUpdate = false;
            mesh.matrix.copy(r.matrix);
            mesh.renderOrder = renderOrder + 2;
            mesh.frustumCulled = false;
            mesh.name = viewmodel ? 'r6-reticle-vm' : 'r6-reticle';
            trackEye(mesh, mat);
            objs.push(mesh);
          }
          for (const o of objs) group.add(o);
          return () => {
            for (const o of objs) group.remove(o);
            for (const m of mats) m.dispose();
            for (const g of geos) g.dispose();
          };
        }
      : undefined;

  return {
    slot,
    itemUid: wa.weapon.itemUid,
    part,
    offset: frame.offset,
    muzzle,
    sightHeight,
    optic,
    key: `optics:${keyParts}`,
    decorate,
    aim,
    magnification,
    eyepiece,
    stats,
  };
}
