/**
 * Pure HUD view models derived from `RoundData` + `SceneSnapshot` (no React). Every model is plain data so
 * `useStable` can deep-compare it and the memoised HUD components re-render only when what they show
 * changes (the snapshot itself changes ~10x per second).
 */
import {
  type CameraMode,
  type DeviceKind,
  type KillEvent,
  lowerIndex,
  type OperatorRef,
  type PlayerSnapshot,
  type RoundData,
  type RoundEndEvent,
  type SceneSnapshot,
  sampleStep,
  sampleTrack,
  type TeamIndex,
} from '@r6/shared';

/** Siege defuser timer (seconds from plant completion to detonation). */
export const DEFUSER_SECONDS = 45;
/** Action-phase length used when the replay has no clock track. */
export const ACTION_SECONDS = 180;
/** Seconds a kill-feed row stays on screen; the last `KILLFEED_FADE` seconds fade out. */
export const KILLFEED_TTL = 6;
export const KILLFEED_FADE = 1.2;
export const KILLFEED_MAX = 5;

export type LifeState = 'alive' | 'dbno' | 'dead';
export type Side = 'attack' | 'defense';
export type DeviceView = 'drone' | 'camera' | 'device';
export type RoundEndReason = NonNullable<RoundEndEvent['reason']>;

// ───────────────────────────── per-round index (cached) ─────────────────────────────

export interface RoundIndex {
  /** Kill events sorted by time. */
  kills: KillEvent[];
  killTimes: Float64Array;
  /** Time the defuser plant completed. */
  plantAt?: number;
  roundEnd?: RoundEndEvent;
  sides: [Side | undefined, Side | undefined];
  deviceKind: Map<string, DeviceKind>;
  maxMagazine: Map<string, number>;
  /** Weapon name from the loadout (first item) by player index. */
  loadoutWeapon: Map<number, string>;
}

const indexCache = new WeakMap<RoundData, RoundIndex>();

function teamSides(round: RoundData): [Side | undefined, Side | undefined] {
  if (round.attackerTeam === 0 || round.attackerTeam === 1)
    return round.attackerTeam === 0 ? ['attack', 'defense'] : ['defense', 'attack'];
  const votes = [0, 0];
  for (const p of round.players) {
    if (p.operator.side === 'attacker') votes[p.teamIndex] += 1;
    else if (p.operator.side === 'defender') votes[p.teamIndex] -= 1;
  }
  const side = (v: number): Side | undefined => (v > 0 ? 'attack' : v < 0 ? 'defense' : undefined);
  return [side(votes[0]), side(votes[1])];
}

export function roundIndex(round: RoundData): RoundIndex {
  let idx = indexCache.get(round);
  if (idx) return idx;
  const kills: KillEvent[] = [];
  let plantAt = round.phases.plantAt;
  let roundEnd: RoundEndEvent | undefined;
  for (const e of round.events) {
    if (e.kind === 'kill') kills.push(e);
    else if (e.kind === 'plant' && e.phase === 'complete' && plantAt === undefined) plantAt = e.t;
    else if (e.kind === 'roundEnd' && !roundEnd) roundEnd = e;
  }
  kills.sort((a, b) => a.t - b.t);
  const deviceKind = new Map<string, DeviceKind>();
  for (const d of round.devices) deviceKind.set(d.entityId, d.kind);
  const maxMagazine = new Map<string, number>();
  for (const w of round.weapons) {
    let m = 0;
    for (let i = 0; i < w.magazine.length; i++) if (w.magazine[i] > m) m = w.magazine[i];
    maxMagazine.set(w.entityId, m);
  }
  const loadoutWeapon = new Map<number, string>();
  for (const l of round.loadouts) {
    const name = l.items.find((it) => it.name)?.name;
    if (l.playerIndex !== undefined && name) loadoutWeapon.set(l.playerIndex, name);
  }
  idx = {
    kills,
    killTimes: Float64Array.from(kills, (k) => k.t),
    plantAt,
    roundEnd,
    sides: teamSides(round),
    deviceKind,
    maxMagazine,
    loadoutWeapon,
  };
  indexCache.set(round, idx);
  return idx;
}

