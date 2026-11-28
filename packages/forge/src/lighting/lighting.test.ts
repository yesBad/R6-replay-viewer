import { describe, expect, it } from 'vitest';
import { decodeBc6hBlock, floatToHalf, halfToFloat } from './bc6h';
import { extractLighting } from './extract';
import {
  GI_BLOB_KIND,
  GI_SPACING_TAG,
  GI_VOLUME_COMPONENT,
  GI_VOLUME_LINK,
  parseGiBlob,
  parseGiVolumeEntity,
} from './gi';
import { writeSceneLighting } from './hook';
import { AABB_COMPONENT, BAKE_ONLY_LUMENS, LIGHT_COMPONENT, parseLightEntity } from './lights';
import { octEncode } from './sky';
import { LIGHTING_BIN, LIGHTING_JSON, LIGHTING_VERSION } from './version';

// ── synthetic builders ──

class Bytes {
  private b: number[] = [];
  get length() {
    return this.b.length;
  }
  u8(v: number) {
    this.b.push(v & 255);
    return this;
  }
  u16(v: number) {
    return this.u8(v).u8(v >> 8);
  }
  u32(v: number) {
    const d = new DataView(new ArrayBuffer(4));
    d.setUint32(0, v >>> 0, true);
    for (let i = 0; i < 4; i++) this.u8(d.getUint8(i));
    return this;
  }
  u64(v: bigint) {
    const d = new DataView(new ArrayBuffer(8));
    d.setBigUint64(0, v, true);
    for (let i = 0; i < 8; i++) this.u8(d.getUint8(i));
    return this;
  }
  f32(v: number) {
    const d = new DataView(new ArrayBuffer(4));
    d.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) this.u8(d.getUint8(i));
    return this;
  }
  zeros(n: number) {
    for (let i = 0; i < n; i++) this.u8(0);
    return this;
  }
  bytes(a: Uint8Array) {
    for (const x of a) this.u8(x);
    return this;
  }
  /** Inline component marker (data follows at marker + 10). */
  marker(classId: number) {
    return this.u16(0xfbf8).u32(0).u32(classId);
  }
  pad(to: number) {
    while (this.b.length < to) this.u8(0);
    return this;
  }
  done() {
    return Uint8Array.from(this.b);
  }
}

