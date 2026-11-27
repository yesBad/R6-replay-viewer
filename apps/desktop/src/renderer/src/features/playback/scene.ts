/**
 * `getSceneAt(round, t)` → SceneSnapshot (FROZEN signature; OWNER of internals: unit 22).
 *
 * Called every frame by the engine and at UI rate by HUD / scoreboard / minimap / control bar, so the
 * round is indexed once (lazily, cached per RoundData in a WeakMap; RoundData is treated as immutable):
 *  - per player: track cursors, death time, DBNO spans, operator timeline (operatorSwap events),
 *    per-sample floor (with hysteresis, via @r6/game-data `floorForZ`), weapon / health tracks
 *  - kills (time-sorted) for the kill-feed window, the defuser state timeline, device cursors
 * Track lookups are O(1) amortised: per-track cursor hints with a binary-search fallback.
 *
 * Interpolation:
 *  - positions: non-uniform Catmull-Rom (cubic Hermite, finite-difference tangents); IK feet linear
 *  - quaternions: slerp (short path)
 *  - HOLD rule: the game sends values only when they change, so across a gap > 1 s the earlier sample
 *    is held and the change is blended over the last nominal frame (1/28.6 s): continuous, no slow glide
 *  - teleports (> 15 m/s implied between samples) step at the later sample
 */
import { floorForZ, floorsFor, mapByKey, mapByWorldId, resolveOperator } from '@r6/game-data';
import {
  type DefuserState,
  type DeviceSnapshot,
  type DeviceTrack,
  FLOOR_KEYS,
  type FloorInfo,
  type FloorKey,
  type HealthTrack,
  type KillEvent,
  lowerIndex,
  type OperatorRef,
  type PlayerInfo,
  type PlayerSnapshot,
  type PlayerTrack,
  type Quat,
  type RoundData,
  type SceneSnapshot,
  type U64,
  type Vec3,
  type WeaponTrack,
} from '@r6/shared';

/** Gaps longer than this (s) are holds (value unchanged), not motion. */
export const HOLD_GAP = 1.0;
/** After a hold, the change is blended over one nominal replication frame. */
export const HOLD_BLEND = 1 / 28.6;
/** Implied speeds above this (m/s) are teleports (spawn, respawn, data glitch): step, don't glide. */
export const TELEPORT_SPEED = 15;
/** Kill feed window (s). */
export const KILL_FEED_WINDOW = 6;
/** Without presence spans, a dead pawn disappears this long after the kill (rec-format.md: 3–4 s). */
const DEAD_LINGER = 4;

type Defuser = SceneSnapshot['defuser'];

// cursor hint slots per player
const H_POS = 0;
const H_BODY = 1;
const H_VIEW = 2;
const H_IK = 3;
const H_HP = 4;
const H_COUNT = 5;
/**
 * Independent cursor banks: callers sample different time streams (the engine at the exact clock every
 * frame, the UI at the 10 Hz `time`, up to 100 ms × speed behind). Each call uses the bank whose last
 * time is nearest, so the streams don't evict each other's cursors.
 */
const BANKS = 2;
/** A call farther than this (s) from every used bank starts a new stream in an unused bank. */
const NEW_STREAM = 0.05;

interface PlayerIndex {
  info: PlayerInfo;
  track: PlayerTrack | undefined;
  hints: Int32Array;
  deathT: number;
  dbno: [start: number, end: number][];
  /** Operator before the first swap, then `opT[k]` → `ops[k + 1]`. */
  ops: OperatorRef[];
  opT: number[];
  /** Per position sample: index into FLOOR_KEYS (255 = unknown). */
  floors: Uint8Array | undefined;
  weapons: WeaponTrack[];
  weaponHints: Int32Array;
  switchT: Float64Array;
  switchTo: U64[];
  heldT: Float64Array;
  heldRight: U64[];
  health: HealthTrack | undefined;
  viewStart: Float64Array;
}

interface DeviceIndex {
  d: DeviceTrack;
  hint: Int32Array;
}

interface RoundIndex {
  /** Invalidation guard (events / tracks appended after indexing). */
  sig: number[];
  mapKey: string | undefined;
  players: PlayerIndex[];
  kills: KillEvent[];
  killT: Float64Array;
  defT: Float64Array;
  defStates: Defuser[];
  devices: DeviceIndex[];
  scoreT: number;
  clockHint: Int32Array;
  /** Last time sampled per cursor bank (NaN = unused). */
  bankT: Float64Array;
}

