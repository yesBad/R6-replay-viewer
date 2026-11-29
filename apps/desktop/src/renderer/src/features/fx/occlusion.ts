/**
 * Unit 63: what an effect light can see, from the map's GI probes.
 *
 * The fx lights (stun, frags, nitros, breaches …) are drawn through the lighting hook's effect-light slots
 * (`engine/lightingShader.ts`, `R6_FX`). Their light stops at walls through a visibility term built on the
 * GI probes' distance atlas, which every lit material already samples: a cube shadow map would need a 17th
 * fragment texture unit (map materials use 9, the hook and three the other 7) and up to six extra passes of
 * the map around the light per frame of the flash.
 *
 * Per light (pure function of its position and the GI data, so seeking stays exact):
 *  1. the finest probe volume that holds the light (the GI's own order);
 *  2. the 8 probes of its cell, each weighted by its trilinear weight × how well it sees the light (its own
 *     distance texel towards the light, Chebyshev as RTXGI does it); when none of them sees the light (a
 *     light in a corner or against a wall, probes behind it), the 4 × 4 × 4 block around the cell, weighted
 *     by visibility / (1 + d²);
 *  3. of those, the group that sees each other with the most weight (`sideGroups`: the coarse texels let a
 *     probe behind a wall "see" a light just in front of it);
 *  4. the best `FX_LIGHT_PROBES` go to the shader. There each one's distance texel towards the fragment
 *     says whether the fragment is nearer than the first surface the probe sees that way; the weighted mean
 *     is the fragment's visibility (`visibilityAt` mirrors it on the CPU, for tests and the e2e hook).
 *  5. The texels stop at the probes' ray reach (2.6 m at 1 m spacing): a texel there is a miss, and a
 *     fragment beyond it is out of the probe's sight, not in it. That probe's vote goes to the far end,
 *     ramped in over `FX_FAR_RAMP`: the 8 GI probes around the fragment, each weighted by trilinear weight
 *     × how well it sees the fragment, looking back at the light through their own texels.
 *
 * Breaching gadgets (`twoSided`) sit on the wall they open and their light is in its plane: the two
 * heaviest groups of the block around the light, two probes each, and the better side wins per fragment.
 *
 * No volume holds the light, or no probe sees it: no term (the light is drawn as before).
 * Layouts: `engine/lightingData.ts` `buildGiGpu` (volume table rows, probe texels, RTXGI borders).
 */
import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';
import {
  FX_FAR_RAMP,
  FX_LIGHT_PROBES,
  FX_MISS,
  GI_RAY_REACH,
  lightingUniforms,
  MAX_GI_VOLUMES,
} from '../engine/lightingShader';

const half = THREE.DataUtils.fromHalfFloat;

/** CPU copy of the GI textures the hook samples (the DataTextures keep their arrays). */
export interface GiView {
  count: number;
  /** 6 RGBA32F rows per volume: origin + gamma, replay → local rows + spacing, counts + bias, tile origin. */
  vol: Float32Array;
  /** RGBA16F per probe: offset (probe-spacing units), state (> 0.5 inactive). */
  probe: Uint16Array;
  probeW: number;
  /** RG16F distance atlas: mean / 2, mean² / 2 per texel. */
  dist: Uint16Array;
  distW: number;
  distH: number;
  /** Distance texels per probe side (border included). */
  texels: number;
  /** Changes when the GI textures do (picks cached under another key are stale). */
  key: string;
}

interface ImageData16 {
  data: unknown;
  width: number;
  height: number;
}

/** The GI data in use (null without GI or without the distance atlas). */
export function giView(): GiView | null {
  const u = lightingUniforms;
  const count = u.r6GiCount.value;
  const vol = u.r6GiVol.value as THREE.DataTexture | null;
  const probe = u.r6GiProbe.value as THREE.DataTexture | null;
  const dist = u.r6GiDist.value as THREE.DataTexture | null;
  if (!count || !vol || !probe || !dist) return null;
  const vi = vol.image as ImageData16;
  const pi = probe.image as ImageData16;
  const di = dist.image as ImageData16;
  if (
    !(vi.data instanceof Float32Array) ||
    !(pi.data instanceof Uint16Array) ||
    !(di.data instanceof Uint16Array)
  )
    return null;
  return {
    count: Math.min(count, MAX_GI_VOLUMES),
    vol: vi.data,
    probe: pi.data,
    probeW: pi.width,
    dist: di.data,
    distW: di.width,
    distH: di.height,
    texels: u.r6GiTexels.value.y,
    key: `${vol.uuid}|${probe.uuid}|${dist.uuid}|${count}`,
  };
}

