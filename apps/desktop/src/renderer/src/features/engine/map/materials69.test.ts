/** Unit 69: the scene-referred emissive term from the GI bake (`MapMaterial.emissiveSceneBaked`). */
import type { MapMaterial } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { GAME_EXPO_SCALE_LOG2 } from '../lightingExposure';
import {
  buildMapMaterial,
  EMISSIVE_EXPOSED_PER_STRENGTH,
  EMISSIVE_SCENE_PER_STRENGTH,
  emissiveSceneRelative,
  materialExtras,
  materialKey,
} from './materials';

const all = (id: number | undefined) => (id === undefined ? null : new THREE.Texture());

const base: MapMaterial = {
  id: 3,
  color: [1, 1, 1, 1],
  alphaMode: 'opaque',
  albedo: 1,
  emissive: 1,
  emissiveColor: [1, 1, 1],
  emissiveStrength: 0.0234,
  emissiveScene: 1,
  emissiveSceneStrength: 0.00234,
  hint: 'emissive',
};

function sceneUniform(m: MapMaterial): number {
  const mat = buildMapMaterial(m, { texture: all, msaa: false });
  const shader = {
    vertexShader: THREE.ShaderLib.standard.vertexShader,
    fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    uniforms: {} as Record<string, THREE.IUniform>,
  };
  mat.onBeforeCompile(shader as never, {} as never);
  return shader.uniforms.r6EmissiveScene.value as number;
}

describe('baked scene-referred emissive (unit 69)', () => {
  it('draws the baked radiance like the GI it lit: × 2^scale per game HDR unit, over K · strength', () => {
    const baked = { ...base, emissiveSceneBaked: 0.0234 } as MapMaterial;
    const want = (0.0234 * 2 ** GAME_EXPO_SCALE_LOG2) / (0.0234 * EMISSIVE_EXPOSED_PER_STRENGTH);
    expect(emissiveSceneRelative(materialExtras(baked))).toBeCloseTo(want, 9);
    expect(sceneUniform(baked)).toBeCloseTo(want, 9);
  });

  it('0 = the bake shows no emission: compensated only', () => {
    const none = { ...base, emissiveSceneBaked: 0 } as MapMaterial;
    expect(emissiveSceneRelative(materialExtras(none))).toBe(0);
    expect(sceneUniform(none)).toBe(0);
  });

  it("falls back to unit 66's scene strength × C_scene when the bake did not measure it", () => {
    expect(sceneUniform(base)).toBeCloseTo(
      (0.00234 * EMISSIVE_SCENE_PER_STRENGTH) / (0.0234 * EMISSIVE_EXPOSED_PER_STRENGTH),
      9,
    );
  });

  it('is read only alongside a scene strength and keys the material', () => {
    const x = materialExtras({ ...base, emissiveSceneBaked: 0.01 } as MapMaterial);
    expect(x.emissiveSceneBaked).toBe(0.01);
    const noScene = { ...base, emissiveSceneStrength: undefined, emissiveSceneBaked: 0.01 } as MapMaterial;
    expect(materialExtras(noScene).emissiveSceneBaked).toBeUndefined();
    expect(sceneUniform(noScene)).toBe(0);
    expect(
      materialExtras({ ...base, emissiveSceneBaked: -1 } as MapMaterial).emissiveSceneBaked,
    ).toBeUndefined();
    expect(materialKey({ ...base, emissiveSceneBaked: 0.01 } as MapMaterial)).not.toBe(materialKey(base));
  });
});