const cache = new WeakMap<RoundData, RoundIndex>();

function signature(r: RoundData): number[] {
  return [r.events.length, r.tracks.length, r.devices.length, r.players.length, r.weapons.length];
}

function sameSignature(a: number[], r: RoundData): boolean {
  return (
    a[0] === r.events.length &&
    a[1] === r.tracks.length &&
    a[2] === r.devices.length &&
    a[3] === r.players.length &&
    a[4] === r.weapons.length
  );
}

function pickBank(idx: RoundIndex, t: number): number {
  const bt = idx.bankT;
  let best = -1;
  let bestD = Number.POSITIVE_INFINITY;
  let unused = -1;
  for (let b = 0; b < BANKS; b++) {
    if (Number.isNaN(bt[b])) {
      if (unused < 0) unused = b;
      continue;
    }
    const d = Math.abs(t - bt[b]);
    if (d < bestD) {
      bestD = d;
      best = b;
    }
  }
  if (best < 0 || (bestD > NEW_STREAM && unused >= 0)) best = Math.max(unused, 0);
  bt[best] = t;
  return best;
}

function sameOperator(a: OperatorRef, b: OperatorRef): boolean {
  if (a.id && b.id) return a.id === b.id;
  if (a.key && b.key) return a.key === b.key;
  if (a.name && b.name) return a.name.toUpperCase() === b.name.toUpperCase();
  return false;
}

function resolveSafe(ref: OperatorRef): OperatorRef {
  try {
    return resolveOperator(ref);
  } catch {
    return ref;
  }
}

function resolveMapKey(round: RoundData): string | undefined {
  if (round.mapKey && mapByKey(round.mapKey)) return round.mapKey;
  return mapByWorldId(round.header?.worldId)?.key;
}

/**
 * Floors of the round's map, bottom → top (the same table `PlayerSnapshot.floor` is computed from;
 * `round.mapKey`, else the header worldId). Empty when the map is unknown.
 */
export function roundFloors(round: RoundData): FloorInfo[] {
  const key = indexOf(round).mapKey;
  return key ? [...floorsFor(key)].sort((a, b) => a.zMin - b.zMin) : [];
}

function buildFloors(mapKey: string, tr: PlayerTrack): Uint8Array {
  const n = tr.t.length;
  const out = new Uint8Array(n);
  let prev: FloorKey | undefined;
  for (let i = 0; i < n; i++) {
    const f = floorForZ(mapKey, tr.pos[i * 3 + 2], prev);
    prev = f;
    const k = f ? FLOOR_KEYS.indexOf(f) : -1;
    out[i] = k < 0 ? 255 : k;
  }
  return out;
}

