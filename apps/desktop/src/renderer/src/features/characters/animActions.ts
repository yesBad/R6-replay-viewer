/**
 * Deaths, DBNO and revive from the game's clips (unit 51; library version 3, see
 * packages/forge/src/animation/actions.ts). Every pose is a pure function of replay time.
 *
 * Death: the game's death machine picks a clip by HitReaction_DamageType / _Context (cause),
 * PawnPosture_Posture_Type (stance), PawnSpeed_CachedHighSpeed + PawnRotation_Move_yaw (moving forward /
 * backward, fast / slow), HitReaction_HitSide (front / back / left / right) and HitReaction_HitZone (body
 * part). The replay gives the equivalents at the kill time: the kill weapon (shotgun class, explosive
 * gadget names, a melee hit on the victim at the kill → cause), the victim's stance, speed and travel
 * heading, the killer's position (→ hit side) and `headshot` (→ zone head; other zones are not recorded,
 * so non-headshots take the standing UpperBody / crouched Chest groups). Lying deaths take the Prone clip,
 * a player finished while down the Incapacitated Back clip (which starts on the DBNO idle pose). The game
 * picks among a state's clips at random (equal weights); the viewer prefers the variants that land
 * away from the killer (measured `fall` heading) and picks among them by a stable hash of the kill. The
 * clip blends in over 0.2 s from the live pose and holds its last frame (the clips end on the ground);
 * the weapon rides the right hand for 0.3 s, then drops beside the final hand (procedural). The melee
 * DefaultDeath ends standing (the game's ragdoll lead-in), so it stays unit 49's clip + procedural fall.
 *
 * DBNO: from the replay's `dbno` event the Entry_Oriented clip of the stance the player was in (one of
 * five variants by hash; each ends on the DBNO idle pose), then Idle_BackLt and the four Nav_BackLt crawl
 * states by the replay's travel heading (switched at ±45° / ±135° as the game's DBNO machine does). The
 * crawl clips are authored in place and their travel is not measurable (the body slides), so they loop on
 * replay time, faded in with speed. Revive: the revived
 * player's Back_Pose clip, aligned so its phase-3 marker falls on the `revive` event (the replay records
 * only the completion), blended in from the idle, then out into the live pose at its end.
 */
import { weaponByHash, weaponType } from '@r6/game-data';
import type {
  AnimActionClip,
  AnimClipData,
  AnimDeathCause,
  AnimDeathClip,
  AnimDeathPosture,
  AnimHitSide,
  AnimLibrary,
  KillEvent,
  Quat,
  RoundData,
  Vec3,
} from '@r6/shared';
import { lowerIndex, sampleQuat, sampleStep, yawPitchFromQuat } from '@r6/shared';
import { type AnimLibraryStore, type ClipSkeleton, clipCanonDeltas, clipSkeleton } from './anim';
import { type ClipSampleRef, directionWeights, sampleBlend, sizeRatio } from './animLoco';
import { attackerDirection, velocityAt } from './drive';
import {
  clamp,
  type Delta,
  deltaApply,
  qconj,
  qmul,
  qrot,
  qslerp,
  qy,
  qz,
  smoothstep,
  unrotateYaw,
  vadd,
  vlerp,
  vsub,
} from './math3';
import type { RigInput, RigPose } from './rig';
import { blendPose } from './rig';
import { B, type RigSkeleton } from './skeleton';
import { dbnoSince, lastAtOrBefore, type RoundTimeline } from './timeline';

const wrapDeg = (d: number) => {
  const w = ((((d + 180) % 360) + 360) % 360) - 180;
  return w === -180 ? 180 : w;
};
const DEG = 180 / Math.PI;

// ── death selection ──

export interface DeathInfo {
  /** Kill time (s). */
  t: number;
  cause: AnimDeathCause;
  posture: AnimDeathPosture;
  /** Side the killer was on (undefined: no killer position). */
  side?: AnimHitSide;
  headshot: boolean;
  /** Planar speed (m/s) and body-frame travel heading (deg, 0 forward, +90 right) at the kill. */
  speed: number;
  moveYaw: number;
  /** Body-frame heading (deg) away from the killer (undefined: no killer position). */
  away?: number;
  seed: number;
}

