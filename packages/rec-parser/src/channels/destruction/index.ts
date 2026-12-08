/**
 * decodeDestruction (unit 33): wall / floor / hatch holes, breaks of props, glass and barricades, and melee
 * hits, from the destructible component of entity-channel updates. See docs/research/rec-format.md
 * §"Destruction" and docs/units/33-destruction-rec.md.
 *
 * What the replay records: every hit on a destructible object (map breakables replicated under their map
 * entity uid once first damaged; barricades and other destructible gadgets under their replay entity id)
 * with its impact points, damage resource and instigator, and a "destroyed" mark. It does not record
 * melee swings that hit nothing or a player (only melee kills, in the kill feed), nor reinforcement
 * state changes (reinforcements carry no destructible component). Unit 43 searched the pawn, its
 * weapons, the property tree, sound, FX and decal channels for a swing marker and found none
 * (docs/units/43-melee-complete.md).
 */
import type { DestructionEvent, GameEvent } from '@r6/shared';
import type { DecodeContext, DestructionResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';
import { type Attribution, breakEvent, hitEvent, learnShooterIds, meleeEvents } from './events';
import { type DestructionScan, scanDestruction } from './scan';

export * from './events';
export * from './parse';
export * from './scan';

export interface DestructionCounts {
  objects: number;
  mapObjects: number;
  hits: number;
  holes: number;
  breaks: number;
  melee: number;
  attributed: number;
  failed: number;
}

/** Events from a scan (exported for tests and the CLI). */
export function destructionEvents(
  scan: DestructionScan,
  pawnToPlayer: Record<string, number>,
): { events: GameEvent[]; counts: DestructionCounts } {
  const a: Attribution = { pawnToPlayer, kToPlayer: learnShooterIds(scan.lives, pawnToPlayer) };
  const counts: DestructionCounts = {
    objects: scan.lives.length,
    mapObjects: 0,
    hits: 0,
    holes: 0,
    breaks: 0,
    melee: 0,
    attributed: 0,
    failed: 0,
  };
  const destruction: DestructionEvent[] = [];
  for (const l of scan.lives) {
    if (l.map) counts.mapObjects++;
    counts.failed += l.failed;
    for (const h of l.hits) {
      const e = hitEvent(l, h, a);
      counts.hits++;
      if (e.action === 'hole') counts.holes++;
      if (e.player !== undefined) counts.attributed++;
      destruction.push(e);
    }
    const b = breakEvent(l, a);
    if (b) {
      counts.breaks++;
      destruction.push(b);
    }
  }
  const melee = meleeEvents(destruction);
  counts.melee = melee.length;
  const events: GameEvent[] = [...destruction, ...melee].sort((x, y) => x.t - y.t);
  return { events, counts };
}

export function decodeDestruction(ps: PacketStream, ctx: DecodeContext): DestructionResult {
  const scan = scanDestruction(ps, ctx.profile?.constants?.destruction);
  const { events, counts } = destructionEvents(scan, ctx.pawnToPlayer);
  if (counts.failed) ctx.warnings.push(`destruction: ${counts.failed} destructible update(s) not parsed`);
  return { events };
}
