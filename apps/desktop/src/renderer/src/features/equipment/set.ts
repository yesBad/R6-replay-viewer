/**
 * Unit 93: a round's equipment, derived from the round data alone (pure). The loading screen prefetches all
 * of it before the reveal (characters/equipment.ts), so no device shows a proxy shape and no held item,
 * weapon attachment or gadget builds its programs in play.
 *
 *  - Devices: every `DeviceTrack`'s spawn resource (`assetUid`, the devices decoder's runtime field), and
 *    the barricades of `misc` that are drawn (oriented, not parked below the map): characters/devices.ts.
 *  - Weapons: the loadout attachments of each player's primary and secondary (unit 55), with the equipped
 *    skin (unit 85), and the weapon / barrel uids of the muzzle lookup (unit 59, fx/index.ts).
 *  - Held items (from the hero's fpanim.json once it is loaded, `heldItemUids`): the gadget slots' items
 *    (slots 4 / 5 by their loadout ids), the drone and the drone phone (a drone in slot 1), the knife (a
 *    player with melee events) and a carried shield (units 58, 61, 71, 83).
 */
import type { DeviceTrack, FpItemAnims, FpItemKind, RoundData, U64 } from '@r6/shared';
import { loadoutUids, roundWeaponLoadouts } from '../optics/loadout';

export interface PlayerEquipment {
  player: number;
  hero?: string;
  /** Loadout ids of the gadget slots (4, 5): an fpanim item whose `ui` lists one of them is that gadget. */
  gadgetIds: string[];
  /** A drone in the loadout (slot 1): the drone throw and the drone phone are held. */
  drone: boolean;
  /** The player swings the knife (melee events): its model is drawn. */
  melee: boolean;
}

export interface RoundEquipment {
  /** Spawn resource uids of the round's devices (placed, thrown, drones, cameras with a model). */
  devices: U64[];
  /** Spawn resource uids of the barricades that are drawn (oriented, in the map). */
  barricades: U64[];
  /** Every gadget model uid of the round (devices ∪ barricades), sorted. */
  gadgets: U64[];
  /** Weapon part build keys (`<uid>` or `<uid>-<skin>`, optics/loadout.ts `partKey`), sorted. */
  attachments: string[];
  /** Weapon and barrel uids of the muzzle lookup (`assets:fxMuzzles`), sorted. */
  muzzles: { weapons: U64[]; barrels: U64[] };
  /** Per player, what their held items depend on. */
  players: PlayerEquipment[];
  /** Distinct heroes of the round (their fpanim.json lists the held items). */
  heroes: string[];
}

/** Replay slots: 1 drone, 4 / 5 gadgets (characters/fpItems.ts). */
const DRONE_SLOT = 1;
const GADGET_SLOTS: ReadonlySet<number> = new Set([4, 5]);

/** A spawn resource uid (data/gadgets.ts `isUid`): decimal, not zero. */
export const isModelUid = (u: unknown): u is string =>
  typeof u === 'string' && /^\d{1,20}$/.test(u) && /[1-9]/.test(u);

function num(v: number | string | undefined): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

const sorted = (s: Iterable<string>): string[] => [...new Set(s)].sort();

