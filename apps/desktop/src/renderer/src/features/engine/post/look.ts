/**
 * Map look (unit 47): the tone curve and colour-grading LUT of the map's post settings, handed from the
 * lighting rig to the post chain through the renderer both share (no engine wiring needed).
 *
 * Unit 57: the game's SDR display chain (its colour-correction pass, decoded from the shader bank) is a
 * fixed curve, not the map's Hable curve: per channel t = x / (0.977096 x + 1.465643) (1 at x = 64),
 * encoded t^(1/2.2), then the map's 16³ grading LUT in that encoding. `curve: 'game'` (the default with
 * data) runs it; `'hable'` keeps unit 53's look (`dataTone: 2`).
 *
 * Tone curve: the map's Hable / Uncharted 2 filmic curve, f(x·s) / f(W), on by default (engine.tune
 * `dataTone`, 0 = ACES + grade). Under the game exposure model (unit 53, the rig's default with a curve)
 * `s` = 1: the rig's adaptation is fitted to game frames with this curve (docs/units/53-lighting-reference.md).
 * While the rig runs its key model instead, `s` = `hableScale`, which anchors the curve where the ACES
 * curve put the metered key (0.2; unit 47).
 * LUT: 16³ strip 256×16 (texel (r + 16·g, b)), applied to sRGB-encoded colour after the curve (on by
 * default).
 */
import type { MapToneCurve } from '@r6/shared';
import * as THREE from 'three';

export type HableParams = MapToneCurve['hable'];

export interface PostLook {
  /** Map tone curve (null: ACES + the unit-38 grade). */
  hable: HableParams | null;
  /** Display chain: the game's (unit 57, no Hable needed) or the map's Hable curve (unit 53). */
  curve?: 'game' | 'hable';
  /**
   * Scale on the exposed colour before the curve: 1 under the game exposure model (unit 53, the rig's
   * adaptation is the game's exposure), `hableScale(hable)` under the key-anchored model (unit 47).
   */
  scale?: number;
  /** Grading LUT (null: none — the map has no grading, or no data). */
  lut: THREE.DataTexture | null;
}

/**
 * Tone operator code of the Hable curve: every PvP map uses 6, and Clubhouse / Chalet carry Hable's published
 * constants under it. Other codes (4: shared defaults, 3: one stadium) are not decoded.
 */
export const HABLE_TONE_TYPE = 6;

/** Mid-grey key the lighting rig's adaptation targets (LightingTune.key default). */
export const ANCHOR_KEY = 0.2;

/** The game's SDR tone curve (colour-correction pass): x / (A x + B), saturating at x = 64. */
export const GAME_TONE = { a: 0.977096, b: 1.465643, gamma: 2.2 };

/** CPU reference of the game chain before the LUT: exposed linear value → display-encoded value. */
export function gameTone(x: number): number {
  const t = Math.min(1, Math.max(0, x / (GAME_TONE.a * x + GAME_TONE.b)));
  return t ** (1 / GAME_TONE.gamma);
}

export function hable(p: HableParams, x: number): number {
  return (x * (p.a * x + p.c * p.b) + p.d * p.e) / (x * (p.a * x + p.b) + p.d * p.f) - p.e / p.f;
}

/** three's ACESFilmicToneMapping on a grey value (the matrices keep grey grey). */
export function acesGrey(x: number): number {
  const v = x / 0.6;
  const a = v * (v + 0.0245786) - 0.000090537;
  const b = v * (0.983729 * v + 0.432951) + 0.238081;
  return Math.min(1, Math.max(0, a / b));
}

/** Exposure scale s with f(s · key) / f(W) = acesGrey(key) (bisection in log space). */
export function hableScale(p: HableParams, key = ANCHOR_KEY): number {
  const fw = hable(p, p.w);
  const target = acesGrey(key);
  if (!(fw > 0) || !(target > 0)) return 1;
  let lo = 1e-4;
  let hi = 1e4;
  for (let i = 0; i < 80; i++) {
    const m = Math.sqrt(lo * hi);
    if (hable(p, m * key) / fw < target) lo = m;
    else hi = m;
  }
  return Math.sqrt(lo * hi);
}

/** Usable Hable parameters (monotonic, positive white point). */
export function validHable(p: HableParams | undefined): p is HableParams {
  if (!p) return false;
  const vals = [p.a, p.b, p.c, p.d, p.e, p.f, p.w];
  if (!vals.every((v) => Number.isFinite(v) && v >= 0) || p.b <= 0 || p.f <= 0 || p.w <= 0) return false;
  const fw = hable(p, p.w);
  return fw > 0 && hable(p, p.w / 4) < fw && hable(p, p.w / 64) > 0;
}

/** RGBA8 256×16 LUT strip → linear-filtered texture (no colour-space conversion: values are sRGB). */
export function lutTexture(rgba: Uint8Array): THREE.DataTexture {
  const t = new THREE.DataTexture(rgba, 256, 16, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.minFilter = THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

/** CPU reference of the shader's LUT lookup (tests): sRGB in [0, 1]³ → graded sRGB. */
export function applyLutCpu(rgba: Uint8Array, c: [number, number, number]): [number, number, number] {
  const at = (r: number, g: number, b: number, k: number) => rgba[(b * 256 + g * 16 + r) * 4 + k] / 255;
  const f = c.map((v) => Math.min(1, Math.max(0, v)) * 15);
  const i0 = f.map((v) => Math.min(14, Math.floor(v)));
  const t = f.map((v, k) => v - i0[k]);
  const out: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    let s = 0;
    for (let n = 0; n < 8; n++) {
      const o = [n & 1, (n >> 1) & 1, (n >> 2) & 1];
      const w = o.reduce((acc, bit, a) => acc * (bit ? t[a] : 1 - t[a]), 1);
      s += w * at(i0[0] + o[0], i0[1] + o[1], i0[2] + o[2], k);
    }
    out[k] = s;
  }
  return out;
}

const looks = new WeakMap<object, PostLook>();

/** Publish the map look for the post chain drawing with `renderer` (null: defaults). */
export function setPostLook(renderer: object, look: PostLook | null): void {
  const prev = looks.get(renderer);
  if (prev?.lut && prev.lut !== look?.lut) prev.lut.dispose();
  if (look) looks.set(renderer, look);
  else looks.delete(renderer);
}

export function getPostLook(renderer: object): PostLook | undefined {
  return looks.get(renderer);
}
