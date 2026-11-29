/**
 * Weapon switches from the inventory's held-slot property (`0xEB28D56F`, see hashes.ts).
 * 0 is a transition / empty-hands value (reinforcing, vaulting, swap animation): it never produces an
 * event and returning to the same item after a 0 is not a switch. An event is emitted whenever the item
 * in hand changes: a different held slot, or the held slot's item re-created (operator swap, spawn).
 */
import type { Sample } from './graph';

export interface SlotSwitch {
  t: number;
  slot: number;
  fromSlot?: number;
  /** Item now in hand (`itemAt(slot, t)`; the slot number as a string without a resolver). */
  to: string;
  from?: string;
  /** First item in hand this round (no previous item). */
  initial: boolean;
  /**
   * Start of the empty-hand span (held slot 0) that this switch ends: the holster of the previous item.
   * Only on a non-initial switch made at the held-slot sample that ended the span; a direct switch (no 0
   * between the slots) or one made by an item re-creation has none.
   */
  holsterAt?: number;
}

/**
 * @param held       held-slot samples of one inventory
 * @param itemAt     resolves the item entity of a slot at a time (undefined = unknown, skipped)
 * @param changeTimes extra times at which slot contents may change (re-evaluated with the held slot)
 */
export function deriveSwitches(
  held: readonly Sample<number>[],
  itemAt: (slot: number, t: number) => string | undefined = (slot) => String(slot),
  changeTimes: readonly number[] = [],
): SlotSwitch[] {
  const times = [...new Set([...held.map((s) => s.t), ...changeTimes])].sort((a, b) => a - b);
  const out: SlotSwitch[] = [];
  let hi = 0;
  let cur: number | undefined;
  let lastSlot: number | undefined;
  let lastItem: string | undefined;
  /** First 0 sample after an item (the open empty-hand span). */
  let zeroStart: number | undefined;
  for (const t of times) {
    /** Start of the span closed by a held-slot sample at this time step. */
    let spanStart: number | undefined;
    while (hi < held.length && held[hi].t <= t) {
      if (held[hi].v !== 0) {
        cur = held[hi].v;
        spanStart = zeroStart;
        zeroStart = undefined;
      } else if (cur !== undefined && zeroStart === undefined) zeroStart = held[hi].t;
      hi++;
    }
    if (cur === undefined) continue;
    const item = itemAt(cur, t);
    if (item === undefined || (cur === lastSlot && item === lastItem)) continue;
    const initial = lastSlot === undefined;
    out.push({
      t,
      slot: cur,
      ...(lastSlot !== undefined ? { fromSlot: lastSlot } : {}),
      to: item,
      ...(lastItem !== undefined ? { from: lastItem } : {}),
      initial,
      ...(!initial && spanStart !== undefined ? { holsterAt: spanStart } : {}),
    });
    lastSlot = cur;
    lastItem = item;
  }
  return out;
}
