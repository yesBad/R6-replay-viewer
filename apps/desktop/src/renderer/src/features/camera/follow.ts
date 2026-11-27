/**
 * Followed-player resolution shared by the fpv / device / follow3p controllers:
 *  - samples the followed player's view (ViewSampler) with the snapshot's life state
 *  - picks the device POV (drone / camera) when the player is viewing one
 *  - player switches → short blend, device enter/exit → cut (like the game)
 *  - death: killcam-style hold, then (while playing) auto-follow a teammate, else switch to free cam.
 *    When the round records who the player spectated after death (unit 03's optional
 *    `PlayerTrack.spectating`), that span decides both the target and the moment of the handover.
 */
import type { DeviceSnapshot, PlayerTrack, RoundData, SceneSnapshot, Settings, U64, Vec3 } from '@r6/shared';
import type { EngineContext } from '../engine/context';
import { playback } from '../playback/store';
import { castStatic } from './collide';
import type { CameraRig } from './rig';
import {
  CAMERA_TUNING,
  getViewSampler,
  type LifeState,
  type SampledView,
  type ViewSamplerOptions,
} from './sampler';

export type DevicePolicy = 'auto' | 'force' | 'never';

export interface FollowState {
  lastFollowed?: number;
  lastSource?: string;
  /** The followed player was seen alive (or inside the death hold) since the last seek / switch. */
  sawAlive: boolean;
  /** Death (`index:deathT`) already handed over to someone else. */
  handled?: string;
}

export function newFollowState(): FollowState {
  return { sawAlive: false };
}

/** Forget transitions (mode activation, seek, new round). */
export function resetFollow(st: FollowState, followed?: number): void {
  st.lastFollowed = followed;
  st.lastSource = undefined;
  st.sawAlive = false;
  st.handled = undefined;
}

export function samplerOptions(settings: Settings): ViewSamplerOptions {
  return { fovDeg: settings.camera.fovDeg, eyeSmoothingMs: settings.camera.eyeSmoothingMs };
}

export function lifeOf(snap: SceneSnapshot | null, index: number): LifeState | undefined {
  const p = snap?.players[index];
  return p ? { alive: p.alive, dbno: p.dbno, deadFor: p.deadFor } : undefined;
}

const CAMERA_LIKE = new Set(['drone', 'camera', 'blackEye']);

/**
 * Device the player looks through: the viewed one. With policy 'force' (device mode) it falls back to
 * the device they viewed most recently (`recent`, newest first) if it still exists, then to a drone or
 * Black Eye they own, never to other gadgets.
 */
export function deviceFor(
  snap: SceneSnapshot | null,
  index: number,
  viewing: string | undefined,
  policy: DevicePolicy,
  recent: readonly string[] = [],
): DeviceSnapshot | undefined {
  if (!snap || policy === 'never') return undefined;
  if (viewing) {
    const d = snap.devices.find((x) => x.entityId === viewing);
    if (d) return d;
  }
  if (policy !== 'force') return undefined;
  for (const id of recent) {
    const d = snap.devices.find((x) => x.entityId === id && CAMERA_LIKE.has(x.kind));
    if (d) return d;
  }
  return snap.devices.find(
    (x) => x.owner === index && x.active && (x.kind === 'drone' || x.kind === 'blackEye'),
  );
}

/**
 * The (followed) player's own view at the engine's current time: pawn eye, DBNO or death cam, no device
 * POV. `feet` is included, so overhead floor selection can use it instead of the (low) DBNO/dead eye.
 */
export function followedPawnView(ctx: EngineContext, index = ctx.followed): SampledView | null {
  const round = ctx.round;
  if (!round) return null;
  return getViewSampler(round).sample(
    index,
    ctx.time,
    samplerOptions(ctx.settings),
    lifeOf(ctx.snapshot, index),
  );
}

/**
 * Who the player spectated after death (unit 03, optional on `PlayerTrack`). Read structurally so this
 * unit compiles with or without that additive contract field.
 */
export interface SpectatingSpan {
  start: number;
  end?: number;
  playerIndex?: number;
  playerId: U64;
}

export function spectatingSpans(round: RoundData, index: number): SpectatingSpan[] {
  const tr = round.tracks.find((x) => x?.playerIndex === index) as
    | (PlayerTrack & { spectating?: SpectatingSpan[] })
    | undefined;
  return tr?.spectating ?? [];
}

/** Player index spectated at t (from `PlayerTrack.spectating`), if recorded. */
export function spectatingAt(round: RoundData, index: number, t: number): number | undefined {
  const s = spectatingSpans(round, index).find((x) => t >= x.start && (x.end === undefined || t < x.end));
  if (!s) return undefined;
  if (s.playerIndex !== undefined) return s.playerIndex;
  return round.players.find((p) => p.playerId === s.playerId)?.index;
}

/** Shortest death cam (s) even when the recording switched to spectating immediately. */
export const DEATH_MIN_HOLD = 0.8;

/**
 * When to leave the death cam: the start of the first recorded spectating span after the death (at
 * least DEATH_MIN_HOLD later), else deathT + CAMERA_TUNING.deathHold.
 */
