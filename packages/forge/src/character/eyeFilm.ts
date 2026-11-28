/**
 * Eye film depth fade, baked per vertex (unit 48). The eye film shader 0x2B188360D9 (tear film, eye-corner
 * shadow shells) fades a film out where it touches what is behind it:
 *
 *   depthMask = saturate(|depth-buffer position − pixel position| · DepthScale)
 *   opacity   = DiffuseColor.a · (1 − |1 − n·v|^FresnelExponent) · depthMask · vertexColor.a
 *
 * The renderer has no depth texture for character materials, so the depth term is baked: for each film
 * vertex, the distance to the nearest opaque / alpha-tested triangle of the same part (the eyeball, the
 * skin), in bind pose, stands in for the distance along the view ray. That is exact for a film seen
 * along its normal and smaller (more transparent) at grazing angles. The fresnel term is evaluated in the
 * renderer (features/characters/materials.ts).
 */

export interface TriangleSoup {
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
}

/** Squared distance from p to triangle abc (Ericson, Real-Time Collision Detection 5.1.5). */
export function pointTriangleDist2(
  px: number,
  py: number,
  pz: number,
  t: ArrayLike<number>,
  a: number,
  b: number,
  c: number,
): number {
  const ax = t[a * 3];
  const ay = t[a * 3 + 1];
  const az = t[a * 3 + 2];
  const abx = t[b * 3] - ax;
  const aby = t[b * 3 + 1] - ay;
  const abz = t[b * 3 + 2] - az;
  const acx = t[c * 3] - ax;
  const acy = t[c * 3 + 1] - ay;
  const acz = t[c * 3 + 2] - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  const at = (u: number, v: number) => {
    const qx = ax + abx * u + acx * v - px;
    const qy = ay + aby * u + acy * v - py;
    const qz = az + abz * u + acz * v - pz;
    return qx * qx + qy * qy + qz * qz;
  };
  if (d1 <= 0 && d2 <= 0) return at(0, 0);
  const bpx = px - t[b * 3];
  const bpy = py - t[b * 3 + 1];
  const bpz = pz - t[b * 3 + 2];
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return at(1, 0);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return at(d1 / (d1 - d3), 0);
  const cpx = px - t[c * 3];
  const cpy = py - t[c * 3 + 1];
  const cpz = pz - t[c * 3 + 2];
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return at(0, 1);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return at(0, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return at(1 - w, w);
  }
  const denom = 1 / (va + vb + vc);
  return at(vb * denom, vc * denom);
}

/**
 * Per-vertex depth mask of a film: RGBA floats (rgb 1, alpha = saturate(gap · depthScale)) for every
 * vertex of `positions`; vertices outside `filmIndices` get alpha 1. Only occluder triangles within
 * 1 / depthScale of the film's bounds are tested (beyond that the mask is 1 anyway).
 */
export function filmDepthMask(
  positions: ArrayLike<number>,
  filmIndices: ArrayLike<number>,
  occluders: readonly TriangleSoup[],
  depthScale: number,
): Float32Array<ArrayBuffer> {
  const n = positions.length / 3;
  const out = new Float32Array(n * 4).fill(1);
  if (!(depthScale > 0)) return out;
  const reach = 1 / depthScale;
  const used = new Set<number>();
  for (let i = 0; i < filmIndices.length; i++) used.add(filmIndices[i]);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const v of used)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], positions[v * 3 + k]);
      max[k] = Math.max(max[k], positions[v * 3 + k]);
    }
  // candidate triangles: bounding box overlaps the film box grown by `reach`
  const cand: { t: ArrayLike<number>; a: number; b: number; c: number }[] = [];
  for (const o of occluders)
    for (let i = 0; i + 2 < o.indices.length; i += 3) {
      const a = o.indices[i];
      const b = o.indices[i + 1];
      const c = o.indices[i + 2];
      let ok = true;
      for (let k = 0; k < 3 && ok; k++) {
        const lo = Math.min(o.positions[a * 3 + k], o.positions[b * 3 + k], o.positions[c * 3 + k]);
        const hi = Math.max(o.positions[a * 3 + k], o.positions[b * 3 + k], o.positions[c * 3 + k]);
        ok = hi >= min[k] - reach && lo <= max[k] + reach;
      }
      if (ok) cand.push({ t: o.positions, a, b, c });
    }
  for (const v of used) {
    const px = positions[v * 3];
    const py = positions[v * 3 + 1];
    const pz = positions[v * 3 + 2];
    let best = reach * reach;
    for (const t of cand) {
      const d = pointTriangleDist2(px, py, pz, t.t, t.a, t.b, t.c);
      if (d < best) best = d;
    }
    out[v * 4 + 3] = Math.min(1, Math.sqrt(best) * depthScale);
  }
  return out;
}
