/**
 * Round assembly: joins decoder results into a valid RoundData. OWNER: unit 05.
 * `assembleRound` is pure (no I/O): it takes the header, players and the per-decoder results and
 *  - normalises tracks (one PlayerTrack per player, in index order, consistent column lengths) and merges the
 *    possession data (viewing segments, look angles, presence) into them;
 *  - joins entities to players: health / loadouts via pawn and player entity ids, weapons via the IK
 *    hand targets, shot / reload events via their weapon's owner;
 *  - sanitises events (finite times, valid player indices, one kill per victim, no exact duplicates,
 *    teamkill / suicide normalisation) and sorts them stably by time;
 *  - fills attackerTeam, phases, mapKey (@r6/game-data), site and the round end (winner + win reason),
 *    inferring what the decoders did not provide (see `inferAttackerTeam`, `inferPhases`, `inferRoundEnd`);
 *  - returns plain objects + typed arrays only (see plain.ts).
 */
import { mapByWorldId } from '@r6/game-data';
import type {
  ClockTrack,
  DecoderReport,
  DeviceTrack,
  GameEvent,
  HealthTrack,
  IkTrack,
  KillEvent,
  Loadout,
  MiscObject,
  OperatorRef,
  PlantEvent,
  PlayerInfo,
  PlayerTrack,
  RoundData,
  RoundEndEvent,
  RoundHeader,
  RoundPhases,
  ScoreboardRow,
  TeamIndex,
  ViewTrack,
  WeaponTrack,
} from '@r6/shared';
import { attackerTeamOf } from '../core/summary';
import type { DecoderResults } from './decoders';
import { emptyResults, round1 } from './decoders';
import { assembleDestruction } from './destruction';
import { roundWinner } from './outcome';
import { plainify } from './plain';

/** Action phase length in seconds (round clock 179 → 0, rec-format.md §4.1). */
export const ACTION_PHASE_S = 180;
/** A round whose action phase lasted ACTION_PHASE_S − slack … + tail seconds (no clock) ended on time. */
const TIMEOUT_SLACK_S = 3;
const TIMEOUT_TAIL_S = 10;
/** Defuser timer after a plant. */
export const DEFUSER_S = 45;
/** Minimum spawn-time gap between the teams to call the later one the attackers. */
const SPAWN_GAP_S = 15;
/** A team whose tracks start before this is on defence. */
const DEFENDER_SPAWN_MAX_S = 5;
const MAX_WARNINGS = 200;

export interface AssemblyInput {
  file: string;
  header: RoundHeader;
  players: PlayerInfo[];
  /** Seconds from recording start to the last frame (PacketStream.duration). */
  duration: number;
  results?: Partial<DecoderResults>;
  reports?: Record<string, DecoderReport>;
  /** Entity maps learned while decoding (DecodeContext). */
  pawnToPlayer?: Record<string, number>;
  playerEntityToPlayer?: Record<string, number>;
  playerIndexById?: Record<string, number>;
  /** Warnings collected so far (decoder warnings); assembly appends its own. */
  warnings?: string[];
  matchId?: string;
  roundIndex?: number;
}

type Warn = (m: string) => void;

export function matchIdFromFile(file: string): { matchId: string; roundIndex?: number } {
  const parts = file.replace(/\\/g, '/').split('/');
  const base = parts[parts.length - 1] ?? file;
  const m = /^(Match-.+?)-R(\d+)\.rec$/i.exec(base);
  if (m) return { matchId: m[1], roundIndex: Number(m[2]) - 1 };
  const dir = parts.length > 1 ? parts[parts.length - 2] : undefined;
  return { matchId: dir || base };
}

// ───────────────────────────── helpers ─────────────────────────────

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function f32(v: unknown): Float32Array {
  if (v instanceof Float32Array) return v;
  if (ArrayBuffer.isView(v) || Array.isArray(v)) return Float32Array.from(v as ArrayLike<number>);
  return new Float32Array(0);
}
function u8(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v) || Array.isArray(v)) return Uint8Array.from(v as ArrayLike<number>);
  return new Uint8Array(0);
}
function i16(v: unknown): Int16Array {
  if (v instanceof Int16Array) return v;
  if (ArrayBuffer.isView(v) || Array.isArray(v)) return Int16Array.from(v as ArrayLike<number>);
  return new Int16Array(0);
}
/** First `n` samples of a column with `stride` values per sample (same instance when already that long). */
function cut<A extends Float32Array | Uint8Array | Int16Array>(a: A, n: number, stride = 1): A {
  return a.length === n * stride ? a : (a.subarray(0, n * stride) as A);
}
function countDecreasing(t: Float32Array): number {
  let n = 0;
  for (let i = 1; i < t.length; i++) if (t[i] < t[i - 1]) n++;
  return n;
}
function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ───────────────────────────── tracks ─────────────────────────────

