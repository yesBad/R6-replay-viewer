/**
 * The game's auto-exposure (unit 57), from its exposure shader (Siege X shader bank, `AutoExposure`
 * constant buffer; docs/research/lighting.md § Auto-exposure) and the map's post settings
 * (`MapEnvironment.exposure`):
 *
 *   EV  = log2(5464 · Y)                 metered mean log luminance as EV100 (5464 = 683 lm/W · 100 / 12.5)
 *   EV' = clamp(EV + c(EV), minEv, maxEv)  c: per-whole-EV compensation, lerped, EV −10 … 21
 *   E   = key · 5464 / 2^EV'               key: the map's (`MapExposure.key`) × a fitted factor
 *
 * then a damped spring on log2 E (ω = 6 / T, damping 11.7 / T) with T = adaptTimes[0] while the
 * exposure falls and adaptTimes[1] while it rises; T ≤ 0 snaps.
 *
 * Two constants are not in the data and are fitted (to unit 53's game frames through the game's display
 * chain): `GAME_EXPO_SCALE_LOG2`, the scale from our GI units to the game's HDR units, and
 * `GAME_EXPO_KEY_LOG2`, the key the CPU feeds the shader. Inside a map's EV range only the key matters
 * (full adaptation); outside it only their sum does (the exposure is held at the range's end).
 */
import type { MapExposure } from '@r6/shared';

/** EV100 per unit of the game's HDR luminance: 683 lm/W × 100 / 12.5 (shader constant). */
export const EV_SCALE = 5464;
/** Compensation range of the shader: whole EVs −10 … 21. */
export const EV_MIN = -10;
export const EV_MAX = 21;

/**
 * log2 of (game HDR units per GI unit), fitted with the key factor in the viewer on three of unit 53's
 * frames. Villa art sits inside its EV range and fixes the key alone; Outback art (held at max EV) and
 * the Calypso hub (held at min EV) see only scale + key and pull it in opposite directions, so the sum
 * sits between them (± 0.14 EV). The Calypso map art is left out: its rendered level barely follows the
 * exposure (night sky). The lamp constant suggests 3.9 if the game's HDR units are W/m²/sr
 * (docs/research/lighting.md § Fit). Unit 57 fitted 1.5 / −3.94; unit 60 refitted 1.35 / −3.70 after the
 * terrain blend and the sun bounce changed the frames (docs/units/60-light-balance.md).
 */
export const GAME_EXPO_SCALE_LOG2 = 1.35;
/** log2 of the factor on the map's key (`MapExposure.key`), fitted with the scale. */
export const GAME_EXPO_KEY_LOG2 = -3.7;

/**
 * Exposure law for maps without exposure data, refitted to the same frames through the game's display
 * chain: log2 E = A − slope · log2 L (0.40 EV RMS).
 */
export const GAME_LAW = { a: 1.24, slope: 0.541 };
/** Unit 53's law with the map's Hable curve (`dataTone: 2`, for A/B against the base look). */
export const HABLE_LAW = { a: 3.81, slope: 0.521 };

/** Compensation (EV) at `ev`: lerp between the whole-EV entries, as the shader does. */
export function compensation(curve: readonly number[], ev: number): number {
  const at = (e: number) => curve[Math.min(EV_MAX, Math.max(EV_MIN, e)) - EV_MIN] ?? 0;
  const e = Math.min(EV_MAX, Math.max(EV_MIN, ev));
  const lo = Math.floor(e);
  return at(lo) + (at(Math.ceil(e)) - at(lo)) * (e - lo);
}

export interface GameExposure {
  /** log2 of the exposure on our HDR (GI units). */
  log2E: number;
  /** Metered EV100 and the EV after compensation and clamp. */
  ev: number;
  evAdapted: number;
}

/** Target exposure (on GI-unit radiance) for a metered scene luminance `L` in GI units. */
export function gameExposure(
  x: Pick<MapExposure, 'compensation' | 'minEv' | 'maxEv' | 'key'>,
  L: number,
  scaleLog2 = GAME_EXPO_SCALE_LOG2,
  keyLog2 = GAME_EXPO_KEY_LOG2,
): GameExposure {
  const ev = Math.log2(EV_SCALE) + scaleLog2 + Math.log2(Math.max(1e-12, L));
  const evAdapted = Math.min(x.maxEv, Math.max(x.minEv, ev + compensation(x.compensation, ev)));
  // game exposure key · 5464 / 2^EV' on game units = that × scale on GI units
  const key = keyLog2 + Math.log2(x.key > 0 ? x.key : 1);
  return { log2E: scaleLog2 + key + Math.log2(EV_SCALE) - evAdapted, ev, evAdapted };
}

export interface SpringState {
  /** log2 exposure and its velocity (per second). */
  x: number;
  v: number;
}

/** One adaptation step of the shader's spring (semi-implicit); T ≤ 0 snaps. */
export function springStep(
  s: SpringState,
  target: number,
  times: readonly [number, number],
  dt: number,
): void {
  const T = s.x > target ? times[0] : times[1];
  if (!(T > 0) || !(dt > 0)) {
    s.x = target;
    s.v = 0;
    return;
  }
  const w2 = 36 / (T * T);
  const c = 11.7 / T;
  const a = (w2 * (target - s.x) - (w2 * dt + c) * s.v) / (1 + (w2 * dt + c) * dt);
  s.v += a * dt;
  s.x += s.v * dt;
}
