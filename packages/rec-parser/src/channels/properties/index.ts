/**
 * Match events from the property tree `0BDD8FA9` (rec-format.md §4). OWNER: unit 01.
 * SCAFFOLD STUB: returns no events. Unit 01 implements kill feed, operator ids/swaps, round clock
 * (s + ms) and phases, plant/defuse/detonate, site, scoreboard and messages (port r6-dissect, MIT).
 * Use `tokenizeRecord` from core/propertyTree.ts for every record.
 */
import type { DecodeContext, MatchEventsResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';

export function decodeMatchEvents(_ps: PacketStream, ctx: DecodeContext): MatchEventsResult {
  ctx.warnings.push('matchEvents: stub decoder');
  return { events: [] };
}
