/** Loadouts from `832DE4EE` (rec-format.md §1.5). OWNER: unit 04. SCAFFOLD STUB. */
import type { DecodeContext, LoadoutsResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';

export function decodeLoadouts(_ps: PacketStream, ctx: DecodeContext): LoadoutsResult {
  ctx.warnings.push('loadouts: stub decoder');
  return { loadouts: [] };
}