interface Volume {
  origin: Vec3;
  rows: [Vec3, Vec3, Vec3];
  spacing: Vec3;
  counts: Vec3;
  /** The GI's own normal bias (m). */
  bias: number;
  tile: [number, number];
  /** The probes' ray reach (m): the bake's measured `maxRayDistance` (unit 60), else RTXGI's formula. */
  reach: number;
}

function volume(gi: GiView, v: number): Volume {
  const r = (k: number, c: number) => gi.vol[(v * 6 + k) * 4 + c];
  const spacing: Vec3 = [r(1, 3), r(2, 3), r(3, 3)];
  return {
    origin: [r(0, 0), r(0, 1), r(0, 2)],
    rows: [
      [r(1, 0), r(1, 1), r(1, 2)],
      [r(2, 0), r(2, 1), r(2, 2)],
      [r(3, 0), r(3, 1), r(3, 2)],
    ],
    spacing,
    counts: [r(4, 0), r(4, 1), r(4, 2)],
    bias: r(4, 3),
    tile: [r(5, 0), r(5, 1)],
    reach: r(5, 2) > 0 ? r(5, 2) : GI_RAY_REACH * Math.max(...spacing),
  };
}

const dot3 = (a: Readonly<Vec3>, b: Readonly<Vec3>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function toLocal(v: Volume, p: Readonly<Vec3>): Vec3 {
  const d: Vec3 = [p[0] - v.origin[0], p[1] - v.origin[1], p[2] - v.origin[2]];
  return [dot3(v.rows[0], d), dot3(v.rows[1], d), dot3(v.rows[2], d)];
}

/** A probe's replay-frame position (the inverse of `toLocal`: the rows are orthonormal). */
export function probeReplayPos(gi: GiView, vol: number, local: Readonly<Vec3>): Vec3 {
  const v = volume(gi, vol);
  return [0, 1, 2].map(
    (k) => v.origin[k] + v.rows[0][k] * local[0] + v.rows[1][k] * local[1] + v.rows[2][k] * local[2],
  ) as Vec3;
}

/** The volume's probe spacing (m, local axes). */
export function volumeSpacing(gi: GiView, vol: number): Vec3 {
  return volume(gi, vol).spacing;
}

/** RTXGI octahedral encoding of a direction (the shader's `r6OctEncode`). */
export function octEncode(d: Readonly<Vec3>): [number, number] {
  const s = Math.abs(d[0]) + Math.abs(d[1]) + Math.abs(d[2]) || 1;
  const x = d[0] / s;
  const y = d[1] / s;
  if (d[2] >= 0) return [x, y];
  return [(1 - Math.abs(y)) * (x >= 0 ? 1 : -1), (1 - Math.abs(x)) * (y >= 0 ? 1 : -1)];
}

/** Bilinear (clamp to edge) read of the distance atlas at texel coordinates; returns 2 × (r, g). */
function distAt(gi: GiView, tx: number, ty: number): [number, number] {
  const x = tx - 0.5;
  const y = ty - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const cx = (i: number) => Math.min(gi.distW - 1, Math.max(0, i));
  const cy = (j: number) => Math.min(gi.distH - 1, Math.max(0, j));
  const out: [number, number] = [0, 0];
  for (let c = 0; c < 2; c++) {
    const at = (i: number, j: number) => half(gi.dist[(cy(j) * gi.distW + cx(i)) * 2 + c]);
    const a = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * fx;
    const b = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * fx;
    out[c] = 2 * (a + (b - a) * fy);
  }
  return out;
}

/** RTXGI's Chebyshev visibility of a point `d` metres from a probe whose texel holds (mean, mean²). */
export function chebyshev(fd: readonly [number, number], d: number): number {
  if (d <= fd[0]) return 1;
  const variance = Math.abs(fd[0] * fd[0] - fd[1]);
  const vd = d - fd[0];
  const c = variance / (variance + vd * vd);
  return c * c * c;
}

/**
 * Probe `p` (local position, atlas tile) towards the local point `x`: the distance to it and the probe's
 * distance texel that way (mean, mean²).
 */
function probeSample(
  gi: GiView,
  tile: readonly [number, number],
  p: Readonly<Vec3>,
  x: Readonly<Vec3>,
): [number, number, number] {
  const bv: Vec3 = [x[0] - p[0], x[1] - p[1], x[2] - p[2]];
  const bd = Math.hypot(bv[0], bv[1], bv[2]);
  if (bd < 1e-4) return [0, 1, 1];
  const oct = octEncode([bv[0] / bd, bv[1] / bd, bv[2] / bd]);
  const T = gi.texels;
  const tx = tile[0] * T + 0.5 * T + oct[0] * 0.5 * (T - 2);
  const ty = tile[1] * T + 0.5 * T + oct[1] * 0.5 * (T - 2);
  const [m, m2] = distAt(gi, tx, ty);
  return [bd, m, m2];
}

/** How well probe `p` (local position, atlas tile) sees the local point `x`. */
function probeSees(
  gi: GiView,
  tile: readonly [number, number],
  p: Readonly<Vec3>,
  x: Readonly<Vec3>,
): number {
  const [bd, m, m2] = probeSample(gi, tile, p, x);
  return chebyshev([m, m2], bd);
}

/** One probe of a light's visibility term. */
export interface OcclusionProbe {
  /** Position in the volume's local frame (m). */
  local: Vec3;
  /** Weight (> 0). */
  w: number;
  /** Atlas tile (probe texture texel; distance atlas tile). */
  tile: [number, number];
  /** How well this probe sees the light (Chebyshev, 0..1). */
  sees: number;
}

export interface LightOcclusion {
  /** GI volume index (row of the volume table). */
  vol: number;
  probes: OcclusionProbe[];
  /** 1: from the light's cell, 2: from the block around it. */
  ring: 1 | 2;
  /**
   * Two-sided (a light on a wall it breaches): probes `[0, split)` see one side of the wall, the rest the
   * other, and the visibility is the better of the two groups' weighted means. 0 or absent: one group.
   */
  split?: number;
}

interface Candidate extends OcclusionProbe {
  key: number;
}

/** Two probes see each other (each one's distance texel towards the other). */
const MUTUAL = 0.5;

/**
 * The candidates grouped by the walls between them, heaviest group first. At 8² distance texels a texel
 * spans about 30°, so a probe behind a wall can still "see" a light just in front of it where the wall is
 * close to its line of sight (the blurred texel mixes the wall with the open directions beside it). Probes
 * 1 spacing apart mostly look at each other square on, where the texels are sharp: the groups are the
 * connected components of mutual visibility, ranked by total weight (ties: lowest probe key).
 */
function sideGroups(gi: GiView, c: Candidate[]): Candidate[][] {
  if (c.length < 2) return c.length ? [c] : [];
  const root = c.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (root[r] !== r) r = root[r];
    root[i] = r;
    return r;
  };
  for (let i = 0; i < c.length; i++)
    for (let j = i + 1; j < c.length; j++) {
      if (find(i) === find(j)) continue;
      if (probeSees(gi, c[i].tile, c[i].local, c[j].local) < MUTUAL) continue;
      if (probeSees(gi, c[j].tile, c[j].local, c[i].local) < MUTUAL) continue;
      root[find(j)] = find(i);
    }
  const groups = new Map<number, Candidate[]>();
  for (let i = 0; i < c.length; i++) {
    const g = groups.get(find(i));
    if (g) g.push(c[i]);
    else groups.set(find(i), [c[i]]);
  }
  const total = (g: Candidate[]) => g.reduce((s, x) => s + x.w, 0);
  const low = (g: Candidate[]) => Math.min(...g.map((x) => x.key));
  return [...groups.values()].sort((a, b) => total(b) - total(a) || low(a) - low(b));
}

