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
  tubeMaterial,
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
  /** Unit 124: attachments with a model but no socket on this weapon (not drawn). */
  unplacedParts?: AttachmentAsset[];
}

interface Reticle {
  def: AttachmentReticle;
  aperture: [number, number];
  /** Holder frame (offset × socket). */
  matrix: THREE.Matrix4;
  map: THREE.Texture;
  /** Unit 56: the sight's aim node (mount frame), the reticle's axis point. */
  axis?: Vec3;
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

/** Unit 56: least depth (m) along the sight axis (+Y) and share of inward-facing normals of a tube wall. */
const TUBE_MIN_DEPTH = 0.03;
const TUBE_MIN_INWARD = 0.75;

/**
 * Unit 56: a sight's tube interior that the builder does not flag (`optic: 'tube'` needs a black material).
 * The 2.5x A (Thermite's 556xi, Ash's R4-C) lines its tube with an untextured grey 0.13, the colour of the
 * 2.5x B's rear-lens material; lit by the scene environment it read as a bright white ring around the
 * eyepiece opening (Villa R06). Recognised by shape, over the vertices the primitive's index uses (the
 * primitives share one vertex buffer): untextured, at least `TUBE_MIN_DEPTH` long along the sight axis, and
 * at least `TUBE_MIN_INWARD` of its side-facing normals pointing in, toward its own axis (a housing's
 * outside faces out; a plate faces one way, so half its vertices count as inward).
 */
export function isTubeInterior(g: THREE.BufferGeometry, m: THREE.Material | THREE.Material[]): boolean {
  const one = (Array.isArray(m) ? m[0] : m) as THREE.MeshStandardMaterial | undefined;
  if (!one || one.map || (one.transparent && one.opacity < 1)) return false;
  const pos = g.getAttribute('position');
  const nor = g.getAttribute('normal');
  if (!pos || !nor) return false;
  const idx = g.index;
  const start = g.drawRange.start;
  const end = Math.min(start + g.drawRange.count, idx ? idx.count : pos.count);
  if (end - start < 3) return false;
  const at = (i: number) => (idx ? idx.getX(i) : i);
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (let i = start; i < end; i++) {
    const k = at(i);
    const x = pos.getX(k);
    const y = pos.getY(k);
    const z = pos.getZ(k);
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  if (y1 - y0 < TUBE_MIN_DEPTH) return false;
  const cx = (x0 + x1) / 2;
  const cz = (z0 + z1) / 2;
  let side = 0;
  let inward = 0;
  for (let i = start; i < end; i++) {
    const k = at(i);
    const nx = nor.getX(k);
    const nz = nor.getZ(k);
    if (Math.abs(nor.getY(k)) > 0.5) continue;
    const rx = pos.getX(k) - cx;
    const rz = pos.getZ(k) - cz;
    const r = Math.hypot(rx, rz);
    if (r < 1e-5) continue;
    side++;
    if (-(nx * rx + nz * rz) / r > 0.5) inward++;
  }
  return side > 0 && inward / side >= TUBE_MIN_INWARD;
}

/**
 * Unit 56: a sight's front cap. One red dot (`367839579467`, Lesion's in Villa R06) closes its front
 * opening with a textured, forward-facing honeycomb disc (a kill-flash, 118 triangles at y 0.095, 14-16 mm
 * from the axis) in the double-sided housing material.
 * Seen from the eye its back faces covered the whole view; the albedo has no alpha to cut the holes. The
 * forward-facing (+Y) triangles ahead of the rear lens, inside the opening, go to their own front-faced
 * mesh: hidden from behind (the eye sees through, as through the game's), drawn from the front. Only when
 * one of them covers the sight axis, so sights with a clear opening are untouched. Returns the two
 * index lists (sharing the source attributes), or null.
 */
export function splitFrontCap(
  g: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  axis: { x: number; z: number; rearY: number; radius: number },
): { cap: THREE.BufferGeometry; rest: THREE.BufferGeometry } | null {
  const pos = g.getAttribute('position');
  const idx = g.index;
  if (!pos || !idx) return null;
  const start = g.drawRange.start;
  const end = Math.min(start + g.drawRange.count, idx.count);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cap: number[] = [];
  const rest: number[] = [];
  let covers = false;
  // a mirroring matrix flips the drawn front face (three turns frontFace over), so the winding normal too
  const facing = matrix.determinant() < 0 ? -1 : 1;
  const inside = (p: THREE.Vector3) => Math.hypot(p.x - axis.x, p.z - axis.z) < axis.radius;
  for (let i = start; i + 2 < end; i += 3) {
    const ia = idx.getX(i);
    const ib = idx.getX(i + 1);
    const ic = idx.getX(i + 2);
    a.fromBufferAttribute(pos, ia).applyMatrix4(matrix);
    b.fromBufferAttribute(pos, ib).applyMatrix4(matrix);
    c.fromBufferAttribute(pos, ic).applyMatrix4(matrix);
    const n = ab.subVectors(b, a).cross(ac.subVectors(c, a));
    const len = n.length();
    const front =
      len > 0 &&
      (facing * n.y) / len > 0.85 &&
      (a.y + b.y + c.y) / 3 > axis.rearY + 0.02 &&
      inside(a) &&
      inside(b) &&
      inside(c);
    (front ? cap : rest).push(ia, ib, ic);
    if (front && !covers) {
      // the axis point inside the triangle's x/z projection (same-sign edge tests)
      const s = (p: THREE.Vector3, q: THREE.Vector3) =>
        (q.x - p.x) * (axis.z - p.z) - (q.z - p.z) * (axis.x - p.x);
      const s1 = s(a, b);
      const s2 = s(b, c);
      const s3 = s(c, a);
      covers = (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0);
    }
  }
  if (!covers) return null;
  const sub = (list: number[]) => {
    const out = new THREE.BufferGeometry();
    for (const [name, attr] of Object.entries(g.attributes)) out.setAttribute(name, attr);
    out.setIndex(list);
    return out;
  };
  return { cap: sub(cap), rest: sub(rest) };
}

type FrontSplit = { cap: THREE.BufferGeometry; rest: THREE.BufferGeometry; capMaterial: THREE.Material };
/** Per GLB primitive (the attachment's own, so its axis is fixed); freed with the source geometry. */
const frontSplits = new WeakMap<THREE.BufferGeometry, FrontSplit | null>();

/** Unit 56: `splitFrontCap` of a sight's double-sided rigid part, cached, with its front-faced material. */
function frontCapOf(
  r: RigidSource,
  sight: NonNullable<AttachmentAsset['sight']>,
  material: THREE.Material | THREE.Material[],
): FrontSplit | null {
  if (Array.isArray(material) || material.side !== THREE.DoubleSide || !sight.aim || !sight.lenses.length)
    return null;
  let s = frontSplits.get(r.geometry);
  if (s === undefined) {
    const rear = sight.lenses.find((l) => l.side === 'rear');
    // the front opening is wider than the rear lens: Lesion's cap reaches 14-16 mm from the axis, its rear
    // lens 8.4 mm, so one lens width (16.9 mm) from the axis
    const radius = Math.max(...sight.lenses.map((l) => Math.max(l.size[0], l.size[1])));
    const split = splitFrontCap(r.geometry, r.matrix, {
      x: sight.aim[0],
      z: sight.aim[2],
      rearY: rear ? rear.center[1] : sight.aim[1],
      radius,
    });
    s = null;
    if (split) {
      const capMaterial = material.clone();
      capMaterial.side = THREE.FrontSide;
      const src = r.geometry;
      s = { ...split, capMaterial };
      const kept = s;
      src.addEventListener('dispose', () => {
        kept.cap.dispose();
        kept.rest.dispose();
        kept.capMaterial.dispose();
      });
    }
    frontSplits.set(r.geometry, s);
  }
  return s;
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
  const unplacedParts: AttachmentAsset[] = [];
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
  let suppressed = false;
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
      unplacedParts.push(asset);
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
      // unit 56: the tube interior unlit black (no environment sheen), flagged or recognised by shape
      const tube =
        optic === 'tube' || (asset.role === 'sight' && !optic && isTubeInterior(r.geometry, r.material));
      const material = tube ? tubeMaterial() : r.material;
      // unit 56: a front cap over the sight opening drawn from the front only (see splitFrontCap)
      const split =
        !tube && asset.role === 'sight' && asset.sight ? frontCapOf(r, asset.sight, material) : null;
      if (split) {
        rigid.push({ geometry: split.rest, material, matrix: m, socket: asset.mount });
        rigid.push({ geometry: split.cap, material: split.capMaterial, matrix: m, socket: asset.mount });
      } else rigid.push({ geometry: r.geometry, material, matrix: m, socket: asset.mount });
    }
    if (asset.role === 'barrel') {
      if (/suppressor/i.test(asset.name ?? '')) suppressed = true;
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
          axis: asset.sight.aim,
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

  // unit 85: skinned builds share the item uid; the equipped skin keeps their holders apart
  const keyOf = (x: AttachmentAsset) => (x.equippedSkin ? `${x.uid}-${x.equippedSkin.record}` : x.uid);
  const keyParts = [keyOf(wa), ...attachments.map((a) => keyOf(a.asset))].join('+');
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
            const mat = createReticleMaterial(r.def, r.map, r.axis);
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
    suppressed,
    stats,
    ...(unplacedParts.length ? { unplacedParts } : {}),
  };
}
