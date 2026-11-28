/**
 * Unit 48: game shader records (defines, code-record parameter names), the eye bake, the eye-film depth
 * fade and the GLB material extras that carry them to the renderer (synthetic data).
 */
import { NodeIO } from '@gltf-transform/core';
import { crc32 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { decodePng, encodePng } from '../core/png';
import {
  bakeEye,
  EYE_HALF_UV,
  EYE_LIMBUS_UV_WIDTH,
  eyeIrisMask,
  eyeLimbus,
  glossToRoughness,
  lin8,
  maskEyeNormal,
  srgb8,
} from './eye';
import { filmDepthMask, pointTriangleDist2 } from './eyeFilm';
import { buildRigidGlb, type LodGeometry } from './glb';
import type { LayerImage, ShaderParam } from './layers';
import { MaterialLoader } from './materials';
import {
  type CustomShader,
  customShaderKind,
  eyeFilmParams,
  eyeParams,
  nameParams,
  parseDefines,
  parseShaderParamNames,
} from './shaderSource';

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Code-record parameter entry: u16 idx, u16 0xFBF8, u32 0, u32 typeHash, u32 1, u32 len, name, u8 0, u32 type, u32 crc32(name), default. */
function paramEntry(idx: number, name: string, type: number, def: number[]): number[] {
  const d = new DataView(new ArrayBuffer(20 + name.length + 9 + def.length * 4));
  d.setUint16(0, idx, true);
  d.setUint16(2, 0xfbf8, true);
  d.setUint32(8, 0x12345678, true);
  d.setUint32(12, 1, true);
  d.setUint32(16, name.length, true);
  for (const [i, c] of latin(name).entries()) d.setUint8(20 + i, c);
  const e = 20 + name.length;
  d.setUint32(e + 1, type, true);
  d.setUint32(e + 5, crc32(name) >>> 0, true);
  for (const [i, v] of def.entries()) d.setFloat32(e + 9 + i * 4, v, true);
  return [...new Uint8Array(d.buffer)];
}

describe('shader records', () => {
  it('parses #define lines (CRLF / LF, first wins)', () => {
    const d = parseDefines(
      latin(
        '\x01\x02#define ScleraColorWhite UM_CustomParamVector0\r\n#define LimbusPow\tUM_CustomParamVector4.x\n#define ScleraColorWhite x',
      ),
    );
    expect(d.get('ScleraColorWhite')).toBe('UM_CustomParamVector0');
    expect(d.get('LimbusPow')).toBe('UM_CustomParamVector4.x');
  });

  it('reads code-record parameter names in order, validated by their crc32', () => {
    const bytes = Uint8Array.from([
      ...latin('junk'),
      ...paramEntry(0, 'ScleraColorWhite', 1, [1, 1, 1, 1]),
      ...paramEntry(1, 'IrisGlossiness', 0, [0.9]),
      // a length-prefixed identifier without the right crc is not a parameter
      9,
      0,
      0,
      0,
      ...latin('NotAParam'),
      0,
      0,
      0,
      0,
      0,
      1,
      2,
      3,
      4,
      ...paramEntry(2, 'SecondaryEnv', 2, [0, 0]),
      ...latin('float4 x = SampleTexture2D(...);'),
    ]);
    expect(parseShaderParamNames(bytes)).toEqual([
      { name: 'ScleraColorWhite', type: 1 },
      { name: 'IrisGlossiness', type: 0 },
      { name: 'SecondaryEnv', type: 2 },
    ]);
  });

  it('names a material’s values by position (types must agree) and picks the decoded shader kind', () => {
    const p = (type: ShaderParam['type'], value: ShaderParam['value']): ShaderParam => ({
      at: 0,
      hash: 1,
      type,
      value,
    });
    const names = [
      { name: 'IrisColorWhite', type: 1 },
      { name: 'IrisUVRadius', type: 0 },
      { name: 'SecondaryEnv', type: 2 },
    ];
    const named = nameParams([p('color', [0.3, 0.2, 0.1, 0]), p('float', 0.19), p('texture', 7n)], names);
    expect(named?.get('IrisUVRadius')?.value).toBeCloseTo(0.19);
    expect(nameParams([p('float', 1), p('float', 0.19), p('texture', 7n)], names)).toBeUndefined();
    expect(nameParams([p('float', 1)], names)).toBeUndefined();
    const e = eyeParams(named ?? new Map());
    expect(e.irisUvRadius).toBeCloseTo(0.19);
    expect(e.irisWhite[0]).toBeCloseTo(0.3);
    expect(e.secondaryEnv).toBe(7n);
    expect(e.limbusPow).toBeCloseTo(9.2); // code-record default
    expect(eyeFilmParams(new Map()).fresnelExponent).toBe(1);
    const k = (...n: string[]) => customShaderKind(new Map(n.map((x) => [x, ''])));
    expect(k('ScleraColorWhite', 'IrisColorWhite')).toBe('eye');
    expect(k('FresnelExponent', 'SecondaryEnv')).toBe('eyeFilm');
    expect(k('MaskRed_Color', 'HasColorMask')).toBe('layered');
    expect(k('NormalDetail')).toBeUndefined();
  });
});

const R = 0.19;
const eyeP = {
  ...eyeParams(new Map()),
  scleraWhite: [0.47, 0.41, 0.39, 0] as [number, number, number, number],
  scleraBlack: [0.27, 0.08, 0.08, 0] as [number, number, number, number],
  irisWhite: [0.32, 0.21, 0.08, 0] as [number, number, number, number],
  irisBlack: [0.61, 0.46, 0.53, 1] as [number, number, number, number],
  irisGloss: 0.93,
  scleraGloss: 0.64,
  irisUvRadius: R,
};

describe('eye bake (shader 0x557005948D)', () => {
  it('iris mask: 1 inside radius − limbus width, 0 outside the radius, smoothstep between', () => {
    const [cu, cv] = EYE_HALF_UV;
    expect(eyeIrisMask(cu, cv, R)).toBe(1);
    expect(eyeIrisMask(cu, cv + R - EYE_LIMBUS_UV_WIDTH, R)).toBeCloseTo(1);
    expect(eyeIrisMask(cu, cv + R - EYE_LIMBUS_UV_WIDTH / 2, R)).toBeCloseTo(0.5);
    expect(eyeIrisMask(cu, cv + R, R)).toBeCloseTo(0);
    // u distances count twice (the eye is the right half of the atlas)
    expect(eyeIrisMask(cu + R / 2, cv, R)).toBeCloseTo(0);
    expect(eyeIrisMask(0.25, 0.5, R)).toBe(0);
  });

  it('limbus darkens the iris rim (|scaled UV| · LimbusDarkScale)^LimbusPow, open in the middle', () => {
    expect(eyeLimbus(0.75, 0.5, eyeP)).toBe(1);
    expect(eyeLimbus(0.75, 0.5 + R * 0.5, eyeP)).toBeGreaterThan(0.9);
    expect(eyeLimbus(0.75, 0.5 + R, eyeP)).toBeLessThan(0.01);
  });

  it('bakes base colour from the R / A masks and the four colours, cavity and roughness to ORM', () => {
    const atlas: LayerImage = { rgba: new Uint8Array(64 * 32 * 4), width: 64, height: 32 };
    for (let i = 0; i < 64 * 32; i++) atlas.rgba.set([255, 0, 128, 255], i * 4);
    const b = bakeEye(atlas, eyeP);
    const at = (img: LayerImage, x: number, y: number) => [
      ...img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3),
    ];
    // texel (48, 16) is at the iris centre ±half a texel: iris white × limbus ≈ 1
    const iris = at(b.albedo, 48, 16);
    for (const [k, c] of eyeP.irisWhite.slice(0, 3).entries())
      expect(Math.abs(iris[k] - srgb8(c))).toBeLessThanOrEqual(2);
    // far sclera (left half of the eye): sclera white
    expect(at(b.albedo, 36, 2)).toEqual(eyeP.scleraWhite.slice(0, 3).map(srgb8));
    // ORM: R cavity = linear(B 128), G roughness from the gloss pair, B metal 0
    expect(at(b.orm, 36, 2)).toEqual([
      Math.round(lin8(128) * 255),
      Math.round(glossToRoughness(0.64) * 255),
      0,
    ]);
    expect(at(b.orm, 48, 16)[1]).toBe(Math.round(glossToRoughness(0.93) * 255));
    expect(b.irisMean[0]).toBeGreaterThan(0);
    // R = 0 picks the black colours; A scales the iris (pupil = A 0 → black)
    atlas.rgba.fill(0);
    expect(at(bakeEye(atlas, eyeP).albedo, 48, 16)).toEqual([0, 0, 0]);
  });

  it('flattens the normal map outside the iris', () => {
    const n: LayerImage = { rgba: new Uint8Array(64 * 32 * 4).fill(200), width: 64, height: 32 };
    maskEyeNormal(n, R);
    expect([...n.rgba.subarray(0, 4)]).toEqual([128, 128, 255, 255]);
    const c = (16 * 64 + 48) * 4;
    expect([...n.rgba.subarray(c, c + 3)]).toEqual([200, 200, 200]);
  });
});

