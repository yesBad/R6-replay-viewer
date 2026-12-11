/**
 * Pawn tracks from the entity channel `E3C4A520` (rec-format.md §2). OWNER: unit 03.
 *
 * For every pawn mapped to a player (ctx.pawnToPlayer, filled by decodePossession) we decode each
 * update (./pawnPayload.ts) into a full PlayerTrack:
 *  - feet position + body quaternion (~28.6 Hz, sent on change → hold last value),
 *  - view track from the camera block: view quaternion (yaw/pitch, + roll when present), zoom (ADS),
 *    stance, lean, speed — every sample carries the full held state,
 *  - IK track: left/right foot targets (root-local) + sparse hand-target (held entity) changes,
 *  - presence / viewing / look angles / spectating from the possession timeline.
 * A player can own several pawns (Skopós shells, respawns). Every pawn keeps its own held state (all
 * fields are sent only on change); its samples go to the player's track only while it is the
 * possessed body, and when possession switches to it a snapshot of its held state is emitted at the
 * switch time. The first pawn also contributes its pre-possession samples and the last one its
 * post-death (corpse) samples.
 */
import type { IkTrack, PlayerTrack, PresenceSpan, ViewTrack } from '@r6/shared';
import type { DecodeContext, PawnsResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';
import { entityUpdates } from '../../core/rawTransforms';
import {
  lookAnglesFrom,
  type PlayerPossession,
  possessionTimeline,
  presenceFromBodies,
  spectatingFromChanges,
  viewingFromChanges,
} from '../possession';
import {
  CAM,
  type CamLayout,
  cameraAbsent,
  dataView,
  parseCameraBlock,
  parseFeet,
  parseHands,
  readTransform,
  spawnViewQuat,
} from './pawnPayload';
import { matchHooks, RappelHookScan, rappelSpans } from './rappel';

export {
  BONE,
  CAM,
  CAM_Y10S4,
  type CameraBlock,
  type CamLayout,
  parseCameraBlock,
  parseFeet,
  parseHands,
} from './pawnPayload';

/** The camera-block layout of a round: its version profile's (`ctx.profile`), else Y11S3. */
export function camLayout(ctx: Pick<DecodeContext, 'profile'>): CamLayout {
  return ctx.profile?.constants?.pawn.camFlags ?? CAM;
}

/**
 * Eye height above the feet per stance (0 stand, 1 crouch, 2 prone), metres — `cli calibrate-eye` on
 * the 30 corpus rounds (211 kills): standing anchored to the bind-pose Head bone, crouch/prone fitted
 * on kill aim (prone from only 12 kills: low confidence). See docs/units/03-pawn-view.md.
 */
export const EYE_HEIGHT_BY_STANCE = [1.64, 1.23, 0.66] as const;

/**
 * Lateral eye offset (m along the view's right vector) per `lean` state (0 none, 1 left, 2 right).
 * The view quaternion carries NO lean roll on Y11S3 data; renderers synthesise roll from `lean`.
 */
export const LEAN_EYE_OFFSET = [0, -0.1, 0.13] as const;

/** Per-pawn decode statistics (diagnostics / tests). */
export interface PawnDecodeStats {
  updates: number;
  camFlagged: number;
  camParsed: number;
  feet: number;
  hands: number;
}

type V3 = [number, number, number];
type Q4 = [number, number, number, number];

interface Acc {
  t: number[];
  pos: number[];
  bodyT: number[];
  bodyQ: number[];
  view: { t: number[]; q: number[]; zoom: number[]; stance: number[]; lean: number[]; speed: number[] };
  ik: { t: number[]; l: number[]; r: number[]; held: IkTrack['held'] };
  /** Last held-entity pair written to `ik.held`. */
  lastLeft?: string;
  lastRight?: string;
}

function newAcc(): Acc {
  return {
    t: [],
    pos: [],
    bodyT: [],
    bodyQ: [],
    view: { t: [], q: [], zoom: [], stance: [], lean: [], speed: [] },
    ik: { t: [], l: [], r: [], held: [] },
  };
}

/** Held state of one PAWN (every field is replicated only when it changes). */
interface PawnState {
  pos?: V3;
  bodyQ?: Q4;
  q?: Q4;
  zoom: number;
  stance: number;
  lean: number;
  speed: number;
  l?: V3;
  r?: V3;
  left?: string;
  right?: string;
}

/** Time window in which a pawn's samples belong to a player slot. */
interface Window {
  slot: number;
  pawn: string;
  from: number;
  to: number;
}

/** Push a sample, replacing the previous one when it has the same time. */
function pushTimed(t: number[], arrs: number[][], tv: number, vals: number[][]): void {
  if (t.length && t[t.length - 1] === tv) {
    for (let k = 0; k < arrs.length; k++) {
      const a = arrs[k];
      const v = vals[k];
      a.splice(a.length - v.length, v.length, ...v);
    }
    return;
  }
  t.push(tv);
  for (let k = 0; k < arrs.length; k++) for (const x of vals[k]) arrs[k].push(x);
}

function emitView(a: Acc, s: PawnState, t: number): void {
  if (!s.q) return;
  const v = a.view;
  pushTimed(v.t, [v.q, v.zoom, v.stance, v.lean, v.speed], t, [
    s.q,
    [s.zoom],
    [s.stance],
    [s.lean],
    [s.speed],
  ]);
}

function emitHeld(a: Acc, s: PawnState, t: number): void {
  if (s.left === undefined && s.right === undefined) return;
  if (s.left === a.lastLeft && s.right === a.lastRight) return;
  const e: IkTrack['held'][number] = { t };
  if (s.left !== undefined && s.left !== '0') e.left = s.left;
  if (s.right !== undefined && s.right !== '0') e.right = s.right;
  a.ik.held.push(e);
  a.lastLeft = s.left;
  a.lastRight = s.right;
}

/** Write a pawn's whole held state into the player's track (possession switched to this pawn). */
function emitSnapshot(a: Acc, s: PawnState, t: number): void {
  if (s.pos) pushTimed(a.t, [a.pos], t, [s.pos]);
  if (s.bodyQ) pushTimed(a.bodyT, [a.bodyQ], t, [s.bodyQ]);
  emitView(a, s, t);
  if (s.l && s.r) pushTimed(a.ik.t, [a.ik.l, a.ik.r], t, [s.l, s.r]);
  emitHeld(a, s, t);
}

export function decodePawns(ps: PacketStream, ctx: DecodeContext): PawnsResult {
  const tl = possessionTimeline(ps, ctx);
  const cam = camLayout(ctx);
  const accs = ctx.players.map(() => newAcc());

  // Windows per pawn, built from the possession spans the mapping (ctx.pawnToPlayer) agrees with.
  const pawnWindows = new Map<string, Window[]>();
  const spansBySlot: PresenceSpan[][] = [];
  /** Window starts (after the first) per slot: a snapshot of the new pawn is emitted there. */
  const switches: { slot: number; pawn: string; t: number }[] = [];
  ctx.players.forEach((p, slot) => {
    const pp = tl.players.get(p.index);
    const spans = (pp ? presenceFromBodies(pp.bodies) : []).filter(
      (s) => ctx.pawnToPlayer[s.pawnEntityId] === p.index,
    );
    spansBySlot.push(spans);
    const wins: Window[] = spans.map((s, k) => ({
      slot,
      pawn: s.pawnEntityId,
      from: k === 0 ? Number.NEGATIVE_INFINITY : s.start,
      to: k === spans.length - 1 ? Number.POSITIVE_INFINITY : spans[k + 1].start,
    }));
    for (let k = 1; k < spans.length; k++)
      switches.push({ slot, pawn: spans[k].pawnEntityId, t: spans[k].start });
    // pawns mapped only by a fallback (no possession span): whole lifetime
    for (const [pawn, i] of Object.entries(ctx.pawnToPlayer))
      if (i === p.index && !spans.some((s) => s.pawnEntityId === pawn))
        wins.push({ slot, pawn, from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY });
    for (const w of wins) {
      const a = pawnWindows.get(w.pawn) ?? [];
      pawnWindows.set(w.pawn, a);
      a.push(w);
    }
  });
  switches.sort((x, y) => x.t - y.t);

  const states = new Map<string, PawnState>();
  const stateOf = (pawn: string): PawnState => {
    let s = states.get(pawn);
    if (!s) {
      s = { zoom: 1, stance: 0, lean: 0, speed: 0 };
      states.set(pawn, s);
    }
    return s;
  };
  const stats: Record<string, PawnDecodeStats> = {};
  const firstSeen = new Map<string, number>();
  const lastSeen = new Map<string, number>();
  let nextSwitch = 0;
  const flushSwitches = (upTo: number) => {
    while (nextSwitch < switches.length && switches[nextSwitch].t <= upTo) {
      const sw = switches[nextSwitch++];
      const s = states.get(sw.pawn);
      if (s) emitSnapshot(accs[sw.slot], s, sw.t);
    }
  };

  const rappelC = ctx.profile?.constants?.rappel;
  const hookScan = new RappelHookScan(rappelC);
  for (const u of entityUpdates(ps)) {
    const wins = pawnWindows.get(u.entityId);
    if (!wins) {
      hookScan.visit(u);
      continue;
    }
    flushSwitches(u.t);
    if (!firstSeen.has(u.entityId)) firstSeen.set(u.entityId, u.t);
    lastSeen.set(u.entityId, u.t);
    let st = stats[u.entityId];
    if (!st) {
      st = { updates: 0, camFlagged: 0, camParsed: 0, feet: 0, hands: 0 };
      stats[u.entityId] = st;
    }
    st.updates++;

    // 1) update this pawn's held state (always, even outside its possession window)
    const s = stateOf(u.entityId);
    const b = u.payload;
    const dv = dataView(b);
    const full = (u.mask & 0x1ff0) === 0x1ff0;
    const tr = readTransform(b, dv, u.mask);
    if (tr.pos) s.pos = tr.pos;
    if (tr.q) s.bodyQ = tr.q;
    const ft = parseFeet(b, dv, tr.end);
    if (ft.l || ft.r) st.feet++;
    if (ft.l) s.l = ft.l;
    if (ft.r) s.r = ft.r;
    const hd = parseHands(b, dv, ft.end, Math.min(b.length, ft.end + 900));
    if (hd.left !== undefined || hd.right !== undefined) st.hands++;
    if (hd.left !== undefined) s.left = hd.left;
    if (hd.right !== undefined) s.right = hd.right;
    let viewChanged = false;
    if (full) {
      // full-state update: only the view quaternion of its camera block is decoded
      const q = spawnViewQuat(b, dv, ft.end);
      if (q) {
        s.q = q;
        viewChanged = true;
      }
    } else if (u.mask & 0x08) {
      const c = parseCameraBlock(b, dv, ft.end, undefined, cam);
      if (c || !cameraAbsent(b, dv, cam)) st.camFlagged++;
      if (c) {
        st.camParsed++;
        if (c.q) s.q = c.q;
        if (c.zoom !== undefined) s.zoom = c.zoom;
        if (c.stance !== undefined) s.stance = c.stance;
        if (c.lean !== undefined) s.lean = c.lean;
        if (c.speed !== undefined) s.speed = c.speed;
        viewChanged = c.flags !== 0;
      }
    }
    if (!s.q && s.bodyQ) {
      // no view replicated yet: start from the body facing (pitch 0)
      s.q = s.bodyQ;
      viewChanged = true;
    }

    // 2) samples go to the player only inside the pawn's possession window
    const w = wins.find((x) => u.t >= x.from && u.t < x.to);
    if (!w) continue;
    const a = accs[w.slot];
    if (tr.pos) pushTimed(a.t, [a.pos], u.t, [tr.pos]);
    if (tr.q) pushTimed(a.bodyT, [a.bodyQ], u.t, [tr.q]);
    if ((ft.l || ft.r) && s.l && s.r) pushTimed(a.ik.t, [a.ik.l, a.ik.r], u.t, [s.l, s.r]);
    emitHeld(a, s, u.t);
    if (viewChanged) emitView(a, s, u.t);
  }
  flushSwitches(Number.POSITIVE_INFINITY);

  const tracks: PlayerTrack[] = ctx.players.map((p, slot) => {
    const a = accs[slot];
    let presence = spansBySlot[slot].map((sp) => ({ ...sp }));
    if (!presence.length)
      // fallback-mapped pawns: lifetime from their samples
      presence = Object.entries(ctx.pawnToPlayer)
        .filter(([pawn, i]) => i === p.index && firstSeen.has(pawn))
        .map(([pawn]) => ({ start: firstSeen.get(pawn) ?? 0, end: lastSeen.get(pawn), pawnEntityId: pawn }))
        .sort((x, y) => x.start - y.start);
    const tr: PlayerTrack = {
      playerIndex: p.index,
      t: Float32Array.from(a.t),
      pos: Float32Array.from(a.pos),
      bodyT: Float32Array.from(a.bodyT),
      bodyQ: Float32Array.from(a.bodyQ),
      presence,
    };
    if (a.view.t.length) {
      const view: ViewTrack = {
        t: Float32Array.from(a.view.t),
        q: Float32Array.from(a.view.q),
        zoom: Float32Array.from(a.view.zoom),
        stance: Uint8Array.from(a.view.stance),
        lean: Uint8Array.from(a.view.lean),
        speed: Float32Array.from(a.view.speed),
      };
      tr.view = view;
    }
    if (a.ik.t.length || a.ik.held.length)
      tr.ik = {
        t: Float32Array.from(a.ik.t),
        lFoot: Float32Array.from(a.ik.l),
        rFoot: Float32Array.from(a.ik.r),
        held: a.ik.held,
      };
    const rappel = rappelSpans(tr.bodyT, tr.bodyQ, rappelC);
    if (rappel.length) {
      matchHooks(rappel, tr.t, tr.pos, hookScan.hooks.values());
      tr.rappel = rappel;
    }
    const pp = tl.players.get(p.index);
    if (pp) attachPossession(tr, pp, ctx);
    return tr;
  });

  const empty = tracks.filter((t) => !t.t.length).map((t) => t.playerIndex);
  if (empty.length) ctx.warnings.push(`pawns: no position samples for player(s) ${empty.join(', ')}`);
  let flagged = 0;
  let parsed = 0;
  for (const s of Object.values(stats)) {
    flagged += s.camFlagged;
    parsed += s.camParsed;
  }
  if (flagged && parsed / flagged < 0.98)
    ctx.warnings.push(`pawns: camera block parsed in ${((100 * parsed) / flagged).toFixed(1)}% of updates`);
  lastStats.set(ps, stats);
  return { tracks };
}

const lastStats = new WeakMap<PacketStream, Record<string, PawnDecodeStats>>();

/** Per-pawn statistics of the last decodePawns run on this stream (tests / CLI). */
export function pawnDecodeStats(ps: PacketStream): Record<string, PawnDecodeStats> | undefined {
  return lastStats.get(ps);
}

/**
 * Viewing / look angles / spectating from the possession timeline — the same derivation as
 * decodePossession, so tracks from decodePawns are complete on their own (parseRound may overwrite
 * them with identical values).
 */
function attachPossession(tr: PlayerTrack, pp: PlayerPossession, ctx: DecodeContext): void {
  const viewing = viewingFromChanges(pp.viewed);
  if (viewing.length) tr.viewing = viewing;
  if (pp.look.length) tr.lookAngles = lookAnglesFrom(pp.look);
  const spect = spectatingFromChanges(pp.spectating, ctx.playerIndexById);
  if (spect.length) tr.spectating = spect;
}
