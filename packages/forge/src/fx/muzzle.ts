/**
 * Muzzle flashes per weapon and per barrel (unit 59, docs/research/fx.md § Muzzle flashes per weapon).
 *
 *   weapon item 1C5C0E2D → appearance 7FE5F877 → visual set E261EA92 → entity 3ADFCF6C
 *     → fire record 4FD6E6D3 (128 B; u64 @4: the muzzle table) → muzzle table A4E78159 (u32 class, 12 × u64)
 *
 * 1,989 of the install's 2,244 weapon items reach a fire record; the 101 fire records name 6 tables. A
 * table holds 12 effect sets. Slots 0–5 each carry the flash light (entity 141709032485) and a burst puff;
 * slots 6–11 repeat the flash meshes of slots 0, 2, 3, 4, 5 with rate-spawned puffs and no light curve
 * (not used). The barrel item's name picks the slot:
 *
 *   0 none (`REMOVE`) · 1 `Suppressor` (no flash mesh in any table) · 2 `Flash` (the smallest mesh and light,
 *   own parameter FE94F0A5) · 3 `Compensator` · 4 `Muzzle Brake` (3 and 4 share parameter 987DBEB1) ·
 *   5 `Heavy`
 *
 * Slots 1 and 2 follow from the data (mesh, light, parameters); 3 vs 4 and 5 follow the barrel items' uid
 * order (none, suppressor, flash, compensator, muzzle brake; heavy is newer), an inference.
 */
import {
  FX_MUZZLE_SLOTS,
  type FxMuzzleAnswer,
  type FxMuzzleRequest,
  type FxMuzzleSlot,
  type FxMuzzleTable,
} from '@r6/shared';
import { recordStrings } from '../attachment/records';
import type { FxRefSource } from './effect';
import { effectSetLight, KIND_EFFECT_SET, KIND_ENTITY, KIND_MESH_BINDING, refsOfKind } from './effectSet';

export const KIND_WEAPON_ITEM = 0x1c5c0e2d;
export const KIND_WEAPON_PART = 0x7ff0e4df;
export const KIND_APPEARANCE = 0x7fe5f877;
export const KIND_VISUAL_SET = 0xe261ea92;
export const KIND_FIRE_RECORD = 0x4fd6e6d3;
export const KIND_MUZZLE_TABLE = 0xa4e78159;
export const KIND_BARREL = 0x8aa20bd3;
export const KIND_NAME = 0x5d2f43cc;
export const KIND_MESH = 0xabeb2dfb;

/** Barrel item name (lower case) → slot of the muzzle table. */
export const BARREL_SLOT: Readonly<Record<string, number>> = {
  remove: 0,
  suppressor: 1,
  flash: 2,
  compensator: 3,
  'muzzle brake': 4,
  heavy: 5,
};

