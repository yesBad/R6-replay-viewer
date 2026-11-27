/**
 * Property-tree hashes used by the weapons decoder (rec-format.md §4, §4.2; verified on Y11S3 corpus rounds).
 *
 * Object graph (cursor model, see graph.ts):
 *   player entity (PLAYER_ID) ─INVENTORY→ inventory ─<slot hash>→ slot object
 *   slot object ─AMMO_MAIN / AMMO_ALT→ ammo object (MAGAZINE, TOTAL, RESERVE, CAPACITY)
 *   slot object ─ITEM_HOLDER→ holder ─VALUE→ item definition (ITEM_UID = kill-feed weapon hash)
 *   slot object ─VALUE→ item instance (class 0x85CC855F)
 *   inventory: HELD_SLOT (item in hand incl. gadgets), EQUIPPED_SLOT (gun slot, 0 while not holding a gun)
 */
export const WH = {
  /** Rounds in the magazine, including a chambered round (0x23 on the ammo object). */
  magazine: 0xde96ca77,
  /** Magazine + reserve. rec-format.md calls this "reserve"; it is the total (M + L = T on every sample). */
  total: 0x29c80a40,
  /** Reserve rounds outside the magazine (rec-format.md "loaded ammo"). */
  reserve: 0x3e6d5b6d,
  /** Magazine capacity without the chambered round (e.g. 30 for a 30+1 rifle). */
  capacity: 0x0a44f556,
  /** slot → main ammo object (rec-format.md "weapon node 0xD67FD11E"). */
  ammoMain: 0xd67fd11e,
  /** slot → secondary ammo pool (seen on some gadget launchers). */
  ammoAlt: 0x7b6e4c2f,
  /** Generic reference property (holder → item definition, slot → item instance). */
  value: 0x29aa7aa5,
  /** player entity → inventory. */
  inventory: 0x39e5d1e8,
  /** u64 header playerid on the player entity. */
  playerId: 0xc845d4ee,
  /** On an inventory: equipped gun slot (0 = none). On a slot object: its own slot index. */
  slotIndex: 0x2477ac66,
  /** On an inventory: slot of the item in hand, including gadgets (0 = transition / none). */
  heldSlot: 0xeb28d56f,
  /** slot → item definition holder. */
  itemHolder: 0x16579cd1,
  /** u64 item definition uid; equals the kill-feed weapon hash (`0x65DD6CF8`). */
  itemUid: 0x88be9e0e,
} as const;

/** Inventory slot property hash → slot index (also stored as SLOT_INDEX on the slot object). */
export const SLOT_BY_HASH: Readonly<Record<number, number>> = {
  3165447661: 1, // 0xBCACE5ED attacker drone
  731981715: 2, // 0x2BA12793 primary
  2202048771: 3, // 0x83409903 secondary
  3349206604: 4, // 0xC7A0D64C gadget 1 (operator gadget)
  4155871448: 5, // 0xF7B590D8 gadget 2 (secondary gadget)
};

export const SLOT_NAMES: Readonly<Record<number, string>> = {
  1: 'drone',
  2: 'primary',
  3: 'secondary',
  4: 'gadget',
  5: 'secondaryGadget',
};
