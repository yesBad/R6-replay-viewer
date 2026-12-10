/**
 * Hole edges (unit 134, `engine.experiment({ holeEdges })`): what the rim of a hole in a runtime-cut surface
 * looks like. Pure (no GL); the shader (./shader.ts) evaluates the same bands per fragment with the constants
 * below, and the tests read them here.
 *
 * The game data has no edge or "destroyed" material for drywall faces (unit 34) and the replay records no
 * debris, so the rim is procedural:
 *  - **jagged outline**: angular chunks (faceted value noise, ridged) whose size and depth grow with the hole
 *    (G of the hole atlas = the largest hole's radius), biased into the hole: shards of the wall stick into
 *    the opening, the wall never gets bitten deeper than a third of that;
 *  - **exposed layers** outside the edge, from the cut outwards: the core (gypsum white on drywall, raw
 *    splintered wood on floors and wood-faced walls), a torn face layer (paper / paint), then a thin dust and
 *    shadow halo; the wall's thickness seen through the hole (the cavity) shows the core, darker;
 *  - **scorch** around blast holes (breach charges, grenades, explosive gadgets): soot that falls off with
 *    the distance from the blast hole's edge, streaked by angle.
 */

import { damageByUid } from '@r6/game-data';
import type { DestructionCause, U64 } from '@r6/shared';
import type { HoleRec } from './fold';
import { G_RADIUS, type SurfaceFrame, toSurface } from './holes';

/** What the surface is made of, for the exposed core (object record, shader `vR6DBand.y`). */
export const SURFACE_CLASS = {
  /** Walls: gypsum, or splintered wood when the face's own albedo is wood-coloured. */
  wall: 0,
  /** Floors and hatches (up-facing): boards on joists, splintered wood. */
  floor: 1,
  /** Ceilings (down-facing floor undersides): plaster / gypsum. */
  ceiling: 2,
} as const;
export type SurfaceClass = (typeof SURFACE_CLASS)[keyof typeof SURFACE_CLASS];

export function surfaceClass(kind: string, frame: Pick<SurfaceFrame, 'n'>): SurfaceClass {
  if (kind === 'floor' || kind === 'hatch')
    return frame.n[2] < -0.5 ? SURFACE_CLASS.ceiling : SURFACE_CLASS.floor;
  return SURFACE_CLASS.wall;
}

/** Jagged outline (metres; g = hole radius / G_RADIUS, 0..1). */
export const JAG = {
  /** Depth of the chunks: small holes .. large holes. */
  ampMin: 0.003,
  ampMax: 0.06,
  /** Never deeper than this share of the tile's distance band (the atlas saturates beyond it). */
  bandShare: 0.85,
  /**
   * Depth per metre of band at g = 1: the band of a surface grows with its largest hole (holes.ts
   * BAND_PER_RADIUS), and G saturates at 0.5 m, so this is what makes a 2 m blast's chunks bigger than a charge's.
   */
  perBand: 0.6,
  /** Chunks are at least this many times as wide as they are deep. */
  chunkPerAmp: 1.5,
  /** Chunk size: small holes .. large holes (by √g). */
  chunkMin: 0.012,
  chunkMax: 0.1,
  /** Share of the depth by which the outline may bite into the wall (the rest reaches into the hole). */
  outward: 0.3,
} as const;

/** Exposed layer widths outside the jagged edge (metres, by g). */
export const RIM = {
  coreMin: 0.004,
  coreMax: 0.03,
  paperMin: 0.003,
  paperMax: 0.012,
  haloMin: 0.008,
  haloMax: 0.035,
  /** Darkening of the face in the halo (dust and the lip's shadow). */
  haloDark: 0.18,
  /** Brightness of the core seen through the hole (the cut's thickness) against the core on the rim. */
  cavity: 0.72,
} as const;

/** Linear albedos of the exposed materials. */
export const LAYER_COLORS = {
  gypsum: [0.62, 0.6, 0.55],
  paper: [0.5, 0.45, 0.37],
  woodLight: [0.5, 0.33, 0.17],
  woodDark: [0.22, 0.13, 0.06],
  soot: [0.03, 0.027, 0.024],
} as const;

/** Scorch reach beyond the blast hole's edge: base + per metre of radius, capped radius (metres). */
export const SCORCH = { reach: 0.12, perRadius: 0.5, maxRadius: 1, dark: 0.88 } as const;

/**
 * A wall face counts as wood (its core splinters) when its linear albedo is this warm: (r − b) / r. Pine / oak
 * panelling 0.7–0.85; beige or tan paint and wallpaper 0.45–0.62 (linear space stretches warm tints).
 */
export const WOOD_WARMTH = { from: 0.62, to: 0.82 } as const;