function emptyTrack(playerIndex: number): PlayerTrack {
  return {
    playerIndex,
    t: new Float32Array(0),
    pos: new Float32Array(0),
    bodyT: new Float32Array(0),
    bodyQ: new Float32Array(0),
    presence: [],
  };
}

function fixView(v: ViewTrack, warn: Warn, who: string): ViewTrack | undefined {
  const t = f32(v.t);
  const q = f32(v.q);
  let n = Math.min(t.length, Math.floor(q.length / 4));
  const opt = { zoom: f32(v.zoom), stance: u8(v.stance), lean: u8(v.lean), speed: f32(v.speed) };
  for (const a of Object.values(opt)) if (a.length) n = Math.min(n, a.length);
  if (n !== t.length || q.length !== t.length * 4) warn(`${who}: view columns truncated to ${n} samples`);
  if (!n) return undefined;
  const fill = <A extends Float32Array | Uint8Array>(a: A, make: () => A): A =>
    a.length ? cut(a, n) : make();
  return {
    ...v,
    t: cut(t, n),
    q: cut(q, n, 4),
    zoom: fill(opt.zoom, () => new Float32Array(n).fill(1)),
    stance: fill(opt.stance, () => new Uint8Array(n)),
    lean: fill(opt.lean, () => new Uint8Array(n)),
    speed: fill(opt.speed, () => new Float32Array(n)),
  };
}

function fixIk(ik: IkTrack, warn: Warn, who: string): IkTrack {
  const t = f32(ik.t);
  const l = f32(ik.lFoot);
  const r = f32(ik.rFoot);
  const n = Math.min(t.length, Math.floor(l.length / 3), Math.floor(r.length / 3));
  if (n !== t.length || l.length !== n * 3 || r.length !== n * 3)
    warn(`${who}: IK columns truncated to ${n}`);
  const held = Array.isArray(ik.held) ? ik.held.filter((h) => h && finite(h.t)) : [];
  return { ...ik, t: cut(t, n), lFoot: cut(l, n, 3), rFoot: cut(r, n, 3), held };
}

function fixTrack(tr: PlayerTrack, warn: Warn): PlayerTrack {
  const who = `track ${tr.playerIndex}`;
  const t = f32(tr.t);
  const pos = f32(tr.pos);
  const n = Math.min(t.length, Math.floor(pos.length / 3));
  if (n !== t.length || pos.length !== t.length * 3) warn(`${who}: pos truncated to ${n} samples`);
  const bodyT = tr.bodyT === tr.t ? t : f32(tr.bodyT);
  const bodyQ = f32(tr.bodyQ);
  const nb = Math.min(bodyT.length, Math.floor(bodyQ.length / 4));
  if (nb !== bodyT.length || bodyQ.length !== bodyT.length * 4) warn(`${who}: bodyQ truncated to ${nb}`);
  const out: PlayerTrack = {
    ...tr,
    t: cut(t, n),
    pos: cut(pos, n, 3),
    bodyT: bodyT === t && nb === n ? cut(t, n) : cut(bodyT, nb),
    bodyQ: cut(bodyQ, nb, 4),
    presence: Array.isArray(tr.presence) ? tr.presence.filter((s) => s && finite(s.start)) : [],
  };
  if (tr.view) {
    const v = fixView(tr.view, warn, who);
    if (v) out.view = v;
    else delete out.view;
  }
  if (tr.ik) out.ik = fixIk(tr.ik, warn, who);
  if (tr.lookAngles) {
    const lt = f32(tr.lookAngles.t);
    const yaw = f32(tr.lookAngles.yaw);
    const pitch = f32(tr.lookAngles.pitch);
    const m = Math.min(lt.length, yaw.length, pitch.length);
    out.lookAngles = { t: cut(lt, m), yaw: cut(yaw, m), pitch: cut(pitch, m) };
  }
  if (Array.isArray(tr.viewing)) out.viewing = tr.viewing.filter((s) => s && finite(s.start) && s.entityId);
  else delete out.viewing;
  const dec = countDecreasing(out.t);
  if (dec) warn(`${who}: ${dec} non-monotonic sample times`);
  return out;
}

