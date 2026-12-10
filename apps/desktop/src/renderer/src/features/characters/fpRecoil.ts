/**
 * Unit 126 (fp-recoil): the first-person fire kick and the weapon's hold while aiming down sights.
 *
 * The replay's view quaternion is the player's real aim after the weapon's recoil and the player's pull-down
 * (Chalet R04, a 22-round burst: the view pitch steps ±0.4° per 35 ms sample), and the first-person camera
 * draws it. So the viewmodel only adds the weapon's own visual kick relative to the camera, as the game's
 * FP fire clips do (docs/research/animation.md, "First-person clips"; measured in units/126-fp-recoil.md):
 *   - aimed (`fireAds`, generic `0xBBE535EC`): the weapon socket moves straight back (18 mm at 0.10 s; the
 *     weapon sets' own aimed kicks 24–43 mm) with at most 1.1° of pitch, so the sight stays on the crosshair;
 *   - hip (`fireHip`, generic `0x5B9464CE`): 2.3° of pitch at 0.06–0.08 s, 27 mm back, 5 mm down, 1.4° roll
 *     (the rifles' own hip kicks 2.3–5.8°; the pump and revolver secondaries 30–40° while cycling).
 *
 * `fpRecoilFlags.on` (engine.experiment `fpRecoil`, default on) switches:
 *   procedural viewmodel  a per-class kick shaped like the clips (`fpKickAt`) instead of unit 26's 7° pitch
 *                         and 3.5 cm drop saturated by every shot of a burst; the bob, sway and lean cant are
 *                         cut to `ADS_MOTION_KEEP` aimed (unit 26: the bob by 80 %, sway and cant not at all)
 *   clip viewmodel        a shot's fire clip cross-fades in over `FIRE_XFADE` s from the one before instead of
 *                         restarting from its first frame; the `Normal_Nav` sway and idle fade out aimed
 *                         (unit 54: the sway kept 30 % and the idle 100 % aimed); the reload clip yields to
 *                         the aimed pose by the ADS ramp, as the draw does (the game does not reload aimed)
 * Off: units 26 / 54 / 56 as merged. Every function is a pure function of replay time (seek-exact).
 */
import { weaponByHash, weaponType } from '@r6/game-data';
import { lowerIndex } from '@r6/shared';
import { clamp, smoothstep } from './math3';

export const fpRecoilFlags = { on: true };

/** Weapon classes with their own kick (game-data classes folded: `ar` → rifle, `mp` → smg, `dmr` → marksman). */
export type KickClass = 'rifle' | 'smg' | 'pistol' | 'shotgun' | 'lmg' | 'marksman';

/** One kick at its peak (view frame of the weapon: pitch up, back toward the eye, drop, roll; rad / m). */
export interface KickShape {
  pitch: number;
  back: number;
  drop: number;
  roll: number;
  /** Seconds from the shot to the peak; the kick is gone after ~6× this. */
  rise: number;
}

export interface KickTuning {
  hip: KickShape;
  ads: KickShape;
}

const deg = (d: number) => (d * Math.PI) / 180;

/**
 * Per-class kicks. Rifle = the generic clips' peaks (hip 2.3°, 27 mm back; aimed 18 mm back) with an aimed
 * pitch of 0.15° (the clips: 0–1.1°). The other classes scale it: lighter for SMGs, heavier and slower for
 * marksman rifles, pistols flip more at the hip, shotguns most. A judgement within the clips' ranges.
 */
export const KICK_TUNING: Readonly<Record<KickClass, KickTuning>> = {
  rifle: {
    hip: { pitch: deg(2.3), back: 0.027, drop: 0.005, roll: deg(1.4), rise: 0.05 },
    ads: { pitch: deg(0.15), back: 0.018, drop: 0, roll: deg(0.5), rise: 0.035 },
  },
  smg: {
    hip: { pitch: deg(1.8), back: 0.022, drop: 0.004, roll: deg(1.1), rise: 0.045 },
    ads: { pitch: deg(0.12), back: 0.014, drop: 0, roll: deg(0.4), rise: 0.03 },
  },
  lmg: {
    hip: { pitch: deg(2.0), back: 0.03, drop: 0.006, roll: deg(1.2), rise: 0.055 },
    ads: { pitch: deg(0.12), back: 0.02, drop: 0, roll: deg(0.5), rise: 0.04 },
  },
  marksman: {
    hip: { pitch: deg(4.0), back: 0.04, drop: 0.006, roll: deg(1.8), rise: 0.06 },
    ads: { pitch: deg(0.3), back: 0.03, drop: 0, roll: deg(0.8), rise: 0.045 },
  },
  pistol: {
    hip: { pitch: deg(4.3), back: 0.025, drop: 0.004, roll: deg(1.8), rise: 0.045 },
    ads: { pitch: deg(0.35), back: 0.02, drop: 0, roll: deg(0.7), rise: 0.04 },
  },
  shotgun: {
    hip: { pitch: deg(5.7), back: 0.05, drop: 0.008, roll: deg(2.0), rise: 0.06 },
    ads: { pitch: deg(0.45), back: 0.04, drop: 0, roll: deg(1.1), rise: 0.05 },
  },
};

