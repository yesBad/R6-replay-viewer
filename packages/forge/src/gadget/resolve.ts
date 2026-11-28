/**
 * Spawn resource uid → gadget item → appearance → prefab entities → render parts (read-only, no geometry
 * decoding). Works on any `WorldSource` (the real install through `forgeWorldSource`, synthetic
 * resources in tests). See records.ts for the chain.
 */
import { parseBinding, parseOperator } from '../character/records';
import { inlineWrappers, parseMaterialSwaps, parseVisualList, parseWrapper, scanUids } from '../world/scan';
import type { WorldSource } from '../world/source';
import {
  ENTITY_COMPONENTS_AT,
  GKIND,
  ITEM_KINDS,
  identity,
  invertAffine,
  type Mat4,
  mul,
  readEntityMatrix,
  SCATTER_MARKER,
} from './records';

export interface GadgetBone {
  hash: number;
  /** 16 floats, column-major. */
  inverseBind: number[];
}

export interface GadgetPart {
  /** Wrapper / binding uid (undefined for inline breakable pieces). */
  wrapperUid?: bigint;
  meshUid: bigint;
  materialUids: bigint[];
  /** Binding bones (empty = rigid mesh). */
  bones: GadgetBone[];
  /** Skeletons of the owning entity (for skinned parts). */
  skeletonUids: bigint[];
  /** Prefab-root-relative transform (column-major, game model frame). */
  matrix: Mat4;
  entityUid: bigint;
  source: 'wrapper' | 'visualList' | 'piece';
}

export interface ResolvedPrefab {
  /** 0xE261EA92 record. */
  refUid: bigint;
  /** Root prefab entity 0x3ADFCF6C. */
  entityUid: bigint;
  /** Wrapper and visual-list parts (the intact model). */
  parts: GadgetPart[];
  /** Pre-fractured breakable pieces (used as the visual only when `parts` is empty). */
  pieces: GadgetPart[];
  breakableGroups: bigint[];
  entities: number;
}

export interface ResolvedGadget {
  assetUid: bigint;
  /** Kind of the spawn resource (item kind, or entity / appearance when given directly). */
  kind?: number;
  appearanceUid?: bigint;
  /** Category record 0x04868BFE (shared by every operator's copy of a general gadget). */
  categoryUid?: bigint;
  /** Operator record 0x11A20649 the item belongs to (operator gadget items only). */
  operatorUid?: bigint;
  /** Operator heroname uid of that record. */
  operatorName?: bigint;
  /** Operator slot holding this item when it is part of the default loadout (5 unique, 6 secondary, 8 drone). */
  slot?: number;
  /** Prefabs in appearance order ([0] world / deployed, [1] first-person held). */
  prefabs: ResolvedPrefab[];
  /** Index into `prefabs` of the model drawn in the world, and which list it uses. */
  world?: { prefab: number; from: 'parts' | 'pieces' };
  /** Cosmetic skin / variant records referenced by the item (the default appearance is used). */
  skins: number;
  /**
   * Materials of the item's default skin (its first 0xC53D0123 / 0x31330C03 record → appearance →
   * materials). Drones' own appearance carries a texture-less placeholder material that this replaces.
   */
  skinMaterials?: bigint[];
  error?: string;
}

const MAX_DEPTH = 6;
const MAX_ENTITIES = 64;

/** The item's primary appearance: u64 @8 when it is one, else the first appearance ref (or via 0xB75B4226). */
function findAppearance(src: WorldSource, uid: bigint, payload: Uint8Array): bigint | undefined {
  const refs = scanUids(src, payload, { from: 4, exclude: uid });
  const first = refs.find((r) => src.kindOf(r.uid) === GKIND.appearance);
  if (first) return first.uid;
  for (const r of refs) {
    if (src.kindOf(r.uid) !== GKIND.projectileDesc) continue;
    const d = src.read(r.uid);
    if (!d) continue;
    const a = scanUids(src, d.payload, { from: 4, exclude: r.uid }).find(
      (x) => src.kindOf(x.uid) === GKIND.appearance,
    );
    if (a) return a.uid;
  }
  return undefined;
}

/** Prefab entity behind a 0xE261EA92 record. */
function prefabEntity(src: WorldSource, refUid: bigint): bigint | undefined {
  const r = src.read(refUid);
  if (!r) return undefined;
  return scanUids(src, r.payload, { from: 4, exclude: refUid }).find((x) => {
    const k = src.kindOf(x.uid);
    return k === GKIND.entity || k === GKIND.groupEntity;
  })?.uid;
}