function buildIndex(round: RoundData): RoundIndex {
  const events = round.events;
  let sorted = true;
  for (let i = 1; i < events.length; i++) {
    if (events[i].t < events[i - 1].t) {
      sorted = false;
      break;
    }
  }
  const evs = sorted ? events : [...events].sort((a, b) => a.t - b.t);
  const mapKey = resolveMapKey(round);

  const players: PlayerIndex[] = round.players.map((info) => {
    const direct = round.tracks[info.index];
    const track =
      direct && direct.playerIndex === info.index
        ? direct
        : (round.tracks.find((tr) => tr.playerIndex === info.index) ?? direct);
    return {
      info,
      track,
      hints: new Int32Array(H_COUNT * BANKS).fill(-1),
      deathT: Number.POSITIVE_INFINITY,
      dbno: [],
      ops: [],
      opT: [],
      floors: mapKey && track?.t.length ? buildFloors(mapKey, track) : undefined,
      weapons: [],
      weaponHints: new Int32Array(0),
      switchT: new Float64Array(0),
      switchTo: [],
      heldT: new Float64Array(0),
      heldRight: [],
      health: round.health.find((h) => h.playerIndex === info.index),
      viewStart: Float64Array.from(track?.viewing ?? [], (v) => v.start),
    };
  });
  const byIndex = new Map(players.map((p) => [p.info.index, p]));

  const kills: KillEvent[] = [];
  const defT: number[] = [];
  const defStates: Defuser[] = [];
  const swaps = new Map<number, { t: number; from?: OperatorRef; to: OperatorRef }[]>();
  const switches = new Map<number, { t: number; to: U64 }[]>();
  const openDbno = new Map<number, number>();
  let defuser: Defuser = { state: 'none' };
  let scoreT = round.phases.end;

  const die = (victim: number, t: number) => {
    const p = byIndex.get(victim);
    if (!p) return;
    if (t < p.deathT) p.deathT = t;
    const s = openDbno.get(victim);
    if (s !== undefined) {
      p.dbno.push([s, t]);
      openDbno.delete(victim);
    }
  };
  const pushDefuser = (t: number, d: Defuser) => {
    defuser = d;
    defT.push(t);
    defStates.push(d);
  };

  for (const e of evs) {
    switch (e.kind) {
      case 'kill':
        kills.push(e);
        die(e.victim, e.t);
        break;
      case 'death':
        die(e.victim, e.t);
        break;
      case 'dbno':
        if (!openDbno.has(e.victim)) openDbno.set(e.victim, e.t);
        break;
      case 'revive': {
        const s = openDbno.get(e.player);
        if (s !== undefined) {
          byIndex.get(e.player)?.dbno.push([s, e.t]);
          openDbno.delete(e.player);
        }
        break;
      }
      case 'operatorSwap': {
        const l = swaps.get(e.player) ?? [];
        l.push({ t: e.t, from: e.from, to: e.to });
        swaps.set(e.player, l);
        break;
      }
      case 'weaponSwitch': {
        const l = switches.get(e.player) ?? [];
        l.push({ t: e.t, to: e.to });
        switches.set(e.player, l);
        break;
      }
      case 'plant': {
        const st: DefuserState =
          e.phase === 'start' ? 'planting' : e.phase === 'complete' ? 'planted' : 'none';
        pushDefuser(e.t, { state: st, pos: e.pos ?? defuser.pos, player: e.player, since: e.t });
        break;
      }
      case 'defuse': {
        const st: DefuserState =
          e.phase === 'start' ? 'defusing' : e.phase === 'complete' ? 'defused' : 'planted';
        pushDefuser(e.t, { ...defuser, state: st, player: e.player, since: e.t });
        break;
      }
      case 'detonate':
        pushDefuser(e.t, { ...defuser, state: 'detonated', pos: e.pos ?? defuser.pos, since: e.t });
        break;
      case 'roundEnd':
        scoreT = Math.min(scoreT, e.t);
        break;
      default:
        break;
    }
  }
  for (const [victim, s] of openDbno) byIndex.get(victim)?.dbno.push([s, Number.POSITIVE_INFINITY]);

  for (const p of players) {
    // operator timeline: header operator = operator at round END; swaps are events
    const header = p.info.operator;
    const norm = (ref: OperatorRef): OperatorRef => (sameOperator(ref, header) ? header : resolveSafe(ref));
    const sw = swaps.get(p.info.index) ?? [];
    p.ops.push(sw[0]?.from ? norm(sw[0].from) : header);
    for (const s of sw) {
      p.opT.push(s.t);
      p.ops.push(norm(s.to));
    }
    // weapons
    p.weapons = round.weapons.filter((w) => w.ownerPlayerIndex === p.info.index && w.t.length > 0);
    p.weaponHints = new Int32Array(p.weapons.length * BANKS).fill(-1);
    const sl = switches.get(p.info.index) ?? [];
    p.switchT = Float64Array.from(sl, (s) => s.t);
    p.switchTo = sl.map((s) => s.to);
    const held = (p.track?.ik?.held ?? []).filter((h) => h.right !== undefined);
    p.heldT = Float64Array.from(held, (h) => h.t);
    p.heldRight = held.map((h) => h.right as U64);
  }

  return {
    sig: signature(round),
    mapKey,
    players,
    kills,
    killT: Float64Array.from(kills, (k) => k.t),
    defT: Float64Array.from(defT),
    defStates,
    devices: round.devices.map((d) => ({ d, hint: new Int32Array(BANKS).fill(-1) })),
    scoreT,
    clockHint: new Int32Array(BANKS).fill(-1),
    bankT: new Float64Array(BANKS).fill(Number.NaN),
  };
}

function indexOf(round: RoundData): RoundIndex {
  let idx = cache.get(round);
  if (!idx || !sameSignature(idx.sig, round)) {
    idx = buildIndex(round);
    cache.set(round, idx);
  }
  return idx;
}

