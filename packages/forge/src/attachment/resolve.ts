/**
 * Attachment record → model parts (unit 55). See records.ts for the chain and attachments.md for the data.
 */
import type { AttachmentNode, AttachmentRole, SightCategory } from '@r6/shared';
import { kindOf, readSub } from '../character/forgeRead';
import { KIND_MATERIAL, KIND_SKIN, parseSkin } from '../character/layers';
import {
  type BindingRecord,
  KIND,
  parseBinding,
  parseSkeleton,
  type SkeletonRecord,
  scanU64Refs,
} from '../character/records';
import { collectModel, type ModelParts, resolveItem } from '../character/resolve';
import type { Forge } from '../core/forge';
import { AKIND, hex8, isNoneName, NODE, ROLE_OF_KIND, recordStrings, sightCategory } from './records';
import { nodeOf, type Xform, xcompose, xinverse } from './xform';

export interface ResolvedAttachment {
  uid: bigint;
  kind?: number;
  role: AttachmentRole;
  name?: string;
  category?: SightCategory;
  none: boolean;
  /** Bindings of the visual entities (attachments), with the owning entity's matrix identity check. */
  bindings: BindingRecord[];
  skeletons: SkeletonRecord[];
  /** Visual entities whose matrix is not identity (their parts are still drawn untransformed). */
  movedEntities: number;
  /** Default skin: skin record + its appearance materials. */
  skin?: { skin: bigint; materials: bigint[] };
  /** Role `weapon`: the weapon item and its model / sockets. */
  weaponItem?: bigint;
  weaponModel?: ModelParts;
  weaponSkeletons?: SkeletonRecord[];
  error?: string;
}

function refsOfKind(forge: Forge, payload: Uint8Array, kind: number, self?: bigint): bigint[] {
  return scanU64Refs(payload, (v) => forge.index.has(v) && kindOf(forge, v) === kind, self);
}

/** Display name + sight category of an item (name record → strings, category record → strings). */
export function attachmentName(forge: Forge, uid: bigint, payload: Uint8Array) {
  let name: string | undefined;
  let category: SightCategory | undefined;
  for (const kind of [AKIND.nameSight, AKIND.nameGeneric]) {
    for (const r of refsOfKind(forge, payload, kind, uid)) {
      const s = readSub(forge, r);
      if (!s) continue;
      name ??= recordStrings(s.payload)[0];
      for (const c of refsOfKind(forge, s.payload, AKIND.category, r)) {
        const cs = readSub(forge, c);
        category ??= cs ? sightCategory(recordStrings(cs.payload)[0]) : undefined;
      }
    }
  }
  return { name, category };
}

/** The item's default skin (direct `0D94BADC` refs; first one with the default flag and materials). */
export function attachmentDefaultSkin(forge: Forge, itemUid: bigint, payload: Uint8Array) {
  for (const sk of refsOfKind(forge, payload, KIND_SKIN, itemUid)) {
    const s = readSub(forge, sk);
    const rec = s && parseSkin(s.payload);
    if (!rec?.isDefault) continue;
    const app = readSub(forge, rec.appearance);
    if (!app || app.kind !== KIND.appearance) continue;
    const materials = refsOfKind(forge, app.payload, KIND_MATERIAL, rec.appearance);
    if (materials.length) return { skin: sk, materials };
  }
  return undefined;
}

function isIdentity(p: Uint8Array, at: number): boolean {
  if (p.length < at + 64) return true;
  const d = new DataView(p.buffer, p.byteOffset + at, 64);
  for (let i = 0; i < 16; i++) {
    const v = d.getFloat32(i * 4, true);
    const want = i % 5 === 0 ? 1 : 0;
    if (!Number.isFinite(v) || Math.abs(v - want) > 1e-4) return false;
  }
  return true;
}

/** Visual entities of an appearance: their bindings and skeletons. */
function entityParts(forge: Forge, appearance: bigint) {
  const app = readSub(forge, appearance);
  const bindings: BindingRecord[] = [];
  const skeletons: SkeletonRecord[] = [];
  let moved = 0;
  if (!app) return { bindings, skeletons, moved };
  for (const e of refsOfKind(forge, app.payload, AKIND.entity, appearance)) {
    const es = readSub(forge, e);
    if (!es) continue;
    if (!isIdentity(es.payload, 4)) moved++;
    for (const r of scanU64Refs(es.payload, (v) => forge.index.has(v), e)) {
      const k = kindOf(forge, r);
      if (k === KIND.binding) {
        const b = readSub(forge, r);
        const rec = b && parseBinding(b.payload);
        if (rec?.meshUid) bindings.push(rec);
      } else if (k === KIND.skeleton) {
        const s = readSub(forge, r);
        const rec = s && parseSkeleton(s.payload);
        if (rec?.nodes.length) skeletons.push(rec);
      }
    }
  }
  return { bindings, skeletons, moved };
}

