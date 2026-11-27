/** Spawned objects `6F97875F`, pings `C1C2B926`, other small channels. OWNER: unit 04. SCAFFOLD STUB. */
import type { DecodeContext, MiscResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';

export function decodeMisc(_ps: PacketStream, ctx: DecodeContext): MiscResult {
  ctx.warnings.push('misc: stub decoder');
  return { misc: [] };
}