/**
 * The probes for a light at `p` (replay frame): null when no volume holds it or no probe sees it (then the
 * light gets no visibility term). `twoSided` (lights of the gadgets that sit on a wall and breach it: the
 * light is placed in the wall's plane, so probes on both sides see it): the two heaviest groups of the
 * 4 × 4 × 4 block around the light's cell, up to `max / 2` probes each, with `split` between them.
 */
export function pickProbes(
  gi: GiView,
  p: Readonly<Vec3>,
  max = FX_LIGHT_PROBES,
  twoSided = false,
): LightOcclusion | null {
  for (let v = 0; v < gi.count; v++) {
    const vol = volume(gi, v);
    const { counts, spacing } = vol;
    if (!(counts[0] > 0 && counts[1] > 0 && counts[2] > 0)) continue;
    const local = toLocal(vol, p);
    const g = [0, 1, 2].map((k) => local[k] / spacing[k] + 0.5 * (counts[k] - 1));
    if (g.some((x, k) => !(x > -0.5 && x < counts[k] - 0.5))) continue;
    const base = g.map((x, k) => Math.max(0, Math.min(counts[k] - 1, Math.floor(x))));
    const a = g.map((x, k) => Math.max(0, Math.min(1, x - base[k])));
    const probe = (pc: readonly number[]): Candidate | null => {
      const tile: [number, number] = [vol.tile[0] + pc[0], vol.tile[1] + pc[2] * counts[1] + pc[1]];
      const at = (tile[1] * gi.probeW + tile[0]) * 4;
      if (at < 0 || at + 3 >= gi.probe.length || half(gi.probe[at + 3]) > 0.5) return null;
      const pos: Vec3 = [0, 1, 2].map(
        (k) => (pc[k] - 0.5 * (counts[k] - 1) + half(gi.probe[at + k])) * spacing[k],
      ) as Vec3;
      return {
        local: pos,
        w: 0,
        tile,
        sees: probeSees(gi, tile, pos, local),
        key: tile[1] * 65536 + tile[0],
      };
    };
    const seen = new Map<number, Candidate>();
    for (let i = 0; i < 8; i++) {
      const off = [i & 1, (i >> 1) & 1, (i >> 2) & 1];
      const pc = base.map((b, k) => Math.min(counts[k] - 1, b + off[k]));
      const c = probe(pc);
      if (!c || seen.has(c.key)) continue;
      const tri = off.reduce((s, o, k) => s * (o ? a[k] : 1 - a[k]), 1);
      c.w = Math.max(0.001, tri) * c.sees;
      seen.set(c.key, c);
    }
    const block = (): Candidate[] => {
      for (let dz = -1; dz <= 2; dz++)
        for (let dy = -1; dy <= 2; dy++)
          for (let dx = -1; dx <= 2; dx++) {
            const pc = [base[0] + dx, base[1] + dy, base[2] + dz];
            if (pc.some((x, k) => x < 0 || x >= counts[k])) continue;
            const c = probe(pc);
            if (!c || seen.has(c.key)) continue;
            const d2 =
              (c.local[0] - local[0]) ** 2 + (c.local[1] - local[1]) ** 2 + (c.local[2] - local[2]) ** 2;
            c.w = c.sees / (1 + d2);
            seen.set(c.key, c);
          }
      return [...seen.values()].filter((c) => c.sees >= 0.25);
    };
    const best = (c: Candidate[], n: number) => c.sort((x, y) => y.w - x.w || x.key - y.key).slice(0, n);
    const strip = (c: Candidate[]) => c.map(({ key: _k, ...o }) => o);
    if (twoSided) {
      // the whole block, one weight scale (the cell's trilinear weights would favour one side)
      seen.clear();
      const groups = sideGroups(gi, best(block(), 16));
      if (groups.length >= 2) {
        const nb = Math.min(groups[1].length, max >> 1);
        const ga = groups[0].slice(0, max - nb);
        return { vol: v, probes: strip([...ga, ...groups[1].slice(0, nb)]), ring: 2, split: ga.length };
      }
      return pickProbes(gi, p, max, false);
    }
    let ring: 1 | 2 = 1;
    let picked = [...seen.values()].filter((c) => c.sees >= 0.25);
    if (!picked.length) {
      ring = 2;
      picked = block();
    }
    if (!picked.length) return null;
    // the best few only (ring 2 can hold 64; moving lights, e.g. muzzles, are picked every frame)
    const group = sideGroups(gi, best(picked, 12))[0];
    return { vol: v, probes: strip(group.slice(0, max)), ring };
  }
  return null;
}

