/**
 * Equipped weapon skins (unit 85). See docs/research/attachments.md §5.
 *
 * The replay loadout names the player's skin per weapon (part `33E7DDEF`, a `00FF18A8` record) and the weapon
 * part (`02302D3D`, a `7FF0E4DF` record). The chain:
 *
 *   equipped skin 00FF18A8  {…, 5 × u64 weapon skin @113}: one weapon skin (0D94BADC version 0) per
 *                           attachment role, in the order barrel, grip, sight, under-barrel, magazine
 *                           (measured on the 121 install records whose slots differ). Most skins repeat one
 *                           weapon skin five times.
 *   weapon skin 0D94BADC v0 abstract: its appearance (@8) is not in the install.
 *   attachment item         lists one child skin (0D94BADC version 1) per weapon skin: parent weapon skin u64 @41,
 *                           appearance @8 → the item's own skin material (textures in the item's UV layout).
 *   weapon part 7FF0E4DF    version 1: appearance @8 → the weapon body's skin material(s) (directly, or through
 *                           model containers that may add extra skin meshes, "dressing", with their own ID
 *                           material); version 0: no appearance in the install (the body keeps its default).
 *
 * Pure parsers + forge lookups (no texture decoding).
 */
import type { AttachmentRole } from '@r6/shared';
import { kindOf, readSub } from '../character/forgeRead';
import { KIND_MATERIAL, KIND_SKIN } from '../character/layers';
import { KIND, parseAppearance, scanU64Refs } from '../character/records';
import { collectModel, type ModelParts } from '../character/resolve';
import type { Forge } from '../core/forge';
import { AKIND } from './records';

/** Weapon skin slots of an equipped-skin record, in record order. */
export const EQUIPPED_SKIN_ROLES: readonly AttachmentRole[] = [
  'barrel',
  'grip',
  'sight',
  'underBarrel',
  'magazine',
];
/** Payload offset of the five weapon-skin slots of an equipped-skin record. */
export const EQUIPPED_SKIN_SLOTS_AT = 113;
/** Payload offset of a child skin's parent weapon skin (skin records of version 1). */
export const CHILD_SKIN_PARENT_AT = 41;
const CHILD_SKIN_MIN_LEN = 49;

const dv = (p: Uint8Array) => new DataView(p.buffer, p.byteOffset, p.byteLength);

/** Weapon skin per role of an equipped-skin record (`00FF18A8`), or undefined when the layout does not fit. */
export function parseEquippedSkin(p: Uint8Array): Partial<Record<AttachmentRole, bigint>> | undefined {
  if (p.length < EQUIPPED_SKIN_SLOTS_AT + EQUIPPED_SKIN_ROLES.length * 8) return undefined;
  const d = dv(p);
  if (d.getUint32(0, true) >>> 0 !== AKIND.weaponSkin) return undefined;
  const out: Partial<Record<AttachmentRole, bigint>> = {};
  EQUIPPED_SKIN_ROLES.forEach((role, i) => {
    const v = d.getBigUint64(EQUIPPED_SKIN_SLOTS_AT + i * 8, true);
    if (v) out[role] = v;
  });
  return out;
}

/** Child skin record (version 1): its appearance and parent weapon skin. */
export function parseChildSkin(p: Uint8Array): { appearance: bigint; parent: bigint } | undefined {
  if (p.length < CHILD_SKIN_MIN_LEN) return undefined;
  const d = dv(p);
  if (d.getUint32(0, true) !== KIND_SKIN || d.getUint32(4, true) !== 1) return undefined;
  return { appearance: d.getBigUint64(8, true), parent: d.getBigUint64(CHILD_SKIN_PARENT_AT, true) };
}

function refsOfKind(forge: Forge, payload: Uint8Array, kind: number, self?: bigint): bigint[] {
  return scanU64Refs(payload, (v) => forge.index.has(v) && kindOf(forge, v) === kind, self);
}

export interface EquippedSkin {
  /** The loadout's equipped-skin record. */
  record: bigint;
  /** Weapon skin per attachment role. */
  slots: Partial<Record<AttachmentRole, bigint>>;
}

/** Read an equipped-skin record (`33E7DDEF` loadout part). */
export function readEquippedSkin(forge: Forge, uid: bigint): EquippedSkin | undefined {
  const s = readSub(forge, uid);
  if (!s || s.kind >>> 0 !== AKIND.weaponSkin) return undefined;
  const slots = parseEquippedSkin(s.payload);
  return slots ? { record: uid, slots } : undefined;
}

/** Weapon skin that applies to an attachment role (the role's slot; the weapon body has none). */
export function weaponSkinOf(eq: EquippedSkin, role: AttachmentRole): bigint | undefined {
  return eq.slots[role];
}

export interface ItemSkin {
  /** Child skin record. */
  skin: bigint;
  /** Materials of its appearance, in record order. */
  materials: bigint[];
}