/** Kills (newest last) with `t - k.t < windowSec` and `k.t <= t`. */
export function killsBefore(round: RoundData, t: number, windowSec = Number.POSITIVE_INFINITY): KillEvent[] {
  const idx = roundIndex(round);
  const out: KillEvent[] = [];
  for (let i = lowerIndex(idx.killTimes, t); i >= 0; i--) {
    const k = idx.kills[i];
    if (t - k.t >= windowSec) break;
    out.push(k);
  }
  return out.reverse();
}

/** A kill credited to the killer: not a team kill, not a suicide / environment death. */
export function creditedKill(k: KillEvent): boolean {
  return k.killer !== undefined && k.killer !== k.victim && !k.teamkill;
}

/** Credited kills per player index up to t (same rule everywhere: caster cards and scoreboard). */
export function killCounts(round: RoundData, t: number): Map<number, number> {
  const out = new Map<number, number>();
  for (const k of killsBefore(round, t))
    if (creditedKill(k) && k.killer !== undefined) out.set(k.killer, (out.get(k.killer) ?? 0) + 1);
  return out;
}

/** True once the round is decided (roundEnd event, or the end phase when there is none). */
export function roundDecided(round: RoundData, t: number): boolean {
  const end = roundIndex(round).roundEnd;
  return (end !== undefined && t >= end.t) || t >= round.phases.end;
}

// ───────────────────────────── shared helpers ─────────────────────────────

export function lifeState(p: Pick<PlayerSnapshot, 'alive' | 'dbno'>): LifeState {
  return !p.alive ? 'dead' : p.dbno ? 'dbno' : 'alive';
}

/** Health as a 0..1 fraction plus the number to print. `hp` may be normalised (0..1) or raw (0..125). */
export function healthOf(p: Pick<PlayerSnapshot, 'alive' | 'dbno' | 'hp'>): { frac: number; text: string } {
  if (!p.alive) return { frac: 0, text: '0' };
  const hp = p.hp;
  if (hp === undefined || !Number.isFinite(hp)) return { frac: p.dbno ? 0.25 : 1, text: '—' };
  if (hp <= 1.0001) {
    const frac = Math.max(0, Math.min(1, hp));
    return { frac, text: String(Math.round(frac * 100)) };
  }
  return { frac: Math.max(0, Math.min(1, hp / 100)), text: String(Math.round(hp)) };
}

/** Team display name, falling back to the game's "Blue" / "Orange". */
export function teamLabel(names: readonly string[] | undefined, team: TeamIndex): string {
  return names?.[team]?.trim() || (team === 0 ? 'Blue' : 'Orange');
}

export function teamName(round: RoundData, team: TeamIndex): string {
  return teamLabel(round.header.teamNames, team);
}

export function roundLabel(round: RoundData): string {
  return `Round ${round.header.roundNumber + 1}`;
}

export const REASON_LABEL: Record<RoundEndReason, string> = {
  elimination: 'Elimination',
  time: 'Time expired',
  defuse: 'Defuser disabled',
  detonate: 'Defuser detonated',
  surrender: 'Surrender',
  other: 'Round over',
};

function deviceView(kind: DeviceKind | undefined): DeviceView {
  return kind === 'drone' ? 'drone' : kind === 'camera' || kind === 'blackEye' ? 'camera' : 'device';
}

export const DEVICE_LABEL: Record<DeviceView, string> = {
  drone: 'Viewing drone',
  camera: 'Viewing camera',
  device: 'Viewing device',
};

function viewingOf(round: RoundData, snap: SceneSnapshot, p: PlayerSnapshot): DeviceView | undefined {
  if (!p.viewing || !p.alive) return undefined;
  const live = snap.devices.find((d) => d.entityId === p.viewing)?.kind;
  return deviceView(live ?? roundIndex(round).deviceKind.get(p.viewing));
}