/**
 * CPU mirror of the shader's term: visibility (0..1) of the replay point `x` from the light at `light`
 * (`n`: the surface normal there, replay frame; `bias` m, the `r6FxBias` uniform).
 */
export function visibilityAt(
  gi: GiView,
  occ: LightOcclusion,
  light: Readonly<Vec3>,
  x: Readonly<Vec3>,
  n: Readonly<Vec3> | null,
  bias: number,
): number {
  const miss = missOf(volume(gi, occ.vol));
  const samples = probeSamples(gi, occ, light, x, n, bias);
  // per probe: its own test, and the share it hands to the far end (a miss texel short of the point)
  const own = samples.map(([bd, m, m2]) => (m >= miss ? 1 : chebyshev([m, m2], bd)));
  const hand = samples.map(([bd, m]) => (bd > m && m >= miss ? Math.min(1, (bd - m) / FX_FAR_RAMP) : 0));
  let far = 1;
  if (hand.some((h) => h > 0)) {
    // the far end: the fragment's own cage (the shader's test point: off the surface along the normal)
    const lr: Vec3 = [light[0] - x[0], light[1] - x[1], light[2] - x[2]];
    const d = Math.hypot(lr[0], lr[1], lr[2]) || 1;
    const nn = n ?? ([lr[0] / d, lr[1] / d, lr[2] / d] as Vec3);
    const cage = fragmentCage(gi, [x[0] + nn[0] * bias, x[1] + nn[1] * bias, x[2] + nn[2] * bias]);
    if (cage) far = farEnd(gi, cage, light);
  }
  return combineVisibilities(
    occ,
    own.map((v, k) => v - (1 - far) * hand[k]),
  );
}

