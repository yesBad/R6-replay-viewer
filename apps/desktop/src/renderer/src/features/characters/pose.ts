/**
 * Pose / tier selection (pure). Decides which procedural pose a player gets at time t, which render tier
 * a character uses, whether a body is drawn, and the death-fall timing curves.
 */
import type { CameraMode, PlayerSnapshot, Settings, ViewState } from '@r6/shared';
import { clamp, smoothstep } from './math3';

export type PoseKind = 'stand' | 'crouch' | 'prone' | 'dbno' | 'dead';

/** Stance enum (0 stand, 1 crouch, 2 prone) → clamped integer; NaN/undefined → stand. */
export function stanceIndex(stance: number | undefined): 0 | 1 | 2 {
  if (stance === undefined || !Number.isFinite(stance)) return 0;
  return clamp(Math.round(stance), 0, 2) as 0 | 1 | 2;
}

export function selectPoseKind(p: Pick<PlayerSnapshot, 'alive' | 'dbno' | 'stance'>): PoseKind {
  if (!p.alive) return 'dead';
  if (p.dbno) return 'dbno';
  return (['stand', 'crouch', 'prone'] as const)[stanceIndex(p.stance)];
}

/**
 * Lean side from the replay enum (unit 03: 0 none, 1 left, 2 right; the real view quaternion has no
 * roll) → −1 left, +1 right, 0 none.
 */
export function leanSide(lean: number | undefined): -1 | 0 | 1 {
  if (lean === 1) return -1;
  if (lean === 2) return 1;
  return 0;
}

/**
 * Render tiers:
 *   T0 capsule in team colour (a failed rig; with `charTiers` off: quality "low", or no GLB at "medium")
 *   T1 static GLB mesh with fixed stance poses (only with `charTiers` off: quality "medium" with a body GLB)
 *   T2 animated rig: the GLB skinned mesh when available, else the proxy mannequin
 */
export type Tier = 0 | 1 | 2;

/**
 * Unit 136: `engine.experiment({ charTiers })`. On (default): every quality preset draws the animated,
 * textured operators (tier 2); the presets differ only in how soon a character switches to its lower LODs
 * (`charLodQuality`). Off: unit 26's tiers (Low capsules, Medium static meshes in fixed stance poses), from
 * before the game's LODs and clips were in the cache.
 */
export const CHAR_TIER_DEFAULTS = Object.freeze({ charTiers: true });
export const charTierFlags: { charTiers: boolean } = { ...CHAR_TIER_DEFAULTS };

export function setCharTierFlags(o: Record<string, unknown>): void {
  if (typeof o.charTiers === 'boolean') charTierFlags.charTiers = o.charTiers;
}

export function resetCharTierFlags(): void {
  charTierFlags.charTiers = CHAR_TIER_DEFAULTS.charTiers;
}

/** The switch as `engine.experiment` reports it. */
export function charTierFlagState(): Record<string, unknown> {
  return { charTiers: charTierFlags.charTiers };
}

export function selectTier(quality: Settings['render']['quality'], avail: { bodyGlb: boolean }): Tier {
  if (charTierFlags.charTiers) return 2;
  if (quality === 'low') return 0;
  if (quality === 'medium') return avail.bodyGlb ? 1 : 0;
  return 2;
}

/** What the views were built for: the preset and the tier switch (a change of either rebuilds them). */
export function tierKey(quality: Settings['render']['quality']): string {
  return `${quality}|${charTierFlags.charTiers ? 'all' : 'preset'}`;
}

/** Hide the followed player's own body when the camera sits in their eyes. */
export function isSelfHidden(
  index: number,
  followed: number,
  mode: CameraMode,
  view: Pick<ViewState, 'mode' | 'playerIndex'> | null,
): boolean {
  if (index !== followed) return false;
  if (mode === 'fpv') return true;
  // device mode falls back to the pawn eye when the player is not viewing a device
  if (mode === 'device') return view?.mode !== 'device';
  return false;
}

/** Bodies persist after death (as in Siege); living players are drawn only while their pawn exists. */
export function isBodyVisible(p: Pick<PlayerSnapshot, 'present' | 'alive' | 'deadFor'>, selfHidden: boolean) {
  if (selfHidden) return false;
  if (!p.alive) return p.deadFor !== undefined && Number.isFinite(p.deadFor) && p.deadFor >= 0;
  return p.present;
}

/** Death fall curves, as functions of seconds since death (deterministic → stable when paused). */
export interface DeathCurves {
  /** Knees buckling (0..1, then recovers as the body lands). */
  crumple: number;
  /** Fall rotation progress 0..1 (gravity ease-in). */
  fall: number;
  /** Small damped rebound after landing (radians). */
  bounce: number;
  /** Limbs splaying out 0..1. */
  splay: number;
}

export const FALL_START = 0.08;
export const FALL_TIME = 0.62;

export function deathCurves(deadFor: number): DeathCurves {
  const t = Math.max(0, deadFor);
  const u = clamp((t - FALL_START) / FALL_TIME, 0, 1);
  const land = FALL_START + FALL_TIME;
  const after = t - land;
  return {
    crumple: smoothstep(0, 0.28, t) * (1 - smoothstep(0.35, land + 0.1, t)),
    fall: u * u,
    bounce: after > 0 ? 0.07 * Math.exp(-after * 7) * Math.abs(Math.sin(after * 15)) : 0,
    splay: smoothstep(0.12, land + 0.15, t),
  };
}

/** Exponential smoothing toward `target` over replay time; `snap` jumps directly. */
export function approach(value: number, target: number, dt: number, rate: number, snap: boolean): number {
  if (snap || !Number.isFinite(value)) return target;
  if (dt <= 0) return value;
  return target + (value - target) * Math.exp(-rate * dt);
}

/** Gait cycle length (m per full stride cycle) by stance and speed (cadence from unit 03 medians). */
export function gaitCycleLength(stance: 0 | 1 | 2, speed: number): number {
  // stand: 3.12 m/s median at ~1.45 Hz; crouch 1.90 m/s at ~1.3 Hz; prone 0.73 m/s at ~0.8 Hz
  if (stance === 2) return 0.9;
  if (stance === 1) return clamp(0.8 + 0.35 * speed, 0.9, 1.6);
  return clamp(0.95 + 0.38 * speed, 1.1, 2.3);
}
