/**
 * Weapons & ammo from the property tree (rec-format.md §4, §4.2). OWNER: unit 02.
 * SCAFFOLD STUB. Unit 02 implements inventory tree → weapon entity → player, magazine/reserve tracks,
 * shot events with ms timing, reloads and weapon switches.
 */
import type { DecodeContext, WeaponsResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';

export function decodeWeapons(_ps: PacketStream, ctx: DecodeContext): WeaponsResult {
  ctx.warnings.push('weapons: stub decoder');
  return { weapons: [], events: [] };
}
