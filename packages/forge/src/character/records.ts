/**
 * Pure parsers for the character record chain (docs/research/characters.md §3). All offsets are
 * relative to the sub-file payload (`SubFile.payload`, which starts with the kind repeated).
 *
 *   name record      0xD0EC9CCC  (header `heroname`)
 *   operator         0x11A20649  u32 depCount @4; base = 8 + depCount·8; name uid u64 @base+888;
 *                                23 slots @base+32+s·37: {u32 0xC0D41B08, u64 item, u8 slot…}
 *   item             0x03590DC3 body / 0x9095ABAE head / 0x1C5C0E2D weapon / 0x963A496D gadget:
 *                                appearance uid u64 @8
 *   appearance       0x7FE5F877  @79: 7 × {u32 n, n × u64 model container}
 *   model container  0x590E73FB  typed refs to sub-containers / bindings / skeletons
 *   binding          0x7DFEB735  u32 n @8; @20 n × 80 B {u32 0xF8321ADC, u32 boneHash, 16 × f32
 *                                inverse bind, 8 B}; then u8, u64 mesh uid, u32 m, m × u64 material
 *   skeleton         0x8A6E72CB  u32 n @8; nodes {u64 uid, u32 0x71EDFDE3, u32 boneHash,
 *                                u8 2 + u64 parentUid | u8 3, …, u32 0x8D37C90B,
 *                                model pos4 + quat, local pos4 + quat}
 */

export const KIND = {
  name: 0xd0ec9ccc,
  operator: 0x11a20649,
  itemBody: 0x03590dc3,
  itemHead: 0x9095abae,
  itemWeapon: 0x1c5c0e2d,
  itemGadget: 0x963a496d,
  appearance: 0x7fe5f877,
  model: 0x590e73fb,
  binding: 0x7dfeb735,
  skeleton: 0x8a6e72cb,
  mesh: 0xabeb2dfb,
  material: 0x505a2021,
} as const;

export const SLOT_TAG = 0xc0d41b08;
export const BONE_TAG = 0xf8321adc;
export const SKELETON_NODE_TAG = 0x71edfde3;
export const SKELETON_XFORM_TAG = 0x8d37c90b;

export const OPERATOR_SLOTS = 23;
const SLOT_STRIDE = 37;
const NAME_OFFSET = 888;

function dv(p: Uint8Array): DataView {
  return new DataView(p.buffer, p.byteOffset, p.byteLength);
}

function u64At(p: Uint8Array, o: number): bigint | undefined {
  return o >= 0 && o + 8 <= p.length ? dv(p).getBigUint64(o, true) : undefined;
}

// ─────────────── operator ───────────────

export interface OperatorSlot {
  /** Slot index (0 body, 1 head, 2/3 primary/secondary, 12 melee, 5/6/8/10 gadgets…). */
  slot: number;
  itemUid: bigint;
}

export interface OperatorRecord {
  depCount: number;
  /** Uids of the dependency list at +8. */
  deps: bigint[];
  /** Name record uid (the replay header `heroname`), if at the expected offset. */
  nameUid?: bigint;
  slots: OperatorSlot[];
}

export function parseOperator(p: Uint8Array): OperatorRecord | undefined {
  if (p.length < 16) return undefined;
  const d = dv(p);
  const depCount = d.getUint32(4, true);
  if (depCount > 64) return undefined;
  const base = 8 + depCount * 8;
  if (base > p.length) return undefined;
  const deps: bigint[] = [];
  for (let i = 0; i < depCount; i++) deps.push(d.getBigUint64(8 + i * 8, true));
  const slots: OperatorSlot[] = [];
  for (let s = 0; s < OPERATOR_SLOTS; s++) {
    const o = base + 32 + s * SLOT_STRIDE;
    if (o + 16 > p.length) break;
    if (d.getUint32(o, true) !== SLOT_TAG) break;
    const itemUid = d.getBigUint64(o + 4, true);
    const slot = p[o + 12];
    if (itemUid !== 0n) slots.push({ slot, itemUid });
  }
  return { depCount, deps, nameUid: u64At(p, base + NAME_OFFSET) || undefined, slots };
}

/** True if the record references `nameUid` (at the documented offset, else anywhere as a u64). */
export function operatorHasName(p: Uint8Array, rec: OperatorRecord, nameUid: bigint): boolean {
  if (rec.nameUid === nameUid) return true;
  const d = dv(p);
  const lo = Number(nameUid & 0xffffffffn);
  for (let o = 0; o + 8 <= p.length; o++)
    if (d.getUint32(o, true) === lo && d.getBigUint64(o, true) === nameUid) return true;
  return false;
}

// ─────────────── item / appearance ───────────────

/** Item record → appearance uid (u64 at +8). */
export function parseItemAppearance(p: Uint8Array): bigint | undefined {
  const v = u64At(p, 8);
  return v ? v : undefined;
}

export const APPEARANCE_GROUPS_AT = 79;
export const APPEARANCE_GROUPS = 7;

/**
 * Appearance → 7 groups of model-container uids (group 0 = third-person, group 2 = first-person body;
 * weapons repeat the same model in groups 0–3). Returns undefined if the layout does not fit.
 */