function buildTracks(
  r: DecoderResults,
  players: PlayerInfo[],
  pawnToPlayer: Record<string, number>,
  valid: (i: unknown) => i is number,
  warn: Warn,
): PlayerTrack[] {
  const by: (PlayerTrack | undefined)[] = players.map(() => undefined);
  for (const raw of r.pawns.tracks) {
    if (!raw || !valid(raw.playerIndex)) {
      warn(`pawns: dropped a track with player index ${String(raw?.playerIndex)}`);
      continue;
    }
    const tr = fixTrack(raw, warn);
    const prev = by[tr.playerIndex];
    if (prev) {
      warn(`pawns: duplicate track for player ${tr.playerIndex} (kept the longer one)`);
      if (prev.t.length >= tr.t.length) continue;
    }
    by[tr.playerIndex] = tr;
  }
  const pawnOf = new Map<number, string>();
  for (const [id, i] of Object.entries(pawnToPlayer)) if (!pawnOf.has(i)) pawnOf.set(i, id);
  return by.map((tr0, i) => {
    const tr = tr0 ?? emptyTrack(i);
    const poss = r.possession;
    if (!tr.viewing?.length && poss.viewing[i]?.length) tr.viewing = poss.viewing[i];
    if (!tr.lookAngles && poss.lookAngles[i]) {
      const la = poss.lookAngles[i];
      const lt = f32(la.t);
      const m = Math.min(lt.length, f32(la.yaw).length, f32(la.pitch).length);
      if (m) tr.lookAngles = { t: cut(lt, m), yaw: cut(f32(la.yaw), m), pitch: cut(f32(la.pitch), m) };
    }
    if (!tr.presence.length && poss.presence[i]?.length) tr.presence = poss.presence[i].filter((s) => s);
    // unit 03: who the recording player spectated after death (possession 0x800)
    const spec = (poss as { spectating?: Record<number, PlayerTrack['spectating']> }).spectating?.[i];
    if (!tr.spectating?.length && spec?.length) tr.spectating = spec;
    if (!tr.presence.length && tr.t.length) {
      const pawn = pawnOf.get(i);
      if (pawn) tr.presence = [{ start: tr.t[0], end: tr.t[tr.t.length - 1], pawnEntityId: pawn }];
    }
    return tr;
  });
}

// ───────────────────────────── entity joins ─────────────────────────────

function entityMap(
  tracks: PlayerTrack[],
  pawnToPlayer: Record<string, number>,
  playerEntityToPlayer: Record<string, number>,
  valid: (i: unknown) => i is number,
): Map<string, number> {
  const m = new Map<string, number>();
  for (const [id, i] of Object.entries(pawnToPlayer)) if (valid(i)) m.set(id, i);
  for (const tr of tracks)
    for (const s of tr.presence) if (!m.has(s.pawnEntityId)) m.set(s.pawnEntityId, tr.playerIndex);
  for (const [id, i] of Object.entries(playerEntityToPlayer)) if (valid(i) && !m.has(id)) m.set(id, i);
  return m;
}

/** Held item entity (IK hand target) → player, when exactly one player held it. */
function heldItems(tracks: PlayerTrack[]): Map<string, number> {
  const m = new Map<string, number>();
  const ambiguous = new Set<string>();
  for (const tr of tracks)
    for (const h of tr.ik?.held ?? [])
      for (const id of [h.left, h.right]) {
        if (!id || id === '0') continue;
        const prev = m.get(id);
        if (prev === undefined) m.set(id, tr.playerIndex);
        else if (prev !== tr.playerIndex) ambiguous.add(id);
      }
  for (const id of ambiguous) m.delete(id);
  return m;
}

function fixWeapons(
  list: WeaponTrack[],
  held: Map<string, number>,
  valid: (i: unknown) => i is number,
  warn: Warn,
) {
  const out: WeaponTrack[] = [];
  let joined = 0;
  for (const w0 of list) {
    if (!w0?.entityId) continue;
    const w: WeaponTrack = { ...w0 };
    if (!valid(w.ownerPlayerIndex)) {
      delete w.ownerPlayerIndex;
      const j = held.get(w.entityId);
      if (j !== undefined) {
        w.ownerPlayerIndex = j;
        joined++;
      }
    }
    const t = f32(w.t);
    const mag = i16(w.magazine);
    const res = i16(w.reserve);
    const n = Math.min(t.length, mag.length, res.length);
    if (n !== t.length) warn(`weapon ${w.entityId}: columns truncated to ${n}`);
    w.t = cut(t, n);
    w.magazine = cut(mag, n);
    w.reserve = cut(res, n);
    out.push(w);
  }
  if (joined) warn(`joined ${joined} weapon owner(s) via IK hand targets`);
  return out;
}

