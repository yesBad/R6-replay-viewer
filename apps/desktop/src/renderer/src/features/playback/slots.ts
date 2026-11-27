/**
 * Display slots (in-game spectator order): team 0 (blue by default) on keys 1–5, team 1 (orange) on
 * keys 6–0, each team in header (player index) order. Q / E cycle through the same order.
 */
import type { RoundData } from '@r6/shared';

interface Slots {
  order: number[];
  teams: [number[], number[]];
}

const cache = new WeakMap<RoundData, Slots>();

function slotsOf(round: RoundData): Slots {
  let s = cache.get(round);
  if (!s || s.order.length !== round.players.length) {
    const a = round.players.filter((p) => p.teamIndex === 0).map((p) => p.index);
    const b = round.players.filter((p) => p.teamIndex !== 0).map((p) => p.index);
    s = { order: [...a, ...b], teams: [a, b] };
    cache.set(round, s);
  }
  return s;
}

/** Player indices in display order (team 0 then team 1). */
export function playerSlots(round: RoundData): number[] {
  return slotsOf(round).order;
}

/** Players of one team in display order. */
export function teamSlots(round: RoundData, team: 0 | 1): number[] {
  return slotsOf(round).teams[team];
}

/** Player index for slot 0–9 (key 1 → slot 0 … key 0 → slot 9), or undefined if the slot is empty. */
export function playerAtSlot(round: RoundData, slot: number): number | undefined {
  if (!Number.isInteger(slot) || slot < 0 || slot > 9) return undefined;
  return slotsOf(round).teams[slot < 5 ? 0 : 1][slot % 5];
}

/** Hotkey label ('1'…'9', '0') of a player, or '' when outside the ten digit slots. */
export function slotKeyLabel(round: RoundData, index: number): string {
  const { teams } = slotsOf(round);
  for (let team = 0; team < 2; team++) {
    const k = teams[team].indexOf(index);
    if (k >= 0 && k < 5) return String((team * 5 + k + 1) % 10);
  }
  return '';
}
