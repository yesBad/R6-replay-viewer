import { describe, expect, it } from 'vitest';
import { TEXTURE_DATA_MAGIC } from '../core/texture';
import {
  ENV_LINK_TAG,
  extractEnvironment,
  GRADING_COMPONENT,
  HAZE_COMPONENT,
  LUT_SELECTOR,
  MATERIAL_KIND,
  POST_SETTINGS_KIND,
  parseEnvLinks,
  parsePostSettings,
  parseSkySettings,
  pickEnvLink,
  readSkyPanorama,
  SKY_DOME_COMPONENT,
  SKY_SETTINGS_KIND,
  SKY_SH_COMPONENT,
  sunDirectionFromCompass,
  TEXTURE_MAP_KIND,
  TEXTURE_SPEC_KIND,
  TONE_COMPONENT,
} from './environment';
import { extractLighting } from './extract';
import { GI_VOLUME_LINK } from './gi';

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
  f32(...vs: number[]) {
    for (const v of vs) {
      const d = new DataView(new ArrayBuffer(4));
      d.setFloat32(0, v, true);
      for (let i = 0; i < 4; i++) this.u8(d.getUint8(i));
    }
    return this;
  }
  zeros(n: number) {
    for (let i = 0; i < n; i++) this.u8(0);
    return this;
  }
  pad(to: number) {
    while (this.b.length < to) this.u8(0);
    return this;
  }
  marker(classId: number) {
    return this.u16(0xfbf8).u32(0).u32(classId);
  }
  done() {
    return Uint8Array.from(this.b);
  }
}

const SH = Array.from({ length: 27 }, (_, i) => (i + 1) / 1000);

/** Sky settings as laid out in the forge (Outback's head values); `dome`: the dome material uid. */
function skySettings(dome?: bigint): Uint8Array {
  const b = new Bytes().u32(SKY_SETTINGS_KIND).f32(37.1145, 50, 0.17, 0.1368, 0.098, 0.01, 0.5647, 0.0093);
  b.pad(48).f32(0.17, 0.1558, 0.1275, 1, 90, 5).pad(80);
  b.u16(0)
    .marker(SKY_SH_COMPONENT)
    .f32(...SH, 1);
  b.u16(1).marker(HAZE_COMPONENT).u8(0).u8(0).u8(122);
  const haze = Array.from({ length: 34 }, (_, i) => i);
  haze[29] = 1;
  haze[30] = 0.8196;
  haze[31] = 0.6118;
  b.f32(...haze).zeros(8);
  if (dome) b.u16(2).marker(SKY_DOME_COMPONENT).u64(48011595297n).u64(dome).zeros(16);
  return b.done();
}

/** Texture payload (magic, size, data, trailer) of format code `code`. */
function texturePayload(data: Uint8Array, w: number, h: number, code: number): Uint8Array {
  const b = new Bytes()
    .zeros(4)
    .u32(TEXTURE_DATA_MAGIC)
    .u32(data.length + 4)
    .u32(7);
  for (const x of data) b.u8(x);
  return b.u32(w).u32(h).u32(1).u32(0).u32(0).u32(0).u32(1).u32(0).u32(code).u32(1).u32(0).u32(0).done();
}

/** Sky dome material (kind 0x505A2021): spec uid @142, rotation @162, intensity @166. */
function domeMaterial(spec: bigint): Uint8Array {
  return new Bytes().u32(MATERIAL_KIND).pad(142).u64(spec).pad(162).f32(17, 0.03, 0, -0.13).pad(1200).done();
}

/** Outback's exposure compensation (unit 57): a bump at EV 1 … 9. */
const OUTBACK_COMP = [
  ...Array(11).fill(0),
  0.15,
  0.6,
  0.6,
  1.2,
  1.2,
  0.8,
  0.6,
  0.6,
  0.15,
  ...Array(12).fill(0),
];