interface WalkState {
  parts: GadgetPart[];
  pieces: GadgetPart[];
  groups: bigint[];
  visited: Set<bigint>;
}

function walkEntity(
  src: WorldSource,
  uid: bigint,
  rel: Mat4,
  rootInv: Mat4 | undefined,
  st: WalkState,
  depth: number,
) {
  if (st.visited.has(uid) || depth > MAX_DEPTH || st.visited.size >= MAX_ENTITIES) return;
  st.visited.add(uid);
  const r = src.read(uid);
  if (!r || (r.kind !== GKIND.entity && r.kind !== GKIND.groupEntity)) return;
  const p = r.payload;
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const swaps = parseMaterialSwaps(src, p, ENTITY_COMPONENTS_AT);
  const mats = (m: bigint[]) => (swaps.size ? m.map((x) => swaps.get(x) ?? x) : [...m]);
  const refs = scanUids(src, p, { from: ENTITY_COMPONENTS_AT, exclude: uid });
  const skeletons: bigint[] = [];
  const wrappers: { uid: bigint; source: GadgetPart['source'] }[] = [];
  const kids: bigint[] = [];
  const groups: bigint[] = [];
  for (const x of refs) {
    if (x.at >= 4 && d.getUint32(x.at - 4, true) === SCATTER_MARKER) continue;
    const k = src.kindOf(x.uid);
    if (k === GKIND.wrapper) wrappers.push({ uid: x.uid, source: 'wrapper' });
    else if (k === GKIND.skeleton) skeletons.push(x.uid);
    else if (k === GKIND.entity || k === GKIND.groupEntity) kids.push(x.uid);
    else if (k === GKIND.breakable) groups.push(x.uid);
    else if (k === GKIND.visualList) {
      const lr = src.read(x.uid);
      for (const w of lr ? parseVisualList(src, lr.payload) : [])
        if (src.kindOf(w) === GKIND.wrapper) wrappers.push({ uid: w, source: 'visualList' });
    }
  }
  const seenWrapper = new Set<bigint>();
  for (const w of wrappers) {
    if (seenWrapper.has(w.uid)) continue;
    seenWrapper.add(w.uid);
    const wr = src.read(w.uid);
    if (!wr) continue;
    const b = parseBinding(wr.payload);
    let meshUid = b?.meshUid;
    let materialUids = b?.materialUids ?? [];
    if (!meshUid || src.kindOf(meshUid) !== GKIND.mesh) {
      const alt = parseWrapper(src, wr.payload);
      if (!alt) continue;
      meshUid = alt.mesh;
      materialUids = alt.materials;
    }
    st.parts.push({
      wrapperUid: w.uid,
      meshUid,
      materialUids: mats(materialUids),
      bones: b?.bones ?? [],
      skeletonUids: skeletons,
      matrix: rel,
      entityUid: uid,
      source: w.source,
    });
  }
  for (const g of groups) {
    if (st.groups.includes(g)) continue;
    st.groups.push(g);
    const gr = src.read(g);
    for (const w of gr ? inlineWrappers(src, gr.payload) : [])
      st.pieces.push({
        meshUid: w.mesh,
        materialUids: mats(w.materials),
        bones: [],
        skeletonUids: [],
        matrix: rel,
        entityUid: uid,
        source: 'piece',
      });
  }
  for (const k of kids) {
    const kr = src.read(k);
    const km = kr ? readEntityMatrix(kr.payload) : undefined;
    // child matrices live in the prefab's editor frame, like the root's
    const childRel = km && rootInv ? mul(rootInv, km) : rel;
    walkEntity(src, k, childRel, rootInv, st, depth + 1);
  }
}

/** Walk one prefab entity (root transform = identity: the replay pose is the prefab root). */
export function resolvePrefab(src: WorldSource, refUid: bigint, entityUid: bigint): ResolvedPrefab {
  const r = src.read(entityUid);
  const m = r ? readEntityMatrix(r.payload) : undefined;
  const st: WalkState = { parts: [], pieces: [], groups: [], visited: new Set() };
  walkEntity(src, entityUid, identity(), m ? invertAffine(m) : undefined, st, 0);
  return {
    refUid,
    entityUid,
    parts: st.parts,
    pieces: st.pieces,
    breakableGroups: st.groups,
    entities: st.visited.size,
  };
}

