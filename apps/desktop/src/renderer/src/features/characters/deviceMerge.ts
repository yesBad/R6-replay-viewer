/**
 * Device gadgets in fewer draws (unit 105, `engine.experiment({ deviceMerge })`).
 *
 * A gadget model is the game's model as a GLB, cloned per device (`data/gadgets.ts`). Some are built from many
 * parts: a reinforcement is 110 part meshes over 2 materials, so every reinforcement on screen cost 110 draws
 * (unit 46: 786 draws for 15 devices in the overhead). Here a model's static part meshes are merged per material
 * (and per everything else that selects a program or a pass) into one mesh, added next to the parts in a copy of
 * the loaded template (`mergedDeviceSource`, one per model) that the world's devices clone: a reinforcement draws
 * in 2. The shared template itself stays as loaded (held gadgets and shields build their own meshes from it).
 *
 * Exact by construction:
 *  - The merged mesh uses the parts' material objects, attributes and triangles in the same order (vertex data is
 *    copied; a part whose transform relative to the model root is not the identity is baked, positions and normals
 *    in float, and skipped when it is mirrored or its attributes cannot be baked exactly).
 *  - The merged parts stay in the model, hidden while the switch is on: raycasts (which ignore `visible`) keep
 *    hitting them, the merged mesh does not raycast, and bounds (`Box3.setFromObject`) are unchanged. The
 *    destruction layers' material swaps (reinforcement cuts, barricade holes) visit every mesh of the model, the
 *    merged one included.
 *  - Skinned models (bones move: drone wheels), the subtrees of spinning nodes and transparent parts (three sorts
 *    and draws those per object, back faces then front faces) are left alone.
 */
import * as THREE from 'three';

export const deviceDrawFlags = { merge: true };

/** Fewer parts than this per group are not merged (nothing to gain). */
const MIN_PARTS = 2;

type Attr = THREE.BufferAttribute;
type AnyAttr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

/** The typed array an attribute reads from, with its element stride and offset (interleaved or not). */
function source(a: AnyAttr): { array: THREE.TypedArray; stride: number; offset: number } {
  const i = a as THREE.InterleavedBufferAttribute;
  if (i.isInterleavedBufferAttribute) return { array: i.data.array, stride: i.data.stride, offset: i.offset };
  return { array: (a as Attr).array, stride: a.itemSize, offset: 0 };
}

interface Part {
  mesh: THREE.Mesh;
  /** Transform relative to the model root (null = identity). */
  rel: THREE.Matrix4 | null;
}

const noRaycast = () => {};

/** Live templates and instances that carry merged meshes (the switch flips them). */
const roots = new Set<WeakRef<THREE.Object3D>>();

function isIdentity(m: THREE.Matrix4): boolean {
  const e = m.elements;
  for (let i = 0; i < 16; i++) if (e[i] !== (i % 5 === 0 ? 1 : 0)) return false;
  return true;
}

/** Attribute layout signature, or null when a part cannot be merged by plain copies. */
function attrSignature(g: THREE.BufferGeometry, baked: boolean): string | null {
  if (!g.index) return null;
  if (Object.keys(g.morphAttributes).length) return null;
  // a part drawn in part (a draw range) is not merged: the merge copies every triangle
  if (g.drawRange.start !== 0 || g.drawRange.count !== Number.POSITIVE_INFINITY) return null;
  const names = Object.keys(g.attributes).sort();
  const sig: string[] = [];
  for (const n of names) {
    const a = g.attributes[n] as AnyAttr;
    // glTF parts often share one interleaved buffer (the game models do): read through its stride
    const array = source(a).array;
    if (baked) {
      // baked parts: positions and normals are transformed in float; anything else direction-like is not
      if (n === 'tangent') return null;
      if ((n === 'position' || n === 'normal') && (!(array instanceof Float32Array) || a.itemSize !== 3))
        return null;
    }
    sig.push(`${n}:${a.itemSize}:${a.normalized ? 1 : 0}:${array.constructor.name}`);
  }
  return sig.join(',');
}

/**
 * One geometry from the parts (same attribute layout), baking each part's transform when it has one. The copies
 * are plain (not interleaved) attributes with the parts' element types and values.
 */