/** Kill weapons that play the Explosion branch (gadget kills; gas and other gadgets stay bullets). */
const EXPLOSIVE = /NITRO|IMPACT|FRAG|GRENADE|CHARGE|CLAYMORE|DENIAL|\bC4\b|EXPLOSIVE|BREACH|MINE|CLUSTER/;

/** Death-machine cause of a kill (`melee`: the victim took a melee hit from the killer at the kill). */
export function killCause(k: Pick<KillEvent, 'weaponHash' | 'weaponName'>, melee: boolean): AnimDeathCause {
  if (melee) return 'melee';
  const w = k.weaponHash !== undefined ? weaponByHash(k.weaponHash) : undefined;
  const name = (k.weaponName ?? w?.name ?? '').toUpperCase();
  if (w?.class === 'shotgun' || weaponType(name)?.class === 'shotgun') return 'shotgun';
  if (name && !/GAS/.test(name) && EXPLOSIVE.test(name) && !weaponType(name)) return 'explosion';
  return 'bullet';
}

/** Hit side of a body-frame attacker direction (rad; 0 in front, +π/2 right). */
export function hitSide(phi: number): AnimHitSide {
  const a = Math.abs(phi);
  if (a <= Math.PI / 4) return 'front';
  if (a >= (3 * Math.PI) / 4) return 'back';
  return phi > 0 ? 'right' : 'left';
}

const infoCache = new WeakMap<RoundData, Map<number, DeathInfo | null>>();

/** What the death machine would see at a victim's kill (cached per round and victim; null: no kill event). */
export function deathInfo(round: RoundData, tl: RoundTimeline, victim: number): DeathInfo | null {
  let m = infoCache.get(round);
  if (!m) {
    m = new Map();
    infoCache.set(round, m);
  }
  const hit = m.get(victim);
  if (hit !== undefined) return hit;
  const k = tl.deathBy.get(victim);
  const tr = round.tracks[victim];
  let out: DeathInfo | null = null;
  if (k && tr) {
    const pt = tl.players[victim];
    const q: Quat = [0, 0, 0, 1];
    const yaw = tr.bodyT.length
      ? yawPitchFromQuat(sampleQuat(tr.bodyT, tr.bodyQ, k.t - 0.05, q) ?? q).yaw
      : 0;
    const stance = tr.view?.t.length ? (sampleStep(tr.view.t, tr.view.stance, k.t - 0.05) ?? 0) : 0;
    const down = pt ? dbnoSince(pt, k.t - 1e-3) !== undefined : false;
    const posture: AnimDeathPosture = down
      ? 'dbno'
      : stance === 2
        ? 'prone'
        : stance === 1
          ? 'crouch'
          : 'stand';
    const v = velocityAt(round, victim, k.t - 0.02) ?? [0, 0];
    const local = unrotateYaw([v[0], v[1], 0], yaw);
    const speed = Math.hypot(v[0], v[1]);
    const killer = k.killer !== undefined && k.killer !== victim ? k.killer : undefined;
    const melee =
      killer !== undefined && !!pt?.meleeHits.some((h) => h.from === killer && Math.abs(h.t - k.t) <= 0.5);
    let side: AnimHitSide | undefined;
    let away: number | undefined;
    if (killer !== undefined && round.tracks[killer]?.t.length) {
      const phi = attackerDirection(round, killer, victim, k.t, yaw);
      side = hitSide(phi);
      away = wrapDeg(phi * DEG + 180);
    }
    out = {
      t: k.t,
      cause: killCause(k, melee),
      posture,
      side,
      headshot: !!k.headshot,
      speed,
      moveYaw: speed > 0.05 ? Math.atan2(local[0], local[1]) * DEG : 0,
      away,
      seed: (Math.imul(victim + 1, 2654435761) ^ Math.round(k.t * 1000)) >>> 0,
    };
  }
  m.set(victim, out);
  return out;
}

