/** Unit 69: scene emission measured in a GI bake — analytic probe fields with known emitters. */
import type { MapMaterial, MapMesh, MapPlacementGroup } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  type BakeEmitter,
  leastSquares,
  measureBakedEmission,
  type ProbeField,
  type V3,
} from './emissiveBake';
import {
  applyBakedEmission,
  bakeSceneEmission,
  packedBytes,
  type SceneBakeResult,
} from './emissiveBakeScene';
import { BufferSet, u8 } from './pack';

/** Two counter-clockwise triangles of the quad x ∈ [x0, x0 + w], z ∈ [0, 1] at y = 0, front +y. */
function quad(x0: number, w = 1): Float32Array {
  const a = [x0, 0, 0];
  const b = [x0 + w, 0, 0];
  const c = [x0 + w, 0, 1];
  const d = [x0, 0, 1];
  // (b − a) × (d − a) = +y·… : order a, d, c / a, c, b faces +y
  return Float32Array.from([...a, ...d, ...c, ...a, ...c, ...b]);
}

/** Reference projected solid angle of a quad towards `dir` by dense midpoint integration (not the code under test). */
function refFF(x0: number, w: number, p: V3, dir: V3): number {
  const n = 120;
  let s = 0;
  for (let i = 0; i < n; i++)
    for (let k = 0; k < n; k++) {
      const x = x0 + ((i + 0.5) / n) * w - p[0];
      const y = -p[1];
      const z = (k + 0.5) / n - p[2];
      const r = Math.hypot(x, y, z);
      const cosE = -y / r; // the quad's normal is +y; the probe must be in front (y < 0 here → p[1] > 0)
      if (cosE <= 0) continue;
      const dA = (w / n) * (1 / n);
      const c = (dir[0] * x + dir[1] * y + dir[2] * z) / r;
      if (c > 0) s += (dA * cosE * c) / (r * r);
    }
  return s;
}

/** 36 directions on a Fibonacci sphere. */
const DIRS: V3[] = Array.from({ length: 36 }, (_, i) => {
  const z = 1 - (2 * (i + 0.5)) / 36;
  const r = Math.sqrt(1 - z * z);
  const a = i * Math.PI * (3 - Math.sqrt(5));
  return [r * Math.cos(a), r * Math.sin(a), z];
});

function field(
  emitters: { x0: number; w: number; L: number }[],
  probes: V3[],
  opts: { background?: number; distance?: number } = {},
): ProbeField {
  const bg = opts.background ?? 0.01;
  return {
    count: probes.length,
    position: (i) => probes[i],
    directions: () => DIRS,
    irradiance: (i, d) => {
      let e = bg * (1 + 0.3 * d[2]);
      for (const q of emitters) if (probes[i][1] > 0) e += q.L * refFF(q.x0, q.w, probes[i], d);
      return [e, e, e];
    },
    distance: () => opts.distance ?? 50,
  };
}

const front: V3[] = [];
for (const x of [-0.25, 0.25, 0.5, 0.75, 1.25])
  for (const y of [0.4, 0.8, 1.4]) for (const z of [0.2, 0.5, 0.9]) front.push([x, y, z]);
const behind: V3[] = front.map((p) => [p[0], -p[1], p[2]]);

describe('measureBakedEmission (unit 69)', () => {
  it('recovers an emitter radiance from probe irradiance', () => {
    const f = field([{ x0: 0, w: 1, L: 0.02 }], front);
    const r = measureBakedEmission([{ key: 'a', tris: quad(0), measure: true }], f).get('a');
    expect(r).toBeDefined();
    expect(r?.probes).toBeGreaterThanOrEqual(8);
    expect((r?.radiance ?? 0) / 0.02).toBeGreaterThan(0.95);
    expect((r?.radiance ?? 0) / 0.02).toBeLessThan(1.05);
  });

  it('separates a measured emitter from an unmeasured neighbour', () => {
    const emitters: BakeEmitter[] = [
      { key: 'a', tris: quad(0), measure: true },
      { key: 'b', tris: quad(1.6, 0.6), measure: false },
    ];
    const probes = [...front, ...front.map((p) => [p[0] + 1.6, p[1], p[2]] as V3)];
    const r = measureBakedEmission(
      emitters,
      field(
        [
          { x0: 0, w: 1, L: 0.01 },
          { x0: 1.6, w: 0.6, L: 0.2 },
        ],
        probes,
      ),
    );
    expect(r.has('b')).toBe(false);
    expect((r.get('a')?.radiance ?? 0) / 0.01).toBeGreaterThan(0.9);
    expect((r.get('a')?.radiance ?? 0) / 0.01).toBeLessThan(1.1);
  });

  it('only counts probes in front of the emitter that see it', () => {
    expect(measureBakedEmission([{ key: 'a', tris: quad(0), measure: true }], field([], behind)).size).toBe(
      0,
    );
    const occluded = field([{ x0: 0, w: 1, L: 0.02 }], front, { distance: 0.1 });
    expect(measureBakedEmission([{ key: 'a', tris: quad(0), measure: true }], occluded).size).toBe(0);
  });

  it('reports 0 radiance for a dark emitter', () => {
    const r = measureBakedEmission([{ key: 'a', tris: quad(0), measure: true }], field([], front)).get('a');
    expect(Math.abs(r?.radiance ?? 1)).toBeLessThan(1e-4);
  });

  it('least squares solves a small exact system', () => {
    const X = [Float64Array.from([1, 1, 1, 1]), Float64Array.from([0, 1, 2, 3])];
    const b = leastSquares(X, Float64Array.from([1, 3, 5, 7]));
    expect(b?.[0]).toBeCloseTo(1, 9);
    expect(b?.[1]).toBeCloseTo(2, 9);
    expect(
      leastSquares([Float64Array.from([1, 1]), Float64Array.from([2, 2])], Float64Array.from([1, 1])),
    ).toBeUndefined();
  });
});