/** Entity payload: kind + column-major matrix at +4, components from 64. */
function entity(matrix: number[]): Bytes {
  const b = new Bytes().u32(0x3adfcf6c);
  for (const v of matrix) b.f32(v);
  return b.pad(64).zeros(2);
}
const T = (x: number, y: number, z: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

function lightEntity(o: {
  type: 2 | 3;
  lumens: number;
  matrix: number[];
  box?: [number, number, number, number, number, number];
}): Uint8Array {
  const b = entity(o.matrix).marker(LIGHT_COMPONENT);
  const at = b.length;
  const f = (off: number, v: number) => {
    b.pad(at + off);
    b.f32(v);
  };
  b.pad(at + 89).u8(o.type);
  b.pad(at + 93).u8(1);
  f(97, 1);
  f(101, 0.5);
  f(105, 0.25);
  f(109, 1);
  f(113, o.lumens);
  f(123, 100);
  f(256, 0.2);
  f(260, 8);
  f(264, 0.5);
  f(268, 1);
  if (o.box) {
    b.zeros(4).marker(AABB_COMPONENT);
    for (const v of o.box) b.f32(v);
  }
  return b.zeros(8).done();
}

function volumeEntity(matrix: number[], spacing: number, box: number[]): Uint8Array {
  const b = entity(matrix).marker(GI_VOLUME_COMPONENT).zeros(8);
  const tag = b.length;
  b.u32(GI_SPACING_TAG).u16(1).f32(spacing).f32(spacing).f32(spacing);
  b.pad(tag + 31)
    .f32(0.025)
    .f32(0.03);
  b.pad(tag + 44).f32(0.9);
  b.pad(tag + 56)
    .f32(50)
    .f32(5);
  b.zeros(16).marker(AABB_COMPONENT);
  for (const v of box) b.f32(v);
  return b.zeros(8).done();
}

/** GI blob with `layers` planes of nx × ny probes (8/16 probe texels). */
function giBlob(nx: number, ny: number, nz: number, layers = Math.max(nz, 2)): Uint8Array {
  const plane = nx * ny;
  const a = new Uint8Array(plane * 4 * 16 * layers).map((_, i) => i & 255);
  const bsec = new Uint8Array(plane * 256 * 4 * layers);
  const c = new Uint8Array(plane * 8 * layers);
  const b = new Bytes()
    .u32(GI_BLOB_KIND)
    .u32(a.length)
    .bytes(a)
    .u32(bsec.length)
    .bytes(bsec)
    .u32(c.length)
    .bytes(c);
  b.u32(6).u32(0xffffffff).u32(7).u32(2).u32(3).u32(0).u32(0).f32(nx).f32(ny).f32(nz).u32(8).u32(16);
  return b.done();
}

// ── tests ──

describe('BC6H', () => {
  it('decodes a mode-11 (0x03) single-region block with index 0 to endpoint W', () => {
    // mode 0x03 (5 bits), RW/GW/BW/RX/GX/BX as 10-bit fields, then 63 index bits (all 0)
    const bits: number[] = [];
    const put = (v: number, n: number) => {
      for (let i = 0; i < n; i++) bits.push((v >> i) & 1);
    };
    put(0x03, 5);
    for (const v of [512, 256, 1023, 0, 0, 0]) put(v, 10);
    while (bits.length < 128) bits.push(0);
    const block = new Uint8Array(16);
    bits.forEach((bit, i) => {
      block[i >> 3] |= bit << (i & 7);
    });
    const out = new Uint16Array(48);
    decodeBc6hBlock(block, 0, false, out);
    const unq = (x: number) => (x === 0 ? 0 : x === 1023 ? 0xffff : ((x << 16) + 0x8000) >> 10);
    const fin = (x: number) => (unq(x) * 31) >> 6;
    for (let t = 0; t < 16; t++)
      expect([...out.subarray(t * 3, t * 3 + 3)]).toEqual([fin(512), fin(256), fin(1023)]);
    expect(halfToFloat(fin(512))).toBeCloseTo(1.5146, 3);
  });

  it('converts halves', () => {
    expect(halfToFloat(0x3c00)).toBe(1);
    expect(halfToFloat(0xc000)).toBe(-2);
    expect(halfToFloat(0x0001)).toBeCloseTo(5.96e-8, 9);
    expect(halfToFloat(0x7c00)).toBe(Number.POSITIVE_INFINITY);
    for (const v of [0, 1, -2, 0.5, 1.5146, 1e-3, 1e-6, 65504, 2.75])
      expect(Math.abs(halfToFloat(floatToHalf(v)) - v)).toBeLessThanOrEqual(Math.abs(v) * 1e-3 + 1e-7);
    expect(floatToHalf(1)).toBe(0x3c00);
    expect(floatToHalf(1e6)).toBe(0x7c00);
  });
});

describe('octahedral map', () => {
  it('puts +Z at the centre and −Z at the corners', () => {
    expect(octEncode([0, 0, 1])).toEqual([0, 0]);
    expect(octEncode([0, 0, -1]).map(Math.abs)).toEqual([1, 1]);
    expect(octEncode([1, 0, 0])).toEqual([1, 0]);
    expect(octEncode([0, -1, 0])).toEqual([0, -1]);
  });
});

describe('GI blob', () => {
  it('keeps the first nz planes of each section', () => {
    const g = parseGiBlob(giBlob(3, 2, 1));
    expect(g.counts).toEqual([3, 2, 1]);
    expect(g.layers).toBe(2);
    expect([g.irradianceTexels, g.distanceTexels]).toEqual([8, 16]);
    expect(g.irradiance.length).toBe(6 * 64);
    expect(g.distance.length).toBe(6 * 1024);
    expect(g.probes.length).toBe(6 * 8);
    const g3 = parseGiBlob(giBlob(2, 2, 3));
    expect(g3.layers).toBe(3);
    expect(g3.irradiance.length).toBe(12 * 64);
  });

  it('rejects inconsistent blobs', () => {
    const b = giBlob(2, 2, 1);
    expect(() => parseGiBlob(b.subarray(0, b.length - 4))).toThrow();
    const wrong = b.slice();
    new DataView(wrong.buffer).setFloat32(wrong.length - 12, 5, true); // nz 5 > 2 planes
    expect(() => parseGiBlob(wrong)).toThrow(/planes/);
  });
});

describe('GI volume entity', () => {
  it('reads spacing, extent, bake parameters and the grid frame', () => {
    const m = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1]; // 90° about Z
    const v = parseGiVolumeEntity(volumeEntity(m, 4, [-2, -4, 0, 6, 4, 8]));
    expect(v?.spacing).toEqual([4, 4, 4]);
    expect(v?.aabb).toEqual({ min: [-2, -4, 0], max: [6, 4, 8] });
    expect(v?.params).toMatchObject({
      irradianceGamma: 5,
      normalBias: 0.025,
      viewBias: 0.03,
      distanceExponent: 50,
    });
  });
});

