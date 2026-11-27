/**
 * Forge-level chain (characters.md §3): heroname → operator record → slot items → appearance →
 * model containers → bindings + skeletons (+ mesh uids). Read-only; no geometry decoding here.
 */
import type { Forge } from '../core/forge';
import { forEachSubOfForge, kindOf, readSub } from './forgeRead';
import {
  type BindingRecord,
  KIND,
  type OperatorRecord,
  operatorHasName,
  parseAppearance,
  parseBinding,
  parseItemAppearance,
  parseOperator,
  parseSkeleton,
  type SkeletonRecord,
  scanU64Refs,
} from './records';

/** Forge holding names, operators, items and appearances. */
export const DATA_FORGE = 'datapc64.forge';

export interface OperatorIndexEntry {
  uid: bigint;
  nameUid?: bigint;
  /** Operator uids referenced by this record (derived/variant records point at their base). */
  refsOperators: bigint[];
}

const opIndexCache = new WeakMap<Forge, OperatorIndexEntry[]>();

/** All operator records (kind 0x11A20649) in `datapc64.forge`, deduplicated, cached per forge. */
export function operatorIndex(forge: Forge): OperatorIndexEntry[] {
  const hit = opIndexCache.get(forge);
  if (hit) return hit;
  const byUid = new Map<bigint, { payload: Uint8Array; rec: OperatorRecord }>();
  forEachSubOfForge(forge, DATA_FORGE, (s) => {
    if (s.kind !== KIND.operator || byUid.has(s.uid)) return;
    const rec = parseOperator(s.payload);
    if (rec) byUid.set(s.uid, { payload: s.payload, rec });
  });
  const out: OperatorIndexEntry[] = [];
  for (const [uid, { payload, rec }] of byUid) {
    const refsOperators = scanU64Refs(payload, (v) => byUid.has(v), uid);
    out.push({ uid, nameUid: rec.nameUid, refsOperators });
  }
  out.sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  opIndexCache.set(forge, out);
  return out;
}

/** Parse a heroname given as decimal, `0x` hex or bigint. */
export function parseHeroName(heroName: string | bigint): bigint {
  if (typeof heroName === 'bigint') return heroName;
  const s = heroName.trim();
  if (!/^(0x[0-9a-f]+|\d+)$/i.test(s)) throw new Error(`invalid heroName '${heroName}' (expected a uid)`);
  return BigInt(s);
}

/**
 * Operator record uids for a heroname, best first: base records (that do not point at another
 * operator record) before variants, then lowest uid.
 */
export function findOperatorRecords(forge: Forge, nameUid: bigint): bigint[] {
  let cache = opRecordsCache.get(forge);
  if (!cache) {
    cache = new Map();
    opRecordsCache.set(forge, cache);
  }
  let out = cache.get(nameUid);
  if (!out) {
    out = findOperatorRecordsUncached(forge, nameUid);
    cache.set(nameUid, out);
  }
  return out;
}

const opRecordsCache = new WeakMap<Forge, Map<bigint, bigint[]>>();

/** Heronames are resource uids; tiny values would match padding / uid fragments in a byte scan. */
const MIN_NAME_UID = 0x1000000n;