/**
 * An attachment item's skin for a weapon skin: its direct child skin (version 1) whose parent is `weaponSkin`
 * and whose appearance has materials. Undefined when the install has none (the item keeps its default).
 */
export function itemSkinFor(
  forge: Forge,
  itemUid: bigint,
  itemPayload: Uint8Array,
  weaponSkin: bigint,
): ItemSkin | undefined {
  for (const sk of refsOfKind(forge, itemPayload, KIND_SKIN, itemUid)) {
    const s = readSub(forge, sk);
    const rec = s && parseChildSkin(s.payload);
    if (!rec || rec.parent !== weaponSkin) continue;
    const app = readSub(forge, rec.appearance);
    if (!app || app.kind !== KIND.appearance) continue;
    const materials = refsOfKind(forge, app.payload, KIND_MATERIAL, rec.appearance);
    if (materials.length) return { skin: sk, materials };
  }
  return undefined;
}

export interface WeaponPartSkin {
  part: bigint;
  appearance: bigint;
  /** Skin materials of the part's appearance (direct refs or its model containers), in record order. */
  materials: bigint[];
  /** Extra skin meshes of the part (bindings with their own ID material), when its containers have any. */
  dressing?: ModelParts;
}

/** Version of a weapon part record (`7FF0E4DF`): 1 = carries its own appearance. */
export function weaponPartVersion(p: Uint8Array): number | undefined {
  if (p.length < 16) return undefined;
  const d = dv(p);
  return d.getUint32(0, true) >>> 0 === AKIND.weaponRef ? d.getUint32(4, true) : undefined;
}

/** The weapon body's skin from the replay's weapon part (version 1 only; version 0 has none installed). */
export function weaponPartSkin(forge: Forge, partUid: bigint): WeaponPartSkin | undefined {
  const s = readSub(forge, partUid);
  if (!s || weaponPartVersion(s.payload) !== 1) return undefined;
  const appearance = dv(s.payload).getBigUint64(8, true);
  const app = readSub(forge, appearance);
  if (!app || app.kind !== KIND.appearance) return undefined;
  const groups = parseAppearance(app.payload)?.map((g) => g.filter((u) => kindOf(forge, u) === KIND.model));
  const group = groups?.find((g) => g.length);
  if (group) {
    const model = collectModel(forge, group);
    const materials: bigint[] = [];
    for (const c of model.containers) {
      const cs = readSub(forge, c);
      if (!cs) continue;
      for (const m of refsOfKind(forge, cs.payload, KIND_MATERIAL, c))
        if (!materials.includes(m)) materials.push(m);
    }
    if (!materials.length) return undefined;
    const dressing = model.bindings.some((b) => b.meshUid) ? model : undefined;
    return { part: partUid, appearance, materials, ...(dressing ? { dressing } : {}) };
  }
  const materials = refsOfKind(forge, app.payload, KIND_MATERIAL, appearance);
  return materials.length ? { part: partUid, appearance, materials } : undefined;
}

export interface SlotMaterial {
  uid: bigint;
  /** Shader (ShaderDefines uid) of the material, when known. */
  shader?: string;
}

/**
 * Assign a weapon part's skin materials to the model's ID materials. A dressing mesh's ID material takes the
 * skin material with the same shader; the body's ID materials take a same-shader material when one is left,
 * else the first one left (the part's body material). Returns ID material → skin material.
 */
export function assignPartMaterials(
  body: readonly SlotMaterial[],
  dressing: readonly SlotMaterial[],
  skin: readonly SlotMaterial[],
): Map<bigint, bigint> {
  const out = new Map<bigint, bigint>();
  const used = new Set<bigint>();
  const take = (id: SlotMaterial, sameShaderOnly: boolean) => {
    const same = id.shader ? skin.find((m) => !used.has(m.uid) && m.shader === id.shader) : undefined;
    const pick = same ?? (sameShaderOnly ? undefined : skin.find((m) => !used.has(m.uid)));
    if (pick) out.set(id.uid, pick.uid);
    return pick;
  };
  for (const id of dressing) {
    if (out.has(id.uid)) continue;
    const p = take(id, true);
    if (p) used.add(p.uid);
  }
  let bodyPick: bigint | undefined;
  for (const id of body) {
    if (out.has(id.uid)) continue;
    const p = take(id, false);
    if (p) bodyPick ??= p.uid;
  }
  if (bodyPick !== undefined) used.add(bodyPick);
  // a dressing ID without a same-shader material takes what the body left
  for (const id of dressing) if (!out.has(id.uid)) take(id, false);
  return out;
}

/** Cache key of an attachment build: `<uid>` (default skin) or `<uid>-<equipped skin record>`. */
export function parseAttachmentKey(key: string): { uid: string; skin?: string } | undefined {
  const m = /^(\d{1,20})(?:-(\d{1,20}))?$/.exec(key);
  if (!m) return undefined;
  return m[2] ? { uid: m[1], skin: m[2] } : { uid: m[1] };
}
