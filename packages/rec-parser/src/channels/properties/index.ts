/**
 * Match events from the property tree `0BDD8FA9` (rec-format.md §4). OWNER: unit 01.
 *
 * Produces the kill feed (authoritative for deaths), operator ids per player + prep-phase swaps, the
 * round clock (seconds + the ms field `18 37 46 6C 04`) and phases, plant / defuse / detonate, the
 * bomb site, the scoreboard, feedback messages and the round end (winner + reason).
 *
 * Pipeline: `walk.ts` (section-aware tokenization on top of core `tokenize`) → `collect.ts` (one pass,
 * raw facts keyed by property hash) → `resolve.ts` (entities → header player indices, events).
 * The marker hashes are the ones r6-dissect (MIT, © 2022 Benjamin Ryan) documents; the decoding here is
 * an independent reimplementation from the facts in docs/research/rec-format.md and the Y11S3 corpus.
 */
import type { DecodeContext, MatchEventsResult } from '../../contracts';
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import { collectFacts, type PropRecord } from './collect';
import { resolveFacts } from './resolve';

export type { PropFacts, PropRecord } from './collect';
export { collectFacts } from './collect';
export { CLASS, FEED_ARG, FEED_TEMPLATE, feedTemplateText, LINK, PROP } from './hashes';
export { headerNames, resolveFacts } from './resolve';
export { recordSections, walkRecord } from './walk';

/** The parts of a PacketStream this decoder reads (lets tests pass synthetic streams). */
export type PropertySource = Pick<PacketStream, 'byType' | 'static' | 'duration'>;

export function decodeMatchEvents(ps: PacketStream, ctx: DecodeContext): MatchEventsResult {
  return decodeMatchEventsFrom(ps, ctx);
}

export function decodeMatchEventsFrom(src: PropertySource, ctx: DecodeContext): MatchEventsResult {
  const records: PropRecord[] = src.byType(CHANNEL.properties);
  if (!records.length) {
    ctx.warnings.push('matchEvents: no property-tree records');
    return { events: [] };
  }
  const facts = collectFacts(src.static(CHANNEL.properties), records);
  return resolveFacts(facts, ctx, { duration: src.duration });
}