describe('lights', () => {
  it('parses a point light with its clip box', () => {
    const l = parseLightEntity(
      7n,
      lightEntity({ type: 3, lumens: 800, matrix: T(1, 2, 3), box: [-1, -1, -2, 1, 1, 0] }),
    );
    expect(l).toMatchObject({
      uid: '7',
      type: 'point',
      pos: [1, 2, 3],
      color: [1, 0.5, 0.25],
      lumens: 800,
      range: 8,
      sourceRadius: 0.2,
      clip: { min: [0, 1, 1], max: [2, 3, 3] },
    });
    expect(l?.dir).toBeUndefined();
    expect(l?.bakeOnly).toBeUndefined();
  });

  it('points a spot along the local +Y axis', () => {
    // rotate +Y onto −Z (90° about X)
    const m = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 5, 1];
    const l = parseLightEntity(9n, lightEntity({ type: 2, lumens: BAKE_ONLY_LUMENS * 7, matrix: m }));
    expect(l?.type).toBe('spot');
    expect(l?.dir).toEqual([0, 0, -1]);
    expect([l?.innerCone, l?.outerCone]).toEqual([0.5, 1]);
    expect(l?.bakeOnly).toBe(true);
  });

  it('ignores entities without a light component', () => {
    expect(
      parseLightEntity(
        1n,
        entity(T(0, 0, 0))
          .zeros(400)
          .done(),
      ),
    ).toBeUndefined();
  });
});