/** Candidate clips of the death machine for a kill (the game's branch); empty when the library has none. */
export function deathCandidates(lib: AnimLibrary, info: DeathInfo): AnimDeathClip[] {
  const D = lib.deaths ?? [];
  if (!D.length) return [];
  if (info.posture === 'dbno') return D.filter((d) => d.posture === 'dbno' && d.side === 'back');
  if (info.posture === 'prone' || info.posture === 'proneBack')
    return D.filter((d) => d.posture === info.posture && !d.cause);
  if (info.cause === 'melee') return D.filter((d) => d.cause === 'melee');
  if (info.cause === 'explosion' || info.cause === 'shotgun') {
    const c = D.filter((d) => d.cause === info.cause);
    const s = info.side ? c.filter((d) => d.side === info.side) : c;
    return s.length ? s : c;
  }
  const bullets = D.filter((d) => d.cause === 'bullet');
  const p = lib.deathParams;
  if (p && info.speed >= p.moving) {
    const motion = Math.abs(info.moveYaw) > p.backward ? 'backward' : info.speed >= p.fast ? 'fast' : 'slow';
    const c = bullets.filter((d) => d.motion === motion);
    if (c.length) return c;
  }
  const posture = info.posture === 'crouch' ? 'crouch' : 'stand';
  const zone = info.headshot ? 'head' : posture === 'crouch' ? 'chest' : 'upperBody';
  const still = bullets.filter((d) => d.motion === 'still' && d.posture === posture && d.zone === zone);
  if (posture === 'crouch' && info.side) {
    const s = still.filter((d) => d.side === info.side);
    if (s.length) return s;
  }
  return still;
}

/** Degrees within which a variant counts as landing as far from the killer as the best one. */
export const AWAY_SLACK = 35;

/**
 * The variant to play: among the candidates landing nearest to `away` (within AWAY_SLACK of the best),
 * the one the kill's hash picks; without a killer position, the hash over all candidates.
 */
export function pickVariant<T extends { fall: number }>(
  cands: readonly T[],
  away: number | undefined,
  seed: number,
): T | undefined {
  if (!cands.length) return undefined;
  let pool = cands;
  if (away !== undefined) {
    const off = cands.map((c) => Math.abs(wrapDeg(c.fall - away)));
    const best = Math.min(...off);
    pool = cands.filter((_, i) => off[i] <= best + AWAY_SLACK);
  }
  return pool[seed % pool.length];
}

const selCache = new WeakMap<DeathInfo, { lib: AnimLibrary; sel: AnimDeathClip | null }>();

/** The death clip for a kill (cached per kill and library). */
export function selectDeath(lib: AnimLibrary, info: DeathInfo): AnimDeathClip | undefined {
  const c = selCache.get(info);
  if (c && c.lib === lib) return c.sel ?? undefined;
  const sel = pickVariant(deathCandidates(lib, info), info.away, info.seed) ?? null;
  selCache.set(info, { lib, sel });
  if (sel)
    actionStats.choices.set(`${info.t.toFixed(2)}`, {
      ...info,
      state: sel.state,
      fall: sel.fall,
      clip: sel.clip,
    });
  return sel ?? undefined;
}

// ── DBNO state ──

export interface DownState {
  /** Down event time (s). */
  t: number;
  /** Stance the player went down from (the Entry_Oriented posture). */
  posture: AnimDeathPosture;
  /** Revive completion (s), when the player is revived later. */
  revive?: number;
  seed: number;
}

const ENTRY_OF: Record<number, AnimDeathPosture> = { 0: 'stand', 1: 'crouch', 2: 'prone' };

/**
 * The DBNO state at t: the latest `dbno` event at or before t, its revive (the first `revive` after it)
 * and the posture before it; null when not down or the revive's get-up (`tail` s) is over.
 */