function postSettings(spec: bigint | null, exposure = false): Uint8Array {
  const b = new Bytes().u32(POST_SETTINGS_KIND).pad(40);
  if (spec) b.u16(0).marker(GRADING_COMPONENT).u32(LUT_SELECTOR).zeros(8).u64(spec).zeros(4);
  b.u16(1).marker(TONE_COMPONENT).u8(1).u32(6);
  b.f32(500, 1, 0.002, 0.075, 0.25, 0.02, 0.175, 5, 100, 1, 0, 0.05, 1, 0, 0.18, 0.18, 1, 0.99);
  // the exposure block: flag, lead, 32 compensation entries, min / max EV, ?, adaptation times, key
  if (exposure) b.u8(1).f32(0, ...OUTBACK_COMP, 1, 4, 5, 0.5, 0.25, 0.75);
  else b.f32(0, 0);
  return b.zeros(8).done();
}

/** 256×16 BGRA8 texture payload: identity LUT (B, G, R, A per texel). */
function lutTier(): Uint8Array {
  const data = new Uint8Array(256 * 16 * 4);
  for (let bl = 0; bl < 16; bl++)
    for (let g = 0; g < 16; g++)
      for (let r = 0; r < 16; r++) {
        const o = (bl * 256 + g * 16 + r) * 4;
        data.set([bl * 17, g * 17, r * 17, 255], o);
      }
  const b = new Bytes()
    .zeros(4)
    .u32(TEXTURE_DATA_MAGIC)
    .u32(data.length + 4)
    .u32(7);
  for (const x of data) b.u8(x);
  return b.u32(256).u32(16).u32(1).u32(0).u32(0).u32(0).u32(1).u32(0).u32(0).u32(1).u32(0).u32(0).done();
}

/** 16×8 BC6H panorama (8 blocks of 16 bytes, filled with the block index). */
const PANO = Uint8Array.from({ length: 128 }, (_, i) => i >> 4);

function resources(withLut: boolean) {
  return new Map<bigint, { kind: number; payload: Uint8Array; forge: string }>([
    [10n, { kind: SKY_SETTINGS_KIND, payload: skySettings(), forge: 'map.forge' }],
    [11n, { kind: POST_SETTINGS_KIND, payload: postSettings(withLut ? 20n : null), forge: 'map.forge' }],
    [12n, { kind: SKY_SETTINGS_KIND, payload: skySettings(), forge: 'shared.forge' }],
    [13n, { kind: POST_SETTINGS_KIND, payload: postSettings(null), forge: 'shared.forge' }],
    [
      20n,
      {
        kind: TEXTURE_SPEC_KIND,
        payload: new Bytes().u32(TEXTURE_SPEC_KIND).pad(11).u64(21n).done(),
        forge: 'map.forge',
      },
    ],
    [
      21n,
      {
        kind: TEXTURE_MAP_KIND,
        payload: new Bytes().u32(TEXTURE_MAP_KIND).pad(105).u64(22n).zeros(8).done(),
        forge: 'map.forge',
      },
    ],
    [22n, { kind: 0x1, payload: lutTier(), forge: 'textures.forge' }],
    [14n, { kind: SKY_SETTINGS_KIND, payload: skySettings(30n), forge: 'map.forge' }],
    [30n, { kind: MATERIAL_KIND, payload: domeMaterial(31n), forge: 'sky.forge' }],
    [
      31n,
      {
        kind: TEXTURE_SPEC_KIND,
        payload: new Bytes().u32(TEXTURE_SPEC_KIND).pad(11).u64(32n).done(),
        forge: 'sky.forge',
      },
    ],
    [
      32n,
      {
        kind: TEXTURE_MAP_KIND,
        payload: new Bytes().u32(TEXTURE_MAP_KIND).pad(105).u64(33n).zeros(8).done(),
        forge: 'sky.forge',
      },
    ],
    // code 15 with fewer bytes than RGBA16F needs = one BC6H mip
    [33n, { kind: 0x1, payload: texturePayload(PANO, 16, 8, 15), forge: 'textures.forge' }],
  ]);
}