/** A probe's visibility of the local point `x` with the miss rule (texels at or above `miss` m block nothing). */
function probeSeesMiss(
  gi: GiView,
  tile: readonly [number, number],
  p: Readonly<Vec3>,
  x: Readonly<Vec3>,
  miss: number,
): number {
  const [bd, m, m2] = probeSample(gi, tile, p, x);
  return m >= miss ? 1 : chebyshev([m, m2], bd);
}

/** The volume's miss distance: `FX_MISS` × its ray reach. */
function missOf(vol: Volume): number {
  return FX_MISS * vol.reach;
}

/** The shader's combination of the probes' own visibilities (weighted mean; two-sided: the better side). */
export function combineVisibilities(occ: LightOcclusion, each: readonly number[]): number {
  const split = occ.split ?? 0;
  const side = (from: number, to: number) => {
    let vis = 0;
    let wsum = 0;
    for (let i = from; i < to; i++) {
      vis += occ.probes[i].w * each[i];
      wsum += occ.probes[i].w;
    }
    return wsum > 0 ? vis / wsum : 1;
  };
  const n = occ.probes.length;
  return split > 0 && split < n ? Math.max(side(0, split), side(split, n)) : side(0, n);
}

/** Each probe's own visibility of `x` (the terms `visibilityAt` weighs; for tuning the combination). */
export function probeVisibilities(
  gi: GiView,
  occ: LightOcclusion,
  light: Readonly<Vec3>,
  x: Readonly<Vec3>,
  n: Readonly<Vec3> | null,
  bias: number,
): number[] {
  const miss = missOf(volume(gi, occ.vol));
  return probeSamples(gi, occ, light, x, n, bias).map(([bd, m, m2]) =>
    m >= miss ? 1 : chebyshev([m, m2], bd),
  );
}