describe('eye film depth fade', () => {
  const tri = [-1, -1, 0, 1, -1, 0, 0, 1, 0];

  it('point–triangle distance: face, edge and vertex regions', () => {
    expect(pointTriangleDist2(0, 0, 0.5, tri, 0, 1, 2)).toBeCloseTo(0.25);
    expect(pointTriangleDist2(0, -2, 0, tri, 0, 1, 2)).toBeCloseTo(1); // below edge 0–1
    expect(pointTriangleDist2(-2, -1, 0, tri, 0, 1, 2)).toBeCloseTo(1); // beyond vertex 0
  });

  it('alpha = saturate(gap · DepthScale) on film vertices, 1 elsewhere', () => {
    // film vertices 0..2 at 0.5 mm, 1 mm and 1 cm above the occluder plane; vertex 3 not in the film
    const pos = [0, 0, 0.0005, 0.1, 0, 0.001, -0.1, 0, 0.01, 5, 5, 5];
    const plane = { positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] };
    const m = filmDepthMask(pos, [0, 1, 2], [plane], 600);
    expect(m[3]).toBeCloseTo(0.3);
    expect(m[7]).toBeCloseTo(0.6);
    expect(m[11]).toBe(1);
    expect(m[15]).toBe(1);
    expect(m[0]).toBe(1); // rgb stays white
  });
});