/** Skeletons of a weapon's visual entities (appearance → `E261EA92` → entities): they hold the sockets. */
export function weaponSkeletons(forge: Forge, itemUid: bigint): SkeletonRecord[] {
  const it = resolveItem(forge, 0, itemUid);
  if (!it.appearanceUid) return [];
  const app = readSub(forge, it.appearanceUid);
  if (!app) return [];
  const seen = new Set<bigint>();
  const out: SkeletonRecord[] = [];
  for (const set of refsOfKind(forge, app.payload, AKIND.weaponVisualSet, it.appearanceUid)) {
    const ss = readSub(forge, set);
    if (!ss) continue;
    for (const e of refsOfKind(forge, ss.payload, AKIND.entity, set)) {
      const es = readSub(forge, e);
      if (!es) continue;
      for (const s of refsOfKind(forge, es.payload, KIND.skeleton, e)) {
        if (seen.has(s)) continue;
        seen.add(s);
        const rec = parseSkeleton(readSub(forge, s)?.payload ?? new Uint8Array());
        if (rec?.nodes.length) out.push(rec);
      }
    }
  }
  return out;
}

/**
 * Merge skeletons into one node table (hash → model transform). Skeletons that hold the weapon root are in
 * the weapon frame; others (sub-skeletons rooted at a socket, e.g. `7C0ED6ED@0`) are placed through the first
 * node they share with the table. Earlier skeletons (weapon-rooted, larger first) win for a shared hash.
 */
export function mergeSkeletons(skeletons: SkeletonRecord[]): Map<number, Xform> {
  const out = new Map<number, Xform>();
  const ordered = [...skeletons].sort((a, b) => {
    const ra = a.nodes.some((n) => n.hash === NODE.weaponRoot) ? 1 : 0;
    const rb = b.nodes.some((n) => n.hash === NODE.weaponRoot) ? 1 : 0;
    return rb - ra || b.nodes.length - a.nodes.length;
  });
  const pending = [...ordered];
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let i = 0; i < pending.length; i++) {
      const sk = pending[i];
      let place: Xform | undefined;
      if (!out.size) place = { p: [0, 0, 0], q: [0, 0, 0, 1] };
      else {
        const shared = sk.nodes.find((n) => out.has(n.hash));
        if (shared) place = xcompose(out.get(shared.hash) as Xform, xinverse(nodeOf(shared)));
      }
      if (!place) continue;
      for (const n of sk.nodes) if (!out.has(n.hash)) out.set(n.hash, xcompose(place, nodeOf(n)));
      pending.splice(i, 1);
      i--;
      progress = true;
    }
  }
  return out;
}

/** Node table of an attachment expressed in its mount frame (`inverse(S[mount]) × S[node]`). */
export function nodesInMount(skeletons: SkeletonRecord[], mount: number): Map<number, Xform> {
  const out = new Map<number, Xform>();
  for (const sk of skeletons) {
    const m = sk.nodes.find((n) => n.hash === mount);
    if (!m) continue;
    const inv = xinverse(nodeOf(m));
    for (const n of sk.nodes) if (!out.has(n.hash)) out.set(n.hash, xcompose(inv, nodeOf(n)));
  }
  return out;
}

/** Where an attachment's own skeleton puts its mount in the weapon frame (skeletons rooted at the weapon). */
export function mountInWeapon(skeletons: SkeletonRecord[], mount: number): AttachmentNode | undefined {
  for (const sk of skeletons) {
    if (!sk.nodes.some((n) => n.hash === NODE.weaponRoot)) continue;
    const m = sk.nodes.find((n) => n.hash === mount);
    if (m) return nodeOf(m);
  }
  return undefined;
}

/** Resolve a loadout attachment uid. Never throws for data problems (`error`). */
export function resolveAttachment(forge: Forge, uid: bigint): ResolvedAttachment {
  const out: ResolvedAttachment = {
    uid,
    role: 'unknown',
    none: false,
    bindings: [],
    skeletons: [],
    movedEntities: 0,
  };
  const it = readSub(forge, uid);
  if (!it) {
    // unit 129: an indexed record that can't be read (decompression, I/O) is not "not found"
    out.error = forge.index.has(uid) ? 'record could not be read' : 'record not found';
    return out;
  }
  out.kind = it.kind;
  out.role = ROLE_OF_KIND[it.kind >>> 0] ?? 'unknown';
  if (out.role === 'unknown') {
    // unit 129: reported, not an empty model (a game build whose class ids this app doesn't know yet)
    out.error = `record kind ${hex8(it.kind)} is not an attachment item`;
    return out;
  }
  if (out.role === 'weapon') {
    const item = refsOfKind(forge, it.payload, KIND.itemWeapon, uid)[0];
    if (item === undefined) {
      out.error = 'no weapon item';
      return out;
    }
    out.weaponItem = item;
    const ri = resolveItem(forge, 2, item);
    const g = ri.groups.findIndex((x) => x.length);
    if (g >= 0) out.weaponModel = collectModel(forge, ri.groups[g]);
    out.weaponSkeletons = weaponSkeletons(forge, item);
    if (!out.weaponModel?.bindings.some((b) => b.meshUid)) out.error = 'weapon has no model';
    return out;
  }
  if (out.role === 'skin') return out;
  const { name, category } = attachmentName(forge, uid, it.payload);
  out.name = name;
  out.category = category;
  out.none = isNoneName(name);
  out.skin = attachmentDefaultSkin(forge, uid, it.payload);
  for (const app of refsOfKind(forge, it.payload, KIND.appearance, uid)) {
    const parts = entityParts(forge, app);
    if (!parts.bindings.length && !parts.skeletons.length) continue; // empty appearance stub
    out.bindings.push(...parts.bindings);
    out.skeletons.push(...parts.skeletons);
    out.movedEntities += parts.moved;
    break;
  }
  return out;
}
