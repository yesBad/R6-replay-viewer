/**
 * Resource kinds and small parsers for the gadget chain (docs/units/36-gadget-models.md §Chain).
 * Offsets are relative to the sub-file payload (which starts with the repeated kind).
 *
 *   spawn resource uid (replay `assetUid`) = an item record in `datapc64.forge`:
 *     0x963A496D  operator gadget item (unique / secondary / drone / defuser); refs its operator 0x11A20649
 *     0x39FF90CE  generic object item (map barricades, reinforcements, shields, launcher rounds …)
 *     0x52F685F5  projectile item (sub-munitions); appearance behind a 0xB75B4226 descriptor
 *   item → appearance 0x7FE5F877 (u64 @8; a second one @16 on 0x963A496D items is a stub) — the item
 *          also refs a category record 0x04868BFE shared by every operator's copy of a general gadget
 *   appearance → prefab refs 0xE261EA92 in offset order: [0] deployed / world model, [1] first-person
 *          held model (skinned, with animations 0x7C32F565), [2] an empty entity
 *   prefab ref → prefab entity 0x3ADFCF6C (same layout as map entities: matrix @4, components @68)
 *   entity components → mesh wrappers 0x7DFEB735 (u32 bone count @8; rigid when 0), visual lists
 *          0x49191185 → wrappers, skeletons 0x8A6E72CB, child entities 0x3ADFCF6C (matrices in the
 *          prefab's editor frame, like the root: child relative = root⁻¹ · child), breakable groups
 *          0xADBF7FFE (pre-fractured pieces with inline wrappers)
 *   skins: 0xC53D0123 / 0x31330C03 records (appearance with a material override + texture) and
 *          0x637D13A7 variant appearances — cosmetic; the item's own appearance is the default.
 */

export const GKIND = {
  itemGadget: 0x963a496d,
  itemObject: 0x39ff90ce,
  itemProjectile: 0x52f685f5,
  projectileDesc: 0xb75b4226,
  appearance: 0x7fe5f877,
  prefabRef: 0xe261ea92,
  entity: 0x3adfcf6c,
  groupEntity: 0x745fdd6d,
  wrapper: 0x7dfeb735,
  visualList: 0x49191185,
  breakable: 0xadbf7ffe,
  skeleton: 0x8a6e72cb,
  model: 0x590e73fb,
  mesh: 0xabeb2dfb,
  material: 0x505a2021,
  category: 0x04868bfe,
  operator: 0x11a20649,
  droneSkin: 0xc53d0123,
  gadgetSkin: 0x31330c03,
  variantAppearance: 0x637d13a7,
} as const;

export const ITEM_KINDS: ReadonlySet<number> = new Set([
  GKIND.itemGadget,
  GKIND.itemObject,
  GKIND.itemProjectile,
]);

/** First payload byte after the entity matrix (component data starts here). */
export const ENTITY_COMPONENTS_AT = 68;
/** Scatter list marker (its wrapper is placed by item matrices, never by the entity). */
export const SCATTER_MARKER = 0xee3e2373;

export type Mat4 = number[];

export function dv(p: Uint8Array): DataView {
  return new DataView(p.buffer, p.byteOffset, p.byteLength);
}

/** Entity matrix (row-vector 4×4 at payload+4 == column-major three.js elements), or undefined. */
export function readEntityMatrix(p: Uint8Array): Mat4 | undefined {
  if (p.length < 68) return undefined;
  const d = dv(p);
  const m = Array.from({ length: 16 }, (_, i) => d.getFloat32(4 + i * 4, true));
  if (!m.every(Number.isFinite)) return undefined;
  if (Math.abs(m[3]) > 1e-3 || Math.abs(m[7]) > 1e-3 || Math.abs(m[11]) > 1e-3 || Math.abs(m[15] - 1) > 1e-3)
    return undefined;
  return m;
}

export function identity(): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

export function isIdentity(m: Mat4, eps = 1e-5): boolean {
  return m.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < eps);
}

/** a · b (column-major). */
export function mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = s;
    }
  return o;
}

/** Inverse of an affine matrix (column-major), or undefined when singular. */
export function invertAffine(m: Mat4): Mat4 | undefined {
  const [a, b, c, , d, e, f, , g, h, i] = m;
  const det = a * (e * i - f * h) - d * (b * i - c * h) + g * (b * f - c * e);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return undefined;
  const r = 1 / det;
  // inverse of the 3×3 (column-major: columns (a,b,c), (d,e,f), (g,h,i))
  const n00 = (e * i - f * h) * r;
  const n10 = (c * h - b * i) * r;
  const n20 = (b * f - c * e) * r;
  const n01 = (f * g - d * i) * r;
  const n11 = (a * i - c * g) * r;
  const n21 = (c * d - a * f) * r;
  const n02 = (d * h - e * g) * r;
  const n12 = (b * g - a * h) * r;
  const n22 = (a * e - b * d) * r;
  const tx = m[12];
  const ty = m[13];
  const tz = m[14];
  return [
    n00,
    n10,
    n20,
    0,
    n01,
    n11,
    n21,
    0,
    n02,
    n12,
    n22,
    0,
    -(n00 * tx + n01 * ty + n02 * tz),
    -(n10 * tx + n11 * ty + n12 * tz),
    -(n20 * tx + n21 * ty + n22 * tz),
    1,
  ];
}

/** Transform a point (column-major affine). */
export function xformPoint(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/** Payload offset of the first occurrence of u64 `v` at or after `from`, or -1. */
export function offsetOfU64(p: Uint8Array, v: bigint, from = 0): number {
  const d = dv(p);
  const lo = Number(v & 0xffffffffn);
  for (let o = from; o + 8 <= p.length; o++)
    if (d.getUint32(o, true) === lo && d.getBigUint64(o, true) === v) return o;
  return -1;
}