export function downStateAt(
  round: RoundData,
  tl: RoundTimeline,
  player: number,
  t: number,
  tail: number,
): DownState | null {
  const pt = tl.players[player];
  if (!pt?.dbno.length) return null;
  const d = lastAtOrBefore(pt.dbno, t);
  if (d === undefined) return null;
  const ri = lowerIndex(pt.revive, d - 1e-6) + 1;
  const r = ri < pt.revive.length ? pt.revive[ri] : undefined;
  if (r !== undefined && t > r + tail) return null;
  const view = round.tracks[player]?.view;
  const stance = view?.t.length ? (sampleStep(view.t, view.stance, d - 0.1) ?? 0) : 0;
  return {
    t: d,
    posture: ENTRY_OF[stance] ?? 'stand',
    revive: r,
    seed: (Math.imul(player + 7, 2246822519) ^ Math.round(d * 1000)) >>> 0,
  };
}

interface DownClips {
  entry: Map<AnimDeathPosture, AnimActionClip[]>;
  idle?: AnimActionClip;
  crawl: (AnimActionClip & { dir: number })[];
  revive?: AnimActionClip;
}

const downCache = new WeakMap<AnimLibrary, DownClips>();

export function downClips(lib: AnimLibrary): DownClips {
  let c = downCache.get(lib);
  if (c) return c;
  c = { entry: new Map(), crawl: [] };
  for (const a of lib.actions ?? []) {
    if (a.action === 'dbnoEntry' && a.posture) {
      const l = c.entry.get(a.posture) ?? [];
      l.push(a);
      c.entry.set(a.posture, l);
    } else if (a.action === 'dbnoIdle') c.idle ??= a;
    else if (a.action === 'dbnoCrawl' && a.dir !== undefined) c.crawl.push({ ...a, dir: a.dir });
    else if (a.action === 'revive') c.revive ??= a;
  }
  c.crawl.sort((x, y) => x.dir - y.dir);
  downCache.set(lib, c);
  return c;
}

/** Seconds of the revive clip after the revive event (phase 3 → end) plus the blend out. */
export function reviveTail(lib: AnimLibrary | null | undefined): number {
  const r = lib ? downClips(lib).revive : undefined;
  const info = r ? lib?.clips[r.clip] : undefined;
  if (!info) return 0.6;
  return Math.max(0, info.duration - reviveSync(info)) + REVIVE_OUT;
}

/** Seconds into the revive clip that fall on the revive event (its phase-3 marker). */
export function reviveSync(info: { duration: number; phases: number[] }): number {
  return info.phases[2] ?? info.duration * 0.7;
}

const ENTRY_IN = 0.15;
const REVIVE_IN = 0.4;
const REVIVE_OUT = 0.3;
const DEATH_IN = 0.2;
/**
 * A death clip that ends with the Hips above this (m) does not end on the ground: the melee DefaultDeath
 * (0.67 s stagger, Hips at 0.72 m) is the game's lead-in to its ragdoll, which unit 49's fall plays.
 */
const GROUND = 0.3;
const DROP_AT = 0.3;
const DROP_TIME = 0.4;
const CRAWL_FROM = 0.1;
const CRAWL_FULL = 0.35;
/** Crossfade (deg) either side of a crawl state switch; the game's transition blend is not decoded. */
const SECTOR_BAND = 10;

/**
 * The DBNO crawl state at heading `dir` (deg): the game switches between its four Nav_BackLt states on
 * PawnRotation_Move_yaw at ±45° / ±135°, the midpoints between the clips' directions, rather than blending
 * neighbours; a ±`band` crossfade around each switch stands in for the transition blend.
 */
