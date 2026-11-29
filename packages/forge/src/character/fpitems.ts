/**
 * Unit 58: the items a character holds in first person besides its weapons (the `items` section of
 * fpanim.json): its gadgets, its drone and the drone phone.
 *
 *  - Items: the operator's gadget slots (5, 6), drone (8) and drone phone (10) over every record of the
 *    operator (variants and events add items with the same loadout ids).
 *  - Loadout ids: the replay loadout names an item by its UI records (kind 0x87CE3D94), which the item
 *    references directly, through its base item or through its descriptor (kind 0x39FA6E4A).
 *  - Clips: a gadget's animation set substitutes its own clips for the FP gadget machine's placeholders
 *    (`FP_ITEM_ROLES`); the drone and the phone play the machine's own clips (`FP_DRONE_CLIPS`,
 *    `FP_PHONE_CLIPS`).
 *  - Model: the gadget world model of the item (`assets:ensureGadgets`). The drone phone is not the slot-10
 *    item's own appearance: its prefab entity lists object items, and the phone is the skinned one
 *    (405370985221: 7 × 12 × 1.6 cm, skinned to its own Root → b_22E53C03, not to the FP weapon socket;
 *    the renderer does not draw it, see the renderer's fpItems.ts).
 */
import type { FpItemKind, FpItemRole, TpItemRole } from '@r6/shared';
import {
  FP_DRONE_CLIPS,
  FP_PHONE_CLIPS,
  itemAnimSet,
  itemRoles,
  TP_PHONE_CLIPS,
  tpItemRoles,
} from '../animation/fp';
import type { Forge } from '../core/forge';
import { resolveGadget } from '../gadget/resolve';
import { scanUids } from '../world/scan';
import { forgeWorldSource, type WorldSource } from '../world/source';
import { parseOperator } from './records';
import { findOperatorRecords } from './resolve';

const KIND = {
  ui: 0x87ce3d94,
  itemGadget: 0x963a496d,
  itemObject: 0x39ff90ce,
  itemWeapon: 0x1c5c0e2d,
  descriptor: 0x39fa6e4a,
  appearance: 0x7fe5f877,
  prefabRef: 0xe261ea92,
  entity: 0x3adfcf6c,
} as const;

/** Operator record slots of the held items. */
export const FP_ITEM_SLOTS = { gadgets: [5, 6], drone: 8, phone: 10 } as const;

export interface FpItemSource {
  itemUid: bigint;
  slot: number;
  kind: FpItemKind;
  ui: bigint[];
  model?: bigint;
  set?: bigint;
  roles: Partial<Record<FpItemRole, bigint>>;
  /** Unit 61: third-person clips (the set's 3P substitutes; the phone: the 3P drone-use clips). */
  roles3p?: Partial<Record<TpItemRole, bigint>>;
}

const sources = new WeakMap<Forge, WorldSource>();
function sourceOf(forge: Forge): WorldSource {
  let s = sources.get(forge);
  if (!s) {
    s = forgeWorldSource(forge);
    sources.set(forge, s);
  }
  return s;
}

function refsOf(src: WorldSource, uid: bigint): { uid: bigint; kind: number | undefined }[] {
  const r = src.read(uid);
  if (!r) return [];
  return scanUids(src, r.payload, { from: 4, exclude: uid }).map((x) => ({
    uid: x.uid,
    kind: src.kindOf(x.uid),
  }));
}

/** Loadout (UI record) ids of an item: direct, through its base item or its descriptor (3 levels). */
export function itemUiIds(src: WorldSource, itemUid: bigint): bigint[] {
  const out = new Set<bigint>();
  const seen = new Set<bigint>();
  const walk = (u: bigint, depth: number) => {
    if (seen.has(u) || depth > 3) return;
    seen.add(u);
    for (const x of refsOf(src, u)) {
      if (x.kind === KIND.ui) out.add(x.uid);
      else if (
        x.kind === KIND.itemGadget ||
        x.kind === KIND.itemObject ||
        x.kind === KIND.itemWeapon ||
        x.kind === KIND.descriptor
      )
        walk(x.uid, depth + 1);
    }
  };
  walk(itemUid, 0);
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The drone phone of a slot-10 item: its appearances' prefab entities list object items; the phone is
 * the first whose gadget model has a skinned part.
 */
export function phoneModel(src: WorldSource, itemUid: bigint): bigint | undefined {
  for (const app of refsOf(src, itemUid).filter((x) => x.kind === KIND.appearance))
    for (const pre of refsOf(src, app.uid).filter((x) => x.kind === KIND.prefabRef))
      for (const ent of refsOf(src, pre.uid).filter((x) => x.kind === KIND.entity))
        for (const obj of refsOf(src, ent.uid).filter((x) => x.kind === KIND.itemObject)) {
          try {
            const g = resolveGadget(src, obj.uid);
            if (g.prefabs.some((p) => p.parts.some((q) => q.bones.length > 0))) return obj.uid;
          } catch {
            // unresolvable object: next one
          }
        }
  return undefined;
}

/** The held items of an operator (hero name uid), every record of the operator; never throws. */
export function fpItemSources(forge: Forge, heroUid: bigint, log?: (m: string) => void): FpItemSource[] {
  const src = sourceOf(forge);
  const bySlot = new Map<bigint, number>();
  try {
    for (const op of findOperatorRecords(forge, heroUid)) {
      const r = src.read(op);
      const rec = r ? parseOperator(r.payload) : undefined;
      for (const s of rec?.slots ?? []) {
        const wanted =
          (FP_ITEM_SLOTS.gadgets as readonly number[]).includes(s.slot) ||
          s.slot === FP_ITEM_SLOTS.drone ||
          s.slot === FP_ITEM_SLOTS.phone;
        if (wanted && !bySlot.has(s.itemUid)) bySlot.set(s.itemUid, s.slot);
      }
    }
  } catch (e) {
    log?.(`fp items: ${(e as Error).message}`);
    return [];
  }
  const out: FpItemSource[] = [];
  for (const [itemUid, slot] of bySlot) {
    try {
      if (slot === FP_ITEM_SLOTS.phone) {
        const model = phoneModel(src, itemUid);
        if (model !== undefined)
          out.push({
            itemUid,
            slot,
            kind: 'phone',
            ui: [],
            model,
            roles: { ...FP_PHONE_CLIPS },
            roles3p: { ...TP_PHONE_CLIPS },
          });
        continue;
      }
      if (src.kindOf(itemUid) !== KIND.itemGadget) continue;
      const ui = itemUiIds(src, itemUid);
      const g = resolveGadget(src, itemUid);
      const model = g.prefabs.some((p) => p.parts.length) ? itemUid : undefined;
      if (slot === FP_ITEM_SLOTS.drone) {
        out.push({ itemUid, slot, kind: 'drone', ui, model, roles: { ...FP_DRONE_CLIPS } });
        continue;
      }
      const set = itemAnimSet(forge, itemUid);
      const roles = set ? itemRoles(set.pairs) : {};
      const kind: FpItemKind = roles.deploy ? 'deployable' : roles.throw ? 'throwable' : 'gadget';
      const roles3p = set ? tpItemRoles(set.pairs, kind === 'throwable') : {};
      out.push({ itemUid, slot, kind, ui, model, set: set?.set, roles, roles3p });
    } catch (e) {
      log?.(`fp item ${itemUid}: ${(e as Error).message}`);
    }
  }
  return out;
}
