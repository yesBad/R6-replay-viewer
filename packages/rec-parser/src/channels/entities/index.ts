/**
 * Pawn tracks from the entity channel `E3C4A520` (rec-format.md §2). OWNER: unit 03.
 * SCAFFOLD: position + body quaternion from core/rawTransforms for pawns mapped in ctx.pawnToPlayer
 * (no camera block / IK yet). Unit 03 replaces this with the full decoder (view quaternion, zoom,
 * stance, lean, speed, foot/hand IK, held entity).
 */
import type { PlayerTrack } from '@r6/shared';
import type { DecodeContext, PawnsResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';
import { readRawTransforms } from '../../core/rawTransforms';

export function decodePawns(ps: PacketStream, ctx: DecodeContext): PawnsResult {
  const pawnIds = Object.keys(ctx.pawnToPlayer);
  const raw = readRawTransforms(ps, (id) => id in ctx.pawnToPlayer);
  const tracks: PlayerTrack[] = ctx.players.map((p) => ({
    playerIndex: p.index,
    t: new Float32Array(0),
    pos: new Float32Array(0),
    bodyT: new Float32Array(0),
    bodyQ: new Float32Array(0),
    presence: [],
  }));
  for (const id of pawnIds) {
    const r = raw.get(id);
    const tr = tracks[ctx.pawnToPlayer[id]];
    if (!r || !tr || tr.t.length) continue;
    tr.t = r.t;
    tr.pos = r.pos;
    tr.bodyT = r.qt;
    tr.bodyQ = r.q;
    tr.presence = r.t.length ? [{ start: r.t[0], end: r.t[r.t.length - 1], pawnEntityId: id }] : [];
  }
  ctx.warnings.push('pawns: scaffold decoder (positions + body rotation only)');
  return { tracks };
}