// ─────────────────────────────── sampling primitives ───────────────────────────────

/** Forward samples scanned linearly from the hint before falling back to binary search. */
const SCAN = 8;

/** Lower index (last sample with times[i] <= t, −1 before the first) using / updating a cursor hint. */
export function cursorIndex(times: ArrayLike<number>, t: number, hints: Int32Array, slot = 0): number {
  const n = times.length;
  const h = hints[slot];
  let i = -2;
  if (h >= 0 && h < n && times[h] <= t) {
    // playback moves forward: walk a few samples (covers 8× speed at 60 fps on 28.6 Hz tracks)
    const lim = Math.min(n - 1, h + SCAN);
    for (let j = h; j <= lim; j++) {
      if (j + 1 >= n || t < times[j + 1]) {
        i = j;
        break;
      }
    }
  } else if (h > 0 && h < n && times[h - 1] <= t) i = h - 1;
  if (i === -2) i = lowerIndex(times, t);
  hints[slot] = i;
  return i;
}

/** Interpolation weight on [t0, t1] with the hold rule. */
export function holdAlpha(t0: number, t1: number, t: number): number {
  const gap = t1 - t0;
  if (!(gap > 0) || t <= t0) return 0;
  if (t >= t1) return 1;
  if (gap > HOLD_GAP) {
    const s = t1 - HOLD_BLEND;
    return t <= s ? 0 : (t - s) / HOLD_BLEND;
  }
  return (t - t0) / gap;
}

function dist2(v: ArrayLike<number>, a: number, b: number): number {
  const dx = v[b * 3] - v[a * 3];
  const dy = v[b * 3 + 1] - v[a * 3 + 1];
  const dz = v[b * 3 + 2] - v[a * 3 + 2];
  return dx * dx + dy * dy + dz * dz;
}

/** Interval a→b is smooth motion (no hold gap, no teleport). */
function smooth(times: ArrayLike<number>, v: ArrayLike<number>, a: number, b: number): boolean {
  const dt = times[b] - times[a];
  if (!(dt > 0) || dt > HOLD_GAP) return false;
  const lim = TELEPORT_SPEED * dt;
  return dist2(v, a, b) <= lim * lim;
}

/**
 * Position at t (stride 3) given the lower index i: Catmull-Rom inside smooth runs, hold + one-frame
 * blend across gaps, step on teleports. Writes `out`; returns the horizontal speed (m/s) of the segment.
 */
export function samplePosition(
  times: ArrayLike<number>,
  v: ArrayLike<number>,
  t: number,
  i: number,
  out: Vec3,
): number {
  const n = times.length;
  if (n === 0) return 0;
  if (i < 0 || i >= n - 1) {
    const j = i < 0 ? 0 : n - 1;
    out[0] = v[j * 3];
    out[1] = v[j * 3 + 1];
    out[2] = v[j * 3 + 2];
    return 0;
  }
  const t0 = times[i];
  const t1 = times[i + 1];
  const h = t1 - t0;
  const a = i * 3;
  const b = a + 3;
  const lim = TELEPORT_SPEED * h;
  const teleport = dist2(v, i, i + 1) > lim * lim && h <= HOLD_GAP;
  if (!(h > 0) || teleport || h > HOLD_GAP) {
    const w = teleport || !(h > 0) ? (t >= t1 ? 1 : 0) : holdAlpha(t0, t1, t);
    for (let k = 0; k < 3; k++) out[k] = v[a + k] + (v[b + k] - v[a + k]) * w;
    // a hold means the pawn stood still; the one-frame catch-up blend is not real movement speed
    return 0;
  }
  const s = Math.min(1, Math.max(0, (t - t0) / h));
  const s2 = s * s;
  const s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;
  const prevOk = i > 0 && smooth(times, v, i - 1, i);
  const nextOk = i + 2 < n && smooth(times, v, i + 1, i + 2);
  const dPrev = prevOk ? t1 - times[i - 1] : h;
  const dNext = nextOk ? times[i + 2] - t0 : h;
  const c = prevOk ? a - 3 : a;
  const d = nextOk ? b + 3 : b;
  for (let k = 0; k < 3; k++) {
    const p0 = v[a + k];
    const p1 = v[b + k];
    // tangents (units per second), scaled by the segment length h
    const m0 = ((p1 - v[c + k]) / dPrev) * h;
    const m1 = ((v[d + k] - p0) / dNext) * h;
    out[k] = h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1;
  }
  return Math.hypot(v[b] - v[a], v[b + 1] - v[a + 1]) / h;
}

