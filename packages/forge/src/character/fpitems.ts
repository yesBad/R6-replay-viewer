/**
 * Unit 58: the items a character holds in first person besides its weapons (the `items` section of
 * fpanim.json): its gadgets, its drone and the drone phone.
 *
 *  - Items: the operator's gadget slots (5, 6), drone (8), drone phone (16, else the pawn's phone) and
 *    melee knife (12) over every record of the operator (variants and events add items with the same
 *    loadout ids).
 *  - Loadout ids: the replay loadout names an item by its UI records (kind 0x87CE3D94), which the item
 *    references directly, through its base item or through its descriptor (kind 0x39FA6E4A).
 *  - Clips: a gadget's animation set substitutes its own clips for the FP gadget machine's placeholders
 *    (`FP_ITEM_ROLES`); the drone and the phone play the machine's own clips (`FP_DRONE_CLIPS`,
 *    `FP_PHONE_CLIPS`).
 *  - Model: the gadget world model of the item (`assets:ensureGadgets`).
 *  - Unit 71, the drone phone: an object item (kind 0x39FF90CE), the operator record's slot 16 (defenders)
 *    or the pawn's own phone `PAWN_PHONE` (the pawn config 664322146, kind 0x85B0AF13, @3991; every
 *    slot-16 phone references it @115 and shares its appearance 84704896344 → prefab 84704943305 →
 *    entity 91863584200, the entity of the "Dokkaebi_LogicBomb_HackedPhone_FPTP_SM" state machine). Its
 *    model is a smartphone: 8 × 14 × 2 cm, screen normal along model z, long axis along model y. Unit 58
 *    took slot 10 for the phone: slot 10 is the rappel (descriptor 423856378 "RAPPEL"; its entity
 *    454558691 holds the grappling hook 387135447037, an empty object and the carabiner 405370985221 that
 *    unit 58 drew as the phone). The phone plays the machine's DroneTablet clips (`FP_PHONE_CLIPS`).
 *  - Unit 71, the melee knife (slot 12, a weapon item, kind 0x1C5C0E2D): its model only (Thermite's
 *    243887658309: one rigid mesh bound to Root, identity inverse bind, 24 × 4 × 2 cm along x). The melee
 *    clips key the left hand's attach bone b_D5ADDA99 = crc32("SOCKET_ATT_LHand") to the knife grip (the
 *    renderer's heldModels.ts).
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
import { forgeClipBones, SHIELD_SLOTS, type ShieldSource, shieldHoldOf, shieldOf } from './shields';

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

/** Operator record slots of the held items (slot 10 is the rappel, not the phone). */
export const FP_ITEM_SLOTS = { gadgets: [5, 6], drone: 8, phone: 16, knife: 12 } as const;

/**
 * The pawn's drone phone (object item 292559241702): the pawn config 664322146 (kind 0x85B0AF13)
 * references it @3991, and every operator's slot-16 phone derives from it. Held by operators whose
 * records have no slot 16 (the attackers).
 */
export const PAWN_PHONE = 292559241702n;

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
  /** Unit 83: kind 'shield', the held model and fold clips (character/shields.ts). */
  shield?: ShieldSource;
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

/** The held items of an operator (hero name uid), every record of the operator; never throws. */
export function fpItemSources(forge: Forge, heroUid: bigint, log?: (m: string) => void): FpItemSource[] {
  const src = sourceOf(forge);
  const bySlot = new Map<bigint, number>();
  try {
    for (const op of findOperatorRecords(forge, heroUid)) {
      const r = src.read(op);
      const rec = r ? parseOperator(r.payload) : undefined;
      for (const s of rec?.slots ?? []) {
        // one phone: the first slot-16 object of the operator's records
        const phone =
          s.slot === FP_ITEM_SLOTS.phone &&
          src.kindOf(s.itemUid) === KIND.itemObject &&
          ![...bySlot.values()].includes(FP_ITEM_SLOTS.phone);
        const wanted =
          (FP_ITEM_SLOTS.gadgets as readonly number[]).includes(s.slot) ||
          s.slot === FP_ITEM_SLOTS.drone ||
          s.slot === FP_ITEM_SLOTS.knife ||
          SHIELD_SLOTS.includes(s.slot) ||
          phone;
        if (wanted && !bySlot.has(s.itemUid)) bySlot.set(s.itemUid, s.slot);
      }
    }
  } catch (e) {
    log?.(`fp items: ${(e as Error).message}`);
    return [];
  }
  if (![...bySlot.values()].includes(FP_ITEM_SLOTS.phone)) bySlot.set(PAWN_PHONE, FP_ITEM_SLOTS.phone);
  const out: FpItemSource[] = [];
  for (const [itemUid, slot] of bySlot) {
    try {
      if (slot === FP_ITEM_SLOTS.phone) {
        // an object item: no animation set, the machine's DroneTablet clips
        const g = resolveGadget(src, itemUid);
        if (g.prefabs.some((p) => p.parts.length))
          out.push({
            itemUid,
            slot,
            kind: 'phone',
            ui: [],
            model: itemUid,
            roles: { ...FP_PHONE_CLIPS },
            roles3p: { ...TP_PHONE_CLIPS },
          });
        continue;
      }
      if (slot === FP_ITEM_SLOTS.knife) {
        // a weapon item: no animation set of its own, only the model
        const g = resolveGadget(src, itemUid);
        if (g.prefabs.some((p) => p.parts.length))
          out.push({ itemUid, slot, kind: 'knife', ui: itemUiIds(src, itemUid), model: itemUid, roles: {} });
        continue;
      }
      if (src.kindOf(itemUid) !== KIND.itemGadget) continue;
      const g = resolveGadget(src, itemUid);
      // unit 83: a carried shield (slot 5 or 7, the shield's handle bones in its skeletons)
      const shield = SHIELD_SLOTS.includes(slot) ? shieldOf(src, g, forgeClipBones(forge)) : undefined;
      if (
        !shield &&
        !(FP_ITEM_SLOTS.gadgets as readonly number[]).includes(slot) &&
        slot !== FP_ITEM_SLOTS.drone
      )
        continue;
      const ui = itemUiIds(src, itemUid);
      const model = g.prefabs.some((p) => p.parts.length) ? itemUid : undefined;
      if (slot === FP_ITEM_SLOTS.drone) {
        out.push({ itemUid, slot, kind: 'drone', ui, model, roles: { ...FP_DRONE_CLIPS } });
        continue;
      }
      const set = itemAnimSet(forge, itemUid);
      // unit 83b: a pawn-rooted shield's FP hold (its set's substitute; Clash's CCE)
      if (shield?.carry !== undefined) {
        const hold = shieldHoldOf(set?.pairs);
        if (hold !== undefined) shield.hold = hold;
      }
      const roles = set ? itemRoles(set.pairs) : {};
      const kind: FpItemKind = shield
        ? 'shield'
        : roles.deploy
          ? 'deployable'
          : roles.throw
            ? 'throwable'
            : 'gadget';
      const roles3p = set ? tpItemRoles(set.pairs, kind === 'throwable') : {};
      out.push({
        itemUid,
        slot,
        kind,
        ui,
        model,
        set: set?.set,
        roles,
        roles3p,
        ...(shield ? { shield } : {}),
      });
    } catch (e) {
      log?.(`fp item ${itemUid}: ${(e as Error).message}`);
    }
  }
  return out;
}