describe('bakeSceneEmission (unit 69)', () => {
  it('measures scene-referred materials per unit of colour × mean texture', async () => {
    const bs = new BufferSet(1 << 20);
    const pos = quad(0);
    const position = bs.push('geometry', u8(pos));
    const index = bs.push('geometry', u8(Uint16Array.from([0, 1, 2, 3, 4, 5])));
    const instances = bs.push(
      'instances',
      u8(Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])),
    );
    const mesh = {
      id: 0,
      vertexCount: 6,
      attributes: { position: { view: position, format: 'f32x3' } },
      index: { view: index, type: 'u16' },
      lods: [{ submeshes: [{ start: 0, count: 6, slot: 0 }] }],
      bounds: { min: [0, 0, 0], max: [1, 0, 1] },
    } as MapMesh;
    const placement = {
      mesh: 0,
      materials: [0],
      instances,
      count: 1,
      kind: 'static',
      bounds: mesh.bounds,
    } as MapPlacementGroup;
    const mat: MapMaterial = {
      id: 0,
      uid: '42',
      color: [1, 1, 1, 1],
      alphaMode: 'opaque',
      emissive: 7,
      emissiveColor: [1, 0.5, 0.25],
      emissiveStrength: 0.02,
      emissiveScene: 1,
      emissiveSceneStrength: 0.002,
    };
    const plain: MapMaterial = { ...mat, id: 1, uid: '43', emissiveSceneStrength: undefined };
    // a uniform sRGB 128 texture: linear 0.2158
    const rgba = new Uint8Array(4 * 4 * 4).fill(128);
    const res = await bakeSceneEmission({
      materials: [mat, plain],
      meshes: [mesh],
      placements: [placement],
      bytes: packedBytes(bs.buffers),
      texture: async (id) => (id === 7 ? { rgba, width: 4, height: 4, srgb: true } : undefined),
      field: field([{ x0: 0, w: 1, L: 0.02 }], front),
    });
    expect(res.candidates).toBe(1);
    const e = res.byUid.get('42');
    expect(e).toBeDefined();
    const t = ((128 / 255 + 0.055) / 1.055) ** 2.4;
    const ct = 0.2126 * t + 0.7152 * 0.5 * t + 0.0722 * 0.25 * t;
    expect(e?.colourTex).toBeCloseTo(ct, 5);
    expect((e?.scene ?? 0) / (0.02 / ct)).toBeGreaterThan(0.95);
    expect((e?.scene ?? 0) / (0.02 / ct)).toBeLessThan(1.05);
  });

  it('does nothing without scene-referred materials', async () => {
    const res = await bakeSceneEmission({
      materials: [],
      meshes: [],
      placements: [],
      bytes: () => undefined,
      texture: async () => undefined,
      field: field([], front),
    });
    expect(res.candidates).toBe(0);
    expect(res.byUid.size).toBe(0);
  });
});

describe('applyBakedEmission (unit 69)', () => {
  const m = (id: number, uid: string, ss?: number): MapMaterial => ({
    id,
    uid,
    color: [1, 1, 1, 1],
    alphaMode: 'opaque',
    emissiveStrength: 0.05,
    emissiveColor: [1, 1, 1],
    emissiveSceneStrength: ss,
  });
  const entry = (scene: number) => ({
    scene,
    colourTex: 1,
    emission: { radiance: scene, probes: 9, q25: scene, q75: scene },
  });

  it('writes measured values on every variant and infers the rest from the median ratio', () => {
    // a tinted variant shares uid 'a'; 'c' is not seen; 'd' has no scene strength
    const mats = [
      m(0, 'a', 0.002),
      m(1, 'a', 0.002),
      m(2, 'b', 0.004),
      m(3, 'c', 0.01),
      m(4, 'd'),
      m(5, 'e', 0.001),
    ];
    const res: SceneBakeResult = {
      byUid: new Map([
        ['a', entry(0.02)],
        ['b', entry(0.004)],
        ['e', entry(0)],
      ]),
      candidates: 4,
    };
    const r = applyBakedEmission(mats, res);
    expect(r.measured).toBe(3);
    expect(r.inferred).toBe(1);
    // ratios 10, 1, 0 → median 1
    expect(r.ratio).toBe(1);
    expect(mats[0].emissiveSceneBaked).toBe(0.02);
    expect(mats[1].emissiveSceneBaked).toBe(0.02);
    expect(mats[2].emissiveSceneBaked).toBe(0.004);
    expect(mats[3].emissiveSceneBaked).toBe(0.01);
    expect(mats[4].emissiveSceneBaked).toBeUndefined();
    expect(mats[5].emissiveSceneBaked).toBe(0);
  });

  it('keeps unit 66 (no field) when nothing was measured', () => {
    const mats = [m(0, 'a', 0.002)];
    const r = applyBakedEmission(mats, { byUid: new Map(), candidates: 1 });
    expect(r).toEqual({ measured: 0, inferred: 0, ratio: undefined });
    expect(mats[0].emissiveSceneBaked).toBeUndefined();
  });
});