/** Linear sample of a strided track with the hold rule; writes `stride` values at out[offset…]. */
function sampleLinear(
  times: ArrayLike<number>,
  v: ArrayLike<number>,
  stride: number,
  t: number,
  i: number,
  out: number[],
  offset = 0,
): void {
  const n = times.length;
  if (i < 0 || i >= n - 1) {
    const j = (i < 0 ? 0 : n - 1) * stride;
    for (let k = 0; k < stride; k++) out[offset + k] = v[j + k];
    return;
  }
  const w = holdAlpha(times[i], times[i + 1], t);
  const a = i * stride;
  const b = a + stride;
  for (let k = 0; k < stride; k++) out[offset + k] = v[a + k] + (v[b + k] - v[a + k]) * w;
}

/** Quaternion sample (slerp, short path) with the hold rule. */
export function sampleRotation(
  times: ArrayLike<number>,
  v: ArrayLike<number>,
  t: number,
  i: number,
  out: Quat,
): void {
  const n = times.length;
  if (i < 0 || i >= n - 1) {
    const j = (i < 0 ? 0 : n - 1) * 4;
    out[0] = v[j];
    out[1] = v[j + 1];
    out[2] = v[j + 2];
    out[3] = v[j + 3];
    normalize(out);
    return;
  }
  const w = holdAlpha(times[i], times[i + 1], t);
  const a = i * 4;
  const b = a + 4;
  let bx = v[b];
  let by = v[b + 1];
  let bz = v[b + 2];
  let bw = v[b + 3];
  let cos = v[a] * bx + v[a + 1] * by + v[a + 2] * bz + v[a + 3] * bw;
  if (cos < 0) {
    cos = -cos;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  let k0: number;
  let k1: number;
  if (cos > 0.9995) {
    k0 = 1 - w;
    k1 = w;
  } else {
    const theta = Math.acos(Math.min(1, cos));
    const s = Math.sin(theta);
    k0 = Math.sin((1 - w) * theta) / s;
    k1 = Math.sin(w * theta) / s;
  }
  out[0] = v[a] * k0 + bx * k1;
  out[1] = v[a + 1] * k0 + by * k1;
  out[2] = v[a + 2] * k0 + bz * k1;
  out[3] = v[a + 3] * k0 + bw * k1;
  normalize(out);
}

function normalize(q: Quat): void {
  const l = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(l > 0)) {
    q[0] = 0;
    q[1] = 0;
    q[2] = 0;
    q[3] = 1;
    return;
  }
  q[0] /= l;
  q[1] /= l;
  q[2] /= l;
  q[3] /= l;
}

/** Yaw-only quaternion of a view quaternion (forward = q·(0,1,0)). */
function yawOnly(q: Quat, out: Quat): void {
  const [x, y, z, w] = q;
  // forward = q · (0,1,0)
  const fx = 2 * (x * y - w * z);
  const fy = 1 - 2 * (x * x + z * z);
  const yaw = Math.atan2(-fx, fy);
  out[0] = 0;
  out[1] = 0;
  out[2] = Math.sin(yaw / 2);
  out[3] = Math.cos(yaw / 2);
}

/** Round clock: counts down linearly only inside a phase at ~real-time rate, else holds. */
function sampleClock(round: RoundData, t: number, hint: Int32Array, bank: number): number | undefined {
  const c = round.clock;
  if (!c?.t.length) return undefined;
  const n = c.t.length;
  const i = cursorIndex(c.t, t, hint, bank);
  if (i < 0) return Math.max(0, c.remaining[0]);
  if (i >= n - 1) return Math.max(0, c.remaining[n - 1]);
  const r0 = c.remaining[i];
  const r1 = c.remaining[i + 1];
  const t0 = c.t[i];
  const dt = c.t[i + 1] - t0;
  const dr = r0 - r1;
  const samePhase = !c.phase?.length || c.phase[i] === c.phase[i + 1];
  if (samePhase && dt > 0 && dr >= 0 && Math.abs(dr - dt) <= 0.5 * dt + 0.05) {
    return Math.max(0, r0 - dr * Math.min(1, (t - t0) / dt));
  }
  return Math.max(0, r0);
}

