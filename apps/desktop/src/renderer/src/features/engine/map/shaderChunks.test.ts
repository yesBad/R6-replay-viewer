import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildMapMaterial } from './materials';
import {
  AO_CHUNK,
  BC5_NORMAL_CHUNK,
  DETAIL_CHUNK,
  NORMAL_MAP_ANCHOR,
  patchMapFragment,
  R6_FRAGMENT_HEADER,
  ROUGHNESS_ANCHOR,
  resolveIncludes,
  SPEC_GLOSS_CHUNK,
} from './shaderChunks';

const CHUNKS = THREE.ShaderChunk as unknown as Record<string, string>;

const stripComments = (src: string) => src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * Net depth of each delimiter pair (0 = balanced). three's own code is split across preprocessor
 * branches, so a whole shader is compared against the stock one rather than expected to be 0.
 */
function delimiterDepths(src: string): number[] {
  const code = stripComments(src);
  return [
    ['{', '}'],
    ['(', ')'],
    ['[', ']'],
  ].map(([o, c]) => {
    let depth = 0;
    for (const ch of code) {
      if (ch === o) depth++;
      else if (ch === c) depth--;
    }
    return depth;
  });
}

/** Resolved-shader sanity: no unresolved includes, three's helpers present, r6 symbols declared before use. */
function glslSanity(src: string): string[] {
  const errs: string[] = [];
  const code = stripComments(src);
  if (/#include\s*</.test(code)) errs.push('unresolved #include');
  for (const sym of ['saturate', 'inverseTransformDirection'])
    if (!new RegExp(`\\b${sym}\\b`).test(code)) errs.push(`${sym} missing`);
  for (const sym of ['r6UnpackNormalRG', 'r6Cavity', 'r6AoStrength']) {
    const decl = new RegExp(`\\b(?:float|vec[234])\\s+${sym}\\b`).exec(code);
    const firstUse = code.search(new RegExp(`\\b${sym}\\b`));
    if (firstUse < 0) errs.push(`${sym} missing`);
    else if (!decl) errs.push(`${sym} undeclared`);
    else if (decl.index > firstUse) errs.push(`${sym} used before its declaration`);
  }
  return errs;
}

function patchedStandard(): { fs: string; uniforms: Record<string, THREE.IUniform> } {
  const shader = {
    fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    uniforms: THREE.UniformsUtils.clone(THREE.ShaderLib.standard.uniforms),
  };
  expect(patchMapFragment(shader, CHUNKS, { aoStrength: 0.8 })).toBe(true);
  return { fs: shader.fragmentShader, uniforms: shader.uniforms };
}

describe('map shader patch (BC5 normals + AO)', () => {
  it('three still contains the anchors the patch relies on', () => {
    expect(CHUNKS.normal_fragment_maps).toContain(NORMAL_MAP_ANCHOR);
    expect(CHUNKS.roughnessmap_fragment).toContain(ROUGHNESS_ANCHOR);
    const fs = THREE.ShaderLib.standard.fragmentShader;
    for (const inc of [
      'common',
      'normal_fragment_maps',
      'aomap_fragment',
      'map_fragment',
      'roughnessmap_fragment',
    ])
      expect(fs).toContain(`#include <${inc}>`);
  });

  it('replaces the normal-map read with XY → XYZ reconstruction', () => {
    const { fs, uniforms } = patchedStandard();
    expect(fs).not.toContain(NORMAL_MAP_ANCHOR);
    expect(fs).toContain(BC5_NORMAL_CHUNK);
    expect(fs).toContain(R6_FRAGMENT_HEADER.trim().split('\n')[0]);
    expect(fs).toContain(AO_CHUNK.trim().split('\n')[0]);
    expect(uniforms.r6AoStrength.value).toBe(0.8);
    // header precedes every use
    expect(fs.indexOf('vec3 r6UnpackNormalRG')).toBeLessThan(fs.indexOf('r6UnpackNormalRG( texture2D'));
  });

  it('the fully resolved fragment shader passes GLSL sanity checks', () => {
    const { fs } = patchedStandard();
    const resolved = resolveIncludes(fs, CHUNKS);
    expect(glslSanity(resolved)).toEqual([]);
    // the patch chunks are balanced and leave three's delimiter structure untouched
    for (const chunk of [R6_FRAGMENT_HEADER, BC5_NORMAL_CHUNK, AO_CHUNK, DETAIL_CHUNK, SPEC_GLOSS_CHUNK])
      expect(delimiterDepths(chunk)).toEqual([0, 0, 0]);
    const stock = resolveIncludes(THREE.ShaderLib.standard.fragmentShader, CHUNKS);
    expect(delimiterDepths(resolved)).toEqual(delimiterDepths(stock));
    // AO runs after lighting accumulation, inside main
    expect(resolved.indexOf('r6Ao = mix')).toBeGreaterThan(resolved.indexOf('RE_IndirectDiffuse'));
  });

  it('reconstructs a unit normal (numeric check of the chunk maths)', () => {
    const unpack = (r: number, g: number) => {
      const x = r * 2 - 1;
      const y = g * 2 - 1;
      return [x, y, Math.sqrt(Math.max(0, 1 - x * x - y * y))];
    };
    for (const [r, g] of [
      [0.5, 0.5],
      [0.9, 0.5],
      [0.2, 0.7],
    ]) {
      const n = unpack(r, g);
      expect(Math.hypot(...n)).toBeCloseTo(1, 5);
    }
    expect(BC5_NORMAL_CHUNK).toMatch(/r6UnpackNormalRG\( texture2D\( normalMap, vNormalMapUv \)\.xy \)/);
  });

  it('materials install the patch through onBeforeCompile with a shared cache key', () => {
    const a = buildMapMaterial(
      { id: 1, color: [1, 1, 1, 1], alphaMode: 'opaque' },
      { texture: () => null, msaa: true },
    );
    const b = buildMapMaterial(
      { id: 2, color: [1, 0, 0, 1], alphaMode: 'opaque' },
      { texture: () => null, msaa: true },
    );
    expect(a.customProgramCacheKey()).toBe(b.customProgramCacheKey());
    const shader = {
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      uniforms: THREE.UniformsUtils.clone(THREE.ShaderLib.standard.uniforms),
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    a.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    expect(shader.fragmentShader).toContain('r6UnpackNormalRG');
  });
});