/** Source with the meshes' bounding boxes (forge mesh decoder). */
export interface FxMuzzleSource extends FxRefSource {
  meshExtent?(uid: bigint): [number, number, number] | undefined;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** The weapon item of a loadout weapon part (7FF0E4DF), or the uid itself when it is an item. */
export function weaponItemOf(src: FxRefSource, uid: bigint): bigint | undefined {
  const r = src.read(uid);
  if (!r) return undefined;
  if (r.kind === KIND_WEAPON_ITEM) return uid;
  if (r.kind === KIND_WEAPON_PART) return refsOfKind(src, r.payload, KIND_WEAPON_ITEM, uid, 1)[0];
  return undefined;
}

/** The fire record of a weapon item (first one along appearance → visual set → entity). */
export function weaponFireRecord(src: FxRefSource, item: bigint): bigint | undefined {
  const it = src.read(item, KIND_WEAPON_ITEM);
  if (!it || it.kind !== KIND_WEAPON_ITEM) return undefined;
  for (const app of refsOfKind(src, it.payload, KIND_APPEARANCE, item)) {
    const a = src.read(app, KIND_APPEARANCE);
    if (!a) continue;
    for (const vs of refsOfKind(src, a.payload, KIND_VISUAL_SET, app)) {
      const v = src.read(vs, KIND_VISUAL_SET);
      if (!v) continue;
      for (const ent of refsOfKind(src, v.payload, KIND_ENTITY, vs)) {
        const e = src.read(ent, KIND_ENTITY);
        const fire = e ? refsOfKind(src, e.payload, KIND_FIRE_RECORD, ent, 1)[0] : undefined;
        if (fire !== undefined) return fire;
      }
    }
  }
  return undefined;
}

/** Effect sets of a muzzle table, all 12 slots (0n where empty). */
export function muzzleTableSets(payload: Uint8Array): bigint[] {
  const dv = view(payload);
  const out: bigint[] = [];
  for (let o = 4; o + 8 <= payload.length; o += 8) out.push(dv.getBigUint64(o, true));
  return out;
}

/** The flash mesh of a muzzle set (first binding → first mesh) with its bounding-box size. */
function setMesh(src: FxMuzzleSource, set: bigint): FxMuzzleSlot['mesh'] | undefined {
  const r = src.read(set, KIND_EFFECT_SET);
  if (!r) return undefined;
  for (const b of refsOfKind(src, r.payload, KIND_MESH_BINDING, set)) {
    const binding = src.read(b, KIND_MESH_BINDING);
    const mesh = binding ? refsOfKind(src, binding.payload, KIND_MESH, b, 1)[0] : undefined;
    if (mesh === undefined) continue;
    const ext = src.meshExtent?.(mesh);
    return { uid: mesh.toString(), extent: ext ? [r4(ext[0]), r4(ext[1]), r4(ext[2])] : [0, 0, 0] };
  }
  return undefined;
}

/** A muzzle table: slots 0–5 with their set's light and flash mesh. */
export function readMuzzleTable(src: FxMuzzleSource, table: bigint, fire: bigint): FxMuzzleTable | undefined {
  const t = src.read(table, KIND_MUZZLE_TABLE);
  if (!t || t.kind !== KIND_MUZZLE_TABLE) return undefined;
  const sets = muzzleTableSets(t.payload);
  const slots: (FxMuzzleSlot | null)[] = [];
  for (let i = 0; i < FX_MUZZLE_SLOTS.length; i++) {
    const set = sets[i] ?? 0n;
    if (!set || !src.has(set)) {
      slots.push(null);
      continue;
    }
    const slot: FxMuzzleSlot = { slot: i, set: set.toString() };
    const light = effectSetLight(src, set, 'muzzle');
    if (light) slot.light = light;
    const mesh = setMesh(src, set);
    if (mesh) slot.mesh = mesh;
    slots.push(slot);
  }
  return { uid: table.toString(), fire: fire.toString(), slots };
}

/** The muzzle table of a weapon item or loadout weapon part; undefined when a link is missing. */
export function weaponMuzzleTable(
  src: FxMuzzleSource,
  uid: bigint,
  memo: Map<bigint, FxMuzzleTable | undefined> = new Map(),
): FxMuzzleTable | undefined {
  const item = weaponItemOf(src, uid);
  const fire = item !== undefined ? weaponFireRecord(src, item) : undefined;
  const f = fire !== undefined ? src.read(fire, KIND_FIRE_RECORD) : undefined;
  if (fire === undefined || !f || f.payload.length < 12) return undefined;
  const table = view(f.payload).getBigUint64(4, true);
  if (memo.has(table)) return memo.get(table);
  const out = src.has(table) ? readMuzzleTable(src, table, fire) : undefined;
  memo.set(table, out);
  return out;
}

/** A barrel item's name (its name record's first string) and muzzle slot; undefined when unnamed. */
export function barrelSlot(src: FxRefSource, uid: bigint): { name?: string; slot: number } | undefined {
  const r = src.read(uid, KIND_BARREL);
  if (!r || r.kind !== KIND_BARREL) return undefined;
  for (const n of refsOfKind(src, r.payload, KIND_NAME, uid)) {
    const s = src.read(n, KIND_NAME);
    const name = s ? recordStrings(s.payload)[0] : undefined;
    if (!name) continue;
    const slot = BARREL_SLOT[name.trim().toLowerCase()];
    return slot !== undefined ? { name, slot } : { name, slot: 0 };
  }
  return undefined;
}

/** Answer an `assets:fxMuzzles` request. */
export function resolveMuzzles(src: FxMuzzleSource, req: FxMuzzleRequest): FxMuzzleAnswer {
  const memo = new Map<bigint, FxMuzzleTable | undefined>();
  const out: FxMuzzleAnswer = { weapons: {}, barrels: {} };
  for (const w of req.weapons ?? []) {
    if (!/^\d+$/.test(w) || w in out.weapons) continue;
    out.weapons[w] = weaponMuzzleTable(src, BigInt(w), memo) ?? null;
  }
  for (const b of req.barrels ?? []) {
    if (!/^\d+$/.test(b) || b in out.barrels) continue;
    out.barrels[b] = barrelSlot(src, BigInt(b)) ?? null;
  }
  return out;
}
