/**
 * Possession channel `35C4A4AC` (rec-format.md §3). OWNER: unit 03.
 *
 * Full bit-field parse (see ./parse.ts) of the static snapshot + delta records into a per-player
 * timeline:
 *  - 0x400 body pawn → `pawnToPlayer` and presence spans (pawn changes: Skopós shell swaps, respawns;
 *    0 = death),
 *  - 0x100 viewed drone/camera (+ 0x80 view type) → `viewing` segments,
 *  - 0x1000 look angles → `lookAngles`,
 *  - 0x800 spectated player → `spectating` segments (additive, optional).
 * The bits are the Y11S3 layout; the round's version profile picks the layout (`possessionBits`: Y10S4
 * has no view-type byte, Y11S4 neither index nor view-type field, so the higher bits sit lower; see
 * ./parse.ts).
 * Fallbacks when a header player never gets a body: the player-link trailer of the pawn's own initial
 * update (ends with the owner's header player id), then the byte-search heuristic (a likely pawn's id
 * bytes inside a possession record, assigned to the nearest preceding header player id).
 */
import type { PlayerTrack, PresenceSpan } from '@r6/shared';
import type { DecodeContext, PossessionResult } from '../../contracts';
import { indexOfBytes } from '../../core/ByteReader';
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import { entityUpdates, likelyPawns } from '../../core/rawTransforms';
import { dataView, trailingPlayerId } from '../entities/pawnPayload';
import { POSS, type PossessionBits, type PossessionEntry, parsePossessionRecord } from './parse';

export {
  POSS,
  POSS_Y10S4,
  POSS_Y11S4,
  type PossessionBits,
  type PossessionEntry,
  type PossessionRecord,
  parsePossessionRecord,
} from './parse';

export type ViewingSegment = NonNullable<PlayerTrack['viewing']>[number];
export interface SpectatingSegment {
  start: number;
  end?: number;
  /** Header player id of the spectated player. */
  playerId: string;
  playerIndex?: number;
}

export interface PlayerPossession {
  /** Body pawn changes in time order ('0' = none / dead). */
  bodies: { t: number; pawn: string }[];
  /** Viewed device changes ('0' = none) with the view type in effect. */
  viewed: { t: number; entity: string; viewType?: number }[];
  look: { t: number; yaw: number; pitch: number }[];
  spectating: { t: number; playerId: string | null }[];
}

export interface PossessionTimeline {
  /** By header player index. */
  players: Map<number, PlayerPossession>;
  /** Player ids present in possession but not in the header (e.g. a player missing from the header). */
  unknownPlayerIds: string[];
  records: number;
  exact: number;
}

/** Memo per stream, keyed by the header id → index mapping and the bit layout the timeline was built with. */
const timelineCache = new WeakMap<
  PacketStream,
  { key: string; bits: PossessionBits; tl: PossessionTimeline }
>();

/** The possession bit layout of the round's version profile (Y11S3 when the context has none). */
export function possessionBits(ctx: Pick<DecodeContext, 'profile'>): PossessionBits {
  return ctx.profile?.constants?.possession ?? POSS;
}

function idMapKey(m: Record<string, number>): string {
  return Object.entries(m)
    .map(([id, i]) => `${id}:${i}`)
    .sort()
    .join(',');
}

function emptyPlayer(): PlayerPossession {
  return { bodies: [], viewed: [], look: [], spectating: [] };
}

