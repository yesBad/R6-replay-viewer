/**
 * Unit 48: game eye shaders in the character material patch (matcap emissive, eye film fresnel opacity)
 * next to the team rim, and the per-quality texture cap of character GLBs.
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capTextures } from './assets';
import {
  eyeShaderChunk,
  gameShaderOf,
  patchCharacterFragment,
  patchRim,
  type RimUniforms,
} from './materials';

const FRAG = '#include <common>\nvoid main() {\n#include <emissivemap_fragment>\n}';
const rim = (): RimUniforms => ({
  uRimColor: { value: new THREE.Color(1, 0, 0) },
  uRimStrength: { value: 0.4 },
});

function eyeMaterial(shader: string, extra: Record<string, unknown> = {}): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ emissiveMap: new THREE.Texture() });
  m.userData = { r6: { shader, ...extra } };
  return m;
}

describe('game eye shaders (unit 48)', () => {
  it('reads the shader from GLB extras only when the matcap (emissive map) is there', () => {
    expect(gameShaderOf(eyeMaterial('eye'))).toEqual({ shader: 'eye', fresnelExponent: 1 });
    expect(gameShaderOf(eyeMaterial('eyeFilm', { fresnelExponent: 15.6 }))).toMatchObject({
      shader: 'eyeFilm',
      fresnelExponent: 15.6,
    });
    const noMap = new THREE.MeshStandardMaterial();
    noMap.userData = { r6: { shader: 'eye' } };
    expect(gameShaderOf(noMap)).toEqual({});
    expect(gameShaderOf(eyeMaterial('hair'))).toEqual({});
  });

  it('keeps plain materials on the stock emissive chunk + rim', () => {
    const out = patchCharacterFragment(FRAG);
    expect(out).toContain('#include <emissivemap_fragment>');
    expect(out).toContain('uRimStrength');
    expect(out).not.toContain('r6Uv');
  });

  it('replaces the emissive chunk with the matcap for eyes (cavity from the AO map), rim kept', () => {
    const out = patchCharacterFragment(FRAG, 'eye');
    expect(out).not.toContain('#include <emissivemap_fragment>');
    expect(out).toContain('2.8284271247461903'); // MatcapUV
    expect(out).toContain('textureLod( emissiveMap');
    expect(out).toContain('texture2D( aoMap, vAoMapUv ).r');
    expect(out).not.toContain('uR6Fresnel');
    expect(out.indexOf('r6Uv')).toBeLessThan(out.indexOf('rimF'));
  });

  it('eye films get the fresnel opacity uniform and emissive × opacity', () => {
    const out = patchCharacterFragment(FRAG, 'eyeFilm');
    expect(out).toContain('uniform float uR6Fresnel;');
    expect(eyeShaderChunk('eyeFilm')).toContain('diffuseColor.a *= 1.0 - pow(');
    expect(eyeShaderChunk('eyeFilm')).toContain('* diffuseColor.a;');
    expect(eyeShaderChunk('eyeFilm')).not.toContain('aoMap');
  });

  it('patchRim wires the per-material fresnel uniform and a distinct program key', () => {
    const film = patchRim(eyeMaterial('eyeFilm', { fresnelExponent: 2.9 }), rim());
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, fragmentShader: FRAG, vertexShader: '' };
    film.onBeforeCompile(
      shader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    expect(shader.uniforms.uR6Fresnel.value).toBeCloseTo(2.9);
    expect(film.customProgramCacheKey()).toBe('r6-rim-eyeFilm');
    expect(patchRim(new THREE.MeshStandardMaterial(), rim()).customProgramCacheKey()).toBe('r6-rim');
  });
});

describe('character texture cap', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('downscales textures above the preset edge, keeps smaller ones', async () => {
    const resized: [number, number][] = [];
    vi.stubGlobal(
      'createImageBitmap',
      async (_src: unknown, o: { resizeWidth: number; resizeHeight: number }) => {
        resized.push([o.resizeWidth, o.resizeHeight]);
        return { width: o.resizeWidth, height: o.resizeHeight, close() {} };
      },
    );
    const big = new THREE.Texture({ width: 2048, height: 1024 });
    const small = new THREE.Texture({ width: 256, height: 256 });
    const mesh = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshStandardMaterial({ map: big, emissiveMap: small, normalMap: big }),
    );
    expect(await capTextures(mesh, 1024)).toBe(1);
    expect(resized).toEqual([[1024, 512]]);
    expect((big.image as { width: number }).width).toBe(1024);
    expect(big.version).toBeGreaterThan(0);
    expect(await capTextures(mesh, 0)).toBe(0);
  });
});