// ───────────────────────────── clock ─────────────────────────────

export type ClockMode =
  | 'prep'
  | 'action'
  | 'planting'
  | 'defuser'
  | 'defusing'
  | 'defused'
  | 'detonated'
  | 'end';

export interface ClockModel {
  mode: ClockMode;
  /** Remaining whole seconds as displayed (rounded up like `formatClock`; undefined = unknown). */
  seconds?: number;
  urgent: boolean;
  label: string;
}

/** Remaining defuser seconds at t: the clock track when it is in its post-plant phase, else 45 s from plant. */
export function defuserRemaining(round: RoundData, t: number): number | undefined {
  const c = round.clock;
  if (c?.t.length && sampleStep(c.t, c.phase, t) === 2) {
    const out = [0];
    sampleTrack(c.t, c.remaining, 1, t, out);
    return Math.max(0, out[0]);
  }
  const plantAt = roundIndex(round).plantAt;
  if (plantAt === undefined || t < plantAt) return undefined;
  return Math.max(0, Math.min(DEFUSER_SECONDS, DEFUSER_SECONDS - (t - plantAt)));
}

function roundClock(round: RoundData, snap: SceneSnapshot): number | undefined {
  if (snap.clock !== undefined && Number.isFinite(snap.clock)) return Math.max(0, snap.clock);
  const a = round.phases.actionStart;
  if (a === undefined) return undefined;
  return snap.t < a ? a - snap.t : Math.max(0, ACTION_SECONDS - (snap.t - a));
}

export function clockModel(round: RoundData, snap: SceneSnapshot): ClockModel {
  const m = clockModelRaw(round, snap);
  // Quantise to the displayed second so the model only changes when the digits do.
  if (m.seconds !== undefined) m.seconds = Number.isFinite(m.seconds) ? Math.ceil(m.seconds) : undefined;
  return m;
}

function clockModelRaw(round: RoundData, snap: SceneSnapshot): ClockModel {
  const st = snap.defuser.state;
  if (st === 'planted' || st === 'defusing') {
    const s = defuserRemaining(round, snap.t) ?? snap.clock;
    return {
      mode: st === 'defusing' ? 'defusing' : 'defuser',
      seconds: s,
      urgent: s !== undefined && s <= 10,
      label: st === 'defusing' ? 'Disabling defuser' : 'Defuser planted',
    };
  }
  if (st === 'defused' || st === 'detonated') {
    const at = snap.defuser.since ?? snap.t;
    return {
      mode: st,
      seconds: st === 'detonated' ? 0 : defuserRemaining(round, at),
      urgent: false,
      label: st === 'defused' ? 'Defuser disabled' : 'Defuser detonated',
    };
  }
  const seconds = roundClock(round, snap);
  if (snap.phase === 'end') return { mode: 'end', seconds, urgent: false, label: 'Round over' };
  if (snap.phase === 'prep') return { mode: 'prep', seconds, urgent: false, label: 'Preparation phase' };
  if (st === 'planting')
    return {
      mode: 'planting',
      seconds,
      urgent: seconds !== undefined && seconds <= 10,
      label: 'Planting defuser',
    };
  return { mode: 'action', seconds, urgent: seconds !== undefined && seconds <= 10, label: '' };
}

// ───────────────────────────── top bar ─────────────────────────────

export interface SlotModel {
  index: number;
  team: TeamIndex;
  name: string;
  operator: OperatorRef;
  state: LifeState;
  followed: boolean;
}

export interface TopBarModel {
  scores: [number, number];
  clock: ClockModel;
  round: string;
  sides: [Side | undefined, Side | undefined];
  teamNames: [string, string];
  teams: [SlotModel[], SlotModel[]];
  winner?: { team: TeamIndex; name: string; reason: string };
}

/** Scores as shown in game: they tick over when the round is decided (roundEnd), not at the last frame. */
export function displayScores(round: RoundData, snap: SceneSnapshot): [number, number] {
  const fin = round.header.finalScores;
  if (roundDecided(round, snap.t) && fin?.length === 2) return [fin[0], fin[1]];
  return [snap.scores[0], snap.scores[1]];
}

