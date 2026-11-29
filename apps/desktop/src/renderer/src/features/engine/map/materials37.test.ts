/** Unit 37: shader chunk composition (vertex + fragment) and the material builder's feature wiring. */
import type { MapMaterial } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  buildMapMaterial,
  EMISSIVE_EXPOSED_PER_STRENGTH,
  EMISSIVE_SCENE_PER_STRENGTH,
  MATERIAL_SAMPLER_BUDGET,
  materialExtras,
  materialKey,
  materialSamplerPlan,
  materialTextureIds,
  trimMapSamplers,
} from './materials';
import {
  AMBIENT_SPECULAR_CHUNK,
  BC5_NORMAL_CHUNK,
  EMISSIVE_MASK_CHUNK,
  LAYER_CHUNK,
  METALNESS_CHUNK,
  mapEmissiveUniforms,
  patchMapFragment,
  patchMapVertex,
  R6_DEFINES,
  R6_FRAGMENT_HEADER,
  R6_UV_VERTEX,
  R6_VERTEX_HEADER,
  REFLECTANCE_CHUNK,
  resolveIncludes,
  SPEC_GLOSS_CHUNK,
} from './shaderChunks';

const CHUNKS = THREE.ShaderChunk as unknown as Record<string, string>;
const strip = (s: string) => s.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
const depth = (s: string, o: string, c: string) =>
  [...strip(s)].reduce((d, ch) => d + (ch === o ? 1 : ch === c ? -1 : 0), 0);
const balanced = (s: string) => [depth(s, '{', '}'), depth(s, '(', ')'), depth(s, '[', ']')];