/** The equipment of a round (`skins`: the equipped weapon skins, unit 85's default). */
export function roundEquipment(round: RoundData | null | undefined, skins = true): RoundEquipment {
  const devices = new Set<string>();
  const barricades = new Set<string>();
  for (const d of round?.devices ?? []) {
    const uid = (d as DeviceTrack & { assetUid?: U64 }).assetUid;
    if (isModelUid(uid)) devices.add(uid);
  }
  // characters/devices.ts `roundBarricades`: parked copies far below the map and unoriented ones are not drawn
  for (const m of round?.misc ?? []) {
    if (m.kind !== 'barricade' || !m.pos || !m.entityId || m.pos[2] < -50) continue;
    const d = m.data ?? {};
    const oriented = [d.qx, d.qy, d.qz, d.qw].every((v) => num(v) !== undefined);
    if (oriented && isModelUid(m.assetUid)) barricades.add(m.assetUid);
  }
  const loadouts = roundWeaponLoadouts(round);
  const parts = [...loadouts.values()].map((w) => w.parts);
  const players: PlayerEquipment[] = (round?.players ?? []).map((p) => ({
    player: p.index,
    hero: p.operator?.heroName || undefined,
    gadgetIds: [],
    drone: false,
    melee: false,
  }));
  const byIndex = new Map(players.map((p) => [p.player, p]));
  for (const l of round?.loadouts ?? []) {
    const p = l.playerIndex !== undefined ? byIndex.get(l.playerIndex) : undefined;
    if (!p) continue;
    for (const it of l.items) {
      if (it.slot === undefined) continue;
      const ids = [it.itemUid, it.weaponHash].filter((x): x is string => !!x && x !== '0');
      if (!ids.length) continue;
      if (it.slot === DRONE_SLOT) p.drone = true;
      else if (GADGET_SLOTS.has(it.slot))
        for (const id of ids) if (!p.gadgetIds.includes(id)) p.gadgetIds.push(id);
    }
  }
  for (const e of round?.events ?? []) {
    if (e.kind !== 'melee') continue;
    const p = byIndex.get((e as { player?: number }).player ?? -1);
    if (p) p.melee = true;
  }
  return {
    devices: sorted(devices),
    barricades: sorted(barricades),
    gadgets: sorted([...devices, ...barricades]),
    attachments: loadoutUids(loadouts.values(), skins),
    muzzles: {
      weapons: sorted(parts.map((w) => w.weapon).filter((u): u is string => !!u)),
      barrels: sorted(parts.map((w) => w.barrel).filter((u): u is string => !!u)),
    },
    players,
    heroes: sorted(players.map((p) => p.hero).filter((h): h is string => !!h)),
  };
}

/** Item kinds drawn on the weapon socket (characters/fpItems.ts `SOCKET_MODELS`). */
const SOCKET_KINDS: ReadonlySet<FpItemKind> = new Set<FpItemKind>([
  'throwable',
  'deployable',
  'gadget',
  'drone',
  'phone',
]);

/** One held model of a hero: its gadget uid and how it is drawn. */
export interface HeldModelRef {
  uid: U64;
  kind: FpItemKind;
  /** The fpanim item. */
  itemUid: U64;
}

/**
 * The held models a hero's players can show (fpanim.json `items` of the hero): gadget-slot items by their
 * loadout ids, the drone and the phone of a drone owner, the knife of a player who swings it, and a carried
 * shield (its held prefab). `phone`: the phone model is drawn (unit 71 `heldFlags.phone`).
 */
export function heldItemUids(
  items: readonly FpItemAnims[],
  players: readonly PlayerEquipment[],
  opts: { phone?: boolean; knife?: boolean; shields?: boolean } = {},
): HeldModelRef[] {
  const phone = opts.phone ?? true;
  const knife = opts.knife ?? true;
  const shields = opts.shields ?? true;
  const ids = new Set(players.flatMap((p) => p.gadgetIds));
  const drone = players.some((p) => p.drone);
  const melee = players.some((p) => p.melee);
  const out = new Map<string, HeldModelRef>();
  const add = (uid: U64 | undefined, it: FpItemAnims) => {
    if (isModelUid(uid) && !out.has(uid)) out.set(uid, { uid, kind: it.kind, itemUid: it.itemUid });
  };
  for (const it of items) {
    if (it.kind === 'shield') {
      if (shields) add(it.shield?.held ?? it.model, it);
    } else if (it.kind === 'knife') {
      if (knife && melee) add(it.model, it);
    } else if (!SOCKET_KINDS.has(it.kind)) {
      // not drawn in the hands
    } else if (it.kind === 'drone') {
      if (drone && it.clips.throw !== undefined) add(it.model, it);
    } else if (it.kind === 'phone') {
      if (drone && phone) add(it.model, it);
    } else if (it.ui.some((u) => ids.has(u))) add(it.model, it);
  }
  return [...out.values()].sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
}