/** Parse the whole possession channel into per-player change lists (memoised per PacketStream). */
export function possessionTimeline(
  ps: PacketStream,
  ctx: Pick<DecodeContext, 'playerIndexById' | 'profile'>,
): PossessionTimeline {
  const key = idMapKey(ctx.playerIndexById);
  const bits = possessionBits(ctx);
  const hit = timelineCache.get(ps);
  if (hit && hit.key === key && hit.bits === bits) return hit.tl;
  const players = new Map<number, PlayerPossession>();
  const unknown = new Set<string>();
  const viewType = new Map<number, number>();
  const last = new Map<number, { body?: string; viewed?: string; spect?: string | null }>();
  let records = 0;
  let exact = 0;
  const st = ps.static(CHANNEL.possession);
  const recs: { t: number; data: Uint8Array }[] = st ? [{ t: 0, data: st }] : [];
  for (const p of ps.byType(CHANNEL.possession)) recs.push(p);
  for (const r of recs) {
    records++;
    const { entries, exact: ok } = parsePossessionRecord(r.data, bits);
    if (ok) exact++;
    for (const e of entries) applyEntry(e, r.t);
  }
  function applyEntry(e: PossessionEntry, t: number): void {
    const i = ctx.playerIndexById[e.playerId];
    if (i === undefined) {
      unknown.add(e.playerId);
      return;
    }
    let pp = players.get(i);
    if (!pp) {
      pp = emptyPlayer();
      players.set(i, pp);
    }
    let l = last.get(i);
    if (!l) {
      l = {};
      last.set(i, l);
    }
    if (e.viewType !== undefined) viewType.set(i, e.viewType);
    if (e.body !== undefined && e.body !== l.body) {
      pp.bodies.push({ t, pawn: e.body });
      l.body = e.body;
    }
    if (e.viewed !== undefined && e.viewed !== l.viewed) {
      // the segment keeps the view type in effect when it starts
      pp.viewed.push({ t, entity: e.viewed, viewType: viewType.get(i) });
      l.viewed = e.viewed;
    }
    if (e.yaw !== undefined && e.pitch !== undefined && Number.isFinite(e.yaw) && Number.isFinite(e.pitch))
      pp.look.push({ t, yaw: e.yaw, pitch: e.pitch });
    if (e.spectating !== undefined && e.spectating !== l.spect) {
      pp.spectating.push({ t, playerId: e.spectating });
      l.spect = e.spectating;
    }
  }
  const out: PossessionTimeline = { players, unknownPlayerIds: [...unknown], records, exact };
  timelineCache.set(ps, { key, bits, tl: out });
  return out;
}

/** Presence spans from body changes. */
export function presenceFromBodies(bodies: PlayerPossession['bodies']): PresenceSpan[] {
  const spans: PresenceSpan[] = [];
  let open: PresenceSpan | undefined;
  for (const b of bodies) {
    if (open && b.pawn === open.pawnEntityId) continue;
    if (open) {
      open.end = b.t;
      open = undefined;
    }
    if (b.pawn !== '0') {
      open = { start: b.t, pawnEntityId: b.pawn };
      spans.push(open);
    }
  }
  return spans;
}

export function viewingFromChanges(viewed: PlayerPossession['viewed']): ViewingSegment[] {
  const segs: ViewingSegment[] = [];
  let open: ViewingSegment | undefined;
  for (const v of viewed) {
    if (open) {
      open.end = v.t;
      open = undefined;
    }
    if (v.entity !== '0') {
      open = { start: v.t, entityId: v.entity };
      if (v.viewType !== undefined) open.viewType = v.viewType;
      segs.push(open);
    }
  }
  return segs;
}

export function spectatingFromChanges(
  sp: PlayerPossession['spectating'],
  playerIndexById: Record<string, number>,
): SpectatingSegment[] {
  const segs: SpectatingSegment[] = [];
  let open: SpectatingSegment | undefined;
  for (const s of sp) {
    if (open) {
      open.end = s.t;
      open = undefined;
    }
    if (s.playerId) {
      open = { start: s.t, playerId: s.playerId };
      const idx = playerIndexById[s.playerId];
      if (idx !== undefined) open.playerIndex = idx;
      segs.push(open);
    }
  }
  return segs;
}

export function lookAnglesFrom(look: PlayerPossession['look']): NonNullable<PlayerTrack['lookAngles']> {
  const n = look.length;
  const la = { t: new Float32Array(n), yaw: new Float32Array(n), pitch: new Float32Array(n) };
  look.forEach((s, k) => {
    la.t[k] = s.t;
    la.yaw[k] = s.yaw;
    la.pitch[k] = s.pitch;
  });
  return la;
}