export function sectorWeights<T extends { dir: number }>(
  clips: readonly T[],
  dir: number,
  band = SECTOR_BAND,
): [T, number][] | null {
  const lin = directionWeights(clips, dir);
  if (!lin || lin.length < 2) return lin;
  const [[a], [b, u]] = lin;
  let span = wrapDeg(b.dir - a.dir);
  if (span <= 0) span += 360;
  const v = clamp((u * span - span / 2 + band) / (2 * band), 0, 1);
  return v <= 0
    ? [[a, 1]]
    : v >= 1
      ? [[b, 1]]
      : [
          [a, 1 - v],
          [b, v],
        ];
}

// ── poses ──

export interface ActionContext {
  store: AnimLibraryStore;
  time: number;
  death?: DeathInfo | null;
  down?: DownState | null;
}

function bodyOf(sk: RigSkeleton, D: Delta[]): RigPose {
  return {
    deltas: D,
    weapon: null,
    eye: deltaApply(D[B.Head], sk.eye),
    headTop: deltaApply(D[B.HeadTop_End], sk.canon[B.HeadTop_End]),
    chest: deltaApply(D[B.Spine2], sk.canon[B.Spine2]),
  };
}

const mod = (x: number, d: number) => x - Math.floor(x / d) * d;

/**
 * DBNO / revive pose (body frame), or null when the library has no DBNO clips or the player isn't down.
 * `live` is the player's own pose without the DBNO (for the entry and the get-up blends).
 */
export function downPose(
  sk: RigSkeleton,
  inp: RigInput,
  ctx: ActionContext,
  live: () => RigPose,
): RigPose | null {
  const ds = ctx.down;
  const lib = ctx.store.lib;
  const cs = clipSkeleton(sk);
  if (!ds || !lib || !cs) return null;
  const set = downClips(lib);
  const idle = set.idle ? ctx.store.clip(set.idle.clip) : undefined;
  if (!idle || idle.duration <= 0) return null;
  const since = ctx.time - ds.t;
  if (since < 0) return null;
  const ratio = sizeRatio(sk, lib);
  const entries = set.entry.get(ds.posture) ?? set.entry.get('stand') ?? [];
  const entry = entries.length ? entries[ds.seed % entries.length] : undefined;
  const ed = entry ? ctx.store.clip(entry.clip) : undefined;
  const E = ed?.duration ?? 0;
  const samples: ClipSampleRef[] = [];
  if (ed && since < E) samples.push({ data: ed, t: since, w: 1, lift: 0 });
  else {
    const k = since - E;
    const cw = smoothstep(CRAWL_FROM, CRAWL_FULL, inp.speed);
    if (cw < 1) samples.push({ data: idle, t: mod(k, idle.duration), w: 1 - cw, lift: 0 });
    if (cw > 0) {
      const dir = Math.atan2(inp.moveDir[0], inp.moveDir[1]) * DEG;
      for (const [c, w] of sectorWeights(set.crawl, dir) ?? []) {
        const d = ctx.store.clip(c.clip);
        if (d && d.duration > 0) samples.push({ data: d, t: mod(k, d.duration), w: cw * w, lift: 0 });
      }
    }
  }
  // revive: phase 3 of the revived player's clip on the revive event
  let after = -1;
  let rd: AnimClipData | undefined;
  let ru = 0;
  if (ds.revive !== undefined && set.revive) {
    rd = ctx.store.clip(set.revive.clip);
    const info = lib.clips[set.revive.clip];
    if (rd && info) {
      ru = reviveSync(info) + (ctx.time - ds.revive);
      if (ru >= 0) {
        const w = smoothstep(0, REVIVE_IN, ru);
        for (const s of samples) s.w *= 1 - w;
        samples.push({ data: rd, t: Math.min(ru, rd.duration), w, lift: 0 });
        if (ru > rd.duration) after = ru - rd.duration;
      }
    }
  }
  const body = bodyOf(sk, clipCanonDeltas(sk, cs, sampleBlend(cs, samples, ratio)));
  if (since < ENTRY_IN) return blendPose(live(), body, smoothstep(0, ENTRY_IN, since));
  if (after >= 0) return blendPose(body, live(), smoothstep(0, REVIVE_OUT, after));
  return body;
}