/** Summed kicks of a burst stay within this multiple of one shot's peak. */
export const KICK_CAP = 1.35;
/** A shot's kick envelope is cut at this many rise times (its value there: 0.7 % of the peak). */
const KICK_SPAN = 8;

/** Aimed, the share of the procedural bob, sway and lean cant (and of the clips' nav sway) that remains. */
export const ADS_MOTION_KEEP = 0.04;
/** Aimed, the share of the idle breathing clip that remains (it is mostly a roll about the sight axis). */
export const ADS_IDLE_KEEP = 0.25;
/** Clip path: seconds over which a shot's fire clip cross-fades in from the previous shot's. */
export const FIRE_XFADE = 0.06;

/** The kick class of a held weapon: its catalogue class by name, then by kill-feed hash, else by slot. */
export function kickClassOf(
  w: { name?: string; weaponHash?: string; slot?: number } | undefined,
  kind: 'rifle' | 'pistol' | 'none',
): KickClass {
  const c = weaponType(w?.name)?.class ?? weaponByHash(w?.weaponHash)?.class;
  switch (c) {
    case 'smg':
    case 'mp':
      return 'smg';
    case 'lmg':
      return 'lmg';
    case 'dmr':
      return 'marksman';
    case 'shotgun':
      return 'shotgun';
    case 'pistol':
    case 'revolver':
      return 'pistol';
    case 'ar':
      return 'rifle';
    default:
      return kind === 'pistol' ? 'pistol' : 'rifle';
  }
}

/** One shot's kick envelope `age` s after it: 0 at the shot, 1 at `rise`, then an exponential recovery. */
export function shotEnvelope(age: number, rise: number): number {
  if (!(age >= 0) || !(rise > 0) || age > KICK_SPAN * rise) return 0;
  const x = age / rise;
  return x * Math.exp(1 - x);
}

/** Soft cap: identity up to 1, then approaching `cap` (C¹ at 1). */
export function softCap(s: number, cap = KICK_CAP): number {
  if (s <= 1) return s;
  const k = cap - 1;
  return k > 0 ? 1 + k * Math.tanh((s - 1) / k) : 1;
}

/** The kicks of the shots before t summed and soft-capped: one shot peaks at 1, a burst stays ≤ KICK_CAP. */
export function kickEnvelope(shots: ArrayLike<number>, t: number, rise: number): number {
  let i = lowerIndex(shots, t);
  let s = 0;
  while (i >= 0 && t - shots[i] <= KICK_SPAN * rise) {
    s += shotEnvelope(t - shots[i], rise);
    i--;
  }
  return softCap(s);
}

/** The procedural viewmodel's kick at t (zero without shots). */
export interface FpKick {
  pitch: number;
  back: number;
  drop: number;
  roll: number;
}

export const NO_KICK: Readonly<FpKick> = { pitch: 0, back: 0, drop: 0, roll: 0 };

/** The kick at t: the hip and aimed shapes of the class blended by the ADS ramp. */
export function fpKickAt(
  shots: ArrayLike<number> | undefined,
  t: number,
  ads: number,
  cls: KickClass,
  out: FpKick = { pitch: 0, back: 0, drop: 0, roll: 0 },
): FpKick {
  const T = KICK_TUNING[cls];
  const a = clamp(ads, 0, 1);
  const eh = shots?.length && a < 1 ? (1 - a) * kickEnvelope(shots, t, T.hip.rise) : 0;
  const ea = shots?.length && a > 0 ? a * kickEnvelope(shots, t, T.ads.rise) : 0;
  out.pitch = T.hip.pitch * eh + T.ads.pitch * ea;
  out.back = T.hip.back * eh + T.ads.back * ea;
  out.drop = T.hip.drop * eh + T.ads.drop * ea;
  out.roll = T.hip.roll * eh + T.ads.roll * ea;
  return out;
}

/** Share of the procedural bob, sway and lean cant at an ADS ramp `ads`. */
export function adsMotionScale(ads: number): number {
  return 1 - (1 - ADS_MOTION_KEEP) * clamp(ads, 0, 1);
}

/** A fire clip layer: clip time and weight. */
export interface FireLayer {
  u: number;
  w: number;
}

/**
 * Clip path fire layers at t: the newest shot's clip cross-faded in over `xfade` s from the clip of the
 * shot before it (and so on back while a clip is still running), weights summing to 1. A lone shot plays at
 * full weight from its first frame, as unit 54. Writes into `out` and returns the number of layers.
 */
export function fireLayers(
  shots: ArrayLike<number>,
  t: number,
  duration: number,
  xfade: number,
  out: FireLayer[],
  max = 4,
): number {
  let i = lowerIndex(shots, t);
  let n = 0;
  let rest = 1;
  while (i >= 0 && n < max && rest > 1e-3) {
    const u = t - shots[i];
    if (u > duration) break;
    // the oldest running clip (none before it, or the last slot) takes what is left
    const older = i > 0 && t - shots[i - 1] <= duration && n < max - 1;
    const f = older && xfade > 0 ? smoothstep(0, xfade, u) : 1;
    out[n] ??= { u: 0, w: 0 };
    out[n].u = u;
    out[n].w = rest * f;
    rest *= 1 - f;
    n++;
    i--;
  }
  // a negligible remainder (older clips cut off) stays on the oldest layer taken
  if (n > 0 && rest > 0) out[n - 1].w += rest;
  return n;
}