function fixDevices(list: DeviceTrack[], valid: (i: unknown) => i is number, warn: Warn): DeviceTrack[] {
  const out: DeviceTrack[] = [];
  for (const d0 of list) {
    if (!d0?.entityId) continue;
    const d: DeviceTrack = { ...d0 };
    if (!valid(d.ownerPlayerIndex)) delete d.ownerPlayerIndex;
    const t = f32(d.t);
    const pos = f32(d.pos);
    let n = Math.min(t.length, Math.floor(pos.length / 3));
    const q = d.q ? f32(d.q) : undefined;
    if (q) n = Math.min(n, Math.floor(q.length / 4));
    if (n !== t.length) warn(`device ${d.entityId}: columns truncated to ${n}`);
    d.t = cut(t, n);
    d.pos = cut(pos, n, 3);
    if (q) d.q = cut(q, n, 4);
    if (!finite(d.spawn)) d.spawn = n ? d.t[0] : 0;
    if (d.despawn !== undefined && !finite(d.despawn)) delete d.despawn;
    out.push(d);
  }
  return out;
}

function fixHealth(
  list: HealthTrack[],
  entities: Map<string, number>,
  valid: (i: unknown) => i is number,
  warn: Warn,
): HealthTrack[] {
  const out: HealthTrack[] = [];
  let joined = 0;
  for (const h0 of list) {
    if (!h0) continue;
    const h: HealthTrack = { ...h0 };
    if (!valid(h.playerIndex)) {
      delete h.playerIndex;
      const j = entities.get(h.entityId);
      if (j !== undefined) {
        h.playerIndex = j;
        joined++;
      }
    }
    const t = f32(h.t);
    const hp = f32(h.hp);
    const dbno = h.dbno ? u8(h.dbno) : undefined;
    const n = Math.min(t.length, hp.length, dbno ? dbno.length : Infinity);
    if (n !== t.length) warn(`health ${h.entityId}: columns truncated to ${n}`);
    h.t = cut(t, n);
    h.hp = cut(hp, n);
    if (dbno) h.dbno = cut(dbno, n);
    out.push(h);
  }
  if (joined) warn(`joined ${joined} health track(s) to players via entity ids`);
  return out;
}

function fixLoadouts(
  list: Loadout[],
  players: PlayerInfo[],
  byPlayerId: Record<string, number>,
  entities: Map<string, number>,
  valid: (i: unknown) => i is number,
): Loadout[] {
  const out: Loadout[] = [];
  for (const l0 of list) {
    if (!l0) continue;
    const l: Loadout = { ...l0, items: Array.isArray(l0.items) ? l0.items.filter((x) => x) : [] };
    if (!valid(l.playerIndex)) {
      delete l.playerIndex;
      const j =
        (l.playerId !== undefined ? byPlayerId[l.playerId] : undefined) ??
        (l.entityId ? entities.get(l.entityId) : undefined);
      if (valid(j)) l.playerIndex = j;
    }
    if (l.playerIndex !== undefined && l.playerId === undefined) l.playerId = players[l.playerIndex].playerId;
    out.push(l);
  }
  return out;
}

// ───────────────────────────── events ─────────────────────────────

const PLAYER_FIELDS = ['killer', 'victim', 'player', 'by'] as const;
const REQUIRED_FIELD: Partial<Record<string, (typeof PLAYER_FIELDS)[number]>> = {
  kill: 'victim',
  dbno: 'victim',
  death: 'victim',
  damage: 'victim',
  revive: 'player',
  operatorSwap: 'player',
  weaponSwitch: 'player',
  melee: 'player',
};
/** Events that can happen at most once per victim in a round. */
const ONCE_PER_VICTIM = new Set(['kill', 'death']);