export function parseAppearance(p: Uint8Array): bigint[][] | undefined {
  const d = dv(p);
  const groups: bigint[][] = [];
  let o = APPEARANCE_GROUPS_AT;
  for (let g = 0; g < APPEARANCE_GROUPS; g++) {
    if (o + 4 > p.length) return groups.length ? groups : undefined;
    const n = d.getUint32(o, true);
    if (n > 32 || o + 4 + n * 8 > p.length) return groups.length ? groups : undefined;
    o += 4;
    const uids: bigint[] = [];
    for (let i = 0; i < n; i++, o += 8) uids.push(d.getBigUint64(o, true));
    groups.push(uids);
  }
  return groups;
}

// ─────────────── binding ───────────────

export interface BindingBone {
  hash: number;
  /** 16 floats, column-major. */
  inverseBind: number[];
}

export interface BindingRecord {
  bones: BindingBone[];
  meshUid?: bigint;
  materialUids: bigint[];
}

export function parseBinding(p: Uint8Array): BindingRecord | undefined {
  if (p.length < 21) return undefined;
  const d = dv(p);
  const n = d.getUint32(8, true);
  if (n > 1024 || 20 + n * 80 > p.length) return undefined;
  const bones: BindingBone[] = [];
  for (let i = 0; i < n; i++) {
    const o = 20 + i * 80;
    if (d.getUint32(o, true) !== BONE_TAG) return undefined;
    const m = new Array<number>(16);
    for (let k = 0; k < 16; k++) m[k] = d.getFloat32(o + 8 + k * 4, true);
    bones.push({ hash: d.getUint32(o + 4, true), inverseBind: m });
  }
  const end = 20 + n * 80;
  const meshUid = u64At(p, end + 1);
  const materialUids: bigint[] = [];
  if (end + 13 <= p.length) {
    const m = d.getUint32(end + 9, true);
    if (m <= 256)
      for (let i = 0; i < m && end + 13 + i * 8 + 8 <= p.length; i++)
        materialUids.push(d.getBigUint64(end + 13 + i * 8, true));
  }
  return { bones, meshUid: meshUid || undefined, materialUids };
}

// ─────────────── skeleton ───────────────

export interface SkeletonNode {
  /** Node object uid (internal to the skeleton resource). */
  uid: bigint;
  /** CRC32 of the bone name (same family as binding hashes and replay IK targets). */
  hash: number;
  parentUid?: bigint;
  /** Model-space bind position / rotation (skeleton root frame). */
  modelPos: [number, number, number];
  modelRot: [number, number, number, number];
  /** Parent-relative bind position / rotation. */
  localPos: [number, number, number];
  localRot: [number, number, number, number];
  hasTransform: boolean;
}

export interface SkeletonRecord {
  declaredCount: number;
  nodes: SkeletonNode[];
}

export function parseSkeleton(p: Uint8Array): SkeletonRecord | undefined {
  if (p.length < 16) return undefined;
  const d = dv(p);
  const declaredCount = d.getUint32(8, true);
  const nodes: SkeletonNode[] = [];
  for (let o = 16; o + 13 <= p.length; o++) {
    if (d.getUint32(o, true) !== SKELETON_NODE_TAG) continue;
    const uid = d.getBigUint64(o - 8, true);
    const hash = d.getUint32(o + 4, true);
    const tag = p[o + 8];
    const parentUid = tag === 2 && o + 17 <= p.length ? d.getBigUint64(o + 9, true) : undefined;
    const node: SkeletonNode = {
      uid,
      hash,
      parentUid,
      modelPos: [0, 0, 0],
      modelRot: [0, 0, 0, 1],
      localPos: [0, 0, 0],
      localRot: [0, 0, 0, 1],
      hasTransform: false,
    };
    const limit = Math.min(p.length - 68, o + 96);
    for (let t = o + 9; t <= limit; t++) {
      if (d.getUint32(t, true) !== SKELETON_XFORM_TAG) continue;
      const f = (k: number) => d.getFloat32(t + 4 + k * 4, true);
      const vals = [f(0), f(1), f(2), f(4), f(5), f(6), f(7), f(8), f(9), f(10), f(12), f(13), f(14), f(15)];
      if (vals.every(Number.isFinite)) {
        node.modelPos = [vals[0], vals[1], vals[2]];
        node.modelRot = [vals[3], vals[4], vals[5], vals[6]];
        node.localPos = [vals[7], vals[8], vals[9]];
        node.localRot = [vals[10], vals[11], vals[12], vals[13]];
        node.hasTransform = true;
      }
      break;
    }
    nodes.push(node);
    o += 12;
  }
  return { declaredCount, nodes };
}

// ─────────────── generic ───────────────

/**
 * Candidate u64 references in a payload (any byte offset, first occurrence wins). `accept` filters
 * (typically: uid in the forge index with an expected kind). Values ≤ 2^24 or ≥ 2^56 are skipped.
 */
export function scanU64Refs(p: Uint8Array, accept: (v: bigint) => boolean, exclude?: bigint): bigint[] {
  const d = dv(p);
  const seen = new Set<bigint>();
  const out: bigint[] = [];
  for (let o = 0; o + 8 <= p.length; o++) {
    const hi = d.getUint32(o + 4, true);
    if (hi > 0x00ffffff) continue;
    if (hi === 0 && d.getUint32(o, true) <= 0x00ffffff) continue;
    const v = d.getBigUint64(o, true);
    if (v === exclude || seen.has(v)) continue;
    seen.add(v);
    if (accept(v)) out.push(v);
  }
  return out;
}
