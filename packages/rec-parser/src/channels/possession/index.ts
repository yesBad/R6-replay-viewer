/**
 * Possession channel `35C4A4AC` (rec-format.md §3). OWNER: unit 03.
 * SCAFFOLD: the documented robust fallback only — for each likely pawn entity, find its 8 id bytes in
 * possession records and assign it to the nearest preceding header playerid. Unit 03 implements the
 * full bit-field parse (body 0x400, viewed device 0x100, view type, look angles 0x1000).
 */
import type { DecodeContext, PossessionResult } from '../../contracts';
import { indexOfBytes } from '../../core/ByteReader';
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import { likelyPawns } from '../../core/rawTransforms';

function u64le(id: string): Uint8Array {
  let v = BigInt(id);
  const b = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    b[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return b;
}

export function decodePossession(ps: PacketStream, ctx: DecodeContext): PossessionResult {
  const pawnToPlayer: Record<string, number> = {};
  const pidBytes = ctx.players.map((p) => ({ index: p.index, bytes: u64le(p.playerId) }));
  const packets = ps.byType(CHANNEL.possession);
  for (const pawn of likelyPawns(ps)) {
    const needle = u64le(pawn);
    let assigned: number | undefined;
    for (const p of packets) {
      const at = indexOfBytes(p.data, needle);
      if (at < 0) continue;
      let best = -1;
      let bestIdx: number | undefined;
      for (const { index, bytes } of pidBytes) {
        let from = 0;
        for (;;) {
          const j = indexOfBytes(p.data, bytes, from, at);
          if (j < 0) break;
          if (j > best) {
            best = j;
            bestIdx = index;
          }
          from = j + 1;
        }
      }
      if (bestIdx !== undefined) {
        assigned = bestIdx;
        break;
      }
    }
    if (assigned !== undefined && !Object.values(pawnToPlayer).includes(assigned))
      pawnToPlayer[pawn] = assigned;
  }
  ctx.warnings.push('possession: scaffold decoder (pawn mapping fallback only)');
  return { pawnToPlayer, viewing: {}, lookAngles: {}, presence: {} };
}