/** Prefabs of an appearance, in record order. */
export function appearancePrefabs(src: WorldSource, appearanceUid: bigint): ResolvedPrefab[] {
  const a = src.read(appearanceUid);
  if (!a) return [];
  const out: ResolvedPrefab[] = [];
  for (const x of scanUids(src, a.payload, { from: 4, exclude: appearanceUid })) {
    if (src.kindOf(x.uid) !== GKIND.prefabRef) continue;
    const e = prefabEntity(src, x.uid);
    if (e !== undefined) out.push(resolvePrefab(src, x.uid, e));
  }
  return out;
}

/** The prefab drawn in the world: the first with intact parts, else the first with pieces. */
export function pickWorld(prefabs: ResolvedPrefab[]): ResolvedGadget['world'] {
  const i = prefabs.findIndex((p) => p.parts.length > 0);
  if (i >= 0) {
    // the deployed model ([0]) wins over a held model ([1]) that only has a skin when [0] has pieces
    const j = prefabs.findIndex((p) => p.pieces.length > 0);
    if (j >= 0 && j < i) return { prefab: j, from: 'pieces' };
    return { prefab: i, from: 'parts' };
  }
  const j = prefabs.findIndex((p) => p.pieces.length > 0);
  return j >= 0 ? { prefab: j, from: 'pieces' } : undefined;
}

/** Materials of a skin record: skin → its appearance → material refs (in order). */
function skinMaterials(src: WorldSource, skinUid: bigint): bigint[] {
  const s = src.read(skinUid);
  if (!s) return [];
  const app = scanUids(src, s.payload, { from: 4, exclude: skinUid }).find(
    (x) => src.kindOf(x.uid) === GKIND.appearance,
  )?.uid;
  const a = app !== undefined ? src.read(app) : undefined;
  if (!a || app === undefined) return [];
  return scanUids(src, a.payload, { from: 4, exclude: app })
    .filter((x) => src.kindOf(x.uid) === GKIND.material)
    .map((x) => x.uid);
}

/** Resolve a spawn resource uid (item, appearance or prefab entity). */
export function resolveGadget(src: WorldSource, assetUid: bigint): ResolvedGadget {
  const out: ResolvedGadget = { assetUid, prefabs: [], skins: 0 };
  const r = assetUid > 0n ? src.read(assetUid) : undefined;
  if (!r) {
    out.error = assetUid > 0n ? 'not in the forge index' : 'no spawn resource uid';
    return out;
  }
  out.kind = r.kind;
  if (r.kind === GKIND.entity || r.kind === GKIND.groupEntity) {
    out.prefabs = [resolvePrefab(src, 0n, assetUid)];
  } else {
    const app = r.kind === GKIND.appearance ? assetUid : findAppearance(src, assetUid, r.payload);
    if (!app) {
      out.error = `no appearance (kind 0x${(r.kind >>> 0).toString(16)})`;
      return out;
    }
    out.appearanceUid = app;
    out.prefabs = appearancePrefabs(src, app);
    if (ITEM_KINDS.has(r.kind)) {
      let firstSkin: bigint | undefined;
      for (const x of scanUids(src, r.payload, { from: 4, exclude: assetUid })) {
        const k = src.kindOf(x.uid);
        if (k === GKIND.category && out.categoryUid === undefined) out.categoryUid = x.uid;
        else if (k === GKIND.operator && out.operatorUid === undefined) out.operatorUid = x.uid;
        else if (k === GKIND.droneSkin || k === GKIND.gadgetSkin || k === GKIND.variantAppearance) {
          out.skins++;
          if (k !== GKIND.variantAppearance) firstSkin ??= x.uid;
        }
      }
      if (firstSkin !== undefined) {
        const mats = skinMaterials(src, firstSkin);
        if (mats.length) out.skinMaterials = mats;
      }
      if (out.operatorUid !== undefined) {
        const op = src.read(out.operatorUid);
        const rec = op ? parseOperator(op.payload) : undefined;
        out.operatorName = rec?.nameUid;
        out.slot = rec?.slots.find((s) => s.itemUid === assetUid)?.slot;
      }
    }
  }
  out.world = pickWorld(out.prefabs);
  if (!out.world) out.error = out.prefabs.length ? 'prefabs hold no mesh' : 'no prefab entity';
  return out;
}

/** Parts drawn in the world (empty when unresolved). */
export function worldParts(g: ResolvedGadget): GadgetPart[] {
  if (!g.world) return [];
  const p = g.prefabs[g.world.prefab];
  return g.world.from === 'parts' ? p.parts : p.pieces;
}