export function handoverTime(round: RoundData, index: number, deathT: number): number {
  const next = spectatingSpans(round, index)
    .filter((s) => (s.end === undefined || s.end > deathT) && s.start <= deathT + 15)
    .sort((a, b) => a.start - b.start)[0];
  if (next) return Math.max(next.start, deathT + DEATH_MIN_HOLD);
  return deathT + CAMERA_TUNING.deathHold;
}

/**
 * Who to watch after `index` died: the recorded spectate target (unit 03), else the teammate whose pawn
 * they view (possession), else the nearest alive teammate, else their killer if alive.
 * undefined → nobody left (free cam).
 */
export function spectateTarget(
  ctx: Pick<EngineContext, 'round' | 'snapshot'> & { time?: number },
  index: number,
  viewing: string | undefined,
  killer: number | undefined,
): number | undefined {
  const snap = ctx.snapshot;
  const round = ctx.round;
  if (!snap || !round) return undefined;
  const me = snap.players[index];
  if (!me) return undefined;
  const ok = (i: number) => {
    const p = snap.players[i];
    return !!p && i !== index && p.alive && p.present;
  };
  const recorded = spectatingAt(round, index, ctx.time ?? snap.t);
  if (recorded !== undefined && ok(recorded)) return recorded;
  if (viewing) {
    for (const tr of round.tracks) {
      if (tr?.presence.some((s) => s.pawnEntityId === viewing) && ok(tr.playerIndex)) return tr.playerIndex;
    }
  }
  let best: number | undefined;
  let bestD = Number.POSITIVE_INFINITY;
  for (const p of snap.players) {
    if (p.teamIndex !== me.teamIndex || !ok(p.index)) continue;
    const d = Math.hypot(p.pos[0] - me.pos[0], p.pos[1] - me.pos[1], p.pos[2] - me.pos[2]);
    if (d < bestD) {
      bestD = d;
      best = p.index;
    }
  }
  if (best !== undefined) return best;
  if (killer !== undefined && ok(killer)) return killer;
  return undefined;
}

/** The followed player's view this frame, with transitions applied to the rig. */
export function resolveFollowView(
  ctx: EngineContext,
  st: FollowState,
  rig: CameraRig,
  policy: DevicePolicy,
): SampledView | null {
  const round = ctx.round;
  if (!round) return null;
  const sampler = getViewSampler(round);
  const index = ctx.followed;
  const opts = samplerOptions(ctx.settings);
  const life = lifeOf(ctx.snapshot, index);
  const pawn = sampler.sample(index, ctx.time, opts, life);
  if (!pawn) return null;
  const recent = policy === 'force' ? sampler.viewedBefore(index, ctx.time) : [];
  const device = deviceFor(ctx.snapshot, index, pawn.viewing, policy, recent);
  const v = device ? sampler.sampleDevice(index, ctx.time, device, opts, life) : pawn;
  // a dead player watching cameras is not handed over, whatever this mode renders
  const watching = device ?? deviceFor(ctx.snapshot, index, pawn.viewing, 'auto');

  const source = device ? `device:${device.entityId}` : 'pawn';
  if (st.lastFollowed === undefined) st.lastFollowed = index;
  if (index !== st.lastFollowed) {
    rig.blendPlayerSwitch(v.eye);
    st.lastFollowed = index;
    st.sawAlive = false;
  } else if (st.lastSource !== undefined && st.lastSource !== source) {
    rig.cut();
  }
  st.lastSource = source;

  const dead = pawn.mode === 'dead';
  const handover = dead ? handoverTime(round, index, pawn.deathT ?? ctx.time - (pawn.deadFor ?? 0)) : 0;
  if (!dead || ctx.time < handover) st.sawAlive = true;
  if (dead && !watching && st.sawAlive && ctx.playing && ctx.time >= handover) {
    const key = `${index}:${pawn.deathT ?? ''}`;
    if (st.handled !== key) {
      st.handled = key;
      const next = spectateTarget(ctx, index, pawn.viewing, pawn.killer);
      // after this frame: store updates re-enter the engine (camera mode / followed subscriptions)
      queueMicrotask(() => {
        if (next !== undefined) playback.follow(next);
        else playback.setCameraMode('free');
      });
    }
  }
  return v;
}

/** Eye with the lean offset pulled back from walls (the game never lets a lean clip a wall). */
export function leanClampedEye(
  ctx: Pick<EngineContext, 'raycast'>,
  v: Pick<SampledView, 'eye' | 'leanOffset'>,
  cast: (o: Vec3, d: Vec3, m: number) => { distance: number } | null = (o, d, m) => castStatic(ctx, o, d, m),
): Vec3 {
  const o = v.leanOffset;
  const len = Math.hypot(o[0], o[1], o[2]);
  if (len < 0.02) return v.eye;
  const base: Vec3 = [v.eye[0] - o[0], v.eye[1] - o[1], v.eye[2] - o[2]];
  const dir: Vec3 = [o[0] / len, o[1] / len, o[2] / len];
  const margin = 0.12;
  const hit = cast(base, dir, len + margin);
  if (!hit) return v.eye;
  const k = Math.max(0, Math.min(len, hit.distance - margin));
  return [base[0] + dir[0] * k, base[1] + dir[1] * k, base[2] + dir[2] * k];
}