describe('extractLighting', () => {
  it('links managers → volumes → blobs and lays out one binary file', () => {
    const vol = volumeEntity(T(100, 0, 0), 1, [-1, -1, -0.5, 1, 1, 0.5]);
    const tiny = volumeEntity(T(0, 0, 0), 1, [0, 0, 0, 1, 1, 1]);
    const manager = entity(T(0, 0, 0))
      .u32(GI_VOLUME_LINK)
      .u64(500n)
      .u64(600n)
      .u32(GI_VOLUME_LINK)
      .u64(501n)
      .u64(601n)
      .zeros(8)
      .done();
    const res = new Map([
      [500n, { kind: 0x3adfcf6c, payload: vol, forge: 'map.forge' }],
      [600n, { kind: GI_BLOB_KIND, payload: giBlob(2, 2, 1), forge: 'map_bnk_gidata.forge' }],
      [501n, { kind: 0x3adfcf6c, payload: tiny, forge: 'map.forge' }],
      [601n, { kind: GI_BLOB_KIND, payload: giBlob(1, 1, 1), forge: 'map_bnk_gidata.forge' }],
    ]);
    const light = lightEntity({ type: 3, lumens: 450, matrix: T(1, 1, 1) });
    const b = extractLighting(
      '42',
      [
        [1n, light],
        [2n, manager],
      ],
      { read: (u) => res.get(u) },
    );
    const L = b.lighting;
    expect(L).toMatchObject({
      format: 'r6-lighting',
      version: LIGHTING_VERSION,
      worldId: '42',
      frame: 'replay-zup',
    });
    expect(L.lights).toHaveLength(1);
    expect(L.notes?.filter((n) => n.startsWith('gi volume'))).toEqual([]);
    expect(L.gi).toHaveLength(1);
    const g = L.gi[0];
    expect(g).toMatchObject({
      uid: '500',
      blob: '600',
      counts: [2, 2, 1],
      spacing: [1, 1, 1],
      origin: [100, 0, 0],
    });
    expect(g.irradiance).toMatchObject({
      format: 'bc6h-uf16',
      width: 16,
      height: 16,
      byteOffset: 0,
      byteLength: 256,
    });
    expect(g.distance).toMatchObject({
      format: 'rg16f',
      width: 32,
      height: 32,
      byteOffset: 256,
      byteLength: 4096,
    });
    expect(g.probes).toMatchObject({
      format: 'rgba16f',
      width: 2,
      height: 2,
      byteOffset: 4352,
      byteLength: 32,
    });
    expect(g.summary).toMatchObject({
      format: 'rgba16f',
      texelsPerProbe: 3,
      byteOffset: 4384,
      byteLength: 96,
    });
    expect(g.stats).toEqual({ active: 4, inactive: 0 });
    expect(L.buffers).toEqual([{ uri: LIGHTING_BIN, byteLength: 4480 }]);
    expect(b.files[0].chunks.reduce((s, c) => s + c.length, 0)).toBe(4480);
    expect(b.forges).toEqual(['map.forge', 'map_bnk_gidata.forge']);
    expect(L.notes?.some((n) => /single-probe/.test(n))).toBe(true);
    expect(L.sky?.volume).toBe('500');
  });
});

describe('writeSceneLighting (builder hook)', () => {
  const hooks = { progress: () => {}, log: () => {} };
  it('does nothing for sources without lighting', async () => {
    const files: string[] = [];
    const r = await writeSceneLighting({}, '1', { write: (u) => void files.push(u) }, hooks);
    expect(r).toBeUndefined();
    expect(files).toEqual([]);
  });

  it('writes lighting.json + the atlases and returns the manifest ref', async () => {
    const files = new Map<string, number>();
    const lighting = extractLighting('1', [[1n, lightEntity({ type: 3, lumens: 100, matrix: T(0, 0, 0) })]], {
      read: () => undefined,
    });
    const r = await writeSceneLighting(
      { lighting: async () => lighting },
      '1',
      {
        write: (u, c) =>
          void files.set(
            u,
            c.reduce((s, x) => s + x.length, 0),
          ),
      },
      hooks,
    );
    expect(r?.ref).toEqual({ uri: LIGHTING_JSON, version: LIGHTING_VERSION, lights: 1, giVolumes: 0 });
    expect([...files.keys()]).toEqual([LIGHTING_JSON]);
  });

  it('never fails the build', async () => {
    const logs: string[] = [];
    const r = await writeSceneLighting(
      {
        lighting: async () => {
          throw new Error('boom');
        },
      },
      '1',
      { write: () => {} },
      { progress: () => {}, log: (m) => void logs.push(m) },
    );
    expect(r).toBeUndefined();
    expect(logs[0]).toMatch(/boom/);
  });
});