/**
 * Each probe's raw sample for the point `x` after the bias: distance, texel mean, texel mean² (for tuning
 * the test offline; `probeVisibilities` is their Chebyshev visibility).
 */
export function probeSamples(
  gi: GiView,
  occ: LightOcclusion,
  light: Readonly<Vec3>,
  x: Readonly<Vec3>,
  n: Readonly<Vec3> | null,
  bias: number,
): [number, number, number][] {
  const lr: Vec3 = [light[0] - x[0], light[1] - x[1], light[2] - x[2]];
  const d = Math.hypot(lr[0], lr[1], lr[2]) || 1;
  const toL: Vec3 = [lr[0] / d, lr[1] / d, lr[2] / d];
  const nn = n ?? toL;
  const xb: Vec3 = [0, 1, 2].map((k) => x[k] + (nn[k] * 0.3 + toL[k] * 0.7) * bias) as Vec3;
  const xl = toLocal(volume(gi, occ.vol), xb);
  return occ.probes.map((p) => probeSample(gi, p.tile, p.local, xl));
}

/** One probe of the fragment's cage: local position, atlas tile, how much it speaks for the fragment. */
export interface CageProbe {
  local: Vec3;
  tile: [number, number];
  w: number;
}

/** The fragment's cage: its volume, that volume's ray reach and miss distance, the probes. */
export interface FragmentCage {
  vol: number;
  reach: number;
  miss: number;
  probes: CageProbe[];
}

/**
 * The fragment's own GI cage (the end of the path the light's probes cannot reach: the distance texels stop
 * at the ray reach): the 8 probes around the test point `xb` (replay frame) in the finest volume holding it,
 * as the GI samples them, each weighted by trilinear weight × how well it sees the point. Null outside
 * every volume, or when no probe sees the point (the set-up of the shader's `r6FxFarEnd`, per light).
 */
export function fragmentCage(gi: GiView, xb: Readonly<Vec3>): FragmentCage | null {
  const cell = cageCell(gi, xb);
  if (!cell) return null;
  const probes: CageProbe[] = cell.probes.map((p) => ({
    local: p.local,
    tile: p.tile,
    w: Math.max(0.001, p.tri) * probeSees(gi, p.tile, p.local, cell.local),
  }));
  if (probes.reduce((s, p) => s + p.w, 0) < 1e-3) return null;
  return { vol: cell.vol, reach: cell.v.reach, miss: missOf(cell.v), probes };
}

/** The 8 active probes around the replay point `xb` in the finest volume holding it, with trilinear weights. */
function cageCell(
  gi: GiView,
  xb: Readonly<Vec3>,
): {
  vol: number;
  v: Volume;
  local: Vec3;
  probes: { local: Vec3; tile: [number, number]; tri: number }[];
} | null {
  for (let v = 0; v < gi.count; v++) {
    const vol = volume(gi, v);
    const { counts, spacing } = vol;
    if (!(counts[0] > 0 && counts[1] > 0 && counts[2] > 0)) continue;
    const local = toLocal(vol, xb);
    const g = [0, 1, 2].map((k) => local[k] / spacing[k] + 0.5 * (counts[k] - 1));
    const edge = Math.min(...g.map((x, k) => Math.min(x + 0.5, counts[k] - 0.5 - x)));
    if (!(edge > 0)) continue;
    const base = g.map((x, k) => Math.max(0, Math.min(counts[k] - 1, Math.floor(x))));
    const a = g.map((x, k) => Math.max(0, Math.min(1, x - base[k])));
    const probes: { local: Vec3; tile: [number, number]; tri: number }[] = [];
    for (let i = 0; i < 8; i++) {
      const off = [i & 1, (i >> 1) & 1, (i >> 2) & 1];
      const pc = base.map((b, k) => Math.min(counts[k] - 1, b + off[k]));
      const tile: [number, number] = [vol.tile[0] + pc[0], vol.tile[1] + pc[2] * counts[1] + pc[1]];
      const at = (tile[1] * gi.probeW + tile[0]) * 4;
      if (at < 0 || at + 3 >= gi.probe.length || half(gi.probe[at + 3]) > 0.5) continue;
      const pos = [0, 1, 2].map(
        (k) => (pc[k] - 0.5 * (counts[k] - 1) + half(gi.probe[at + k])) * spacing[k],
      ) as Vec3;
      probes.push({ local: pos, tile, tri: off.reduce((s, o, k) => s * (o ? a[k] : 1 - a[k]), 1) });
    }
    return { vol: v, v: vol, local, probes };
  }
  return null;
}

