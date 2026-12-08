/**
 * Look-parity switches (spec 86): the flag API, the game meter's range and the shader patches they drive
 * (no GL: programs are only patched, not compiled).
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { EV_MAX, EV_MIN, EV_SCALE, GAME_EXPO_SCALE_LOG2 } from './lightingExposure';
import { LOOK_DEFAULTS, lookFlags, setLookFlags } from './lightingLook';
import {
  DIFFUSE_LOSS_DIRECT,
  DIFFUSE_LOSS_INDIRECT,
  lightingUniforms,
  patchLightingShader,
  physicalParsChunk,
} from './lightingShader';
import { meterRange } from './post/PostPipeline';
import { LUM_FRAG } from './post/shaders';

afterEach(() => {
  setLookFlags(null);
});

describe('look switches', () => {
  it('ships diffuseEnergy on and the meter off; set by known boolean keys only, reset by null', () => {
    expect(LOOK_DEFAULTS).toEqual({ meter: false, diffuseEnergy: true });
    expect(setLookFlags({})).toEqual(LOOK_DEFAULTS);
    const off = setLookFlags({ meter: true, diffuseEnergy: 0 as unknown as boolean, bogus: true } as never);
    expect(off.meter).toBe(true);
    expect(off.diffuseEnergy).toBe(true); // not a boolean: ignored
    expect(off).not.toHaveProperty('bogus');
    expect(lookFlags.meter).toBe(true);
    // the returned state is a copy
    off.diffuseEnergy = false;
    expect(lookFlags.diffuseEnergy).toBe(true);
    expect(lightingUniforms.r6DiffuseLoss.value).toBe(1); // three's split until the rig's first update
    expect(setLookFlags(null)).toEqual(LOOK_DEFAULTS);
  });
});

describe('game meter range', () => {
  it("is the histogram's EV100 −10 … 21 in game units, as log2 of the HDR target", () => {
    const [lo, hi] = meterRange(1);
    expect(hi - lo).toBe(EV_MAX - EV_MIN);
    // a pixel at EV100 0 in game units: 5464 · Y_game = 1, Y_game = 2^s · L_gi
    expect(lo).toBeCloseTo(-10 - Math.log2(EV_SCALE) - GAME_EXPO_SCALE_LOG2, 9);
    // the HDR target holds GI units × the light scale (tag): the range moves with it
    const [lo4] = meterRange(4);
    expect(lo4 - lo).toBeCloseTo(2, 9);
    expect(meterRange(1, 0)[0]).toBeCloseTo(-10 - Math.log2(EV_SCALE), 9);
  });

  it('weighs every pixel the same when the switch is on', () => {
    expect(LUM_FRAG).toContain('uniform float gameMeter;');
    const on = LUM_FRAG.slice(LUM_FRAG.indexOf('if ( gameMeter > 0.5 )'));
    expect(on).toMatch(/clamp\( log2\( max\( l, 1e-30 \) \), lgRange\.x, lgRange\.y \), 1\.0/);
  });
});

describe('shader patches', () => {
  const patched = () => {
    const shader = {
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    expect(patchLightingShader(shader)).toBe(true);
    return shader;
  };

  it("finds three's two diffuse energy-loss lines and puts them behind r6DiffuseLoss", () => {
    const c = physicalParsChunk();
    expect(c).not.toBeNull();
    expect(c).not.toContain(DIFFUSE_LOSS_DIRECT);
    expect(c).not.toContain(DIFFUSE_LOSS_INDIRECT);
    expect(c).toContain('mix( vec3( 1.0 ), 1.0 - F, r6DiffuseLoss )');
    expect(c).toContain('mix( vec3( 1.0 ), 1.0 - totalScatteringDielectric, r6DiffuseLoss )');
    expect(c?.startsWith('uniform float r6DiffuseLoss;')).toBe(true);
    const s = patched();
    expect(s.fragmentShader).not.toContain('#include <lights_physical_pars_fragment>');
    expect(s.fragmentShader).toContain('r6DiffuseLoss');
    expect(s.uniforms.r6DiffuseLoss).toBe(lightingUniforms.r6DiffuseLoss);
  });
});
