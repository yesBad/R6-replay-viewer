/** Pawn lookups shared by the devices and health decoders (positions come from the entity scan). */
import type { DecodeContext } from '../../contracts';
import { type EntityLife, type EntityScan, positionAt } from './entityScan';

export interface PawnRef {
  life: EntityLife;
  player: number;
}

/** Pawns with at least one placed sample, joined to players through ctx.pawnToPlayer. */
export function pawnLives(scan: EntityScan, ctx: DecodeContext): PawnRef[] {
  const out: PawnRef[] = [];
  for (const [ent, player] of Object.entries(ctx.pawnToPlayer)) {
    const life = scan.lives.get(ent);
    if (life?.t.length) out.push({ life, player });
  }
  return out;
}

/**
 * Nearest pawn to `pos` at time t within `maxDist` metres (held last position; despawned pawns are
 * skipped). `accept` filters candidate players; `lift` raises the pawn root (feet) before measuring,
 * e.g. to hand height for thrown objects.
 */
export function nearestPawn(
  pawns: PawnRef[],
  t: number,
  pos: readonly number[],
  maxDist: number,
  accept: (player: number) => boolean = () => true,
  lift = 0,
): { player: number; dist: number } | undefined {
  let best: { player: number; dist: number } | undefined;
  for (const p of pawns) {
    if (!accept(p.player)) continue;
    if (p.life.despawn !== undefined && p.life.despawn < t) continue;
    const at = positionAt(p.life, t);
    if (!at) continue;
    const d = Math.hypot(at[0] - pos[0], at[1] - pos[1], at[2] + lift - pos[2]);
    if (d <= maxDist && (!best || d < best.dist)) best = { player: p.player, dist: d };
  }
  return best;
}