describe('GLB material extras (renderer contract)', () => {
  it('writes matcap emissive (factor 0), factors, extras and the film COLOR_0 fade', async () => {
    const geo: LodGeometry = {
      vertexCount: 6,
      positions: new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0, -1, -1, 0.0005, 1, -1, 0.0005, 0, 1, 0.01]),
      source: new Uint32Array(6),
      groups: [
        { slot: 0, indices: new Uint32Array([0, 1, 2]) },
        { slot: 1, indices: new Uint32Array([3, 4, 5]) },
      ],
      triangles: 2,
      bounds: { min: [-1, -1, 0], max: [1, 1, 0.01] },
    };
    const png = encodePng(new Uint8Array([10, 20, 30, 255]), 1, 1);
    const res = await buildRigidGlb([
      {
        name: 'eyes',
        geo,
        materials: [
          { name: 'eye', color: [1, 1, 1, 1], emissivePng: png, extras: { r6: { shader: 'eye' } } },
          {
            name: 'film',
            color: [1, 0.84, 0.84, 0.18],
            alphaMode: 'blend',
            metallic: 1,
            roughness: 0.03,
            emissivePng: png,
            depthFade: 600,
            extras: { r6: { shader: 'eyeFilm', fresnelExponent: 2.9 } },
          },
        ],
      },
    ]);
    const doc = await new NodeIO().readBinary(res.glb);
    const [prim0, prim1] = doc.getRoot().listMeshes()[0].listPrimitives();
    const eye = prim0.getMaterial();
    const film = prim1.getMaterial();
    expect(eye?.getExtras()).toEqual({ r6: { shader: 'eye' } });
    expect(eye?.getEmissiveTexture()).toBeTruthy();
    expect(eye?.getEmissiveFactor()).toEqual([0, 0, 0]);
    expect(film?.getMetallicFactor()).toBe(1);
    expect(film?.getRoughnessFactor()).toBeCloseTo(0.03);
    expect(film?.getAlphaMode()).toBe('BLEND');
    expect(prim0.getAttribute('COLOR_0')).toBeNull();
    const fade = prim1.getAttribute('COLOR_0')?.getArray() as Float32Array;
    expect(fade[3 * 4 + 3]).toBeCloseTo(0.3); // 0.5 mm over the opaque triangle × 600
    expect(fade[5 * 4 + 3]).toBe(1);
  });
});