function sanitizeEvents(
  lists: GameEvent[][],
  players: PlayerInfo[],
  duration: number,
  weaponOwner: Map<string, number>,
  valid: (i: unknown) => i is number,
  warn: Warn,
): GameEvent[] {
  const dropped: Record<string, number> = {};
  const drop = (why: string) => {
    dropped[why] = (dropped[why] ?? 0) + 1;
  };
  let clamped = 0;
  const all: GameEvent[] = [];
  for (const list of lists)
    for (const e0 of list) {
      if (!e0 || typeof e0 !== 'object' || typeof e0.kind !== 'string') {
        drop('malformed');
        continue;
      }
      if (!finite(e0.t)) {
        drop('non-finite t');
        continue;
      }
      const e = { ...e0 } as GameEvent & Record<string, unknown>;
      if (e.t < 0 || e.t > duration) {
        if (e.t < -1 || e.t > duration + 1) clamped++;
        e.t = Math.min(Math.max(e.t, 0), duration);
      }
      let ok = true;
      const req = REQUIRED_FIELD[e.kind];
      for (const f of PLAYER_FIELDS) {
        if (!(f in e) || e[f] === undefined) continue;
        if (valid(e[f])) continue;
        if (f === req) ok = false;
        else delete e[f];
      }
      if (req && !valid(e[req])) ok = false;
      if (!ok) {
        drop(`${e.kind} with invalid ${req}`);
        continue;
      }
      if (e.kind === 'kill') {
        const k = e as KillEvent;
        if (k.killer === k.victim) delete (k as Partial<KillEvent>).killer;
        k.headshot = !!k.headshot;
        k.teamkill = k.killer !== undefined && players[k.killer].teamIndex === players[k.victim].teamIndex;
      } else if (e.kind === 'shot' || e.kind === 'reload') {
        if (e.player === undefined && e.weaponEntity) {
          const j = weaponOwner.get(e.weaponEntity);
          if (j !== undefined) e.player = j;
        }
        if (e.kind === 'shot' && !(finite(e.count) && e.count >= 1)) e.count = 1;
      }
      all.push(e);
    }
  if (clamped) warn(`${clamped} event time(s) outside 0..${duration.toFixed(1)} s clamped`);

  all.sort((a, b) => a.t - b.t);
  const seenVictim = new Set<string>();
  const seenExact = new Set<string>();
  const out: GameEvent[] = [];
  let roundEnds = 0;
  for (const e of all) {
    if (ONCE_PER_VICTIM.has(e.kind)) {
      const key = `${e.kind}:${(e as KillEvent).victim}`;
      if (seenVictim.has(key)) {
        drop(`duplicate ${e.kind}`);
        continue;
      }
      seenVictim.add(key);
    }
    if (e.kind === 'roundEnd' && roundEnds++) {
      drop('extra roundEnd');
      continue;
    }
    const key = JSON.stringify(e);
    if (seenExact.has(key)) {
      drop('exact duplicate');
      continue;
    }
    seenExact.add(key);
    out.push(e);
  }
  for (const [why, n] of Object.entries(dropped)) warn(`dropped ${n} event(s): ${why}`);
  return out;
}

// ───────────────────────────── inference ─────────────────────────────

export interface Inference<T> {
  value: T;
  source: string;
}

/** First-sample time per team (median over the team's tracks with samples). */
function spawnTimes(tracks: PlayerTrack[], players: PlayerInfo[]): [number | undefined, number | undefined] {
  const per: [number[], number[]] = [[], []];
  for (const tr of tracks) if (tr.t.length) per[players[tr.playerIndex].teamIndex].push(tr.t[0]);
  return [median(per[0]), median(per[1])];
}

export function inferAttackerTeam(
  decoded: TeamIndex | undefined,
  players: PlayerInfo[],
  tracks: PlayerTrack[],
  events: GameEvent[],
  warn: Warn,
): Inference<TeamIndex | undefined> {
  const fromOps = attackerTeamOf(players);
  const [s0, s1] = spawnTimes(tracks, players);
  // Defender pawns exist from t≈0, attacker pawns appear at prep end (~42 s): rec-format.md §2.
  let fromSpawn: TeamIndex | undefined;
  let spawnSource = 'spawn';
  if (s0 !== undefined && s1 !== undefined) {
    if (Math.abs(s0 - s1) >= SPAWN_GAP_S) fromSpawn = s0 > s1 ? 0 : 1;
  } else if (s0 !== undefined || s1 !== undefined) {
    // only one team has tracks: it attacks when it appears late, defends when present from the start
    const only: TeamIndex = s0 !== undefined ? 0 : 1;
    const s = (s0 ?? s1) as number;
    spawnSource = 'spawn1';
    if (s >= SPAWN_GAP_S) fromSpawn = only;
    else if (s <= DEFENDER_SPAWN_MAX_S) fromSpawn = only === 0 ? 1 : 0;
  }
  if (fromOps !== undefined && fromSpawn !== undefined && fromOps !== fromSpawn)
    warn(`attacker team: operator sides say ${fromOps}, spawn times say ${fromSpawn}`);
  if (decoded === 0 || decoded === 1) return { value: decoded, source: 'matchEvents' };
  if (fromSpawn !== undefined) return { value: fromSpawn, source: spawnSource };
  if (fromOps !== undefined) return { value: fromOps, source: 'operators' };
  for (const e of events) {
    if (e.kind === 'plant' && e.player !== undefined)
      return { value: players[e.player].teamIndex, source: 'plant' };
    if (e.kind === 'defuse' && e.player !== undefined)
      return { value: players[e.player].teamIndex === 0 ? 1 : 0, source: 'defuse' };
  }
  return { value: undefined, source: 'unknown' };
}

function firstClockPhase(clock: ClockTrack | undefined, phase: number): number | undefined {
  if (!clock) return undefined;
  for (let i = 0; i < clock.phase.length; i++) if (clock.phase[i] === phase) return clock.t[i];
  return undefined;
}

