/**
 * Players from the body records, for layouts whose header lists only some of them (unit 137).
 *
 * The Y9S3 header names one team (5 players); the body has a player record for everyone. The legacy reader
 * (unit 79, r6-dissect's markers) already reads those records, so a profile with `bodyPlayers` runs it on the
 * same file and adds the players the header lacks, with their player ids from the property tree (the body's
 * are placeholders). The header players keep their indices; the others follow in the legacy reader's order. The full decoders then resolve the kill feed, tracks (pawn trailers carry the
 * player id) and health for every player. Before Y9S4 the header has no `startingteamscore` keys either, so
 * the round's starting scores come from the legacy reader too (its winner, r6-dissect roundEnd).
 */
import type { PlayerInfo, RoundData, RoundHeader } from '@r6/shared';
import type { PropFacts } from '../channels/properties';
import { LegacyFormatError, openLegacyContainer } from '../legacy/container';
import { legacyEraOf } from '../legacy/eras';
import { buildLegacyRound } from '../legacy/round';

/** The legacy reader's round for these bytes (synchronous `parseLegacyRound`); undefined when it fails. */
export function legacyBodyRound(bytes: Uint8Array): { round?: RoundData; error?: string; ms: number } {
  const t0 = performance.now();
  const ms = () => Math.round((performance.now() - t0) * 10) / 10;
  try {
    const c = openLegacyContainer(bytes);
    const get = (k: string) => c.kv.find(([key]) => key === k)?.[1];
    const n = Number(get('code'));
    const era = legacyEraOf({
      version: get('version') ?? '',
      code: Number.isFinite(n) && n > 0 ? n : undefined,
      containerVersion: c.containerVersion,
    });
    if (!era.legacy) return { error: `the legacy reader does not claim it: ${era.reason}`, ms: ms() };
    const round = buildLegacyRound(c, { file: '<memory>', era, containerMs: 0 });
    return { round, ms: ms() };
  } catch (e) {
    const why = e instanceof LegacyFormatError || e instanceof Error ? e.message : String(e);
    return { error: why, ms: ms() };
  }
}

const hasOperator = (p: PlayerInfo) => !!(p.operator.key || p.operator.id);
const realId = (id: string | undefined) => (id && id !== '0' ? id : undefined);

/**
 * Header players + the body players the header lacks. Header players keep their index and fields (an empty
 * profile id or operator is filled from the body); the others are appended in body order.
 *
 * The Y9S3 body records of players outside the header carry one placeholder player id (the same u64 for
 * all of them), so a body player's id comes from `idByProfile` (property-tree player entities: profile id →
 * player id) and the body's own id is used only when no other body player shares it. A body player matches
 * a header player by that id, else by profile id; one with neither id is skipped. One with a profile id but
 * no player id is the unmatched header player of its team when its team has exactly one of each (a header
 * player whose body record lost its id); otherwise it is added with id `0`: it resolves in the kill feed
 * (profile id, name) but gets no track.
 * (Pairing it with an unused property-tree id is wrong: in the one such round that id is the recording
 * viewer's, whose pawn trailers then claim the header team's pawns.)
 */
export function mergeBodyPlayers(
  header: readonly PlayerInfo[],
  body: readonly PlayerInfo[],
  opts: { idByProfile?: ReadonlyMap<string, string>; recordingPlayerId?: string } = {},
): { players: PlayerInfo[]; added: number } {
  const idCount = new Map<string, number>();
  for (const b of body) if (realId(b.playerId)) idCount.set(b.playerId, (idCount.get(b.playerId) ?? 0) + 1);
  const players = header.map((p) => ({ ...p }));
  const byId = new Map<string, number>();
  const byProfile = new Map<string, number>();
  const index = (p: PlayerInfo, i: number) => {
    const id = realId(p.playerId);
    if (id && !byId.has(id)) byId.set(id, i);
    const prof = p.profileId.toLowerCase();
    if (prof && !byProfile.has(prof)) byProfile.set(prof, i);
  };
  players.forEach(index);
  let added = 0;
  const matched = new Set<number>();
  const fill = (i: number, b: PlayerInfo) => {
    const h = players[i];
    if (!h.profileId && b.profileId) h.profileId = b.profileId;
    if (!hasOperator(h) && hasOperator(b)) h.operator = b.operator;
    index(h, i);
    matched.add(i);
  };
  const add = (b: PlayerInfo, id: string | undefined) => {
    const p: PlayerInfo = {
      ...b,
      index: players.length,
      playerId: id ?? '0',
      isRecordingPlayer: !!opts.recordingPlayerId && id === opts.recordingPlayerId,
    };
    players.push(p);
    index(p, p.index);
    added++;
  };
  /** Body players with a profile id but no player id and no header match (paired below). */
  const loose: PlayerInfo[] = [];
  for (const b of body) {
    const prof = b.profileId.toLowerCase();
    const own = realId(b.playerId);
    const id =
      (prof ? opts.idByProfile?.get(prof) : undefined) ?? (own && idCount.get(own) === 1 ? own : undefined);
    const hit = (id !== undefined ? byId.get(id) : undefined) ?? (prof ? byProfile.get(prof) : undefined);
    if (hit !== undefined) fill(hit, b);
    else if (id !== undefined) add(b, id);
    else if (prof) loose.push(b);
  }
  // a loose body player may be a header player whose body record lost its id: when its team has exactly one
  // loose body player and one unmatched header player, they are the same person, not a new one
  for (const team of [0, 1]) {
    const l = loose.filter((b) => b.teamIndex === team);
    const h = header.filter((p) => p.teamIndex === team && !matched.has(p.index));
    if (l.length === 1 && h.length === 1) {
      fill(h[0].index, l[0]);
      loose.splice(loose.indexOf(l[0]), 1);
    }
  }
  for (const b of loose) add(b, undefined);
  return { players, added };
}

/** Profile id (lower case) → player id of the property tree's player entities (`collectFacts`). */
export function idByProfileOf(facts: Pick<PropFacts, 'playerId' | 'profileId'>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [ent, prof] of facts.profileId) {
    const id = realId(facts.playerId.get(ent));
    if (id && prof) out.set(prof.toLowerCase(), id);
  }
  return out;
}

/** True when the KV header has the starting team scores (Y9S4 and later). */
export const hasStartingScores = (header: RoundHeader) =>
  header.raw.some(([k]) => k === 'startingteamscore0');