function u64le(id: string): Uint8Array {
  let v = BigInt(id);
  const b = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    b[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return b;
}

/** Player-link trailer: initial updates of a (likely) pawn end with the owning header player id. */
function trailerOwners(ps: PacketStream, pawns: Set<string>, pids: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const u of entityUpdates(ps)) {
    if (!(u.mask & 0x04) || !pawns.has(u.entityId) || out.has(u.entityId)) continue;
    const id = trailingPlayerId(u.payload, dataView(u.payload));
    if (id !== undefined && pids.has(id)) out.set(u.entityId, id);
  }
  return out;
}

/** Scaffold heuristic: a pawn id's bytes in a possession record → nearest preceding header player id. */
function byteSearchOwner(ps: PacketStream, ctx: DecodeContext, pawn: string): number | undefined {
  const pidBytes = ctx.players.map((p) => ({ index: p.index, bytes: u64le(p.playerId) }));
  const needle = u64le(pawn);
  for (const p of ps.byType(CHANNEL.possession)) {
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
    if (bestIdx !== undefined) return bestIdx;
  }
  return undefined;
}

/** Extra result field (additive): spectated-player segments per player index. */
export interface PossessionResultExt extends PossessionResult {
  spectating?: Record<number, SpectatingSegment[]>;
}

export function decodePossession(ps: PacketStream, ctx: DecodeContext): PossessionResultExt {
  const tl = possessionTimeline(ps, ctx);
  const pawnToPlayer: Record<string, number> = {};
  const viewing: PossessionResult['viewing'] = {};
  const lookAngles: PossessionResult['lookAngles'] = {};
  const presence: PossessionResult['presence'] = {};
  const spectating: Record<number, SpectatingSegment[]> = {};

  for (const [i, pp] of tl.players) {
    for (const b of pp.bodies) {
      if (b.pawn === '0') continue;
      const prev = pawnToPlayer[b.pawn];
      if (prev !== undefined && prev !== i) {
        ctx.warnings.push(`possession: pawn ${b.pawn} claimed by players ${prev} and ${i}; keeping ${prev}`);
        continue;
      }
      pawnToPlayer[b.pawn] = i;
    }
    const spans = presenceFromBodies(pp.bodies);
    if (spans.length) presence[i] = spans;
    const segs = viewingFromChanges(pp.viewed);
    if (segs.length) viewing[i] = segs;
    if (pp.look.length) lookAngles[i] = lookAnglesFrom(pp.look);
    const sp = spectatingFromChanges(pp.spectating, ctx.playerIndexById);
    if (sp.length) spectating[i] = sp;
  }

  // Fallbacks for header players that never got a body in possession.
  const mapped = new Set(Object.values(pawnToPlayer));
  const missing = ctx.players.filter((p) => !mapped.has(p.index));
  if (missing.length) {
    const missingIds = new Set(missing.map((p) => p.playerId));
    const candidates = likelyPawns(ps).filter((pawn) => !(pawn in pawnToPlayer));
    const owners = trailerOwners(ps, new Set(candidates), missingIds);
    for (const [pawn, pid] of owners) {
      const i = ctx.playerIndexById[pid];
      if (i === undefined || mapped.has(i)) continue;
      pawnToPlayer[pawn] = i;
      mapped.add(i);
      ctx.warnings.push(`possession: player ${i} mapped by pawn trailer (no 0x400 body)`);
    }
    if (ctx.players.some((p) => !mapped.has(p.index))) {
      for (const pawn of candidates) {
        if (pawn in pawnToPlayer) continue;
        const i = byteSearchOwner(ps, ctx, pawn);
        if (i === undefined || mapped.has(i)) continue;
        pawnToPlayer[pawn] = i;
        mapped.add(i);
        ctx.warnings.push(`possession: player ${i} mapped by byte-search fallback`);
      }
    }
  }
  if (tl.records && tl.exact < tl.records)
    ctx.warnings.push(`possession: ${tl.records - tl.exact}/${tl.records} records did not parse exactly`);
  if (tl.unknownPlayerIds.length)
    ctx.warnings.push(`possession: ${tl.unknownPlayerIds.length} player id(s) not in the header (ignored)`);
  return { pawnToPlayer, viewing, lookAngles, presence, spectating };
}