describe('MaterialLoader with game shaders', () => {
  const tex = (uid: bigint, w: number, h: number, px: (x: number, y: number) => number[]): TextureData => {
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(px(x, y), (y * w + x) * 4);
    return {
      uid,
      tier: 0,
      format: 'rgba8',
      width: w,
      height: h,
      srgb: true,
      data,
      mips: [{ byteOffset: 0, byteLength: data.length, width: w, height: h }],
    } as TextureData;
  };
  const U = (n: number) => 0x300000000n + BigInt(n);
  const textures = new Map<bigint, TextureData>([
    [U(10), tex(U(10), 128, 64, () => [255, 0, 128, 255])], // eye atlas
    [U(11), tex(U(11), 64, 64, (x) => [x * 4, 128, 255, 255])], // matcap
  ]);
  const defs = new Map<bigint, object>([
    [U(1), { uid: U(1), albedo: U(10), color: [1, 1, 1, 1], alphaMode: 'opaque' }],
    [U(2), { uid: U(2), albedo: U(11), color: [0.11, 0.04, 0.04, 1], alphaMode: 'opaque' }],
  ]);
  const shaders = new Map<bigint, CustomShader>([
    [
      U(1),
      {
        kind: 'eye',
        defines: new Map(),
        params: new Map([['SecondaryEnv', { at: 0, hash: 1, type: 'texture', value: U(20) }]]),
      },
    ],
    [
      U(2),
      {
        kind: 'eyeFilm',
        defines: new Map(),
        params: new Map([
          ['DepthScale', { at: 0, hash: 2, type: 'float', value: 11760 }],
          ['FresnelExponent', { at: 0, hash: 3, type: 'float', value: 15.6 }],
          ['SecondaryEnv', { at: 0, hash: 4, type: 'texture', value: U(20) }],
        ]),
      },
    ],
  ]);
  const loader = () =>
    new MaterialLoader({} as Forge, 2, {
      readMaterial: async (_f, uid) => defs.get(uid) as never,
      readTextureMap: async (_f, uid) => textures.get(uid),
      resolveSpec: async (_f, spec) => (spec === U(20) ? U(11) : undefined),
      readShader: async (_f, uid) => shaders.get(uid),
    });

  it('bakes eyes from the mask atlas with the matcap as emissive', async () => {
    const l = loader();
    const m = await l.material(U(1), 'h');
    expect(m?.extras).toEqual({ r6: { shader: 'eye' } });
    expect(m?.emissivePng).toBeDefined();
    const albedo = decodePng(m?.baseColorPng as Uint8Array);
    expect(albedo.width).toBe(128);
    // sclera texel: scleraWhite default (1, 1, 1) with R = 255
    expect([...albedo.rgba.subarray(0, 3)]).toEqual([255, 255, 255]);
    expect(l.stats.eyes).toBe(1);
  });

  it('turns eye films into transparent metal in the material colour with fresnel / depth extras', async () => {
    const l = loader();
    const m = await l.material(U(2), 'h');
    expect(m).toMatchObject({
      alphaMode: 'blend',
      metallic: 1,
      depthFade: 11760,
      color: [0.11, 0.04, 0.04, 1],
    });
    expect(m?.baseColorPng).toBeUndefined(); // the film shader does not sample its diffuse map
    expect(m?.roughness).toBeCloseTo(glossToRoughness(1));
    expect(m?.extras).toEqual({ r6: { shader: 'eyeFilm', fresnelExponent: 15.6, depthScale: 11760 } });
    expect(l.stats.films).toBe(1);
  });
});