const restCache = new WeakMap<AnimClipData, WeakMap<ClipSkeleton, Vec3>>();

/** Right-hand position (body frame) at the end of a death clip on a skeleton (cached). */
function restHand(sk: RigSkeleton, cs: ClipSkeleton, data: AnimClipData, ratio: number): Vec3 {
  let m = restCache.get(data);
  if (!m) {
    m = new WeakMap();
    restCache.set(data, m);
  }
  let p = m.get(cs);
  if (!p) {
    const D = clipCanonDeltas(sk, cs, sampleBlend(cs, [{ data, t: data.duration, w: 1, lift: 0 }], ratio));
    p = deltaApply(D[B.RightHand], sk.canon[B.RightHand]);
    m.set(cs, p);
  }
  return p;
}

/**
 * Death pose from the death machine's clip for the kill (body frame), or null without one (v2 libraries,
 * no kill event): the caller falls back to DefaultDeath + the procedural fall.
 */
export function deathClipPose(
  sk: RigSkeleton,
  inp: RigInput,
  ctx: ActionContext,
  alive: (inp: RigInput) => RigPose,
): RigPose | null {
  const deadFor = inp.deadFor;
  const info = ctx.death;
  const lib = ctx.store.lib;
  const cs = clipSkeleton(sk);
  if (deadFor === undefined || !Number.isFinite(deadFor) || !info || !lib || !cs) return null;
  const sel = selectDeath(lib, info);
  const data = sel ? ctx.store.clip(sel.clip) : undefined;
  if (!sel || !data || data.duration <= 0 || sel.rest > GROUND) return null;
  const ratio = sizeRatio(sk, lib);
  const u = clamp(deadFor, 0, data.duration);
  const body = bodyOf(sk, clipCanonDeltas(sk, cs, sampleBlend(cs, [{ data, t: u, w: 1, lift: 0 }], ratio)));
  const hasWeapon = inp.weapon.kind !== 'none' && info.posture !== 'dbno';
  const side = inp.side;
  const hand = restHand(sk, cs, data, ratio);
  const yaw = (sel.fall * Math.PI) / 180;
  const rest = {
    p: [hand[0] + 0.12 * side, hand[1] + 0.1, 0.035] as Vec3,
    q: qmul(qz(-yaw + 0.7 * side), qy(Math.PI / 2)),
  };
  if (deadFor >= DROP_AT + DROP_TIME) {
    body.weapon = hasWeapon ? rest : null;
    return body;
  }
  const live = alive({ ...inp, deadFor: undefined });
  if (hasWeapon && live.weapon) {
    // the weapon rides the right hand, then falls beside the final hand
    const h0 = live.deltas[B.RightHand];
    const h1 = body.deltas[B.RightHand];
    const rel = qmul(h1.q, qconj(h0.q));
    const held = { q: qmul(rel, live.weapon.q), p: vadd(qrot(rel, vsub(live.weapon.p, h0.p)), h1.p) };
    const w = smoothstep(DROP_AT, DROP_AT + DROP_TIME, deadFor);
    body.weapon = { p: vlerp(held.p, rest.p, w), q: qslerp(held.q, rest.q, w) };
  }
  if (deadFor >= DEATH_IN) return body;
  const out = blendPose(live, body, smoothstep(0, DEATH_IN, deadFor));
  out.weapon = body.weapon;
  return out;
}

// ── stats / hook ──

export interface DeathChoice extends DeathInfo {
  state: string;
  fall: number;
  clip: number;
}

/** A / B switch and the death choices made (e2e hook `characters.animActions`). */
export const actionStats = {
  enabled: true,
  choices: new Map<string, DeathChoice>(),
};

/** `characters.animActions(on?)`: set the switch; returns the switch and every death choice so far. */
export function animActionsHook(on?: boolean): { enabled: boolean; choices: DeathChoice[] } {
  if (typeof on === 'boolean') actionStats.enabled = on;
  return { enabled: actionStats.enabled, choices: [...actionStats.choices.values()] };
}