export function inferPhases(
  decoded: Partial<RoundPhases> | undefined,
  events: GameEvent[],
  clock: ClockTrack | undefined,
  tracks: PlayerTrack[],
  players: PlayerInfo[],
  attackerTeam: TeamIndex | undefined,
  duration: number,
  warn: Warn,
): { phases: RoundPhases; sources: Record<string, string> } {
  const sources: Record<string, string> = {};
  const pick = (key: keyof RoundPhases, cands: [string, number | undefined][]): number | undefined => {
    for (const [src, v] of cands)
      if (finite(v)) {
        if (v < -1 || v > duration + 1) {
          warn(`phase ${key} from ${src} (${v.toFixed(1)} s) is outside the round`);
          continue;
        }
        sources[key] = src;
        return Math.min(Math.max(v, 0), duration);
      }
    return undefined;
  };
  const phaseEvent = (p: string) => events.find((e) => e.kind === 'phase' && e.phase === p)?.t;
  const evt = (kind: string, phase?: string) =>
    events.find((e) => e.kind === kind && (phase === undefined || (e as { phase?: string }).phase === phase))
      ?.t;
  let attackerSpawn: number | undefined;
  if (attackerTeam !== undefined) {
    const firsts = tracks
      .filter((tr) => tr.t.length && players[tr.playerIndex].teamIndex === attackerTeam)
      .map((tr) => tr.t[0]);
    const m = median(firsts);
    if (m !== undefined && m > 5) attackerSpawn = m;
  }
  const prepStart =
    pick('prepStart', [
      ['matchEvents', decoded?.prepStart],
      ['phaseEvent', phaseEvent('prep')],
      ['clock', firstClockPhase(clock, 0)],
    ]) ?? 0;
  const actionStart = pick('actionStart', [
    ['matchEvents', decoded?.actionStart],
    ['phaseEvent', phaseEvent('action')],
    ['clock', firstClockPhase(clock, 1)],
    ['spawn', attackerSpawn],
  ]);
  const plantAt = pick('plantAt', [
    ['matchEvents', decoded?.plantAt],
    ['phaseEvent', phaseEvent('postPlant')],
    ['plant', evt('plant', 'complete')],
    ['clock', firstClockPhase(clock, 2)],
  ]);
  const end =
    pick('end', [
      ['matchEvents', decoded?.end],
      ['phaseEvent', phaseEvent('end')],
      ['roundEnd', evt('roundEnd')],
    ]) ?? duration;
  if (!sources.end) sources.end = 'duration';
  const phases: RoundPhases = { prepStart, end };
  if (actionStart !== undefined) {
    if (actionStart >= prepStart && actionStart <= end) phases.actionStart = actionStart;
    else warn(`phase actionStart ${actionStart.toFixed(1)} s out of order (dropped)`);
  }
  if (plantAt !== undefined) {
    if (plantAt >= (phases.actionStart ?? prepStart) && plantAt <= end) phases.plantAt = plantAt;
    else warn(`phase plantAt ${plantAt.toFixed(1)} s out of order (dropped)`);
  }
  return { phases, sources };
}