export function woodness(rgb: readonly number[]): number {
  if (rgb[2] > rgb[1]) return 0;
  return smoothstep(WOOD_WARMTH.from, WOOD_WARMTH.to, (rgb[0] - rgb[2]) / Math.max(rgb[0], 1e-3));
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

/** The atlas G of a hole radius (holes.ts `stamp`). */
export function gOfRadius(radius: number): number {
  return Math.min(1, radius / G_RADIUS);
}

/** Chunk depth of the jagged outline at g, for a tile distance band. */
export function jagAmplitude(g: number, band: number): number {
  const gg = clamp01(g);
  return Math.min(Math.max(mix(JAG.ampMin, JAG.ampMax, gg), JAG.perBand * band * gg), JAG.bandShare * band);
}

/** Chunk size of the jagged outline at g. */
export function jagChunk(g: number, band: number): number {
  return Math.max(
    mix(JAG.chunkMin, JAG.chunkMax, Math.sqrt(clamp01(g))),
    JAG.chunkPerAmp * jagAmplitude(g, band),
  );
}

/** Outline offset (metres) from a noise value t ∈ [0, 1]: > 0 = the wall reaches into the hole. */
export function jagOffset(t: number, g: number, band: number): number {
  const a = jagAmplitude(g, band);
  return a * (clamp01(t) * (1 + JAG.outward) - JAG.outward);
}

export interface RimLayers {
  /** Exposed core (gypsum / wood), 0..1. */
  core: number;
  /** Torn face layer (paper / paint), 0..1. */
  paper: number;
  /** Dust / shadow halo, 0..1. */
  halo: number;
}

/**
 * Layer weights at `dist` metres outside the jagged edge (≥ 0), for g and a width noise `n` ∈ [0, 1]
 * (the core band's width varies along the rim). Mirrors the shader's FRAGMENT_HOLES.
 */
export function rimLayers(dist: number, g: number, band: number, n = 0.5): RimLayers {
  const gg = clamp01(g);
  const wc = mix(RIM.coreMin, RIM.coreMax, gg) * (0.35 + 1.3 * n);
  const wp = wc + mix(RIM.paperMin, RIM.paperMax, gg);
  const wh = Math.max(wp + 1e-4, Math.min(band, wp + mix(RIM.haloMin, RIM.haloMax, gg)));
  const core = 1 - smoothstep(wc * 0.7, wc, dist);
  const paper = (1 - smoothstep(wp * 0.8, wp, dist)) * (1 - core);
  const halo = 1 - smoothstep(wp, wh, dist);
  return { core, paper, halo };
}

/** Damage categories that leave soot (explosives); Sledge's hammer (11), Oryx (25) and melee do not. */
const SCORCH_CATEGORIES = new Set([4, 5, 6, 7, 9, 12, 15, 16, 18, 23, 24, 26, 27, 36, 37]);
/** Maverick's torch (29) burns small holes: a light scorch. */
const TORCH_CATEGORY = 29;

/**
 * Soot strength (0..1) a hole leaves around it: blasts 1, the torch 0.5, everything else 0. By the damage
 * resource's category when known (@r6/game-data), else by cause (`explosion` / `breach`).
 */
export function holeScorch(cause: DestructionCause | undefined, damageUid?: U64 | string): number {
  const d = damageUid !== undefined && damageUid !== '' ? damageByUid(String(damageUid)) : undefined;
  if (d) {
    if (SCORCH_CATEGORIES.has(d.category)) return 1;
    return d.category === TORCH_CATEGORY ? 0.5 : 0;
  }
  return cause === 'explosion' || cause === 'breach' ? 1 : 0;
}

/** Scorch disc of a surface in its own coordinates: [s, t, radius, strength], or null. */
export type BlastDisc = [number, number, number, number];

/**
 * The one blast a surface shows soot for (the shader carries one disc per surface): the strongest
 * (radius × strength) of its scorching holes, the earliest on a tie, so the choice never depends on the
 * seek path once that hole exists.
 */
export function blastDisc(holes: readonly HoleRec[], frame: SurfaceFrame): BlastDisc | null {
  let best: HoleRec | null = null;
  let bestW = 0;
  for (const h of holes) {
    const w = (h.scorch ?? 0) * h.radius;
    if (w <= 0) continue;
    if (!best || w > bestW || (w === bestW && h.t < best.t)) {
      best = h;
      bestW = w;
    }
  }
  if (!best) return null;
  const [s, t] = toSurface(frame, best.pos);
  return [s, t, best.radius, best.scorch ?? 0];
}

/** Soot reach beyond the edge of a blast hole of this radius (metres). */
export function scorchReach(radius: number): number {
  return SCORCH.reach + SCORCH.perRadius * Math.min(radius, SCORCH.maxRadius);
}

/**
 * Soot amount (0..1) at a surface point, `dist` metres from the blast centre, for a width noise n ∈ [0, 1].
 * Mirrors the shader: 1 at the hole's edge, 0 past the (noisy) reach.
 */
export function scorchAt(disc: BlastDisc, dist: number, n = 0.5): number {
  const beyond = dist - disc[2];
  const reach = scorchReach(disc[2]) * (0.55 + 0.9 * n);
  return disc[3] * (1 - smoothstep(0, reach, beyond));
}

/** Float literal for GLSL. */
export function glslFloat(x: number): string {
  const s = String(x);
  return s.includes('.') || s.includes('e') ? s : `${s}.0`;
}

export function glslVec3(c: readonly number[]): string {
  return `vec3( ${c.map(glslFloat).join(', ')} )`;
}