export function mergeParts(parts: { geometry: THREE.BufferGeometry; rel: THREE.Matrix4 | null }[]) {
  const first = parts[0].geometry;
  const names = Object.keys(first.attributes);
  let verts = 0;
  let idx = 0;
  for (const p of parts) {
    verts += p.geometry.attributes.position.count;
    idx += (p.geometry.index as Attr).count;
  }
  const out = new THREE.BufferGeometry();
  for (const n of names) {
    const a0 = first.attributes[n] as AnyAttr;
    const size = a0.itemSize;
    const Ctor = source(a0).array.constructor as new (n: number) => THREE.TypedArray;
    const arr = new Ctor(verts * size);
    let o = 0;
    for (const p of parts) {
      const a = p.geometry.attributes[n] as AnyAttr;
      const { array, stride, offset } = source(a);
      if (stride === size && offset === 0) arr.set(array.subarray(0, a.count * size) as never, o);
      else
        for (let i = 0; i < a.count; i++)
          for (let c = 0; c < size; c++) arr[o + i * size + c] = array[i * stride + offset + c];
      o += a.count * size;
    }
    out.setAttribute(n, new THREE.BufferAttribute(arr, size, a0.normalized));
  }
  // baked transforms (positions, normals) on the copies
  let base = 0;
  const v = new THREE.Vector3();
  const nm = new THREE.Matrix3();
  for (const p of parts) {
    const count = p.geometry.attributes.position.count;
    if (p.rel) {
      const pos = out.attributes.position.array as Float32Array;
      for (let i = base; i < base + count; i++) {
        v.fromArray(pos, i * 3)
          .applyMatrix4(p.rel)
          .toArray(pos, i * 3);
      }
      const nrm = out.attributes.normal?.array as Float32Array | undefined;
      if (nrm) {
        nm.getNormalMatrix(p.rel);
        for (let i = base; i < base + count; i++) {
          v.fromArray(nrm, i * 3)
            .applyMatrix3(nm)
            .normalize()
            .toArray(nrm, i * 3);
        }
      }
    }
    base += count;
  }
  const index = verts > 65535 ? new Uint32Array(idx) : new Uint16Array(idx);
  let o = 0;
  base = 0;
  for (const p of parts) {
    const src = (p.geometry.index as Attr).array;
    const n = (p.geometry.index as Attr).count;
    for (let i = 0; i < n; i++) index[o + i] = src[i] + base;
    o += n;
    base += p.geometry.attributes.position.count;
  }
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/** Program / pass state that must match for parts to share one draw. */
function drawKey(m: THREE.Mesh, sig: string): string {
  return [
    (m.material as THREE.Material).uuid,
    m.castShadow ? 1 : 0,
    m.receiveShadow ? 1 : 0,
    m.renderOrder,
    m.frustumCulled ? 1 : 0,
    m.layers.mask,
    sig,
  ].join('|');
}

/**
 * Add the merged meshes to a loaded gadget template (once; idempotent). `skinned` models and the subtrees of
 * `spinNodes` (by node name) are left as they are. Returns the number of merged meshes added.
 */
export function mergeDeviceTemplate(
  template: THREE.Object3D,
  opts: { skinned?: boolean; spinNodes?: readonly string[] } = {},
): number {
  const ud = template.userData as { r6DeviceMerge?: number };
  if (ud.r6DeviceMerge !== undefined) return ud.r6DeviceMerge;
  ud.r6DeviceMerge = 0;
  if (opts.skinned) return 0;
  const spin = new Set<string>();
  for (const s of opts.spinNodes ?? []) {
    spin.add(s);
    spin.add(THREE.PropertyBinding.sanitizeNodeName(s));
  }
  template.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(template.matrixWorld).invert();
  const groups = new Map<string, Part[]>();
  const visit = (o: THREE.Object3D, ok: boolean) => {
    // under a spinning node or a hidden node: leave the whole subtree
    const here = ok && o.visible && !spin.has(o.name);
    const mesh = o as THREE.Mesh;
    if (
      here &&
      o !== template &&
      mesh.isMesh &&
      !(mesh as THREE.SkinnedMesh).isSkinnedMesh &&
      !(mesh as THREE.InstancedMesh).isInstancedMesh &&
      !Array.isArray(mesh.material) &&
      !mesh.material.transparent &&
      o.children.length === 0 &&
      mesh.onBeforeRender === THREE.Object3D.prototype.onBeforeRender
    ) {
      const rel = new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld);
      const identity = isIdentity(rel);
      if (identity || rel.determinant() > 0) {
        const sig = attrSignature(mesh.geometry, !identity);
        if (sig !== null) {
          const key = drawKey(mesh, sig);
          let g = groups.get(key);
          if (!g) {
            g = [];
            groups.set(key, g);
          }
          g.push({ mesh, rel: identity ? null : rel });
        }
      }
    }
    for (const c of o.children) visit(c, here);
  };
  visit(template, true);
  let added = 0;
  for (const parts of groups.values()) {
    if (parts.length < MIN_PARTS) continue;
    const m0 = parts[0].mesh;
    const geometry = mergeParts(parts.map((p) => ({ geometry: p.mesh.geometry, rel: p.rel })));
    const merged = new THREE.Mesh(geometry, m0.material);
    merged.name = `merged:${(m0.material as THREE.Material).name || added}`;
    merged.castShadow = m0.castShadow;
    merged.receiveShadow = m0.receiveShadow;
    merged.renderOrder = m0.renderOrder;
    merged.frustumCulled = m0.frustumCulled;
    merged.layers.mask = m0.layers.mask;
    // the parts answer raycasts (they stay in the model, hidden): no second hit from the merged copy
    merged.raycast = noRaycast;
    merged.userData.r6DeviceMerged = parts.length;
    merged.visible = deviceDrawFlags.merge;
    for (const p of parts) {
      p.mesh.userData.r6DevicePart = true;
      p.mesh.visible = !deviceDrawFlags.merge;
    }
    template.add(merged);
    added++;
  }
  ud.r6DeviceMerge = added;
  if (added) roots.add(new WeakRef(template));
  return added;
}