export function inferRoundEnd(
  header: RoundHeader,
  players: PlayerInfo[],
  events: GameEvent[],
  phases: RoundPhases,
  clock: ClockTrack | undefined,
  attackerTeam: TeamIndex | undefined,
  hasKillFeed: boolean,
  duration: number,
  warn: Warn,
): { event?: RoundEndEvent; source: string } {
  const decoded = events.find((e): e is RoundEndEvent => e.kind === 'roundEnd');
  const fromHeader = roundWinner(header);
  if (decoded?.winnerTeam !== undefined && fromHeader !== undefined && decoded.winnerTeam !== fromHeader)
    warn(
      `roundEnd winner ${decoded.winnerTeam} disagrees with the header score (team ${fromHeader}); using the header`,
    );
  const winner = fromHeader ?? decoded?.winnerTeam;
  if (winner === undefined) return { event: decoded, source: decoded ? 'matchEvents' : 'none' };

  const last = (kind: string, phase?: string) => {
    let hit: GameEvent | undefined;
    for (const e of events)
      if (e.kind === kind && (phase === undefined || (e as { phase?: string }).phase === phase)) hit = e;
    return hit;
  };
  const defused = last('defuse', 'complete');
  const planted = last('plant', 'complete');
  const detonated = last('detonate');
  const loser: TeamIndex = winner === 0 ? 1 : 0;

  let reason: RoundEndEvent['reason'];
  let t: number | undefined;
  let source = 'inferred';
  if (decoded?.reason) {
    reason = decoded.reason;
    source = 'matchEvents';
  } else if (defused && (attackerTeam === undefined || winner !== attackerTeam)) {
    reason = 'defuse';
    t = defused.t;
  } else if (detonated || (planted && !defused && attackerTeam !== undefined && winner === attackerTeam)) {
    reason = 'detonate';
    t = detonated?.t ?? (planted ? Math.min(planted.t + DEFUSER_S, duration) : undefined);
  } else {
    // elimination: every listed player of the losing team died
    const losers = players.filter((p) => p.teamIndex === loser).map((p) => p.index);
    const deathAt = new Map<number, number>();
    for (const e of events)
      if ((e.kind === 'kill' || e.kind === 'death') && !deathAt.has(e.victim)) deathAt.set(e.victim, e.t);
    if (losers.length && losers.every((i) => deathAt.has(i))) {
      reason = 'elimination';
      t = Math.max(...losers.map((i) => deathAt.get(i) as number));
    } else if (events.some((e) => e.kind === 'message' && /surrender|forfeit/i.test(e.text))) {
      reason = 'surrender';
    } else if (attackerTeam !== undefined && winner !== attackerTeam && !planted) {
      let timeout: number | undefined;
      if (clock)
        for (let i = 0; i < clock.t.length; i++)
          if (clock.phase[i] === 1 && clock.remaining[i] <= 0.5) {
            timeout = clock.t[i];
            break;
          }
      // without a clock: the round ended right when the action timer ran out (a much longer round had a
      // post-plant phase the decoders did not report, so it is not called a timeout)
      const action = phases.actionStart !== undefined ? phases.end - phases.actionStart : undefined;
      if (
        timeout === undefined &&
        action !== undefined &&
        action >= ACTION_PHASE_S - TIMEOUT_SLACK_S &&
        action <= ACTION_PHASE_S + TIMEOUT_TAIL_S
      )
        timeout = Math.min((phases.actionStart as number) + ACTION_PHASE_S, duration);
      if (timeout !== undefined) {
        reason = 'time';
        t = timeout;
      }
    }
    if (!reason && hasKillFeed) reason = 'other';
  }
  const event: RoundEndEvent = decoded
    ? { ...decoded, winnerTeam: winner, reason: decoded.reason ?? reason }
    : { kind: 'roundEnd', t: Math.min(t ?? phases.end, duration), winnerTeam: winner, reason };
  if (event.reason === undefined) delete event.reason;
  return { event, source: decoded ? (decoded.reason ? 'matchEvents' : `matchEvents+${source}`) : source };
}

// ───────────────────────────── assembly ─────────────────────────────

function mergeStartOperators(
  players: PlayerInfo[],
  start: (OperatorRef | undefined)[] | undefined,
  events: GameEvent[],
) {
  if (!Array.isArray(start)) return;
  const swapped = new Set(
    events.filter((e) => e.kind === 'operatorSwap').map((e) => (e as { player: number }).player),
  );
  for (const p of players) {
    const s = start[p.index];
    if (!s || swapped.has(p.index)) continue;
    // same operator for the whole round: complete the header ref with fields only the tree knows (e.g. id)
    const sameKey = !s.key || !p.operator.key || s.key === p.operator.key;
    if (sameKey)
      p.operator = {
        ...s,
        ...Object.fromEntries(Object.entries(p.operator).filter(([, v]) => v !== undefined)),
      };
  }
}

function fixClock(c: ClockTrack | undefined, warn: Warn): ClockTrack | undefined {
  if (!c) return undefined;
  const t = f32(c.t);
  const rem = f32(c.remaining);
  const ph = u8(c.phase);
  const n = Math.min(t.length, rem.length, ph.length);
  if (n !== t.length) warn(`clock columns truncated to ${n}`);
  return n ? { t: cut(t, n), remaining: cut(rem, n), phase: cut(ph, n) } : undefined;
}

function capWarnings(ws: string[]): string[] {
  const counts = new Map<string, number>();
  for (const w of ws) counts.set(w, (counts.get(w) ?? 0) + 1);
  const out = [...counts].map(([w, n]) => (n > 1 ? `${w} (×${n})` : w));
  if (out.length <= MAX_WARNINGS) return out;
  return [...out.slice(0, MAX_WARNINGS), `… ${out.length - MAX_WARNINGS} more warnings`];
}

