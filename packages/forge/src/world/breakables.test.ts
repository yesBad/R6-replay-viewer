/** Unit 34: breakable group evidence (surfaces, impact profiles, body count) from a synthetic payload. */
import { describe, expect, it } from 'vitest';
import {
  GROUP_CLASS,
  groupComponents,
  isOrthonormalFrame,
  KIND_SURFACE_TYPE,
  parseBreakableGroup,
  parseGroupSurfaces,
} from './breakables';

/** Payload builder: header (u32 0, u32 bodies) then components `u16 seq, u16 0xFBF8, u32 0, u32 class, data`. */
function payload(bodies: number, comps: [number, number[] | Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [];
  const head = new DataView(new ArrayBuffer(8));
  head.setUint32(4, bodies, true);
  parts.push(new Uint8Array(head.buffer));
  comps.forEach(([cls, data], i) => {
    const h = new DataView(new ArrayBuffer(12));
    h.setUint16(0, i + 1, true);
    h.setUint16(2, 0xfbf8, true);
    h.setUint32(8, cls, true);
    parts.push(new Uint8Array(h.buffer));
    if (data instanceof Uint8Array) parts.push(data);
    else {
      const f = new DataView(new ArrayBuffer(data.length * 4));
      for (const [k, v] of data.entries()) f.setFloat32(k * 4, v, true);
      parts.push(new Uint8Array(f.buffer));
    }
  });
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const u32 = (v: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v, true);
  return b;
};
const tri = (i: number, j: number, k: number) => {
  const b = new Uint8Array(10);
  const d = new DataView(b.buffer);
  d.setUint16(0, i, true);
  d.setUint16(2, j, true);
  d.setUint16(4, k, true);
  d.setUint16(6, 3, true);
  return b;
};
// upright surface: u = x, v = z, n = -y, origin (0, 0.1, 1.5)
const FRAME = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0.1, 1.5, 1];

describe('breakable group evidence', () => {
  it('decodes surfaces: frame, outline bounds, vertices, triangles, half thickness', () => {
    const p = payload(1, [
      [GROUP_CLASS.SURFACE, u32(1)],
      [GROUP_CLASS.SURFACE_FRAME, FRAME],
      [GROUP_CLASS.SURFACE_BOUNDS, [-2, -1.5, 2, 1.5]],
      [GROUP_CLASS.SURFACE_COUNT, u32(4)],
      [GROUP_CLASS.SURFACE_VERTEX, [-2, -1.5, 0, 0, 1, 1, 1, 1]],
      [GROUP_CLASS.SURFACE_VERTEX, [2, -1.5, 0, 0, 1, 1, 1, 1]],
      [GROUP_CLASS.SURFACE_VERTEX, [2, 1.5, 0, 0, 1, 1, 1, 1]],
      [GROUP_CLASS.SURFACE_VERTEX, [-2, 1.5, 0, 0, 1, 1, 1, 1]],
      [GROUP_CLASS.SURFACE_TRIANGLE, tri(0, 1, 2)],
      [GROUP_CLASS.SURFACE_TRIANGLE, tri(0, 2, 3)],
      // a later bounds record (per cell) does not replace the outline bounds
      [GROUP_CLASS.SURFACE_BOUNDS, [-1, -1, 1, 1]],
      [GROUP_CLASS.SURFACE_COUNT, [0, 0, 0.01, 0, 0, 0]],
      // second surface without bounds → dropped
      [GROUP_CLASS.SURFACE_FRAME, FRAME],
      [0x12345678, [1, 2, 3]],
    ]);
    expect(groupComponents(p).map((c) => c.cls)[1]).toBe(GROUP_CLASS.SURFACE_FRAME);
    const s = parseGroupSurfaces(7n, p);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({
      bounds2d: [-2, -1.5, 2, 1.5],
      vertices: 4,
      triangles: 2,
      group: 7n,
    });
    expect(s[0].halfThickness).toBeCloseTo(0.01, 6);
    expect(s[0].frame.map((v) => +v.toFixed(5))).toEqual(FRAME);
  });

  it('splits bent surfaces into facets that share outline data and thickness', () => {
    // header N = 2: two frames, each followed by its bounds in one unfolded (u, v) space
    const tilted = [0.5, 0, 0.8660254, 0, 0, 1, 0, 0, -0.8660254, 0, 0.5, 0, 0, 0.1, 2.5, 1];
    const p = payload(1, [
      [GROUP_CLASS.SURFACE, u32(2)],
      [GROUP_CLASS.SURFACE_FRAME, FRAME],
      [GROUP_CLASS.SURFACE_BOUNDS, [0, -2, 0.9, 0]],
      [GROUP_CLASS.SURFACE_FRAME, tilted],
      [GROUP_CLASS.SURFACE_BOUNDS, [0.9, -2, 1.6, 0]],
      [GROUP_CLASS.SURFACE_COUNT, u32(6)],
      [GROUP_CLASS.SURFACE_TRIANGLE, tri(0, 1, 2)],
      [GROUP_CLASS.SURFACE_BOUNDS, [-9, -9, 9, 9]],
      [GROUP_CLASS.SURFACE_COUNT, [0, 0, 0.01, 0, 0, 0]],
    ]);
    const s = parseGroupSurfaces(3n, p);
    expect(s.map((x) => x.bounds2d)).toEqual([
      [0, -2, Math.fround(0.9), 0],
      [Math.fround(0.9), -2, Math.fround(1.6), 0],
    ]);
    for (const x of s) expect(x).toMatchObject({ vertices: 6, triangles: 1, facets: 2 });
    for (const x of s) expect(x.halfThickness).toBeCloseTo(0.01, 6);
  });

  it('rejects non-orthonormal frames and reads body count + impact profiles', () => {
    expect(isOrthonormalFrame(FRAME)).toBe(true);
    expect(isOrthonormalFrame([2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).toBe(false);
    const p = payload(25, [
      [GROUP_CLASS.SURFACE_FRAME, [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]],
      [GROUP_CLASS.SURFACE_BOUNDS, [0, 0, 1, 1]],
    ]);
    const kinds = new Map<bigint, number>([
      [0x10n, KIND_SURFACE_TYPE],
      [0x11n, 0x505a2021],
    ]);
    const ev = parseBreakableGroup({ kindOf: (u) => kinds.get(u) }, 9n, p, [0x10n, 0x11n]);
    expect(ev).toEqual({ uid: 9n, bodies: 25, surfaces: [], surfaceTypes: [0x10n] });
  });
});