function phaseAt(round: RoundData, t: number): SceneSnapshot['phase'] {
  const p = round.phases;
  if (t >= p.end) return 'end';
  if (p.plantAt !== undefined && t >= p.plantAt) return 'postPlant';
  if (p.actionStart !== undefined && t >= p.actionStart) return 'action';
  return 'prep';
}

function inSpans(spans: { start: number; end?: number }[], t: number): boolean {
  for (const s of spans) if (t >= s.start && (s.end === undefined || t <= s.end)) return true;
  return false;
}

function activeWeapon(p: PlayerIndex, t: number, bank: number): WeaponTrack | undefined {
  const ws = p.weapons;
  if (!ws.length) return undefined;
  if (ws.length === 1) return ws[0];
  let ent: U64 | undefined;
  const si = lowerIndex(p.switchT, t);
  if (si >= 0) ent = p.switchTo[si];
  else {
    const hi = lowerIndex(p.heldT, t);
    if (hi >= 0) ent = p.heldRight[hi];
  }
  if (ent !== undefined) {
    for (const w of ws) if (w.entityId === ent) return w;
  }
  // most recently active weapon (fired / reloaded last)
  let best = ws[0];
  let bestT = Number.NEGATIVE_INFINITY;
  for (let k = 0; k < ws.length; k++) {
    const i = cursorIndex(ws[k].t, t, p.weaponHints, bank * ws.length + k);
    const tt = i >= 0 ? ws[k].t[i] : Number.NEGATIVE_INFINITY;
    if (tt > bestT) {
      bestT = tt;
      best = ws[k];
    }
  }
  return best;
}

function samplePlayer(p: PlayerIndex, t: number, bank: number): PlayerSnapshot {
  const hb = bank * H_COUNT;
  const info = p.info;
  const tr = p.track;
  const pos: Vec3 = [0, 0, 0];
  const bodyQ: Quat = [0, 0, 0, 1];
  const viewQ: Quat = [0, 0, 0, 1];
  const alive = !(t >= p.deathT);
  let present = false;
  let zoom = 1;
  let stance = 0;
  let lean = 0;
  let speed = 0;
  let floor: FloorKey | undefined;
  let viewing: U64 | undefined;
  let ik: PlayerSnapshot['ik'];
  if (tr?.t.length) {
    const n = tr.t.length;
    // Without presence spans the last sample is NOT an exit: positions are only sent when they change,
    // so a pawn standing still has no samples. Living players stay present; dead ones linger briefly.
    present = tr.presence.length
      ? inSpans(tr.presence, t)
      : t >= tr.t[0] && (alive || t <= Math.max(tr.t[n - 1], p.deathT + DEAD_LINGER));
    const i = cursorIndex(tr.t, t, p.hints, hb + H_POS);
    const posSpeed = samplePosition(tr.t, tr.pos, t, i, pos);
    if (p.floors) {
      const k = p.floors[Math.max(0, Math.min(n - 1, i))];
      floor = k === 255 ? undefined : FLOOR_KEYS[k];
    }
    const hasBody = tr.bodyT.length > 0 && tr.bodyQ.length >= tr.bodyT.length * 4;
    if (hasBody) sampleRotation(tr.bodyT, tr.bodyQ, t, cursorIndex(tr.bodyT, t, p.hints, hb + H_BODY), bodyQ);
    const view = tr.view;
    if (view?.t.length) {
      const vi = cursorIndex(view.t, t, p.hints, hb + H_VIEW);
      sampleRotation(view.t, view.q, t, vi, viewQ);
      const tmp = [1];
      if (view.zoom.length) {
        sampleLinear(view.t, view.zoom, 1, t, vi, tmp);
        zoom = tmp[0];
      }
      const si = Math.max(0, vi);
      stance = view.stance[si] ?? 0;
      lean = view.lean[si] ?? 0;
      if (view.speed.length) {
        tmp[0] = 0;
        sampleLinear(view.t, view.speed, 1, t, vi, tmp);
        speed = tmp[0];
      } else speed = posSpeed;
      if (!hasBody) yawOnly(viewQ, bodyQ);
    } else {
      viewQ[0] = bodyQ[0];
      viewQ[1] = bodyQ[1];
      viewQ[2] = bodyQ[2];
      viewQ[3] = bodyQ[3];
      speed = posSpeed;
    }
    if (tr.ik?.t.length) {
      const ki = cursorIndex(tr.ik.t, t, p.hints, hb + H_IK);
      const lFoot: Vec3 = [0, 0, 0];
      const rFoot: Vec3 = [0, 0, 0];
      sampleLinear(tr.ik.t, tr.ik.lFoot, 3, t, ki, lFoot);
      sampleLinear(tr.ik.t, tr.ik.rFoot, 3, t, ki, rFoot);
      ik = { lFoot, rFoot };
    }
    if (tr.viewing?.length) {
      const vi = lowerIndex(p.viewStart, t);
      const span = vi >= 0 ? tr.viewing[vi] : undefined;
      if (span && (span.end === undefined || t < span.end)) viewing = span.entityId;
    }
  }
  if (!alive) speed = 0;

  let dbno = false;
  if (alive) {
    for (const [s, e] of p.dbno) {
      if (t >= s && t < e) {
        dbno = true;
        break;
      }
    }
  }

  let hp: number | undefined;
  const ht = p.health;
  if (ht?.t.length) {
    const hi = Math.max(0, cursorIndex(ht.t, t, p.hints, hb + H_HP));
    hp = ht.hp[hi];
    if (!dbno && alive && ht.dbno?.length && ht.dbno[hi]) dbno = true;
    if (!alive) hp = 0;
  }

  let weapon: PlayerSnapshot['weapon'];
  const w = activeWeapon(p, t, bank);
  if (w) {
    const k = p.weapons.indexOf(w);
    const wi = Math.max(0, cursorIndex(w.t, t, p.weaponHints, bank * p.weapons.length + k));
    weapon = { entityId: w.entityId, name: w.name, magazine: w.magazine[wi], reserve: w.reserve[wi] };
  }

  let operator = p.ops[0];
  for (let k = p.opT.length - 1; k >= 0; k--) {
    if (t >= p.opT[k]) {
      operator = p.ops[k + 1];
      break;
    }
  }

  return {
    index: info.index,
    teamIndex: info.teamIndex,
    name: info.name,
    operator,
    present,
    alive,
    dbno,
    pos,
    bodyQ,
    viewQ,
    zoom,
    stance,
    lean,
    speed,
    floor,
    hp,
    weapon,
    viewing,
    ik,
    deadFor: alive ? undefined : t - p.deathT,
  };
}