/** #if / #ifdef / #ifndef vs #endif count (preprocessor nesting stays intact). */
function ppBalance(s: string): number {
  let n = 0;
  for (const line of strip(s).split('\n')) {
    const t = line.trim();
    if (/^#if(n?def)?\b/.test(t)) n++;
    else if (t.startsWith('#endif')) n--;
  }
  return n;
}

function patched() {
  const shader = {
    vertexShader: THREE.ShaderLib.standard.vertexShader,
    fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    uniforms: THREE.UniformsUtils.clone(THREE.ShaderLib.standard.uniforms),
  };
  expect(patchMapFragment(shader, CHUNKS, { aoStrength: 1, extra: { r6Tint0: { value: 1 } } })).toBe(true);
  return shader;
}

const tex = (id: number) => {
  const t = new THREE.Texture();
  t.name = `t${id}`;
  return t;
};
const all = (id: number | undefined) => (id === undefined ? null : tex(id));
const r6 = (m: THREE.Material) => Object.keys(m.defines ?? {}).filter((d) => d.startsWith('R6_'));

const layered: MapMaterial = {
  id: 7,
  color: [1, 1, 1, 1],
  alphaMode: 'opaque',
  albedo: 1,
  normal: 2,
  spec: 3,
  mask: 4,
  specPacking: 'r6',
  uv: { scale: [2, 2], offset: [0, 0.5] },
  heightInAlpha: true,
  layer2: { albedo: 5, normal: 6, spec: 7, height: 8, uv: { scale: [0.5, 0.5], offset: [0, 0] } },
  blend: { sharpness: 2.5, bias: 0.1, scale: 1 },
  tints: [
    [0.1, 0.1, 0.1],
    [1, 0.5, 0.25],
  ],
  detailNormal: 9,
  detailNormalScale: 5,
};

describe('shader chunks (unit 37)', () => {
  it('every chunk is balanced (delimiters and preprocessor blocks)', () => {
    for (const c of [
      R6_VERTEX_HEADER,
      R6_UV_VERTEX,
      R6_FRAGMENT_HEADER,
      BC5_NORMAL_CHUNK,
      SPEC_GLOSS_CHUNK,
      METALNESS_CHUNK,
      LAYER_CHUNK,
      EMISSIVE_MASK_CHUNK,
      REFLECTANCE_CHUNK,
      AMBIENT_SPECULAR_CHUNK,
    ]) {
      expect(balanced(c)).toEqual([0, 0, 0]);
      expect(ppBalance(c)).toBe(0);
    }
  });

  it('patches the vertex shader: UV transform after uv_vertex, layer-2 varyings and the colour attribute', () => {
    const { vertexShader } = patched();
    const vs = resolveIncludes(vertexShader, CHUNKS);
    expect(vs.indexOf('uniform vec4 r6UvA')).toBeLessThan(vs.indexOf('vR6Uv = uv * r6UvA.xy'));
    // the transform runs after three wrote vMapUv
    expect(vs.indexOf('vMapUv = ( mapTransform')).toBeLessThan(vs.indexOf('vMapUv = vMapUv * r6UvA.xy'));
    expect(vs).toContain('attribute vec4 color;');
    expect(ppBalance(vs)).toBe(ppBalance(resolveIncludes(THREE.ShaderLib.standard.vertexShader, CHUNKS)));
    expect(patchMapVertex({ vertexShader: 'void main() {}' })).toBe(false);
  });

  it('orders the fragment chunks: tint/layer after the map, spec before normals, reflectance after the PBR setup', () => {
    const { fragmentShader, uniforms } = patched();
    const fs = resolveIncludes(fragmentShader, CHUNKS);
    const at = (s: string) => {
      const i = fs.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(at('diffuseColor *= sampledDiffuseColor')).toBeLessThan(at('r6Paint = 1.0 - r6W1'));
    expect(at('r6Paint = 1.0 - r6W1')).toBeLessThan(at('r6S = mix( r6S, texture2D( r6SpecB'));
    expect(at('r6Reflect = r6S.b')).toBeLessThan(at('material.specularColor = vec3( 0.08 * r6Reflect )'));
    expect(at('float metalnessFactor = metalness')).toBeLessThan(at('metalnessFactor = r6Metal'));
    expect(at('totalEmissiveRadiance *= emissiveColor.rgb')).toBeLessThan(at('texture2D( r6EmissiveMask'));
    // tint: mask 1 → tint 0, mask 0 → tint 1; layer 2 × tint 2
    expect(at('diffuseColor.rgb *= mix( r6Tint1, r6Tint0, r6M )')).toBeLessThan(at('r6B.rgb *= r6Tint2'));
    // ambient reflection joins the IBL radiance before three applies the indirect specular
    expect(at('radiance += iblRadiance')).toBeLessThan(at('radiance += irradiance * RECIPROCAL_PI'));
    expect(at('radiance += irradiance * RECIPROCAL_PI')).toBeLessThan(at('RE_IndirectSpecular( radiance'));
    // every r6 uniform the chunks read is declared in the header
    for (const u of [
      'r6Tint0',
      'r6TintMask',
      'r6AlbedoB',
      'r6HeightAlpha',
      'r6Blend',
      'r6DetailNormal',
      'r6EmissiveMask',
    ])
      expect(at(`uniform`) <= at(u)).toBe(true);
    expect(uniforms.r6UvA).toBeDefined();
    expect(uniforms.r6Tint0).toEqual({ value: 1 });
    expect(ppBalance(fs)).toBe(ppBalance(resolveIncludes(THREE.ShaderLib.standard.fragmentShader, CHUNKS)));
  });
});

describe('buildMapMaterial (unit 37 features)', () => {
  it('wires a layered, tinted, detail-normal material: bounded defines, uniforms and the colour default', () => {
    const mat = buildMapMaterial(layered, { texture: all, msaa: true });
    const defs = Object.keys(mat.defines ?? {}).filter((d) => d.startsWith('R6_'));
    // layer A height is in the albedo alpha (no sampler); layer B has its own height map
    expect(defs.sort()).toEqual([
      'R6_DETAIL_NORMAL',
      'R6_HEIGHT_B_MAP',
      'R6_LAYER2',
      'R6_SPEC_PACK',
      'R6_TINT',
      'R6_TINT_MASK',
    ]);
    for (const d of defs) expect(R6_DEFINES as readonly string[]).toContain(d);
    expect(
      (mat as unknown as { defaultAttributeValues: Record<string, number[]> }).defaultAttributeValues.color,
    ).toEqual([1, 1, 1, 1]);
    const shader = {
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      uniforms: THREE.UniformsUtils.clone(THREE.ShaderLib.standard.uniforms),
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    const u = shader.uniforms;
    expect((u.r6UvA.value as THREE.Vector4).toArray()).toEqual([2, 2, 0, 0.5]);
    expect((u.r6UvB.value as THREE.Vector4).toArray()).toEqual([0.5, 0.5, 0, 0]);
    expect((u.r6AlbedoB.value as THREE.Texture).name).toBe('t5');
    expect((u.r6HeightB.value as THREE.Texture).name).toBe('t8');
    expect((u.r6HeightAlpha.value as THREE.Vector2).toArray()).toEqual([1, 0]);
    expect((u.r6Tint1.value as THREE.Vector3).toArray()).toEqual([1, 0.5, 0.25]);
    expect((u.r6Tint2.value as THREE.Vector3).toArray()).toEqual([1, 1, 1]);
    expect(u.r6DetailNormalScale.value).toBe(5);
    expect(shader.vertexShader).toContain('vR6UvB');
    expect(u.r6HeightA).toBeUndefined();
    expect(shader.fragmentShader).toContain('#ifdef R6_HEIGHT_A_MAP');
  });

  it('keeps every map material within its sampler budget (16 units minus env, shadow, GI and hole atlas)', () => {
    // albedo, normal, spec, emissive, tint mask, layer 2 ×3 = 8 required; 5 optional extras compete for 1
    const heavy: MapMaterial = {
      ...layered,
      height: 10,
      layer2: { ...(layered.layer2 as NonNullable<MapMaterial['layer2']>), height: 8 },
      emissive: 11,
      emissiveMask: 12,
      detail: 13,
    } as MapMaterial;
    const plan = materialSamplerPlan(heavy, { texture: all });
    expect(plan.units).toBe(MATERIAL_SAMPLER_BUDGET);
    expect(plan.keep).toMatchObject({ heightA: true, heightB: false, detail: false });
    expect(plan.dropped).toEqual(['heightB', 'emissiveMask', 'detailNormal', 'detail']);
    const mat = buildMapMaterial(heavy, { texture: all, msaa: false });
    expect(mat.defines?.R6_HEIGHT_A_MAP).toBe('');
    expect(mat.defines?.R6_HEIGHT_B_MAP).toBeUndefined();
    expect(mat.defines?.R6_DETAIL).toBeUndefined();
    // the ordinary layered material fits with all its extras
    expect(materialSamplerPlan(layered, { texture: all }).dropped).toEqual([]);
  });

  it('both layers on one height map share its sampler', () => {
    const shared = { ...layered, heightInAlpha: false, height: 8 } as MapMaterial; // layer2.height is 8 too
    const plan = materialSamplerPlan(shared, { texture: all });
    expect(plan.sharedHeight).toBe(true);
    expect(plan.keep).toMatchObject({ heightA: true, heightB: true, detailNormal: true });
    expect(plan.units).toBe(9); // 7 required + one height + detail normal
    const mat = buildMapMaterial(shared, { texture: all, msaa: false });
    expect(r6(mat)).toEqual(expect.arrayContaining(['R6_HEIGHT_A_MAP', 'R6_HEIGHT_B_SHARED']));
    expect(mat.defines?.R6_HEIGHT_B_MAP).toBeUndefined();
    const shader = {
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    mat.onBeforeCompile(shader as never, {} as THREE.WebGLRenderer);
    expect(shader.uniforms.r6HeightA).toBeDefined();
    expect(shader.uniforms.r6HeightB).toBeUndefined();
    expect(shader.fragmentShader).toContain('texture2D( r6HeightA, vR6UvB )');
  });

  it('trimMapSamplers gives up the least visible extras of a clone (hole variant: one unit for the atlas)', () => {
    const mat = buildMapMaterial(layered, { texture: all, msaa: false });
    expect(mat.userData.r6Samplers).toMatchObject({ units: 9 });
    const clone = mat.clone();
    clone.defines = { ...mat.defines };
    clone.userData = { ...mat.userData };
    expect(trimMapSamplers(clone, MATERIAL_SAMPLER_BUDGET - 1)).toEqual(['detailNormal']);
    expect(clone.defines.R6_DETAIL_NORMAL).toBeUndefined();
    expect(clone.defines.R6_HEIGHT_B_MAP).toBe('');
    expect(mat.defines?.R6_DETAIL_NORMAL).toBe(''); // the base keeps it
    expect(clone.userData.r6Samplers.units).toBe(8);
    expect(trimMapSamplers(clone, 8)).toEqual([]);
    // a shared layer-B height frees nothing: the next one is the height itself (both layers go neutral)
    const shared = buildMapMaterial({ ...layered, height: 8, detailNormal: undefined } as MapMaterial, {
      texture: all,
      msaa: false,
    });
    expect(shared.userData.r6Samplers).toMatchObject({ units: 8, sharedHeight: true });
    expect(trimMapSamplers(shared, 7)).toEqual(['heightA']);
    expect(r6(shared).filter((d) => d.startsWith('R6_HEIGHT'))).toEqual([]);
  });

  it('falls back gracefully: missing textures switch features off, neutral stand-ins fill layer-2 gaps', () => {
    const only = (ids: number[]) => (id: number | undefined) =>
      id !== undefined && ids.includes(id) ? tex(id) : null;
    const noMask = buildMapMaterial(layered, { texture: only([1, 2, 3, 5]), msaa: false });
    expect(r6(noMask).sort()).toEqual(['R6_LAYER2', 'R6_SPEC_PACK', 'R6_TINT']);
    const noB = buildMapMaterial(layered, { texture: only([1]), msaa: false });
    expect(noB.defines?.R6_LAYER2).toBeUndefined();
    const legacy = buildMapMaterial(
      { id: 1, color: [1, 1, 1, 1], alphaMode: 'opaque', albedo: 1, spec: 3 },
      { texture: all, msaa: false },
    );
    expect(r6(legacy)).toEqual(['R6_SPEC_GLOSS']);
  });

  it('emissive mask + intensity', () => {
    const mat = buildMapMaterial(
      {
        id: 2,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
        albedo: 1,
        emissive: 1,
        emissiveMask: 4,
        emissiveColor: [1, 0.5, 0],
        emissiveIntensity: 0.25,
        hint: 'emissive',
      },
      { texture: all, msaa: false },
    );
    expect(mat.defines?.R6_EMISSIVE_MASK).toBe('');
    expect(mat.emissiveIntensity).toBe(0.25);
    expect(mat.emissive.g).toBeCloseTo(0.5);
  });

  it('emissive strength and exposure mode (units 65 / 66)', () => {
    const base = {
      id: 3,
      color: [1, 1, 1, 1] as [number, number, number, number],
      alphaMode: 'opaque' as const,
      albedo: 1,
      emissive: 1,
      emissiveColor: [1, 1, 1] as [number, number, number],
      emissiveIntensity: 16,
      emissiveStrength: 0.75,
      hint: 'emissive',
    };
    const comp = buildMapMaterial(base, { texture: all, msaa: false });
    // the strength replaces unit 37's capped display intensity
    expect(comp.emissiveIntensity).toBeCloseTo(0.75 * EMISSIVE_EXPOSED_PER_STRENGTH, 6);
    const shader = {
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    comp.onBeforeCompile(shader as never, {} as never);
    expect(shader.uniforms.r6EmissiveScene.value).toBe(0);
    expect(shader.uniforms.r6EmissiveGain).toBe(mapEmissiveUniforms.r6EmissiveGain);
    expect(shader.fragmentShader).toContain(
      '( 1.0 + r6EmissiveScene * r6EmissiveGain.x ) * r6EmissiveGain.y',
    );
    // unit 66: the header weight alone is not scene-referred (the Calypso pool)
    const pool = buildMapMaterial({ ...base, emissiveScene: 1 }, { texture: all, msaa: false });
    const s1 = {
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    pool.onBeforeCompile(s1 as never, {} as never);
    expect(s1.uniforms.r6EmissiveScene.value).toBe(0);
    // a scene strength (strength × weight × A0−45) adds the scene-referred term, relative to the compensated one
    const scene = buildMapMaterial(
      { ...base, emissiveScene: 1, emissiveSceneStrength: 0.75 * 0.05 },
      { texture: all, msaa: false },
    );
    const s2 = {
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    scene.onBeforeCompile(s2 as never, {} as never);
    expect(scene.emissiveIntensity).toBeCloseTo(0.75 * EMISSIVE_EXPOSED_PER_STRENGTH, 6);
    expect(s2.uniforms.r6EmissiveScene.value).toBeCloseTo(
      (0.05 * EMISSIVE_SCENE_PER_STRENGTH) / EMISSIVE_EXPOSED_PER_STRENGTH,
      6,
    );
    expect(materialExtras({ ...base, emissiveSceneStrength: 0.0375 }).emissiveSceneStrength).toBe(0.0375);
    expect(materialExtras({ ...base, emissiveSceneStrength: 0 }).emissiveSceneStrength).toBeUndefined();
    // without a strength (older caches) the display-referred intensity stays
    const old = buildMapMaterial({ ...base, emissiveStrength: undefined }, { texture: all, msaa: false });
    expect(old.emissiveIntensity).toBe(16);
  });

  it('extras, texture ids and keys cover the new fields', () => {
    const x = materialExtras(layered);
    expect(x.layer2?.albedo).toBe(5);
    expect(x.tints).toHaveLength(2);
    expect(materialTextureIds(layered).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const other = { ...layered, tints: [[0.2, 0.2, 0.2]] as [number, number, number][] };
    expect(materialKey(other)).not.toBe(materialKey(layered));
    expect(materialKey({ ...layered, mask: 10 })).not.toBe(materialKey(layered));
    // garbage is ignored
    expect(
      materialExtras({ ...layered, layer2: 'x', tints: [[1, 'a']] } as unknown as MapMaterial).layer2,
    ).toBeUndefined();
  });
});