const sources = new WeakMap<THREE.Object3D, THREE.Object3D | null>();

/**
 * The copy of a loaded gadget template that world devices clone: the template's own nodes (geometries and
 * materials shared) plus the merged meshes. Null when nothing merges (skinned models, single parts): clone the
 * template as before. Made once per template; the template is not changed.
 */
export function mergedDeviceSource(
  template: THREE.Object3D,
  opts: { skinned?: boolean; spinNodes?: readonly string[] } = {},
): THREE.Object3D | null {
  let src = sources.get(template);
  if (src !== undefined) return src;
  src = null;
  let skinned = !!opts.skinned;
  template.traverse((o) => {
    if ((o as THREE.SkinnedMesh).isSkinnedMesh) skinned = true; // a plain clone would share its skeleton
  });
  if (!skinned) {
    const copy = template.clone(true);
    if (mergeDeviceTemplate(copy, opts) > 0) src = copy;
  }
  sources.set(template, src);
  return src;
}

/**
 * A clone of a merged template: its merged meshes do not raycast (`clone` does not copy that), and it follows
 * the switch from now on (`setDeviceMerge`).
 */
export function prepareDeviceInstance(inst: THREE.Object3D): void {
  let any = false;
  inst.traverse((o) => {
    if (!o.userData.r6DeviceMerged) return;
    o.raycast = noRaycast;
    o.visible = deviceDrawFlags.merge;
    any = true;
  });
  if (any) roots.add(new WeakRef(inst));
}

/** Show the merged meshes (on) or the original parts (off) in `root`. */
export function applyDeviceMerge(root: THREE.Object3D, on: boolean): void {
  root.traverse((o) => {
    if (o.userData.r6DeviceMerged) o.visible = on;
    else if (o.userData.r6DevicePart) o.visible = !on;
  });
}

/** The switch: every live template and instance follows it (A/B in one session). */
export function setDeviceMerge(on: boolean): void {
  deviceDrawFlags.merge = on;
  for (const r of [...roots]) {
    const o = r.deref();
    if (!o) roots.delete(r);
    else applyDeviceMerge(o, on);
  }
}

/** Merged meshes in live templates and instances (stats). */
export function deviceMergeStats(): { roots: number; merged: number; parts: number } {
  let n = 0;
  let merged = 0;
  let parts = 0;
  for (const r of [...roots]) {
    const o = r.deref();
    if (!o) {
      roots.delete(r);
      continue;
    }
    n++;
    o.traverse((x) => {
      if (x.userData.r6DeviceMerged) merged++;
      else if (x.userData.r6DevicePart) parts++;
    });
  }
  return { roots: n, merged, parts };
}
