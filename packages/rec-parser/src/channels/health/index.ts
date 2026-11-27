/** Health / DBNO from `D354FE63` (rec-format.md §5). OWNER: unit 04. SCAFFOLD STUB. */
import type { DecodeContext, HealthResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';

export function decodeHealth(_ps: PacketStream, ctx: DecodeContext): HealthResult {
  ctx.warnings.push('health: stub decoder');
  return { health: [], events: [] };
}