/** How well the cage sees the light at `light` (replay frame): the weighted mean (the shader's `r6FxFarEnd`). */
export function farEnd(gi: GiView, cage: FragmentCage, light: Readonly<Vec3>): number {
  const ll = toLocal(volume(gi, cage.vol), light);
  let vis = 0;
  let wsum = 0;
  for (const p of cage.probes) {
    if (p.w <= 0) continue;
    vis += p.w * probeSeesMiss(gi, p.tile, p.local, ll, cage.miss);
    wsum += p.w;
  }
  return wsum > 0 ? vis / wsum : 1;
}

/**
 * The fragment end's raw terms, for tuning the cage offline. The cage is taken at x + (n · (1 − toward) +
 * toL · toward) · bias (the GI's own: n · 0.2 + view · 0.8 at its volume bias); per probe: its trilinear
 * weight there, the wrap cosine (towards the probe from x, against n: the GI's back-face weight), its
 * sample towards the cage point (distance, texel mean, mean²) and towards the light (the same three).
 * Also the volume's ray reach and its GI bias.
 */
export function fragmentSamples(
  gi: GiView,
  light: Readonly<Vec3>,
  x: Readonly<Vec3>,
  n: Readonly<Vec3> | null,
  bias: number,
  toward = 0,
): { reach: number; bias: number; s: number[][] } | null {
  const lr: Vec3 = [light[0] - x[0], light[1] - x[1], light[2] - x[2]];
  const d = Math.hypot(lr[0], lr[1], lr[2]) || 1;
  const toL: Vec3 = [lr[0] / d, lr[1] / d, lr[2] / d];
  const nn = n ?? toL;
  const xb = [0, 1, 2].map((k) => x[k] + (nn[k] * (1 - toward) + toL[k] * toward) * bias) as Vec3;
  const cell = cageCell(gi, xb);
  if (!cell) return null;
  const xl = toLocal(cell.v, x);
  const nl: Vec3 = [dot3(cell.v.rows[0], nn), dot3(cell.v.rows[1], nn), dot3(cell.v.rows[2], nn)];
  const ll = toLocal(cell.v, light);
  return {
    reach: cell.v.reach,
    bias: cell.v.bias,
    s: cell.probes.map((p) => {
      const tp: Vec3 = [p.local[0] - xl[0], p.local[1] - xl[1], p.local[2] - xl[2]];
      const tl = Math.hypot(tp[0], tp[1], tp[2]) || 1;
      return [
        p.tri,
        dot3(tp, nl) / tl,
        ...probeSample(gi, p.tile, p.local, cell.local),
        ...probeSample(gi, p.tile, p.local, ll),
      ];
    }),
  };
}

/** Per-light pick cache (static lights are picked once; cleared with the GI data). */
export class OcclusionCache {
  private key = '';
  private readonly picks = new Map<string, LightOcclusion | null>();

  get(gi: GiView, p: Readonly<Vec3>, twoSided = false): LightOcclusion | null {
    if (gi.key !== this.key || this.picks.size > 512) {
      this.picks.clear();
      this.key = gi.key;
    }
    const k = `${p[0].toFixed(3)},${p[1].toFixed(3)},${p[2].toFixed(3)}${twoSided ? '|2' : ''}`;
    let o = this.picks.get(k);
    if (o === undefined) {
      o = pickProbes(gi, p, FX_LIGHT_PROBES, twoSided);
      this.picks.set(k, o);
    }
    return o;
  }

  clear(): void {
    this.picks.clear();
    this.key = '';
  }
}