function findOperatorRecordsUncached(forge: Forge, nameUid: bigint): bigint[] {
  if (nameUid < MIN_NAME_UID) return [];
  const idx = operatorIndex(forge);
  let hits = idx.filter((e) => e.nameUid === nameUid);
  if (!hits.length) {
    // layout drift fallback: any operator record that references the name uid
    hits = idx.filter((e) => {
      const s = readSub(forge, e.uid);
      const rec = s && parseOperator(s.payload);
      return !!(s && rec && operatorHasName(s.payload, rec, nameUid));
    });
  }
  const set = new Set(hits.map((h) => h.uid));
  return hits
    .map((h) => ({ uid: h.uid, derived: h.refsOperators.some((r) => set.has(r)) ? 1 : 0 }))
    .sort((a, b) => a.derived - b.derived || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
    .map((h) => h.uid);
}

// ─────────────── models ───────────────

export interface ModelBinding extends BindingRecord {
  uid: bigint;
}

export interface ModelSkeleton extends SkeletonRecord {
  uid: bigint;
}

export interface ModelParts {
  containers: bigint[];
  bindings: ModelBinding[];
  skeletons: ModelSkeleton[];
}

const MODEL_REF_KINDS: ReadonlySet<number> = new Set([KIND.model, KIND.binding, KIND.skeleton]);

/** Walk model container(s) recursively and collect bindings + skeletons (first-seen order). */
export function collectModel(forge: Forge, roots: bigint[], maxDepth = 5): ModelParts {
  const out: ModelParts = { containers: [], bindings: [], skeletons: [] };
  const visited = new Set<bigint>();
  const visit = (uid: bigint, depth: number) => {
    if (visited.has(uid) || depth > maxDepth) return;
    visited.add(uid);
    const s = readSub(forge, uid);
    if (!s) return;
    if (s.kind === KIND.binding) {
      const b = parseBinding(s.payload);
      if (b) out.bindings.push({ uid, ...b });
      return;
    }
    if (s.kind === KIND.skeleton) {
      const k = parseSkeleton(s.payload);
      if (k?.nodes.length) out.skeletons.push({ uid, ...k });
      return;
    }
    if (s.kind !== KIND.model) return;
    out.containers.push(uid);
    const refs = scanU64Refs(
      s.payload,
      (v) => forge.index.has(v) && MODEL_REF_KINDS.has(kindOf(forge, v) ?? -1),
      uid,
    );
    for (const r of refs) visit(r, depth + 1);
  };
  for (const r of roots) visit(r, 0);
  return out;
}

// ─────────────── operator → items ───────────────

export interface ResolvedItem {
  slot: number;
  itemUid: bigint;
  itemKind?: number;
  appearanceUid?: bigint;
  /** Appearance model groups (container uids per group). */
  groups: bigint[][];
}

export interface ResolvedOperator {
  nameUid: bigint;
  operatorUid: bigint;
  /** Other operator records with the same name (variants). */
  alternatives: bigint[];
  items: ResolvedItem[];
}

export function resolveItem(forge: Forge, slot: number, itemUid: bigint): ResolvedItem {
  const it = readSub(forge, itemUid);
  const out: ResolvedItem = { slot, itemUid, itemKind: it?.kind, groups: [] };
  if (!it) return out;
  let app = parseItemAppearance(it.payload);
  if (!app || kindOf(forge, app) !== KIND.appearance)
    app = scanU64Refs(it.payload, (v) => forge.index.has(v) && kindOf(forge, v) === KIND.appearance)[0];
  if (!app) return out;
  out.appearanceUid = app;
  const a = readSub(forge, app);
  if (!a) return out;
  let groups = parseAppearance(a.payload)?.map((g) => g.filter((u) => kindOf(forge, u) === KIND.model));
  if (!groups?.some((g) => g.length)) {
    const any = scanU64Refs(a.payload, (v) => forge.index.has(v) && kindOf(forge, v) === KIND.model);
    groups = any.length ? [any] : [];
  }
  out.groups = groups;
  return out;
}

/** heroname → operator record + resolved slot items, or undefined if no operator has that name. */
export function resolveOperator(forge: Forge, heroName: string | bigint): ResolvedOperator | undefined {
  const nameUid = parseHeroName(heroName);
  const ops = findOperatorRecords(forge, nameUid);
  if (!ops.length) return undefined;
  const opUid = ops[0];
  const s = readSub(forge, opUid);
  const rec = s && parseOperator(s.payload);
  if (!rec) return undefined;
  return {
    nameUid,
    operatorUid: opUid,
    alternatives: ops.slice(1),
    items: rec.slots.map((sl) => resolveItem(forge, sl.slot, sl.itemUid)),
  };
}

export const SLOT = { body: 0, head: 1, primary: 2, secondary: 3, melee: 12 } as const;