function sampleDevice(x: DeviceIndex, t: number, bank: number): DeviceSnapshot | null {
  const d = x.d;
  if (!d.t.length || t < d.spawn || (d.despawn !== undefined && t > d.despawn)) return null;
  const i = cursorIndex(d.t, t, x.hint, bank);
  const pos: Vec3 = [0, 0, 0];
  samplePosition(d.t, d.pos, t, i, pos);
  let q: Quat | undefined;
  if (d.q && d.q.length >= d.t.length * 4) {
    q = [0, 0, 0, 1];
    sampleRotation(d.t, d.q, t, i, q);
  }
  return { entityId: d.entityId, kind: d.kind, owner: d.ownerPlayerIndex, pos, q, active: true };
}

export function getSceneAt(round: RoundData, t: number): SceneSnapshot {
  const time = Number.isFinite(t) ? t : 0;
  const idx = indexOf(round);

  const bank = pickBank(idx, time);
  const players = idx.players.map((p) => samplePlayer(p, time, bank));

  const devices: DeviceSnapshot[] = [];
  for (const d of idx.devices) {
    const s = sampleDevice(d, time, bank);
    if (s) devices.push(s);
  }

  const di = lowerIndex(idx.defT, time);
  const defuser: Defuser = di >= 0 ? { ...idx.defStates[di] } : { state: 'none' };

  const recentKills: KillEvent[] = [];
  const ki = lowerIndex(idx.killT, time);
  let k0 = ki;
  while (k0 >= 0 && idx.killT[k0] > time - KILL_FEED_WINDOW) k0--;
  for (let k = k0 + 1; k <= ki; k++) recentKills.push(idx.kills[k]);

  const scores: [number, number] =
    time >= idx.scoreT ? [...round.header.finalScores] : [...round.header.startingScores];

  return {
    t: time,
    phase: phaseAt(round, time),
    clock: sampleClock(round, time, idx.clockHint, bank),
    scores,
    players,
    devices,
    defuser,
    recentKills,
  };
}
