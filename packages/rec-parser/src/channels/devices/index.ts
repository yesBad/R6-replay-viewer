/** Drones, Black Eye, cameras, gadgets, projectiles (rec-format.md §2.3). OWNER: unit 04. SCAFFOLD STUB. */
import type { DecodeContext, DevicesResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';

export function decodeDevices(_ps: PacketStream, ctx: DecodeContext): DevicesResult {
  ctx.warnings.push('devices: stub decoder');
  return { devices: [], events: [] };
}