export function topBarModel(round: RoundData, snap: SceneSnapshot, followed: number): TopBarModel {
  const idx = roundIndex(round);
  const teams: [SlotModel[], SlotModel[]] = [[], []];
  for (const p of snap.players)
    teams[p.teamIndex === 1 ? 1 : 0].push({
      index: p.index,
      team: p.teamIndex,
      name: p.name,
      operator: p.operator,
      state: lifeState(p),
      followed: p.index === followed,
    });
  const end = idx.roundEnd;
  const winner =
    end && end.winnerTeam !== undefined && snap.t >= end.t
      ? {
          team: end.winnerTeam,
          name: teamName(round, end.winnerTeam),
          reason: end.reason ? REASON_LABEL[end.reason] : '',
        }
      : undefined;
  return {
    scores: displayScores(round, snap),
    clock: clockModel(round, snap),
    round: roundLabel(round),
    sides: idx.sides,
    teamNames: [teamName(round, 0), teamName(round, 1)],
    teams,
    winner,
  };
}

// ───────────────────────────── kill feed ─────────────────────────────

export interface FeedPlayer {
  index: number;
  name: string;
  team: TeamIndex;
}

export interface KillRowModel {
  id: string;
  t: number;
  killer?: FeedPlayer;
  victim: FeedPlayer;
  weapon?: string;
  /** The replay's weapon hash: the uid of the game's kill-feed icon (unit 150, ./weaponIcons.ts). */
  weaponHash?: string;
  headshot: boolean;
  teamkill: boolean;
  /** No killer or killer = victim. */
  suicide: boolean;
  /** The followed player is the killer or the victim. */
  mine: boolean;
  /** 0..1 in 0.1 steps (rows fade during the last KILLFEED_FADE seconds). */
  opacity: number;
}

function feedPlayer(round: RoundData, i: number | undefined): FeedPlayer | undefined {
  const p = i === undefined ? undefined : round.players[i];
  return p ? { index: p.index, name: p.name, team: p.teamIndex } : undefined;
}

export function killFeedModel(round: RoundData, t: number, followed: number): KillRowModel[] {
  const rows: KillRowModel[] = [];
  for (const k of killsBefore(round, t, KILLFEED_TTL).slice(-KILLFEED_MAX)) {
    const victim = feedPlayer(round, k.victim);
    if (!victim) continue;
    const killer = k.killer === k.victim ? undefined : feedPlayer(round, k.killer);
    const age = t - k.t;
    const fade = Math.min(1, Math.max(0, (KILLFEED_TTL - age) / KILLFEED_FADE));
    rows.push({
      id: `${k.t}:${k.victim}:${k.killer ?? '-'}`,
      t: k.t,
      killer,
      victim,
      weapon: k.weaponName,
      weaponHash: k.weaponHash,
      headshot: k.headshot,
      teamkill: k.teamkill && !!killer,
      suicide: !killer,
      mine: k.victim === followed || k.killer === followed,
      opacity: Math.round(fade * 10) / 10,
    });
  }
  return rows;
}

// ───────────────────────────── caster cards ─────────────────────────────

export interface CardModel {
  index: number;
  team: TeamIndex;
  name: string;
  operator: OperatorRef;
  state: LifeState;
  /** 0..1 rounded to 0.01. */
  hp: number;
  hpText: string;
  kills: number;
  followed: boolean;
  viewing?: DeviceView;
  objective?: 'planting' | 'defusing';
}

export function casterCardsModel(round: RoundData, snap: SceneSnapshot, followed: number): CardModel[] {
  const kills = killCounts(round, snap.t);
  const d = snap.defuser;
  return snap.players.map((p) => {
    const h = healthOf(p);
    return {
      index: p.index,
      team: p.teamIndex,
      name: p.name,
      operator: p.operator,
      state: lifeState(p),
      hp: Math.round(h.frac * 100) / 100,
      hpText: h.text,
      kills: kills.get(p.index) ?? 0,
      followed: p.index === followed,
      viewing: viewingOf(round, snap, p),
      objective:
        d.player === p.index && p.alive && (d.state === 'planting' || d.state === 'defusing')
          ? d.state
          : undefined,
    };
  });
}