export function assembleRound(input: AssemblyInput): RoundData {
  const t0 = performance.now();
  const warnings = input.warnings ?? [];
  const warn: Warn = (m) => warnings.push(`assembly: ${m}`);
  const r: DecoderResults = { ...emptyResults(), ...input.results };
  const players: PlayerInfo[] = input.players.map((p) => ({ ...p, operator: { ...p.operator } }));
  const n = players.length;
  const valid = (i: unknown): i is number => Number.isInteger(i) && (i as number) >= 0 && (i as number) < n;
  const header = input.header;
  let duration = input.duration;
  if (!finite(duration) || duration <= 0) {
    duration = Math.max(0, (header.endTime - header.startTime) / 1000);
    warn(`no frame times; duration from the header (${duration.toFixed(1)} s)`);
  }
  const pawnToPlayer = { ...r.possession.pawnToPlayer, ...input.pawnToPlayer };
  const playerEntityToPlayer = { ...r.matchEvents.playerEntityToPlayer, ...input.playerEntityToPlayer };
  const byPlayerId = input.playerIndexById ?? Object.fromEntries(players.map((p) => [p.playerId, p.index]));

  const tracks = buildTracks(r, players, pawnToPlayer, valid, warn);
  const entities = entityMap(tracks, pawnToPlayer, playerEntityToPlayer, valid);
  const weapons = fixWeapons(r.weapons.weapons, heldItems(tracks), valid, warn);
  const weaponOwner = new Map<string, number>();
  for (const w of weapons)
    if (w.ownerPlayerIndex !== undefined) weaponOwner.set(w.entityId, w.ownerPlayerIndex);
  const devices = fixDevices(r.devices.devices, valid, warn);
  const health = fixHealth(r.health.health, entities, valid, warn);
  const loadouts = fixLoadouts(r.loadouts.loadouts, players, byPlayerId, entities, valid);
  const misc: MiscObject[] = r.misc.misc
    .filter((m) => m && typeof m.kind === 'string' && finite(m.t))
    .map((m) => {
      const o = { ...m };
      if (!valid(o.playerIndex)) delete o.playerIndex;
      return o;
    });
  const clock = fixClock(r.matchEvents.clock, warn);
  const scoreboard: ScoreboardRow[] | undefined = Array.isArray(r.matchEvents.scoreboard)
    ? r.matchEvents.scoreboard.filter((row) => row && valid(row.playerIndex))
    : undefined;

  const events = sanitizeEvents(
    [
      r.matchEvents.events,
      r.weapons.events,
      r.devices.events,
      r.health.events,
      assembleDestruction(r.destruction.events, devices, r.matchEvents.events),
    ],
    players,
    duration,
    weaponOwner,
    valid,
    warn,
  );
  mergeStartOperators(players, r.matchEvents.startOperators, events);

  const atk = inferAttackerTeam(r.matchEvents.attackerTeam, players, tracks, events, warn);
  const { phases, sources } = inferPhases(
    r.matchEvents.phases,
    events,
    clock,
    tracks,
    players,
    atk.value,
    duration,
    warn,
  );
  const hasKillFeed = events.some((e) => e.kind === 'kill');
  const end = inferRoundEnd(header, players, events, phases, clock, atk.value, hasKillFeed, duration, warn);
  if (end.event) {
    const i = events.findIndex((e) => e.kind === 'roundEnd');
    if (i >= 0) events[i] = end.event;
    else events.push(end.event);
  }
  if (!events.some((e) => e.kind === 'phase')) {
    events.push({ kind: 'phase', t: phases.prepStart, phase: 'prep' });
    if (phases.actionStart !== undefined)
      events.push({ kind: 'phase', t: phases.actionStart, phase: 'action' });
    if (phases.plantAt !== undefined) events.push({ kind: 'phase', t: phases.plantAt, phase: 'postPlant' });
    events.push({ kind: 'phase', t: phases.end, phase: 'end' });
  }
  events.sort((a, b) => a.t - b.t);

  const plantSite = (phase?: PlantEvent['phase']) =>
    events.find(
      (e): e is PlantEvent => e.kind === 'plant' && !!e.site && (phase === undefined || e.phase === phase),
    )?.site;
  const site =
    (typeof r.matchEvents.site === 'string' && r.matchEvents.site) || plantSite('complete') || plantSite();

  const ids = matchIdFromFile(input.file);
  const reports: Record<string, DecoderReport> = { ...input.reports };
  const round: RoundData = {
    schema: 1,
    ref: { file: input.file },
    matchId: input.matchId ?? ids.matchId,
    roundIndex: input.roundIndex ?? ids.roundIndex ?? header.roundNumber,
    file: input.file,
    header,
    players,
    attackerTeam: atk.value,
    duration,
    phases,
    mapKey: mapByWorldId(header.worldId)?.key,
    site: site || undefined,
    events,
    clock,
    tracks,
    devices,
    weapons,
    health,
    loadouts,
    misc,
    scoreboard,
    diagnostics: { warnings: [], decoders: reports },
  };
  const plainWarnings: string[] = [];
  const out = plainify(round, plainWarnings);
  for (const w of plainWarnings) warn(w);
  const phaseNote = Object.entries(sources)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  out.diagnostics.decoders.assembly = {
    ok: true,
    ms: round1(performance.now() - t0),
    note: `attackers=${atk.source} ${phaseNote} roundEnd=${end.source}`,
  };
  out.diagnostics.warnings = capWarnings(warnings);
  return out;
}