const linkEntity = (post: bigint, sky: bigint, gi = 0) => {
  const b = new Bytes().u32(0x3adfcf6c).pad(64);
  for (let i = 0; i < gi; i++)
    b.u32(GI_VOLUME_LINK)
      .u64(500n + BigInt(i))
      .u64(600n + BigInt(i));
  return b.zeros(3).u32(ENV_LINK_TAG).u64(post).u64(sky).zeros(8).done();
};

describe('environment settings', () => {
  it('converts the compass azimuth to a replay-frame direction', () => {
    const d = sunDirectionFromCompass(90, 0); // compass 90° → replay +X
    expect(d[0]).toBeCloseTo(1, 6);
    expect(d[1]).toBeCloseTo(0, 6);
    const n = sunDirectionFromCompass(0, 30); // compass 0° → replay +Y
    expect(n[1]).toBeCloseTo(Math.cos(Math.PI / 6), 6);
    expect(n[2]).toBeCloseTo(0.5, 6);
  });

  it('reads the sun, the sky SH and the haze colour of a sky-settings resource', () => {
    const s = parseSkySettings(skySettings());
    expect(s.sun).toMatchObject({ azimuthDeg: 37.1145, elevationDeg: 50 });
    expect(s.sun?.color.map((v) => Math.round(v * 1e4) / 1e4)).toEqual([0.17, 0.1368, 0.098]);
    expect(s.sun?.baseColor?.[2]).toBeCloseTo(0.1275, 5);
    expect(s.sun?.raw?.[1]).toBeCloseTo(0.5647, 5);
    expect(s.skySH).toHaveLength(27);
    expect(s.skySH?.[26]).toBeCloseTo(0.027, 6);
    expect(s.haze?.color.map((v) => Math.round(v * 1e4) / 1e4)).toEqual([1, 0.8196, 0.6118]);
  });

  it('reads the tone curve and the grading spec of a post-settings resource', () => {
    const p = parsePostSettings(postSettings(20n));
    expect(p.tone?.type).toBe(6);
    expect(p.tone?.hable).toEqual({ a: 0.002, b: 0.075, c: 0.25, d: 0.02, e: 0.175, f: 5, w: 100 });
    expect(p.lutSpec).toBe(20n);
    expect(parsePostSettings(postSettings(null)).lutSpec).toBeUndefined();
    expect(p.exposure).toBeUndefined(); // block cut short
  });

  it('reads the auto-exposure block after the tone curve (unit 57)', () => {
    const x = parsePostSettings(postSettings(20n, true)).exposure;
    expect(x?.compensation).toHaveLength(32);
    expect(x?.compensation[15]).toBe(1.2); // EV 5
    expect(x?.compensation.reduce((a, v) => a + v, 0)).toBeCloseTo(5.9, 5);
    expect([x?.minEv, x?.maxEv]).toEqual([1, 4]);
    expect(x?.adaptTimes).toEqual([0.5, 0.25]);
    expect(x?.key).toBe(0.75);
    expect(x?.raw).toEqual([1, 0, 5]);
  });

  it('picks the settings in the world forge, then the GI manager, then the lowest entity', () => {
    const c = (entity: bigint, giLinks: number, local: boolean, valid = true) => ({
      entity,
      post: 1n,
      sky: 2n,
      giLinks,
      local,
      valid,
    });
    expect(pickEnvLink([c(5n, 2, false), c(7n, 0, true), c(6n, 0, true)])?.entity).toBe(6n);
    expect(pickEnvLink([c(5n, 0, true), c(7n, 3, true)])?.entity).toBe(7n);
    expect(pickEnvLink([c(5n, 0, true, false)])).toBeUndefined();
    expect(parseEnvLinks(9n, linkEntity(11n, 10n))).toEqual([{ entity: 9n, post: 11n, sky: 10n }]);
  });

  it('extracts the environment with its LUT, preferring the map settings over the shared ones', () => {
    const res = resources(true);
    const forges = new Set<string>();
    const e = extractEnvironment(
      [
        [1n, linkEntity(13n, 12n, 2), 2],
        [2n, linkEntity(11n, 10n), 0],
      ],
      { read: (u) => res.get(u) },
      forges,
      'map.forge',
    );
    expect(e?.environment).toMatchObject({ entity: '2', skySettings: '10', postSettings: '11' });
    expect(e?.environment.lut).toEqual({ uid: '21', size: 16 });
    // BGRA → RGBA: texel (r=15, g=0, b=0) is red
    const at = (r: number, g: number, b: number) => [
      ...(e?.lutBytes ?? []).slice((b * 256 + g * 16 + r) * 4, (b * 256 + g * 16 + r) * 4 + 4),
    ];
    expect(at(15, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(at(0, 15, 3)).toEqual([0, 255, 51, 255]);
    expect([...forges].sort()).toEqual(['map.forge', 'textures.forge']);
  });

  it('adds the environment and the LUT strip to the lighting build', () => {
    const res = resources(true);
    const b = extractLighting(
      '42',
      [[2n, linkEntity(11n, 10n)]],
      { read: (u) => res.get(u) },
      { worldForge: 'map.forge' },
    );
    const env = b.lighting.environment;
    expect(env?.sun?.elevationDeg).toBe(50);
    expect(env?.tone?.hable.w).toBe(100);
    expect(env?.lut?.data).toMatchObject({ buffer: 0, byteOffset: 0, byteLength: 16384, format: 'rgba8' });
    expect(b.lighting.buffers).toEqual([{ uri: 'lighting-gi.bin', byteLength: 16384 }]);
    expect(b.files[0].chunks[0].subarray(0, 4)).toEqual(Uint8Array.of(0, 0, 0, 255));
    expect(b.lighting.notes?.some((n) => /no environment settings/.test(n))).toBe(false);
    expect(env?.sky).toBeUndefined(); // no dome component
    // no settings → the old note, no environment
    const none = extractLighting('43', [], { read: () => undefined });
    expect(none.lighting.environment).toBeUndefined();
    expect(none.lighting.notes?.some((n) => /no environment settings/.test(n))).toBe(true);
  });

  it('reads the sky panorama of the dome material and writes it to its own file', () => {
    const res = resources(true);
    const forges = new Set<string>();
    const p = readSkyPanorama({ read: (u) => res.get(u) }, skySettings(30n), forges);
    expect(p?.sky).toMatchObject({
      uid: '32',
      material: '30',
      rotationDeg: 17,
      intensity: 0.03,
      width: 16,
      height: 8,
    });
    expect(p?.sky.raw?.[1]).toBeCloseTo(-0.13, 5);
    expect(p?.bc6h).toEqual(PANO);
    expect([...forges].sort()).toEqual(['sky.forge', 'textures.forge']);
    expect(readSkyPanorama({ read: (u) => res.get(u) }, skySettings())).toBeUndefined();
    const b = extractLighting(
      '42',
      [[2n, linkEntity(11n, 14n)]],
      { read: (u) => res.get(u) },
      { worldForge: 'map.forge' },
    );
    expect(b.lighting.buffers).toEqual([
      { uri: 'lighting-gi.bin', byteLength: 16384 },
      { uri: 'lighting-sky.bin', byteLength: 128 },
    ]);
    expect(b.lighting.environment?.sky?.data).toEqual({
      buffer: 1,
      byteOffset: 0,
      byteLength: 128,
      format: 'bc6h-uf16',
      width: 16,
      height: 8,
    });
    expect(b.files.map((f) => f.uri)).toEqual(['lighting-gi.bin', 'lighting-sky.bin']);
    expect(b.files[1].chunks[0]).toEqual(PANO);
    expect(b.forges).toContain('sky.forge');
  });
});