// ───────────────────────────── first-person HUD ─────────────────────────────

export interface FpvModel {
  index: number;
  team: TeamIndex;
  name: string;
  operator: OperatorRef;
  state: LifeState;
  hp: number;
  hpText: string;
  weapon?: { name?: string; magazine?: number; reserve?: number; low: boolean };
  /** 0 stand, 1 crouch, 2 prone. */
  stance: 0 | 1 | 2;
  /** 0 none, 1 left, 2 right. */
  lean: 0 | 1 | 2;
  ads: boolean;
  scoped: boolean;
  viewing?: DeviceView;
  killedBy?: { name: string; team: TeamIndex; headshot: boolean };
}

const clampStep = (v: number): 0 | 1 | 2 => (v === 1 ? 1 : v === 2 ? 2 : 0);

export function fpvModel(round: RoundData, snap: SceneSnapshot, followed: number): FpvModel | undefined {
  const p = snap.players[followed];
  if (!p) return undefined;
  const idx = roundIndex(round);
  const h = healthOf(p);
  let weapon: FpvModel['weapon'];
  const w = p.weapon;
  const name = w?.name ?? idx.loadoutWeapon.get(p.index);
  if (w || name) {
    const max = w?.entityId ? (idx.maxMagazine.get(w.entityId) ?? 0) : 0;
    const mag = w?.magazine;
    weapon = {
      name,
      magazine: mag,
      reserve: w?.reserve,
      low: mag !== undefined && max > 0 && mag <= Math.max(1, Math.round(max * 0.2)),
    };
  }
  let killedBy: FpvModel['killedBy'];
  if (!p.alive) {
    const k = killsBefore(round, snap.t)
      .filter((x) => x.victim === p.index)
      .pop();
    const killer = k?.killer !== undefined && k.killer !== p.index ? round.players[k.killer] : undefined;
    if (k && killer) killedBy = { name: killer.name, team: killer.teamIndex, headshot: k.headshot };
  }
  return {
    index: p.index,
    team: p.teamIndex,
    name: p.name,
    operator: p.operator,
    state: lifeState(p),
    hp: Math.round(h.frac * 100) / 100,
    hpText: h.text,
    weapon,
    stance: clampStep(p.stance),
    lean: clampStep(p.lean),
    ads: p.alive && p.zoom < 0.98,
    scoped: p.alive && p.zoom < 0.5,
    viewing: viewingOf(round, snap, p),
    killedBy,
  };
}

/** Camera modes that look through (or over the shoulder of) the followed pawn. */
export function isPawnView(mode: CameraMode): boolean {
  return mode === 'fpv' || mode === 'follow3p' || mode === 'device';
}

export interface CrosshairModel {
  visible: boolean;
  /** Half-gap in px (spreads with movement speed). */
  gap: number;
  /** Aiming down sights (third person only; first person hides the crosshair): a dot instead of the cross. */
  ads: boolean;
}

export function crosshairModel(snap: SceneSnapshot, followed: number, mode: CameraMode): CrosshairModel {
  const p = snap.players[followed];
  const ads = !!p && p.zoom < 0.98;
  // first person: aiming down sights looks through the weapon's own sight (unit 55 draws its reticle), so
  // the HUD crosshair goes away as in the game; third person keeps a dot (no sight to look through)
  const visible =
    !!p &&
    (mode === 'fpv' || mode === 'follow3p') &&
    p.alive &&
    !p.viewing &&
    !(p.zoom < 0.5) &&
    !(mode === 'fpv' && ads);
  const gap = Math.round(4 + Math.min(10, Math.max(0, (p?.speed ?? 0) * 1.6)));
  return { visible, gap: visible ? gap : 0, ads: visible && ads };
}
